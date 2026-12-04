use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

use crate::download_manager::DownloadManager;
use crate::model_checker::{CheckResult, ModelChecker, ModelUpdateInfo};
use crate::runtime;

pub static ASR_ENGINE_INITIALIZED: AtomicBool = AtomicBool::new(false);
pub static TTS_ENGINE_INITIALIZED: AtomicBool = AtomicBool::new(false);
pub static LLM_ENGINE_INITIALIZED: AtomicBool = AtomicBool::new(false);
pub static EMBEDDING_ENGINE_INITIALIZED: AtomicBool = AtomicBool::new(false);

static ASR_REINITTING: AtomicBool = AtomicBool::new(false);

static ASR_MODEL_DIR: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));

/// Shared across modules (model downloads + split-installer resource
/// downloads) so `get_download_progress` sees every task.
pub(crate) static DOWNLOAD_MANAGER: Lazy<DownloadManager> = Lazy::new(DownloadManager::new);

pub enum AsrTask {
    Pcm(Vec<f32>),
    File(String),
}

#[allow(clippy::type_complexity)]
pub static ASR_REQUEST_TX: Lazy<
    Mutex<Option<mpsc::Sender<(AsrTask, mpsc::Sender<Result<String, String>>)>>>,
> = Lazy::new(|| Mutex::new(None));

fn do_reinit_asr(model_dir: &str) -> Result<(), String> {
    log::info!(
        "[model_init] Auto reinit ASR engine: model_dir={}",
        model_dir
    );
    {
        let mut guard = ASR_MODEL_DIR
            .lock()
            .map_err(|_| "ASR model dir lock failed".to_string())?;
        *guard = Some(model_dir.to_string());
    }
    {
        let mut guard = ASR_REQUEST_TX
            .lock()
            .map_err(|_| "ASR channel lock failed".to_string())?;
        *guard = None;
    }
    ASR_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
    let model_path = std::path::PathBuf::from(model_dir);
    if !model_path.exists() {
        return Err(format!("ASR model directory does not exist: {}", model_dir));
    }
    let mut last_err = String::new();
    for attempt in 0..2 {
        if attempt > 0 {
            log::info!(
                "[model_init] Auto reinit ASR retry {}/2, waiting 3s...",
                attempt + 1
            );
            std::thread::sleep(std::time::Duration::from_secs(3));
        }
        match start_asr_worker(model_path.clone()) {
            Ok(()) => {
                log::info!("[model_init] ASR engine auto re-initialized successfully");
                return Ok(());
            }
            Err(e) => {
                last_err = e;
                log::warn!(
                    "[model_init] Auto reinit ASR attempt {}/2 failed: {}",
                    attempt + 1,
                    last_err
                );
            }
        }
    }
    Err(format!(
        "Auto reinit ASR failed after 2 attempts: {}",
        last_err
    ))
}

pub fn transcribe_pcm(samples: Vec<f32>) -> Result<String, String> {
    if !ASR_ENGINE_INITIALIZED.load(Ordering::SeqCst) {
        if ASR_REINITTING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let model_dir = ASR_MODEL_DIR
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_else(|| {
                    runtime::get_models_dir()
                        .join("asr")
                        .to_string_lossy()
                        .to_string()
                });
            let reinit_result = do_reinit_asr(&model_dir);
            ASR_REINITTING.store(false, Ordering::SeqCst);
            reinit_result?;
        } else {
            // Wait for the other reinit to complete
            for _ in 0..50 {
                if ASR_ENGINE_INITIALIZED.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            if !ASR_ENGINE_INITIALIZED.load(Ordering::SeqCst) {
                return Err("ASR engine not initialized, reinit in progress".to_string());
            }
        }
    }
    let (result_tx, result_rx) = mpsc::channel();
    {
        let guard = ASR_REQUEST_TX
            .lock()
            .map_err(|_| "ASR channel lock failed".to_string())?;
        let tx = guard.as_ref().ok_or("ASR worker not ready".to_string())?;
        tx.send((AsrTask::Pcm(samples), result_tx))
            .map_err(|_| "ASR worker send failed".to_string())?;
    }
    result_rx
        .recv()
        .map_err(|_| "ASR worker receive failed".to_string())?
}

static TTS_ENGINE: Lazy<Arc<Mutex<Option<crate::tts::TtsEngine>>>> =
    Lazy::new(|| Arc::new(Mutex::new(None)));

#[allow(dead_code)]
enum TtsRequest {
    Generate {
        text: String,
        speaker: String,
        instruct: Option<String>,
        temperature: f32,
        top_p: f32,
        top_k: i32,
        seed: Option<u64>,
        result_tx: mpsc::Sender<Result<Vec<u8>, String>>,
    },
}

