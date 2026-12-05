use std::collections::VecDeque;
use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::io::{MediaSource, MediaSourceStream};
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

use super::channel::{convert_channels, MixerChannel};
use super::commands::{init_audio_mixer, AUDIO_MIXER};
use super::decoder::linear_resample_interleaved;

const EVENT: &str = "radio://state";

pub(super) struct LiveBuffer {
    samples: Mutex<VecDeque<f32>>,
    cancelled: AtomicBool,
    capacity: usize,
    start_threshold: usize,
    primed: AtomicBool,
}

impl LiveBuffer {
    fn new(rate: u32, channels: u16) -> Self {
        let second = rate as usize * channels as usize;
        Self {
            samples: Mutex::new(VecDeque::with_capacity(second * 3)),
            cancelled: AtomicBool::new(false),
            capacity: second * 3,
            start_threshold: second / (2 * channels as usize) * channels as usize,
            primed: AtomicBool::new(false),
        }
    }

    pub(super) fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub(super) fn read(&self, output: &mut [f32]) {
        output.fill(0.0);
        if self.cancelled() {
            return;
        }
        if let Ok(mut samples) = self.samples.try_lock() {
            if !self.primed.load(Ordering::Relaxed) && samples.len() < self.start_threshold {
                return;
            }
            let count = output.len().min(samples.len());
            self.primed.store(count == output.len(), Ordering::Relaxed);
            for (slot, sample) in output.iter_mut().zip(samples.drain(..count)) {
                *slot = sample;
            }
        }
    }

