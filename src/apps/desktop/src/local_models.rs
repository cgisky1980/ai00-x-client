use crate::download_manager::DownloadStatus;
use crate::model_init::DOWNLOAD_MANAGER;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;
use tokio::sync::Mutex;

const BUNDLED: &str = include_str!("../../../../local-models-manifest.json");
const SOURCES: &[&str] = &[
    "https://modelscope.cn/models/cgisky/Ai00-X/resolve/master/local-models-manifest.json",
    "https://huggingface.co/cgisky/ai00-x/resolve/main/local-models-manifest.json",
    "https://raw.githubusercontent.com/cgisky1980/ai00-x-client/master/local-models-manifest.json",
];

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Backend {
    Rwkv,
    Gguf,
}

#[derive(Clone, Deserialize, Serialize)]
struct ModelFile {
    name: String,
    size: u64,
    sha256: String,
    urls: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize)]
struct ModelRelease {
    id: String,
    name: String,
    backend: Backend,
    version: u32,
    min_llama_build: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context_window: Option<u32>,
    files: Vec<ModelFile>,
}

#[derive(Serialize)]
pub struct CatalogEntry {
    key: String,
    display: String,
    version: u32,
    installed_version: Option<u32>,
    size_bytes: u64,
    available: bool,
    install: Option<InstallStatus>,
}

#[derive(Clone, Default, Serialize)]
pub struct InstallStatus {
    running: bool,
    progress: u8,
    error: Option<String>,
}

static INSTALLS: LazyLock<Mutex<HashMap<String, InstallStatus>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static CATALOG: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

fn root() -> PathBuf {
    crate::runtime::get_models_dir().join("curated")
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

fn parse_catalog(bytes: &[u8]) -> Result<Vec<ModelRelease>, String> {
    let releases: Vec<ModelRelease> = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    let mut ids = HashSet::new();
    for release in &releases {
        let mut names = HashSet::new();
        let valid_files = release.files.iter().all(|file| {
            !file.name.is_empty()
                && file.name.as_bytes()[0].is_ascii_alphanumeric()
                && file
                    .name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
                && names.insert(file.name.to_ascii_lowercase())
                && file.size > 0
                && file.sha256.len() == 64
                && file.sha256.bytes().all(|c| c.is_ascii_hexdigit())
                && !file.urls.is_empty()
                && file.urls.iter().all(|url| url.starts_with("https://"))
        });
        let layout = match (release.backend, release.files.as_slice()) {
            (Backend::Rwkv, [model, vocab]) => {
                model.name.ends_with(".st") && vocab.name == "vocab.json"
            }
            (Backend::Gguf, files) => {
                !files.is_empty() && files.iter().all(|file| file.name.ends_with(".gguf"))
            }
            _ => false,
        };
        if !valid_id(&release.id)
            || !ids.insert(&release.id)
            || release.version == 0
            || release.name.trim().is_empty()
            || !valid_files
            || !layout
            || release
                .files
                .iter()
                .try_fold(0u64, |sum, file| sum.checked_add(file.size))
                .is_none()
        {
            return Err(format!("Invalid local model release: {}", release.id));
        }
    }
    Ok(releases)
}

fn cached_catalog() -> Vec<ModelRelease> {
    std::fs::read(root().join("catalog.json"))
        .ok()
        .and_then(|data| parse_catalog(&data).ok())
        .unwrap_or_else(|| parse_catalog(BUNDLED.as_bytes()).expect("valid bundled model manifest"))
}

async fn refresh_catalog() -> Vec<ModelRelease> {
    let _guard = CATALOG.lock().await;
    let mut releases = cached_catalog();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build();
    if let Ok(client) = client {
        for source in SOURCES {
            let Ok(response) = client
                .get(*source)
                .send()
                .await
                .and_then(|r| r.error_for_status())
            else {
                continue;
            };
            let Ok(bytes) = response.bytes().await else {
                continue;
            };
            let Ok(remote) = parse_catalog(&bytes) else {
                continue;
            };
            for release in remote {
                if let Some(current) = releases.iter_mut().find(|current| current.id == release.id)
                {
                    if release.version > current.version && release.backend == current.backend {
                        *current = release;
                    }
                } else {
                    releases.push(release);
                }
            }
        }
    }
    if let Ok(bytes) = serde_json::to_vec(&releases) {
        let dir = root();
        if tokio::fs::create_dir_all(&dir).await.is_ok()
            && tokio::fs::write(dir.join("catalog.tmp"), bytes)
                .await
                .is_ok()
        {
            let _ = tokio::fs::rename(dir.join("catalog.tmp"), dir.join("catalog.json")).await;
        }
    }
    releases
}

fn compatible(release: &ModelRelease) -> bool {
    let build = ai00_x_inference::runtime::LLAMA_CPP_VERSION
        .strip_prefix('b')
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    build >= release.min_llama_build
}

fn installed(id: &str) -> Option<(ModelRelease, PathBuf)> {
    std::fs::read_dir(root().join(id))
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let version = entry.file_name().to_str()?.parse::<u32>().ok()?;
            let path = entry.path();
            let release = parse_catalog(&std::fs::read(path.join("release.json")).ok()?)
                .ok()?
                .pop()?;
            (release.id == id
                && release.version == version
                && compatible(&release)
                && release.files.iter().all(|file| {
                    std::fs::metadata(path.join(&file.name))
                        .is_ok_and(|meta| meta.is_file() && meta.len() == file.size)
                }))
            .then_some((release, path))
        })
        .max_by_key(|(release, _)| release.version)
}