static TTS_REQUEST_TX: Lazy<Mutex<Option<mpsc::Sender<TtsRequest>>>> =
    Lazy::new(|| Mutex::new(None));

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TtsChunkEvent {
    chunk: String,
    is_final: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadProgress {
    pub task_id: String,
    pub status: String,
    pub progress: u64,
    pub total: u64,
    pub error: Option<String>,
}

static DOWNLOAD_TASKS: Lazy<Mutex<std::collections::HashMap<String, DownloadProgress>>> =
    Lazy::new(|| Mutex::new(std::collections::HashMap::new()));

pub fn get_models_dir_path() -> Result<std::path::PathBuf, String> {
    Ok(runtime::get_models_dir())
}

fn get_exe_dir() -> Result<String, String> {
    Ok(runtime::get_app_root_dir().to_string_lossy().to_string())
}

#[tauri::command]
pub fn get_exe_dir_cmd() -> Result<String, String> {
    get_exe_dir()
}

/// Resolve the models directory. Respects `AI00X_MODELS_DIR` when set
/// (dev mode points it at `.ai00-x-dev/models`), otherwise falls back to
/// `<exe_dir>/models`.
#[tauri::command]
pub fn get_models_dir_cmd() -> Result<String, String> {
    Ok(get_models_dir_path()?.to_string_lossy().to_string())
}

/// Resolve the runtime directory. Respects `AI00X_RUNTIME_DIR` when set
/// (dev mode points it at `.ai00-x-dev/runtime`), otherwise falls back to
/// `<exe_dir>/runtime`.
#[tauri::command]
pub fn get_runtime_dir_cmd() -> Result<String, String> {
    Ok(runtime::get_runtime_dir().to_string_lossy().to_string())
}

#[tauri::command]
pub async fn check_model_updates() -> Result<CheckResult, String> {
    log::info!("[model_init] check_model_updates called");
    let models_dir = get_models_dir_path()?;
    if !models_dir.exists() {
        std::fs::create_dir_all(&models_dir).map_err(|e| e.to_string())?;
    }

    let checker = ModelChecker::new();
    checker.check_updates(None).await
}

#[tauri::command]
pub async fn download_model(model_info: ModelUpdateInfo) -> Result<String, String> {
    log::info!(
        "[model_init] download_model called: component={}, name={}",
        model_info.component,
        model_info.name
    );

    let save_dir = get_models_dir_path()?;
    std::fs::create_dir_all(&save_dir).map_err(|e| e.to_string())?;

    let save_path = save_dir.join(&model_info.url);
    log::info!(
        "[model_init] download_model: component={}, name={}, url={}, save_path={}",
        model_info.component,
        model_info.name,
        model_info.download_url,
        save_path.display()
    );
    if let Some(parent) = save_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let task_id = format!("{}_{}", model_info.component, model_info.name);

    {
        let mut tasks = DOWNLOAD_TASKS.lock().map_err(|e| e.to_string())?;
        tasks.insert(
            task_id.clone(),
            DownloadProgress {
                task_id: task_id.clone(),
                status: "Pending".to_string(),
                progress: 0,
                total: 0,
                error: None,
            },
        );
    }

    let mut urls = vec![model_info.download_url.clone()];
    for alt_url in model_info.available_hosts.values() {
        if !urls.contains(alt_url) {
            urls.push(alt_url.clone());
        }
    }

    DOWNLOAD_MANAGER
        .start_with_fallback(task_id.clone(), urls, save_path)
        .await
        .map_err(|e| e.to_string())?;

    Ok(task_id)
}

#[tauri::command]
pub async fn get_download_progress(task_id: String) -> Result<Option<DownloadProgress>, String> {
    let dm_task = DOWNLOAD_MANAGER.progress(&task_id).await;

    match dm_task {
        Some(task) => {
            let status_str = match task.status {
                crate::download_manager::DownloadStatus::Pending => "Pending",
                crate::download_manager::DownloadStatus::Downloading => "Downloading",
                crate::download_manager::DownloadStatus::Paused => "Paused",
                crate::download_manager::DownloadStatus::Completed => "Completed",
                crate::download_manager::DownloadStatus::Failed => "Failed",
            };

            let progress = DownloadProgress {
                task_id: task.id.clone(),
                status: status_str.to_string(),
                progress: task.progress,
                total: task.total.unwrap_or(0),
                error: task.error.clone(),
            };

            {
                let mut tasks = DOWNLOAD_TASKS.lock().map_err(|e| e.to_string())?;
                tasks.insert(task_id.clone(), progress.clone());
            }

            Ok(Some(progress))
        }
        None => {
            let tasks = DOWNLOAD_TASKS.lock().map_err(|e| e.to_string())?;
            Ok(tasks.get(&task_id).cloned())
        }
    }
}

#[tauri::command]
pub async fn init_all_runtimes_cmd() -> Result<(), String> {
    log::info!("[model_init] init_all_runtimes_cmd called");

    let runtime_dir = runtime::get_runtime_dir();
    if !runtime_dir.exists() {
        std::fs::create_dir_all(&runtime_dir).map_err(|e| e.to_string())?;
    }

    let backend = runtime::get_active_backend().to_string();
    log::info!("[model_init] Detected llama backend: {}", backend);
    runtime::set_active_backend(&backend);

    let downloader = runtime::RuntimeDownloader::new().await;
    if let Err(e) = downloader.download_all(&runtime_dir, &backend).await {
        log::warn!(
            "[model_init] Runtime download failed (DLLs may already exist locally): {}",
            e
        );
    }

    tokio::task::spawn_blocking(runtime::init_all_runtimes)
        .await
        .map_err(|e| format!("Runtime init task failed: {}", e))?
        .map_err(|e| format!("Runtime init failed: {}", e))?;

    log::info!(
        "[model_init] All runtimes initialized successfully (backend: {})",
        backend
    );
    Ok(())
}

/// ASR worker: idle-unload deadline comes from VRAM manager policy
/// (`vram_manager::resolve_policy("asr")`), evictable via command channel.
fn start_asr_worker(model_path: std::path::PathBuf) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<(AsrTask, mpsc::Sender<Result<String, String>>)>();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let (evict_tx_arc, evict_rx) = crate::vram_engines::evict_channel();

    {
        let mut guard = ASR_REQUEST_TX.lock().unwrap();
        *guard = Some(tx);
    }
    {
        let mut guard = crate::vram_engines::asr_control().evict_tx.lock().unwrap();
        *guard = evict_tx_arc.lock().unwrap().take();
    }

    let model_path_clone = model_path.clone();
    std::thread::spawn(move || {
        let create_engine = |mp: &std::path::PathBuf| -> Result<crate::asr::AsrEngine, String> {
            crate::asr::AsrEngine::load(mp, true)
        };

        match create_engine(&model_path) {
            Ok(engine) => {
                ASR_ENGINE_INITIALIZED.store(true, Ordering::SeqCst);
                let _ = ready_tx.send(Ok(()));
                log::info!("[ASR Worker] Engine ready");

                let mut engine_opt = Some(engine);

                loop {
                    // Poll eviction commands while waiting for tasks.
                    if evict_rx.try_recv().is_ok() && engine_opt.is_some() {
                        log::info!("[ASR Worker] Evicted by VRAM manager");
                        engine_opt = None;
                        ASR_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
                        crate::vram_engines::notify_unloaded("asr", "语音识别", "evicted");
                    }

                    let last_used = crate::vram_engines::asr_control().last_used_ms();
                    let idle_expired = engine_opt.is_some()
                        && crate::vram_engines::idle_expired("asr", 1, last_used);

                    match rx.recv_timeout(std::time::Duration::from_millis(
                        crate::vram_engines::WORKER_POLL_MS,
                    )) {
                        Ok((task, result_tx)) => {
                            crate::vram_engines::asr_control().touch();
                            // Recreate engine if it was dropped due to idle timeout
                            if engine_opt.is_none() {
                                log::info!("[ASR Worker] Recreating engine after idle unload");
                                crate::vram_manager::ensure_capacity(
                                    crate::vram_engines::asr_control()
                                        .estimate_vram_bytes()
                                        .unwrap_or(0),
                                    None,
                                )
                                .ok();
                                match create_engine(&model_path_clone) {
                                    Ok(new_engine) => {
                                        ASR_ENGINE_INITIALIZED.store(true, Ordering::SeqCst);
                                        engine_opt = Some(new_engine);
                                        log::info!("[ASR Worker] Engine recreated");
                                    }
                                    Err(e) => {
                                        log::error!("[ASR Worker] Engine recreation failed: {}", e);
                                        let _ = result_tx.send(Err(e));
                                        continue;
                                    }
                                }
                            }

                            if let Some(ref mut eng) = engine_opt {
                                let result = match task {
                                    AsrTask::Pcm(samples) => eng.decode(samples.as_slice(), None),
                                    AsrTask::File(path) => {
                                        let p = std::path::Path::new(&path);
                                        let res = eng.transcribe(p, None);
                                        let _ = std::fs::remove_file(&path);
                                        res
                                    }
                                };
                                let _ = result_tx.send(result);
                            }
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                            if idle_expired {
                                log::info!("[ASR Worker] Idle timeout, releasing GPU VRAM");
                                engine_opt = None;
                                ASR_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
                                crate::vram_engines::notify_unloaded(
                                    "asr",
                                    "语音识别",
                                    "idle-timeout",
                                );
                            }
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                            break;
                        }
                    }
                }

                drop(engine_opt);
                ASR_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
                log::info!("[ASR Worker] Channel closed, worker exiting");
            }
            Err(e) => {
                ASR_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
                let _ = ready_tx.send(Err(format!("ASR engine init failed: {}", e)));
                log::error!("[ASR Worker] Init failed: {}", e);
            }
        }
    });

    // Governed by the VRAM manager.
    crate::vram_engines::register_worker_engines();

    ready_rx
        .recv()
        .map_err(|_| "ASR worker init channel closed".to_string())?
}