    fn push(&self, output: &[f32]) -> bool {
        while !self.cancelled() {
            {
                let mut samples = self.samples.lock().unwrap();
                if samples.len() + output.len() <= self.capacity {
                    samples.extend(output);
                    return samples.len() >= self.start_threshold;
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::LiveBuffer;

    #[test]
    fn live_buffer_primes_refills_and_cancels() {
        let buffer = LiveBuffer::new(8, 2);
        let mut output = [1.0; 8];
        assert!(!buffer.push(&[0.25; 4]));
        buffer.read(&mut output);
        assert_eq!(output, [0.0; 8]);
        assert!(buffer.push(&[0.75; 4]));
        buffer.read(&mut output);
        assert_eq!(output[..4], [0.25; 4]);
        assert_eq!(output[4..], [0.75; 4]);
        buffer.read(&mut output);
        assert_eq!(output, [0.0; 8]);
        assert!(buffer.push(&[1.0; 8]));
        buffer.cancel();
        buffer.read(&mut output);
        assert_eq!(output, [0.0; 8]);
        assert!(!buffer.push(&[1.0; 8]));
    }
}

type Chunk = Box<[u8]>;

struct StreamInput {
    receiver: Mutex<mpsc::Receiver<Chunk>>,
    chunk: Cursor<Chunk>,
}

impl Read for StreamInput {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            let count = self.chunk.read(out)?;
            if count != 0 {
                return Ok(count);
            }
            match self.receiver.get_mut().unwrap().blocking_recv() {
                Some(chunk) => self.chunk = Cursor::new(chunk),
                None => return Ok(0),
            }
        }
    }
}

impl Seek for StreamInput {
    fn seek(&mut self, _: SeekFrom) -> io::Result<u64> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

impl MediaSource for StreamInput {
    fn is_seekable(&self) -> bool {
        false
    }

    fn byte_len(&self) -> Option<u64> {
        None
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Station {
    id: String,
    name: String,
    url: String,
    genre: String,
    country: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RadioState {
    station: Option<Station>,
    status: &'static str,
    volume: f32,
}

struct Session {
    state: RadioState,
    current: Option<(Arc<LiveBuffer>, Arc<MixerChannel>)>,
}

static SESSION: Mutex<Session> = Mutex::new(Session {
    state: RadioState {
        station: None,
        status: "idle",
        volume: 1.0,
    },
    current: None,
});

fn set_status(session: &mut Session, app: &AppHandle, status: &'static str) {
    session.state.status = status;
    let _ = app.emit(EVENT, &session.state);
}

#[tauri::command]
pub fn radio_state() -> RadioState {
    SESSION.lock().unwrap().state.clone()
}

#[tauri::command]
pub fn radio_pause(app: AppHandle) {
    let mixer = AUDIO_MIXER.lock().unwrap();
    let mut session = SESSION.lock().unwrap();
    if let Some((_, channel)) = session.current.take() {
        if let Some(mixer) = mixer.as_ref() {
            mixer.stop_channel(channel.id, 0.0);
        }
    }
    if session.state.station.is_some() {
        set_status(&mut session, &app, "paused");
    }
}

#[tauri::command]
pub fn radio_volume(app: AppHandle, volume: f32) {
    let mut session = SESSION.lock().unwrap();
    session.state.volume = volume.clamp(0.0, 1.0);
    if let Some((_, channel)) = &session.current {
        channel.set_volume(session.state.volume);
    }
    let _ = app.emit(EVENT, &session.state);
}

#[tauri::command]
pub async fn radio_play(app: AppHandle, station: Station) -> Result<(), String> {
    let url = reqwest::Url::parse(&station.url).map_err(|_| "Invalid station URL")?;
    if url.scheme() != "https" || url.host_str().is_none() || station.name.trim().is_empty() {
        return Err("Invalid HTTPS station".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        init_audio_mixer()?;
        let guard = AUDIO_MIXER.lock().map_err(|e| e.to_string())?;
        let mixer = guard.as_ref().ok_or("Audio mixer unavailable")?;
        let rate = mixer.output_sample_rate();
        let channels = mixer.output_channels();
        let buffer = Arc::new(LiveBuffer::new(rate, channels));
        let mut session = SESSION.lock().unwrap();
        let channel = mixer.play_radio(station.name.clone(), buffer.clone());
        channel.set_volume(session.state.volume);
        session.current = Some((buffer.clone(), channel));
        session.state.station = Some(station);
        set_status(&mut session, &app, "connecting");
        tauri::async_runtime::spawn(play(app, url, buffer, rate, channels));
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn play(
    app: AppHandle,
    url: reqwest::Url,
    buffer: Arc<LiveBuffer>,
    rate: u32,
    channels: u16,
) {
    let mut failures = 0;
    loop {
        let started = std::time::Instant::now();
        let result = listen_once(&app, url.clone(), &buffer, rate, channels).await;
        if buffer.cancelled() {
            break;
        }
        if started.elapsed() >= Duration::from_secs(60) {
            failures = 0;
        }
        if failures == 4 {
            break;
        }
        if let Err(error) = result {
            log::warn!("Radio reconnect: {error:#}");
        }
        {
            let mut session = SESSION.lock().unwrap();
            if !session
                .current
                .as_ref()
                .is_some_and(|(active, _)| Arc::ptr_eq(active, &buffer))
            {
                return;
            }
            set_status(&mut session, &app, "reconnecting");
        }
        let delay = Duration::from_secs(1 << failures);
        failures += 1;
        tokio::select! {
            _ = tokio::time::sleep(delay) => {},
            _ = cancelled(&buffer) => break,
        }
    }
    finish(&app, &buffer);
}

async fn cancelled(buffer: &LiveBuffer) {
    while !buffer.cancelled() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn listen_once(
    app: &AppHandle,
    url: reqwest::Url,
    buffer: &Arc<LiveBuffer>,
    rate: u32,
    channels: u16,
) -> Result<()> {
    let (sender, receiver) = mpsc::channel(16);
    let decode_buffer = buffer.clone();
    let decode_app = app.clone();
    let mut decode = tokio::task::spawn_blocking(move || {
        decode(decode_app, receiver, &decode_buffer, rate, channels)
    });
    let result = tokio::select! {
        result = receive(url, sender) => result,
        result = &mut decode => return result?,
        _ = cancelled(buffer) => Ok(()),
    };
    let _ = decode.await;
    result
}

fn finish(app: &AppHandle, buffer: &Arc<LiveBuffer>) {
    let mixer = AUDIO_MIXER.lock().unwrap();
    let mut session = SESSION.lock().unwrap();
    if session
        .current
        .as_ref()
        .is_some_and(|(active, _)| Arc::ptr_eq(active, &buffer))
    {
        let replaced = buffer.cancelled();
        if let Some((_, channel)) = session.current.take() {
            if let Some(mixer) = mixer.as_ref() {
                mixer.stop_channel(channel.id, 0.0);
            }
        }
        if replaced {
            session.state.station = None;
        }
        set_status(&mut session, &app, if replaced { "idle" } else { "error" });
    }
}

async fn receive(url: reqwest::Url, sender: mpsc::Sender<Chunk>) -> Result<()> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(10))
        .build()?;
    let mut response = client
        .get(url)
        .header("Icy-MetaData", "0")
        .send()
        .await?
        .error_for_status()?;
    while let Some(chunk) = response.chunk().await? {
        for block in chunk.chunks(32 * 1024) {
            sender.send(block.into()).await.context("Decoder closed")?;
        }
    }
    bail!("Station ended the stream");
}

fn decode(
    app: AppHandle,
    receiver: mpsc::Receiver<Chunk>,
    buffer: &Arc<LiveBuffer>,
    rate: u32,
    channels: u16,
) -> Result<()> {
    let source = StreamInput {
        receiver: Mutex::new(receiver),
        chunk: Cursor::new(Box::default()),
    };
    let stream = MediaSourceStream::new(Box::new(source), Default::default());
    let mut format = symphonia::default::get_probe()
        .format(
            &Default::default(),
            stream,
            &Default::default(),
            &Default::default(),
        )?
        .format;
    let track = format
        .default_track()
        .context("Station has no audio track")?;
    let track_id = track.id;
    let mut decoder =
        symphonia::default::get_codecs().make(&track.codec_params, &Default::default())?;
    let mut announced = false;
    while !buffer.cancelled() {
        let packet = format.next_packet()?;
        if packet.track_id() != track_id {
            continue;
        }
        let frame = match decoder.decode(&packet) {
            Ok(frame) => frame,
            Err(symphonia::core::errors::Error::DecodeError(_)) => continue,
            Err(error) => return Err(error.into()),
        };
        let spec = *frame.spec();
        let mut samples = SampleBuffer::<f32>::new(frame.capacity() as u64, spec);
        samples.copy_interleaved_ref(frame);
        let pcm = convert_channels(samples.samples(), spec.channels.count(), channels as usize);
        let pcm = if spec.rate == rate {
            pcm
        } else {
            linear_resample_interleaved(&pcm, spec.rate, rate, channels)
        };
        for block in pcm.chunks(buffer.start_threshold) {
            if buffer.push(block) && !announced {
                let mut session = SESSION.lock().unwrap();
                if !buffer.cancelled()
                    && session
                        .current
                        .as_ref()
                        .is_some_and(|(active, _)| Arc::ptr_eq(active, buffer))
                {
                    set_status(&mut session, &app, "live");
                }
                announced = true;
            }
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct DirectoryEntry {
    stationuuid: String,
    name: String,
    url_resolved: String,
    tags: String,
    country: String,
    codec: String,
    hls: u8,
}

#[tauri::command]
pub async fn radio_directory(
    name: String,
    country: String,
    genre: String,
) -> Result<Vec<Station>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .build()
        .map_err(|e| e.to_string())?;
    let query = [
        ("name", name.trim()),
        ("country", country.trim()),
        ("tag", genre.trim()),
        ("hidebroken", "true"),
        ("order", "votes"),
        ("reverse", "true"),
        ("limit", "100"),
    ];
    for host in ["de1.api.radio-browser.info", "nl1.api.radio-browser.info"] {
        let Ok(response) = client
            .get(format!("https://{host}/json/stations/search"))
            .query(&query)
            .send()
            .await
        else {
            continue;
        };
        let Ok(response) = response.error_for_status() else {
            continue;
        };
        let Ok(entries) = response.json::<Vec<DirectoryEntry>>().await else {
            continue;
        };
        return Ok(entries
            .into_iter()
            .filter(|entry| {
                entry.hls == 0
                    && entry.url_resolved.starts_with("https://")
                    && matches!(
                        entry.codec.to_ascii_uppercase().as_str(),
                        "MP3" | "OGG" | "FLAC" | "AAC"
                    )
                    && !entry.name.trim().is_empty()
            })
            .map(|entry| Station {
                id: entry.stationuuid,
                name: entry.name.trim().to_owned(),
                url: entry.url_resolved,
                genre: entry
                    .tags
                    .split(',')
                    .take(2)
                    .collect::<Vec<_>>()
                    .join(" · "),
                country: entry.country,
            })
            .collect());
    }
    Err("Radio directory unavailable".into())
}