#[tauri::command]
pub async fn local_model_catalog(refresh: bool) -> Vec<CatalogEntry> {
    let releases = if refresh {
        refresh_catalog().await
    } else {
        cached_catalog()
    };
    let tasks = INSTALLS.lock().await;
    releases
        .into_iter()
        .map(|release| CatalogEntry {
            installed_version: installed(&release.id).map(|(entry, _)| entry.version),
            install: tasks.get(&release.id).cloned(),
            key: release.id.clone(),
            display: release.name.clone(),
            version: release.version,
            size_bytes: release.files.iter().map(|file| file.size).sum(),
            available: compatible(&release),
        })
        .collect()
}

pub fn installed_models() -> Vec<(String, String, Option<u32>)> {
    let bundled = parse_catalog(BUNDLED.as_bytes()).expect("valid bundled model manifest");
    cached_catalog()
        .into_iter()
        .filter_map(|release| {
            let (installed_release, path) = installed(&release.id)?;
            let context_window = match installed_release.backend {
                Backend::Rwkv => installed_release.context_window.or_else(|| {
                    // 旧安装记录按相同权重补齐，避免把新权重的容量套到旧文件。
                    std::iter::once(&release)
                        .chain(&bundled)
                        .find(|entry| {
                            entry.id == installed_release.id
                                && entry.version == installed_release.version
                                && entry.files[0].sha256 == installed_release.files[0].sha256
                                && entry.context_window.is_some()
                        })
                        .and_then(|entry| entry.context_window)
                }),
                Backend::Gguf => crate::llama_server_manager::gguf_context_window(
                    &path.join(&installed_release.files[0].name),
                ),
            };
            Some((
                format!("local-model:{}", release.id),
                release.name,
                context_window,
            ))
        })
        .collect()
}

#[tauri::command]
pub async fn install_local_model(id: String, version: u32) -> Result<(), String> {
    let release = cached_catalog()
        .into_iter()
        .find(|release| release.id == id && release.version == version && compatible(release))
        .ok_or_else(|| "Model release is unavailable. Refresh the model catalog.".to_string())?;
    let mut tasks = INSTALLS.lock().await;
    if tasks.get(&id).is_some_and(|task| task.running) {
        return Ok(());
    }
    tasks.insert(
        id.clone(),
        InstallStatus {
            running: true,
            ..Default::default()
        },
    );
    tauri::async_runtime::spawn(async move {
        let error = install(&release).await.err();
        INSTALLS.lock().await.insert(
            id,
            InstallStatus {
                running: false,
                progress: if error.is_none() { 100 } else { 0 },
                error,
            },
        );
    });
    Ok(())
}

fn verify(path: &Path, file: &ModelFile) -> std::io::Result<bool> {
    let input = std::fs::File::open(path)?;
    if input.metadata()?.len() != file.size {
        return Ok(false);
    }
    let mut reader = std::io::BufReader::with_capacity(1024 * 1024, input);
    let mut buffer = vec![0; 1024 * 1024];
    let mut hash = Sha256::new();
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&file.sha256))
}

async fn verify_file(path: PathBuf, file: ModelFile) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || verify(&path, &file).unwrap_or(false))
        .await
        .map_err(|e| e.to_string())
}