/// Stored init params for TTS re-initialization after idle timeout
static TTS_INIT_PARAMS: Lazy<Mutex<Option<(std::path::PathBuf, String)>>> =
    Lazy::new(|| Mutex::new(None));

/// TTS worker: idle-unload policy from VRAM manager (`resolve_policy("tts")`).
fn start_tts_worker(
    app: tauri::AppHandle,
    model_dir: std::path::PathBuf,
    quant: String,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<TtsRequest>();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let (evict_tx_arc, evict_rx) = crate::vram_engines::evict_channel();

    {
        let mut guard = TTS_REQUEST_TX.lock().unwrap();
        *guard = Some(tx);
    }
    {
        let mut guard = crate::vram_engines::tts_control().evict_tx.lock().unwrap();
        *guard = evict_tx_arc.lock().unwrap().take();
    }

    // Store init params for re-initialization after idle timeout
    {
        let mut params = TTS_INIT_PARAMS.lock().unwrap();
        *params = Some((model_dir.clone(), quant.clone()));
    }

    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            match crate::tts::TtsEngine::new(&model_dir, &quant, 4).await {
                Ok(engine) => {
                    let speakers_count = {
                        let mut guard = TTS_ENGINE.lock().unwrap();
                        *guard = Some(engine);
                        guard
                            .as_ref()
                            .map(|e| e.get_speakers_map().len())
                            .unwrap_or(0)
                    };
                    TTS_ENGINE_INITIALIZED.store(true, Ordering::SeqCst);
                    log::info!("[TTS Worker] Engine ready, speakers: {}", speakers_count);

                    {
                        let state = app.state::<crate::api::app_state::AppState>();
                        let speakers = {
                            let guard = TTS_ENGINE.lock().unwrap();
                            guard
                                .as_ref()
                                .map(|e| e.get_speakers_list())
                                .unwrap_or_default()
                        };
                        if let Ok(mut s) = state.speakers.write() {
                            *s = speakers;
                        };
                    }

                    let _ = ready_tx.send(Ok(()));

                    loop {
                        // Poll eviction commands while waiting for tasks.
                        if evict_rx.try_recv().is_ok()
                            && TTS_ENGINE.lock().map(|g| g.is_some()).unwrap_or(false)
                        {
                            log::info!("[TTS Worker] Evicted by VRAM manager");
                            TTS_ENGINE.lock().unwrap().take();
                            TTS_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
                            crate::vram_engines::notify_unloaded("tts", "语音合成", "evicted");
                        }

                        let engine_loaded = TTS_ENGINE.lock().map(|g| g.is_some()).unwrap_or(false);
                        let idle_expired = engine_loaded
                            && crate::vram_engines::idle_expired(
                                "tts",
                                1,
                                crate::vram_engines::tts_control().last_used_ms(),
                            );

                        match rx.recv_timeout(std::time::Duration::from_millis(
                            crate::vram_engines::WORKER_POLL_MS,
                        )) {
                            Ok(TtsRequest::Generate {
                                text,
                                speaker,
                                instruct,
                                temperature,
                                top_p,
                                top_k,
                                seed,
                                result_tx,
                            }) => {
                                crate::vram_engines::tts_control().touch();
                                // Recreate engine if it was dropped due to idle timeout
                                let engine_empty =
                                    TTS_ENGINE.lock().map(|g| g.is_none()).unwrap_or(true);
                                if engine_empty {
                                    log::info!("[TTS Worker] Recreating engine after idle unload");
                                    // P: 避免 await_holding_lock — clone 出参数后立即 drop guard，
                                    // 否则 std::sync::MutexGuard 会跨 await 点持有，可能死锁。
                                    let init_params: Option<(std::path::PathBuf, String)> =
                                        TTS_INIT_PARAMS.lock().unwrap().clone();
                                    if let Some((md, q)) = init_params.as_ref() {
                                        crate::vram_manager::ensure_capacity(
                                            crate::vram_engines::tts_control()
                                                .estimate_vram_bytes()
                                                .unwrap_or(0),
                                            None,
                                        )
                                        .ok();
                                        match crate::tts::TtsEngine::new(md, q, 4).await {
                                            Ok(new_engine) => {
                                                let speakers_count = {
                                                    let mut guard = TTS_ENGINE.lock().unwrap();
                                                    *guard = Some(new_engine);
                                                    guard
                                                        .as_ref()
                                                        .map(|e| e.get_speakers_map().len())
                                                        .unwrap_or(0)
                                                };
                                                TTS_ENGINE_INITIALIZED
                                                    .store(true, Ordering::SeqCst);
                                                log::info!(
                                                    "[TTS Worker] Engine recreated, speakers: {}",
                                                    speakers_count
                                                );

                                                // Update speakers list
                                                {
                                                    let state = app
                                                        .state::<crate::api::app_state::AppState>();
                                                    let speakers = {
                                                        let guard = TTS_ENGINE.lock().unwrap();
                                                        guard
                                                            .as_ref()
                                                            .map(|e| e.get_speakers_list())
                                                            .unwrap_or_default()
                                                    };
                                                    if let Ok(mut s) = state.speakers.write() {
                                                        *s = speakers;
                                                    };
                                                }
                                            }
                                            Err(e) => {
                                                log::error!(
                                                    "[TTS Worker] Engine recreation failed: {}",
                                                    e
                                                );
                                                let _ = result_tx.send(Err(e));
                                                continue;
                                            }
                                        }
                                    } else {
                                        let _ = result_tx
                                            .send(Err("TTS init params not available".to_string()));
                                        continue;
                                    }
                                }

                                let voice = {
                                    let guard = match TTS_ENGINE.try_lock() {
                                        Ok(g) => g,
                                        Err(_) => continue,
                                    };
                                    if guard.is_none() {
                                        continue;
                                    }
                                    guard
                                        .as_ref()
                                        .expect("TTS Engine should be Some")
                                        .get_speaker(&speaker)
                                        .clone()
                                };

                                let (stream_tx, stream_rx) = std::sync::mpsc::channel::<Vec<f32>>();
                                let app_handle = app.clone();
                                std::thread::spawn(move || {
                                    while let Ok(samples) = stream_rx.recv() {
                                        let bytes: Vec<u8> = samples
                                            .iter()
                                            .flat_map(|f: &f32| f.to_le_bytes())
                                            .collect();
                                        let chunk_b64 = base64::Engine::encode(
                                            &base64::engine::general_purpose::STANDARD,
                                            &bytes,
                                        );
                                        let _ = app_handle.emit(
                                            "tts_chunk",
                                            TtsChunkEvent {
                                                chunk: chunk_b64,
                                                is_final: false,
                                            },
                                        );
                                    }
                                });

                                let result = {
                                    let mut guard = match TTS_ENGINE.try_lock() {
                                        Ok(g) => g,
                                        Err(_) => continue,
                                    };
                                    if guard.is_none() {
                                        continue;
                                    }
                                    let engine = guard.as_mut().unwrap();
                                    let config = crate::tts::SamplerConfig::new(
                                        temperature,
                                        top_k,
                                        top_p,
                                        seed,
                                    );
                                    engine.set_sampler_config(config);
                                    engine.generate_with_voice_streaming(
                                        &text,
                                        &voice,
                                        instruct.as_deref(),
                                        Some(stream_tx),
                                    )
                                };

                                match result {
                                    Ok(audio) => {
                                        let samples = &audio.samples;
                                        let sample_rate = audio.sample_rate;
                                        let bytes = samples_to_wav(samples, sample_rate);
                                        let _ = result_tx.send(Ok(bytes));
                                        let _ = app.emit(
                                            "tts_chunk",
                                            TtsChunkEvent {
                                                chunk: "".to_string(),
                                                is_final: true,
                                            },
                                        );
                                    }
                                    Err(e) => {
                                        log::error!("[TTS] Generate failed: {}", e);
                                        let _ = result_tx.send(Err(format!("TTS failed: {}", e)));
                                    }
                                }
                            }
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                                if idle_expired {
                                    log::info!("[TTS Worker] Idle timeout, releasing GPU VRAM");
                                    TTS_ENGINE.lock().unwrap().take();
                                    TTS_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
                                    crate::vram_engines::notify_unloaded(
                                        "tts",
                                        "语音合成",
                                        "idle-timeout",
                                    );
                                }
                            }
                            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                                break;
                            }
                        }
                    }
                }
                Err(e) => {
                    log::error!("[TTS Worker] Init failed: {}", e);
                    let _ = ready_tx.send(Err(format!("TTS engine init failed: {}", e)));
                }
            }
        });
    });

    // Governed by the VRAM manager.
    crate::vram_engines::register_worker_engines();

    ready_rx
        .recv()
        .map_err(|_| "TTS worker init channel closed".to_string())?
}

fn samples_to_wav(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let num_channels = 1u16;
    let bits_per_sample = 16u16;
    let bytes_per_sample = (bits_per_sample / 8) as usize;
    let block_align = num_channels as usize * bytes_per_sample;
    let data_length = samples.len() * bytes_per_sample;

    let mut wav = Vec::with_capacity(44 + data_length);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_length as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&num_channels.to_le_bytes());
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * block_align as u32).to_le_bytes());
    wav.extend_from_slice(&(block_align as u16).to_le_bytes());
    wav.extend_from_slice(&bits_per_sample.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(data_length as u32).to_le_bytes());

    for &sample in samples {
        let amp = (sample * 32767.0).clamp(-32768.0, 32767.0) as i16;
        wav.extend_from_slice(&amp.to_le_bytes());
    }
    wav
}

#[derive(Clone, Serialize)]
pub struct EngineInitStatus {
    pub asr_initialized: bool,
    pub tts_initialized: bool,
    pub llm_initialized: bool,
    pub embedding_initialized: bool,
}

#[tauri::command]
pub fn get_engine_init_status() -> EngineInitStatus {
    EngineInitStatus {
        asr_initialized: ASR_ENGINE_INITIALIZED.load(Ordering::SeqCst),
        tts_initialized: TTS_ENGINE_INITIALIZED.load(Ordering::SeqCst),
        llm_initialized: LLM_ENGINE_INITIALIZED.load(Ordering::SeqCst),
        embedding_initialized: EMBEDDING_ENGINE_INITIALIZED.load(Ordering::SeqCst),
    }
}