async fn install(release: &ModelRelease) -> Result<(), String> {
    if installed(&release.id).is_some_and(|(current, _)| current.version >= release.version) {
        return Ok(());
    }
    let parent = root().join(&release.id);
    let staging = parent.join(format!(".{}.partial", release.version));
    tokio::fs::create_dir_all(&staging)
        .await
        .map_err(|e| e.to_string())?;
    let total: u64 = release.files.iter().map(|file| file.size).sum();
    let mut completed = 0;
    for file in &release.files {
        let target = staging.join(&file.name);
        if !verify_file(target.clone(), file.clone()).await? {
            if target.exists() {
                tokio::fs::remove_file(&target)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            let legacy_dir = match release.backend {
                Backend::Rwkv => "rwkv",
                Backend::Gguf => "llm",
            };
            let legacy = crate::runtime::get_models_dir()
                .join(legacy_dir)
                .join(&file.name);
            if verify_file(legacy.clone(), file.clone()).await? {
                tokio::fs::copy(&legacy, &target)
                    .await
                    .map_err(|e| e.to_string())?;
            } else {
                let task = format!("curated:{}:{}:{}", release.id, release.version, file.name);
                DOWNLOAD_MANAGER
                    .start_with_fallback(task.clone(), file.urls.clone(), target.clone())
                    .await?;
                loop {
                    let state = DOWNLOAD_MANAGER
                        .progress(&task)
                        .await
                        .ok_or("Download disappeared")?;
                    if state.status == DownloadStatus::Failed {
                        return Err(state
                            .error
                            .unwrap_or_else(|| format!("Download failed: {}", file.name)));
                    }
                    if state.status == DownloadStatus::Completed {
                        break;
                    }
                    if let Some(status) = INSTALLS.lock().await.get_mut(&release.id) {
                        status.progress = (((completed + state.progress.min(file.size)) as u128
                            * 100
                            / total as u128) as u8)
                            .min(99);
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
            }
            if !verify_file(target, file.clone()).await? {
                return Err(format!("Checksum mismatch: {}", file.name));
            }
        }
        completed += file.size;
    }
    let metadata = serde_json::to_vec(&[release]).map_err(|e| e.to_string())?;
    tokio::fs::write(staging.join("release.json"), metadata)
        .await
        .map_err(|e| e.to_string())?;
    let destination = parent.join(release.version.to_string());
    if destination.exists() {
        tokio::fs::remove_dir_all(&destination)
            .await
            .map_err(|e| e.to_string())?;
    }
    tokio::fs::rename(staging, destination)
        .await
        .map_err(|e| e.to_string())
}

pub async fn activate(reference: &str) -> Result<String, String> {
    if let Some(id) = reference.strip_prefix("local-model:") {
        if !valid_id(id) {
            return Err("Invalid local model ID".into());
        }
        let (release, path) =
            installed(id).ok_or_else(|| format!("Local model {id} is not installed"))?;
        let model = path
            .join(&release.files[0].name)
            .to_string_lossy()
            .into_owned();
        return match release.backend {
            Backend::Rwkv => {
                let vocab = path.join("vocab.json").to_string_lossy().into_owned();
                crate::rwkv_llm::init_engine_internal(None, Some(model), Some(vocab)).await?;
                Ok("rwkv-local".into())
            }
            Backend::Gguf => activate_gguf(&model).await,
        };
    }
    if let Some(path) = reference.strip_prefix("gguf-local:") {
        return activate_gguf(path).await;
    }
    Ok(reference.into())
}

async fn activate_gguf(path: &str) -> Result<String, String> {
    let url = crate::llama_server_manager::ensure_llama_server(path).await?;
    ai00_x_core::infrastructure::ai::client_factory::set_gguf_local_base_url(Some(url));
    Ok(format!("gguf-local:{path}"))
}

pub fn uses_cpu_experts(path: &Path) -> bool {
    let Some(model) = path.parent().and_then(Path::parent) else {
        return false;
    };
    model.parent() == Some(root().as_path())
        && matches!(
            model.file_name().and_then(|name| name.to_str()),
            Some("qwen4-35b" | "inkling-2-mini")
        )
}

pub fn installed_gguf_bytes(path: &Path) -> Option<u64> {
    let model = path.parent()?.parent()?;
    if model.parent()? != root() {
        return None;
    }
    let metadata = std::fs::read(path.parent()?.join("release.json")).ok()?;
    let release = parse_catalog(&metadata).ok()?.pop()?;
    Some(release.files.iter().map(|file| file.size).sum())
}