#[tauri::command]
pub async fn reinit_asr_engine(model_dir: String) -> Result<(), String> {
    log::info!(
        "[model_init] reinit_asr_engine called: model_dir={}",
        model_dir
    );
    {
        let mut guard = ASR_MODEL_DIR
            .lock()
            .map_err(|_| "ASR model dir lock failed".to_string())?;
        *guard = Some(model_dir.clone());
    }
    {
        let mut guard = ASR_REQUEST_TX
            .lock()
            .map_err(|_| "ASR channel lock failed".to_string())?;
        *guard = None;
    }
    ASR_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
    let model_path = std::path::PathBuf::from(&model_dir);
    if !model_path.exists() {
        return Err(format!("ASR model directory does not exist: {}", model_dir));
    }
    tokio::task::spawn_blocking(move || start_asr_worker(model_path))
        .await
        .map_err(|e| format!("ASR reinit task failed: {}", e))?
        .map_err(|e| format!("ASR reinit failed: {}", e))?;
    log::info!("[model_init] ASR engine re-initialized successfully");
    Ok(())
}

#[tauri::command]
pub async fn reinit_tts_engine(
    model_dir: String,
    quant: String,
    app: tauri::AppHandle,
) -> Result<(), String> {
    log::info!(
        "[model_init] reinit_tts_engine called: model_dir={}, quant={}",
        model_dir,
        quant
    );
    {
        let mut guard = TTS_REQUEST_TX.lock().unwrap();
        *guard = None;
    }
    {
        let mut guard = TTS_ENGINE.lock().unwrap();
        *guard = None;
    }
    TTS_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
    let model_path = std::path::PathBuf::from(&model_dir);
    if !model_path.exists() {
        return Err(format!("TTS model directory does not exist: {}", model_dir));
    }
    tokio::task::spawn_blocking(move || start_tts_worker(app, model_path, quant))
        .await
        .map_err(|e| format!("TTS reinit task failed: {}", e))?
        .map_err(|e| format!("TTS reinit failed: {}", e))?;
    log::info!("[model_init] TTS engine re-initialized successfully");
    Ok(())
}

#[tauri::command]
pub async fn init_asr_engine(model_dir: String) -> Result<(), String> {
    log::info!(
        "[model_init] init_asr_engine called: model_dir={}",
        model_dir
    );
    if ASR_ENGINE_INITIALIZED.load(Ordering::SeqCst) {
        log::info!("[model_init] ASR engine already initialized");
        return Ok(());
    }
    {
        let mut guard = ASR_MODEL_DIR
            .lock()
            .map_err(|_| "ASR model dir lock failed".to_string())?;
        *guard = Some(model_dir.clone());
    }
    let model_path = std::path::PathBuf::from(&model_dir);
    if !model_path.exists() {
        return Err(format!("ASR model directory does not exist: {}", model_dir));
    }
    let mut last_err = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            log::info!(
                "[model_init] ASR init retry {}/3, waiting 5s...",
                attempt + 1
            );
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }
        {
            let mut guard = ASR_REQUEST_TX
                .lock()
                .map_err(|_| "ASR channel lock failed".to_string())?;
            *guard = None;
        }
        ASR_ENGINE_INITIALIZED.store(false, Ordering::SeqCst);
        match tokio::task::spawn_blocking({
            let mp = model_path.clone();
            move || start_asr_worker(mp)
        })
        .await
        {
            Ok(Ok(())) => {
                log::info!("[model_init] ASR engine initialized successfully");
                return Ok(());
            }
            Ok(Err(e)) => {
                last_err = e;
                log::warn!(
                    "[model_init] ASR init attempt {}/3 failed: {}",
                    attempt + 1,
                    last_err
                );
            }
            Err(e) => {
                last_err = format!("ASR init task failed: {}", e);
                log::warn!(
                    "[model_init] ASR init attempt {}/3 task error: {}",
                    attempt + 1,
                    last_err
                );
            }
        }
    }
    Err(format!("ASR init failed after 3 attempts: {}", last_err))
}

#[tauri::command]
pub async fn init_tts_engine(
    model_dir: String,
    quant: String,
    app: tauri::AppHandle,
) -> Result<(), String> {
    log::info!(
        "[model_init] init_tts_engine called: model_dir={}, quant={}",
        model_dir,
        quant
    );
    if TTS_ENGINE_INITIALIZED.load(Ordering::SeqCst) {
        log::info!("[model_init] TTS engine already initialized");
        return Ok(());
    }
    let model_path = std::path::PathBuf::from(&model_dir);
    if !model_path.exists() {
        return Err(format!("TTS model directory does not exist: {}", model_dir));
    }
    log::info!("[model_init] Pre-initializing Llama FFI for TTS...");
    tokio::task::spawn_blocking(|| {
        crate::asr::llama::get_ffi()?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| format!("FFI pre-init for TTS failed: {}", e))?
    .map_err(|e| format!("FFI pre-init for TTS failed: {}", e))?;
    let mut last_err = String::new();
    for attempt in 0..2 {
        if attempt > 0 {
            log::info!(
                "[model_init] TTS init retry {}/2, waiting 5s...",
                attempt + 1
            );
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        }
        match tokio::task::spawn_blocking({
            let mp = model_path.clone();
            let q = quant.clone();
            let app_clone = app.clone();
            move || start_tts_worker(app_clone, mp, q)
        })
        .await
        {
            Ok(Ok(())) => {
                log::info!("[model_init] TTS engine initialized successfully");
                return Ok(());
            }
            Ok(Err(e)) => {
                last_err = e;
                log::warn!(
                    "[model_init] TTS init attempt {}/2 failed: {}",
                    attempt + 1,
                    last_err
                );
            }
            Err(e) => {
                last_err = format!("TTS init task failed: {}", e);
                log::warn!(
                    "[model_init] TTS init attempt {}/2 task error: {}",
                    attempt + 1,
                    last_err
                );
            }
        }
    }
    Err(format!("TTS init failed after 2 attempts: {}", last_err))
}

#[tauri::command]
pub async fn init_llm_engine(
    app: tauri::AppHandle,
    model_path: Option<String>,
    vocab_path: Option<String>,
) -> Result<bool, String> {
    log::info!(
        "[model_init] init_llm_engine called: model_path={:?}, vocab_path={:?}",
        model_path,
        vocab_path
    );
    // 路径感知 gate 在 rwkv_llm::init_engine_internal 内处理：
    // 相同路径直接返回；不同路径触发热切换（推理中返回忙错误）。
    let result = crate::rwkv_llm::rwkv_init_webrwkv(app, model_path, vocab_path, None).await?;
    Ok(result)
}

#[tauri::command]
pub async fn init_embedding_engine() -> Result<(), String> {
    log::info!("[model_init] init_embedding_engine called");
    if EMBEDDING_ENGINE_INITIALIZED.load(Ordering::SeqCst) {
        log::info!("[model_init] Embedding engine already initialized");
        return Ok(());
    }

    tokio::task::spawn_blocking(|| {
        crate::embedding::init_embedding_service()
            .map_err(|e| format!("Embedding init failed: {}", e.0))
    })
    .await
    .map_err(|e| format!("Embedding init task failed: {}", e))??;

    EMBEDDING_ENGINE_INITIALIZED.store(true, Ordering::SeqCst);
    log::info!("[model_init] Embedding engine initialized successfully");
    Ok(())
}

#[tauri::command]
pub fn get_speakers(
    state: tauri::State<'_, crate::api::app_state::AppState>,
) -> Vec<crate::tts::SpeakerInfo> {
    state.speakers.read().unwrap().clone()
}

/// Ensure TTS engine is initialized. If it was dropped due to idle timeout,
/// re-initialize it using stored init params. Returns Ok(()) if engine is ready.
async fn ensure_tts_engine(app: &tauri::AppHandle) -> Result<(), String> {
    if TTS_ENGINE_INITIALIZED.load(Ordering::SeqCst) {
        return Ok(());
    }
    log::info!(
        "[model_init] TTS engine not initialized (idle timeout or first use), re-initializing"
    );
    let reinit_data = {
        let params = TTS_INIT_PARAMS.lock().unwrap();
        params.as_ref().map(|(md, q)| (md.clone(), q.clone()))
    };
    if let Some((model_dir, quant)) = reinit_data {
        init_tts_engine(model_dir.to_string_lossy().to_string(), quant, app.clone()).await
    } else {
        // 启动不再预初始化 TTS（首次使用懒加载）：用 loader 流水线过去的
        // 默认参数兜底，避免"no init params available"。
        let model_dir = runtime::get_models_dir().join("tts");
        init_tts_engine(
            model_dir.to_string_lossy().to_string(),
            "q4km".to_string(),
            app.clone(),
        )
        .await
    }
}

#[tauri::command]
pub async fn delete_speaker(
    speaker_id: String,
    state: tauri::State<'_, crate::api::app_state::AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    ensure_tts_engine(&app).await?;
    {
        let mut guard = TTS_ENGINE
            .lock()
            .map_err(|e| format!("TTS engine lock failed: {}", e))?;
        match guard.as_mut() {
            Some(engine) => engine.delete_speaker(&speaker_id)?,
            None => return Err("TTS engine not available".to_string()),
        }
    }
    let mut speakers = state.speakers.write().unwrap();
    speakers.retain(|s| s.id != speaker_id);
    Ok(())
}

#[tauri::command]
pub async fn update_speaker_meta(
    speaker_id: String,
    name: Option<String>,
    gender: Option<String>,
    age: Option<String>,
    state: tauri::State<'_, crate::api::app_state::AppState>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    ensure_tts_engine(&app).await?;
    let new_id = {
        let mut guard = TTS_ENGINE
            .lock()
            .map_err(|e| format!("TTS engine lock failed: {}", e))?;
        match guard.as_mut() {
            Some(engine) => engine.update_speaker_meta(
                &speaker_id,
                name.clone(),
                gender.clone(),
                age.clone(),
            )?,
            None => return Err("TTS engine not available".to_string()),
        }
    };
    let mut speakers = state.speakers.write().unwrap();
    if let Some(s) = speakers.iter_mut().find(|s| s.id == speaker_id) {
        if let Some(n) = name {
            s.name = Some(n);
        }
        if let Some(g) = gender {
            s.gender = Some(g);
        }
        if let Some(a) = age {
            s.age = Some(a);
        }
        if new_id != speaker_id {
            s.id = new_id.clone();
        }
    }
    Ok(new_id)
}

#[tauri::command]
pub async fn tts_queue_start(app: tauri::AppHandle) -> Result<(), String> {
    ensure_tts_engine(&app).await?;

    let engine = Arc::clone(&TTS_ENGINE);

    let manager_ref = crate::tts::tts_queue::get_or_create_manager();
    let mut manager_guard = manager_ref.lock().unwrap();

    if manager_guard.is_none() {
        *manager_guard = Some(crate::tts::TtsPlaybackManager::new());
    }

    if let Some(manager) = manager_guard.as_mut() {
        manager.start(engine, app);
    }

    Ok(())
}

#[tauri::command]
pub async fn tts_queue_push(segment: crate::tts::TtsSegment) -> Result<(), String> {
    let manager_ref = crate::tts::tts_queue::get_or_create_manager();
    let manager_guard = manager_ref.lock().unwrap();

    match manager_guard.as_ref() {
        Some(manager) => {
            manager.push(segment);
            Ok(())
        }
        None => Err("TTS queue manager not initialized. Call tts_queue_start first.".to_string()),
    }
}

#[tauri::command]
pub async fn tts_queue_stop() -> Result<(), String> {
    let manager_ref = crate::tts::tts_queue::get_or_create_manager();
    let mut manager_guard = manager_ref.lock().unwrap();

    if let Some(manager) = manager_guard.as_mut() {
        manager.stop();
    }

    Ok(())
}

#[tauri::command]
pub async fn tts_preview(
    speaker_id: String,
    text: Option<String>,
    instruct: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    ensure_tts_engine(&app).await?;

    let preview_text = text.unwrap_or_else(|| "你好，我是你的助手".to_string());
    log::info!(
        "[TTS Preview] speaker_id={}, instruct={:?}, text={}",
        speaker_id,
        instruct,
        preview_text
    );

    let voice = {
        let guard = TTS_ENGINE
            .lock()
            .map_err(|e| format!("TTS engine lock failed: {}", e))?;
        match guard.as_ref() {
            Some(engine) => engine.get_speaker(&speaker_id).clone(),
            None => return Err("TTS engine not available".to_string()),
        }
    };

    let (stream_tx, stream_rx) = std::sync::mpsc::channel::<Vec<f32>>();
    let app_handle = app.clone();
    std::thread::spawn(move || {
        while let Ok(samples) = stream_rx.recv() {
            let bytes: Vec<u8> = samples.iter().flat_map(|f: &f32| f.to_le_bytes()).collect();
            let chunk_b64 =
                base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
            let _ = app_handle.emit(
                "tts://preview_chunk",
                TtsChunkEvent {
                    chunk: chunk_b64,
                    is_final: false,
                },
            );
        }
    });

    let instruct_ref = instruct.as_deref();
    let result = {
        let mut guard = TTS_ENGINE
            .lock()
            .map_err(|e| format!("TTS engine lock failed: {}", e))?;
        match guard.as_mut() {
            Some(engine) => {
                let config = crate::tts::SamplerConfig::default();
                engine.set_sampler_config(config);
                engine.generate_with_voice_streaming(
                    &preview_text,
                    &voice,
                    instruct_ref,
                    Some(stream_tx),
                )
            }
            None => return Err("TTS engine not available".to_string()),
        }
    };

    match result {
        Ok(_) => {
            let _ = app.emit(
                "tts://preview_done",
                serde_json::json!({ "speaker_id": speaker_id }),
            );
            Ok(())
        }
        Err(e) => {
            log::error!("[TTS Preview] Generate failed: {}", e);
            Err(format!("TTS preview failed: {}", e))
        }
    }
}
