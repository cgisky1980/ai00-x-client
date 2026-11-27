//! Native storage host for the `aa-avatar` package format.
//!
//! JavaScript supplies immutable package metadata, safe virtual blob paths and
//! digests. It never supplies a filesystem path. All writes stay below the
//! PathManager user-data root and all graph activation is recoverable from the
//! atomically replaced `state.json`.

use ai00_x_core::infrastructure::app_paths::path_manager::get_path_manager_arc;
use ai00_x_core::util::errors::Ai00XError as ApiError;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::{SecondsFormat, Utc};
use futures::StreamExt;
use salvo::http::header::{HeaderValue, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ORIGIN};
use salvo::http::StatusCode;
use salvo::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

const COMMAND_VERSION: u32 = 1;
const STATE_SCHEMA_VERSION: u32 = 1;
const MAX_BLOB_BYTES: u64 = 64 * 1024 * 1024;
const MAX_BLOB_POOL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
const MAX_GRAPH_BYTES: u64 = 16 * 1024 * 1024;
const MAX_STATE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_MANIFESTS: usize = 256;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const REDIRECT_LIMIT: usize = 5;
const BLOB_URL_TEMPLATE: &str = "http://127.0.0.1:2100/aa-avatar/blobs/{blobPath}";
const ALLOWED_URL_HOSTS: &[&str] = &[
    "ai00-x.com",
    "app.ai00-x.com",
    "github.com",
    "raw.githubusercontent.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "huggingface.co",
    "hf-mirror.com",
    "modelscope.cn",
    "cdn.jsdelivr.net",
];

static STORE: OnceLock<AvatarStore> = OnceLock::new();
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn store() -> &'static AvatarStore {
    STORE.get_or_init(|| {
        AvatarStore::new(get_path_manager_arc().user_data_dir().join("avatar-packs"))
    })
}

fn validation(message: impl Into<String>) -> ApiError {
    ApiError::validation(message)
}

fn conflict(message: impl Into<String>) -> ApiError {
    ApiError::service(message)
}

fn not_found(message: impl Into<String>) -> ApiError {
    ApiError::NotFound(message.into())
}

fn io_error(error: std::io::Error) -> ApiError {
    ApiError::Io(error)
}

fn now_timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_digest(value: &str) -> Result<String, ApiError> {
    let hex = value
        .strip_prefix("sha256:")
        .ok_or_else(|| validation("digest must use sha256:<64 lowercase hex>"))?;
    if hex.len() != 64
        || !hex
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(validation("digest must use sha256:<64 lowercase hex>"));
    }
    Ok(hex.to_string())
}

fn valid_id(value: &str, field: &str) -> Result<(), ApiError> {
    if value.is_empty()
        || value.len() > 192
        || !value.as_bytes()[0].is_ascii_alphanumeric()
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b':'))
    {
        return Err(validation(format!(
            "{field} is not a safe opaque identifier"
        )));
    }
    Ok(())
}

/// Map an opaque ID to a fixed, Windows-safe path component. In particular,
/// installer IDs contain ':', which is not a valid Windows filename character.
fn storage_key(id: &str) -> String {
    sha256_bytes(id.as_bytes())
}

fn valid_package_id(value: &str) -> Result<(), ApiError> {
    if !value.starts_with("aa:")
        || value.len() > 300
        || !value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'/' | b'-' | b'_' | b'.')
        })
    {
        return Err(validation(
            "packageId is not a safe aa-avatar package identifier",
        ));
    }
    Ok(())
}

/// Validate the contract's virtual content-addressed paths and bind the path
/// digest to the declared digest. No caller-provided path ever reaches `join`.
fn validate_blob_path(path: &str, digest: &str) -> Result<(String, &'static str), ApiError> {
    let expected_hex = parse_digest(digest)?;
    // Virtual paths always use exactly two forward-slash components. Checking
    // the string (rather than platform `Path` components) also rejects Windows
    // separators, duplicate separators and trailing separators consistently.
    let mut parts = path.split('/');
    let kind = parts
        .next()
        .ok_or_else(|| validation("missing blob kind"))?;
    let file = parts
        .next()
        .ok_or_else(|| validation("missing blob file"))?;
    if parts.next().is_some() || kind.is_empty() || file.is_empty() || path.contains('\\') {
        return Err(validation("blobPath must be a safe virtual blob path"));
    }
    let media_type = match kind {
        "textures" => {
            if file.strip_suffix(".webp").is_some() {
                "image/webp"
            } else if file.strip_suffix(".png").is_some() {
                "image/png"
            } else {
                return Err(validation("texture blob must end in .webp or .png"));
            }
        }
        "shared-clips" => {
            if file.ends_with(".clip.json") {
                "application/json"
            } else {
                return Err(validation("shared clip blob must end in .clip.json"));
            }
        }
        _ => return Err(validation("blob kind must be textures or shared-clips")),
    };
    let stem = file
        .strip_suffix(".webp")
        .or_else(|| file.strip_suffix(".png"))
        .or_else(|| file.strip_suffix(".clip.json"))
        .ok_or_else(|| validation("invalid content-addressed blob name"))?;
    if stem != expected_hex {
        return Err(validation("blobPath digest does not match digest"));
    }
    Ok((expected_hex, media_type))
}

fn digest_from_blob_path(path: &str) -> Result<String, ApiError> {
    let stem = path
        .strip_prefix("textures/")
        .and_then(|name| name.strip_suffix(".webp"))
        .and_then(|name| name.strip_suffix(".png"))
        .or_else(|| {
            path.strip_prefix("shared-clips/")
                .and_then(|name| name.strip_suffix(".clip.json"))
        })
        .ok_or_else(|| validation("invalid blobPath"))?;
    parse_digest(&format!("sha256:{stem}"))
}

fn host_allowed(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_URL_HOSTS
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")))
}

fn validate_download_url(url: &reqwest::Url) -> Result<(), ApiError> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(validation("download URL scheme is not allowed"));
    }
    let host = url
        .host_str()
        .ok_or_else(|| validation("download URL has no host"))?;
    if !host_allowed(host) {
        return Err(validation(format!(
            "download URL host is not allowed: {host}"
        )));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(validation("download URL credentials are not allowed"));
    }
    if url.port_or_known_default().is_some_and(|port| {
        (url.scheme() == "https" && port != 443) || (url.scheme() == "http" && port != 80)
    }) {
        return Err(validation("download URL port is not allowed"));
    }
    Ok(())
}

fn checked_resolved_addrs(addrs: Vec<SocketAddr>) -> Result<Vec<SocketAddr>, ApiError> {
    use ai00_x_core::util::net_guard::is_blocked_ip;
    if addrs.is_empty() {
        return Err(validation("download host resolved to no addresses"));
    }
    for address in &addrs {
        if is_blocked_ip(address.ip()) {
            return Err(validation(format!(
                "download host resolved to restricted address {address}"
            )));
        }
    }
    Ok(addrs)
}

/// Resolve and validate at the actual connection boundary. This closes the
/// check/use DNS-rebinding window left by a standalone preflight lookup: every
/// address reqwest can connect to comes from this filtered resolver.
struct GuardedDnsResolver;

impl reqwest::dns::Resolve for GuardedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            if !host_allowed(&host) {
                return Err(ApiError::validation(format!(
                    "download URL host is not allowed: {host}"
                ))
                .into());
            }
            let addrs = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(io_error)?
                .collect::<Vec<_>>();
            let addrs = checked_resolved_addrs(addrs)?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn avatar_origin_allowed(value: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https" | "tauri")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host == "tauri.localhost" {
        return matches!(url.port_or_known_default(), Some(80 | 443));
    }
    if !matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        return false;
    }
    matches!(url.port_or_known_default(), Some(2100 | 1422 | 1423 | 1424))
        || (url.scheme() == "tauri" && url.port_or_known_default().is_none())
}

fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Deterministic JSON with recursively sorted object keys. This mirrors the
/// canonical JSON contract used by the resolver for immutable metadata.
fn canonical_json(value: &Value) -> Result<String, ApiError> {
    fn write(value: &Value, output: &mut String) -> Result<(), ApiError> {
        match value {
            Value::Null => output.push_str("null"),
            Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
            Value::Number(value) => output.push_str(&value.to_string()),
            Value::String(value) => output.push_str(
                &serde_json::to_string(value).map_err(|error| validation(error.to_string()))?,
            ),
            Value::Array(values) => {
                output.push('[');
                for (index, value) in values.iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }
                    write(value, output)?;
                }
                output.push(']');
            }
            Value::Object(values) => {
                let sorted: BTreeMap<&str, &Value> = values
                    .iter()
                    .map(|(key, value)| (key.as_str(), value))
                    .collect();
                output.push('{');
                for (index, (key, value)) in sorted.into_iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }
                    output.push_str(
                        &serde_json::to_string(key)
                            .map_err(|error| validation(error.to_string()))?,
                    );
                    output.push(':');
                    write(value, output)?;
                }
                output.push('}');
            }
        }
        Ok(())
    }
    let mut output = String::new();
    write(value, &mut output)?;
    Ok(output)
}

fn hash_open_file(file: &mut File) -> Result<(String, u64), ApiError> {
    if file.metadata().map_err(io_error)?.len() > MAX_BLOB_BYTES {
        return Err(validation("blob exceeds host size cap"));
    }
    file.seek(SeekFrom::Start(0)).map_err(io_error)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut total = 0u64;
    loop {
        let count = file.read(&mut buffer).map_err(io_error)?;
        if count == 0 {
            break;
        }
        total = total
            .checked_add(count as u64)
            .ok_or_else(|| validation("blob length overflow"))?;
        if total > MAX_BLOB_BYTES {
            return Err(validation("blob exceeds host size cap"));
        }
        hasher.update(&buffer[..count]);
    }
    file.seek(SeekFrom::Start(0)).map_err(io_error)?;
    Ok((format!("{:x}", hasher.finalize()), total))
}

fn hash_file(path: &Path) -> Result<(String, u64), ApiError> {
    let metadata = std::fs::symlink_metadata(path).map_err(io_error)?;
    if !metadata.is_file() {
        return Err(validation("blob is not a regular file"));
    }
    hash_open_file(&mut File::open(path).map_err(io_error)?)
}

fn verify_blob(root: &Path, blob_path: &str, digest: &str) -> Result<u64, ApiError> {
    let (expected_hex, _) = validate_blob_path(blob_path, digest)?;
    let (actual_hex, size) = hash_file(&root.join("blobs").join(blob_path))?;
    if actual_hex != expected_hex {
        return Err(validation(format!("digest mismatch for {blob_path}")));
    }
    Ok(size)
}

fn temp_path(directory: &Path, label: &str) -> PathBuf {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    directory.join(format!(
        ".{label}.{}.{nonce}.{counter}.tmp",
        std::process::id()
    ))
}

fn write_and_sync(path: &Path, bytes: &[u8]) -> Result<(), ApiError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(io_error)?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(io_error(error));
    }
    Ok(())
}

#[cfg(windows)]
fn wide_path(path: &Path) -> Result<Vec<u16>, ApiError> {
    use std::os::windows::ffi::OsStrExt;
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.iter().any(|unit| *unit == 0) {
        return Err(validation("storage path contains NUL"));
    }
    wide.push(0);
    Ok(wide)
}

/// Replace a file without ever removing the destination first. On Windows,
/// `std::fs::rename` cannot replace an existing file; ReplaceFileW is the
/// atomic OS operation and also preserves the old file when replacement fails.
fn atomic_replace(source: &Path, destination: &Path) -> Result<(), ApiError> {
    #[cfg(windows)]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
            REPLACEFILE_IGNORE_ACL_ERRORS, REPLACEFILE_IGNORE_MERGE_ERRORS,
            REPLACEFILE_WRITE_THROUGH,
        };
        let replacing = destination.exists();
        let source = wide_path(source)?;
        let destination = wide_path(destination)?;
        // SAFETY: both NUL-terminated wide strings remain alive for the call;
        // no backup or exclude/preserve lists are supplied.
        unsafe {
            if replacing {
                ReplaceFileW(
                    PCWSTR(destination.as_ptr()),
                    PCWSTR(source.as_ptr()),
                    PCWSTR::null(),
                    REPLACEFILE_WRITE_THROUGH
                        | REPLACEFILE_IGNORE_MERGE_ERRORS
                        | REPLACEFILE_IGNORE_ACL_ERRORS,
                    None,
                    None,
                )
                .map_err(|error| io_error(std::io::Error::other(error.to_string())))?;
            } else {
                MoveFileExW(
                    PCWSTR(source.as_ptr()),
                    PCWSTR(destination.as_ptr()),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
                .map_err(|error| io_error(std::io::Error::other(error.to_string())))?;
            }
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(source, destination).map_err(io_error)?;
        if let Ok(directory) = File::open(destination.parent().unwrap_or_else(|| Path::new("."))) {
            let _ = directory.sync_all();
        }
    }
    Ok(())
}

fn write_json_atomic(path: &Path, value: &Value) -> Result<(), ApiError> {
    let bytes = canonical_json(value)?.into_bytes();
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return Err(validation("state document exceeds host size cap"));
    }
    let parent = path
        .parent()
        .ok_or_else(|| validation("state path has no parent"))?;
    std::fs::create_dir_all(parent).map_err(io_error)?;
    let temporary = temp_path(parent, "state");
    write_and_sync(&temporary, &bytes)?;
    if let Err(error) = atomic_replace(&temporary, path) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    command_version: u32,
    state_schema_version: u32,
    max_blob_bytes: u64,
    max_blob_pool_bytes: u64,
    max_read_bytes: u64,
    max_graph_bytes: u64,
    allowed_url_hosts: &'static [&'static str],
    blob_url_template: &'static str,
    download_timeout_ms: u64,
    supports_http_range: bool,
}

#[tauri::command]
pub async fn host_capabilities() -> Result<HostCapabilities, ApiError> {
    Ok(HostCapabilities {
        command_version: COMMAND_VERSION,
        state_schema_version: STATE_SCHEMA_VERSION,
        max_blob_bytes: MAX_BLOB_BYTES,
        max_blob_pool_bytes: MAX_BLOB_POOL_BYTES,
        max_read_bytes: MAX_READ_BYTES,
        max_graph_bytes: MAX_GRAPH_BYTES,
        allowed_url_hosts: ALLOWED_URL_HOSTS,
        blob_url_template: BLOB_URL_TEMPLATE,
        download_timeout_ms: DOWNLOAD_TIMEOUT.as_millis() as u64,
        supports_http_range: false,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum BlobSource {
    Bytes { data_base64: String },
    Url { url: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageBlobRequest {
    pub blob_path: String,
    pub digest: String,
    pub expected_bytes: u64,
    pub source: BlobSource,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageBlobResult {
    pub blob_path: String,
    pub digest: String,
    pub bytes: u64,
    pub already_present: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadBlobRequest {
    pub blob_path: String,
    pub digest: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default = "default_read_length")]
    pub length: u64,
}

fn default_read_length() -> u64 {
    1024 * 1024
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBlobResult {
    pub blob_path: String,
    pub digest: String,
    pub media_type: &'static str,
    pub offset: u64,
    pub length: u64,
    pub total_bytes: u64,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PackRef {
    pub package_id: String,
    pub version: String,
    pub revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DependencyNode {
    pub r#ref: PackRef,
    pub manifest: Value,
    pub depth: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallPlan {
    pub plan_id: String,
    pub root: PackRef,
    pub nodes: Vec<DependencyNode>,
    pub assets: Vec<Value>,
    pub shared_blobs: Vec<String>,
    pub required: Vec<String>,
    pub deferred: Vec<String>,
    pub prune_candidates: Vec<String>,
    pub expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitInstallationRequest {
    pub installation_id: String,
    pub expected_generation: u64,
    pub plan: InstallPlan,
    pub graph_revision: String,
    pub manifests: Vec<Value>,
    pub selection: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GenerationRequest {
    pub expected_generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AbortInstallationRequest {
    pub installation_id: String,
    pub expected_generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemovePrunableRequest {
    pub installation_ids: Vec<String>,
    pub expected_generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SweepRequest {
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InstallationState {
    Staged,
    Active,
    RolledBack,
    Pruned,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationRecord {
    pub installation_id: String,
    pub plan_id: String,
    pub active_graph_revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_good_graph_revision: Option<String>,
    pub installed_at: String,
    pub updated_at: String,
    pub state: InstallationState,
    pub packs: Vec<PackRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GraphRef {
    pub installation_id: String,
    pub graph_revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum PendingTransaction {
    Installation {
        installation_id: String,
        graph_revision: String,
    },
    Activation {
        installation_id: String,
        graph_revision: String,
        previous_active: Option<GraphRef>,
        previous_last_good: Option<GraphRef>,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AvatarStorageState {
    pub schema_version: u32,
    pub generation: u64,
    pub active_graph: Option<GraphRef>,
    pub last_good_graph: Option<GraphRef>,
    pub pending: Option<PendingTransaction>,
    pub installations: Vec<InstallationRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallationStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_graph: Option<GraphRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_good_graph: Option<GraphRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<PendingTransaction>,
    pub generation: u64,
    pub installations: Vec<InstallationRecord>,
}

impl From<AvatarStorageState> for InstallationStatus {
    fn from(state: AvatarStorageState) -> Self {
        Self {
            active_graph: state.active_graph,
            last_good_graph: state.last_good_graph,
            pending: state.pending,
            generation: state.generation,
            installations: state.installations,
        }
    }
}

fn validate_graph_ref(graph_ref: &GraphRef) -> Result<(), ApiError> {
    valid_id(&graph_ref.installation_id, "installationId")?;
    parse_digest(&graph_ref.graph_revision)?;
    Ok(())
}

fn validate_state(state: &AvatarStorageState) -> Result<(), ApiError> {
    let mut ids = BTreeSet::new();
    for record in &state.installations {
        valid_id(&record.installation_id, "installationId")?;
        valid_id(&record.plan_id, "planId")?;
        parse_digest(&record.active_graph_revision)?;
        if let Some(revision) = &record.last_good_graph_revision {
            parse_digest(revision)?;
        }
        for pack in &record.packs {
            valid_package_id(&pack.package_id)?;
            parse_digest(&pack.revision)?;
        }
        if !ids.insert(record.installation_id.as_str()) {
            return Err(validation("state contains duplicate installation IDs"));
        }
    }
    let validate_known_ref = |graph_ref: &GraphRef| -> Result<(), ApiError> {
        validate_graph_ref(graph_ref)?;
        let record = state
            .installations
            .iter()
            .find(|record| record.installation_id == graph_ref.installation_id)
            .ok_or_else(|| validation("state graph reference has no installation"))?;
        if record.active_graph_revision != graph_ref.graph_revision {
            return Err(validation(
                "state graph reference revision does not match installation",
            ));
        }
        Ok(())
    };
    if let Some(graph) = &state.active_graph {
        validate_known_ref(graph)?;
    }
    if let Some(graph) = &state.last_good_graph {
        validate_known_ref(graph)?;
    }
    if let Some(pending) = &state.pending {
        let (id, revision) = match pending {
            PendingTransaction::Installation {
                installation_id,
                graph_revision,
            }
            | PendingTransaction::Activation {
                installation_id,
                graph_revision,
                ..
            } => (installation_id, graph_revision),
        };
        validate_known_ref(&GraphRef {
            installation_id: id.clone(),
            graph_revision: revision.clone(),
        })?;
        if let PendingTransaction::Activation {
            previous_active,
            previous_last_good,
            ..
        } = pending
        {
            if let Some(graph) = previous_active {
                validate_known_ref(graph)?;
            }
            if let Some(graph) = previous_last_good {
                validate_known_ref(graph)?;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GraphManifest {
    pub r#ref: PackRef,
    pub manifest: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredGraph {
    pub schema_version: u32,
    pub plan_id: String,
    pub graph_revision: String,
    pub packs: Vec<PackRef>,
    pub required_blob_paths: Vec<String>,
    pub deferred_blob_paths: Vec<String>,
    pub manifests: Vec<GraphManifest>,
    pub selection: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub blobs_bytes: u64,
    pub manifests_bytes: u64,
    pub staging_bytes: u64,
    pub state_bytes: u64,
    pub total_bytes: u64,
    pub blob_count: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepResult {
    pub dry_run: bool,
    pub removed_blobs: u64,
    pub removed_blob_bytes: u64,
    pub abandoned_graphs: u64,
    pub orphan_manifests: u64,
    pub recovered_transactions: u64,
}

pub struct AvatarStore {
    root: PathBuf,
    /// Serializes state read/modify/write and graph transitions.
    state_lock: Mutex<()>,
    /// Serializes blob publication and sweep. Downloads may still run in
    /// parallel with state operations because they do not touch state.json.
    io_lock: Mutex<()>,
}

impl AvatarStore {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            state_lock: Mutex::new(()),
            io_lock: Mutex::new(()),
        }
    }

    fn state_path(&self) -> PathBuf {
        self.root.join("state.json")
    }

    fn graphs_staging(&self) -> PathBuf {
        self.root.join("staging/graphs")
    }

    fn manifests_dir(&self) -> PathBuf {
        self.root.join("manifests")
    }

    fn load_state(&self) -> Result<AvatarStorageState, ApiError> {
        let path = self.state_path();
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(AvatarStorageState {
                    schema_version: STATE_SCHEMA_VERSION,
                    ..AvatarStorageState::default()
                });
            }
            Err(error) => return Err(io_error(error)),
        };
        if !metadata.is_file() || metadata.len() > MAX_STATE_BYTES {
            return Err(validation(
                "state.json exceeds host size cap or is not a regular file",
            ));
        }
        let bytes = std::fs::read(path).map_err(io_error)?;
        let state: AvatarStorageState = serde_json::from_slice(&bytes).map_err(|error| {
            ApiError::parse(format!(
                "invalid avatar state.json (refusing to reset): {error}"
            ))
        })?;
        if state.schema_version != STATE_SCHEMA_VERSION {
            return Err(validation(format!(
                "unsupported avatar state schema {}",
                state.schema_version
            )));
        }
        validate_state(&state)?;
        Ok(state)
    }

    fn save_state(&self, state: &AvatarStorageState) -> Result<(), ApiError> {
        let value =
            serde_json::to_value(state).map_err(|error| ApiError::parse(error.to_string()))?;
        write_json_atomic(&self.state_path(), &value)
    }

    fn graph_path(&self, installation_id: &str, staged: bool) -> PathBuf {
        let key = storage_key(installation_id);
        if staged {
            self.graphs_staging().join(key).join("graph.json")
        } else {
            self.manifests_dir().join(key).join("graph.json")
        }
    }

    fn read_graph(&self, installation_id: &str, staged: bool) -> Result<StoredGraph, ApiError> {
        valid_id(installation_id, "installationId")?;
        let path = self.graph_path(installation_id, staged);
        let metadata = std::fs::metadata(&path).map_err(io_error)?;
        if metadata.len() > MAX_GRAPH_BYTES || !metadata.is_file() {
            return Err(validation(
                "graph document exceeds host cap or is not a file",
            ));
        }
        let graph: StoredGraph =
            serde_json::from_slice(&std::fs::read(&path).map_err(io_error)?)
                .map_err(|error| validation(format!("invalid graph document: {error}")))?;
        if graph.schema_version != STATE_SCHEMA_VERSION {
            return Err(validation("unsupported graph schema"));
        }
        valid_id(&graph.plan_id, "planId")?;
        parse_digest(&graph.graph_revision)?;
        if graph.manifests.len() > MAX_MANIFESTS || graph.packs.len() > MAX_MANIFESTS {
            return Err(validation("graph exceeds package cap"));
        }
        for pack in &graph.packs {
            valid_package_id(&pack.package_id)?;
            parse_digest(&pack.revision)?;
        }
        for path in graph
            .required_blob_paths
            .iter()
            .chain(&graph.deferred_blob_paths)
        {
            digest_from_blob_path(path)?;
        }
        if let Some(selection) = &graph.selection {
            let revision = selection
                .get("graphRevision")
                .and_then(Value::as_str)
                .ok_or_else(|| validation("selection.graphRevision is required"))?;
            if revision != graph.graph_revision {
                return Err(validation(
                    "selection graph revision does not match installation",
                ));
            }
        }
        Ok(graph)
    }

    fn verify_graph(&self, installation_id: &str, staged: bool) -> Result<StoredGraph, ApiError> {
        let graph = self.read_graph(installation_id, staged)?;
        for path in &graph.required_blob_paths {
            verify_blob(
                &self.root,
                path,
                &format!("sha256:{}", digest_from_blob_path(path)?),
            )?;
        }
        Ok(graph)
    }

    fn verify_graph_ref(&self, graph_ref: &GraphRef) -> Result<(), ApiError> {
        let graph = self.verify_graph(&graph_ref.installation_id, false)?;
        if graph.graph_revision != graph_ref.graph_revision {
            return Err(validation("active graph revision does not match manifest"));
        }
        Ok(())
    }

    fn record<'a>(
        &self,
        state: &'a AvatarStorageState,
        id: &str,
    ) -> Result<&'a InstallationRecord, ApiError> {
        state
            .installations
            .iter()
            .find(|record| record.installation_id == id)
            .ok_or_else(|| not_found(format!("unknown avatar installation {id}")))
    }

    fn remove_path(&self, path: &Path) -> Result<(), ApiError> {
        match std::fs::symlink_metadata(path) {
            Ok(metadata) if metadata.is_dir() => std::fs::remove_dir_all(path).map_err(io_error),
            Ok(_) => std::fs::remove_file(path).map_err(io_error),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(io_error(error)),
        }
    }

    /// Complete only a fully persisted activation whose manifest directory was
    /// already published. Otherwise abandon it to the previous active graph.
    fn recover_locked(&self) -> Result<SweepResult, ApiError> {
        let mut state = self.load_state()?;
        let mut result = SweepResult {
            dry_run: false,
            removed_blobs: 0,
            removed_blob_bytes: 0,
            abandoned_graphs: 0,
            orphan_manifests: 0,
            recovered_transactions: 0,
        };
        let mut changed = false;
        if let Some(PendingTransaction::Installation {
            installation_id,
            graph_revision,
        }) = state.pending.clone()
        {
            match self.verify_graph(&installation_id, true) {
                Ok(graph) if graph.graph_revision == graph_revision => {}
                _ => {
                    self.remove_path(&self.graphs_staging().join(storage_key(&installation_id)))?;
                    state
                        .installations
                        .retain(|record| record.installation_id != installation_id);
                    state.pending = None;
                    state.generation = state.generation.saturating_add(1);
                    result.abandoned_graphs += 1;
                    result.recovered_transactions += 1;
                    changed = true;
                }
            }
        }
        if let Some(PendingTransaction::Activation {
            installation_id,
            graph_revision,
            previous_active,
            previous_last_good,
        }) = state.pending.clone()
        {
            let staged_valid = self
                .verify_graph(&installation_id, true)
                .is_ok_and(|graph| graph.graph_revision == graph_revision);
            let manifest_valid = self
                .verify_graph(&installation_id, false)
                .is_ok_and(|graph| graph.graph_revision == graph_revision);
            if manifest_valid {
                self.remove_path(&self.graphs_staging().join(storage_key(&installation_id)))?;
                state.active_graph = Some(GraphRef {
                    installation_id: installation_id.clone(),
                    graph_revision,
                });
                state.last_good_graph = previous_active;
                if let Some(record) = state
                    .installations
                    .iter_mut()
                    .find(|record| record.installation_id == installation_id)
                {
                    record.state = InstallationState::Active;
                    record.last_good_graph_revision = state
                        .last_good_graph
                        .as_ref()
                        .map(|graph| graph.graph_revision.clone());
                    record.updated_at = now_timestamp();
                }
                if let Some(previous) = state.last_good_graph.as_ref() {
                    if let Some(record) = state
                        .installations
                        .iter_mut()
                        .find(|record| record.installation_id == previous.installation_id)
                    {
                        record.state = InstallationState::RolledBack;
                        record.updated_at = now_timestamp();
                    }
                }
            } else {
                self.remove_path(&self.manifests_dir().join(storage_key(&installation_id)))?;
                if staged_valid {
                    if let Some(record) = state
                        .installations
                        .iter_mut()
                        .find(|record| record.installation_id == installation_id)
                    {
                        record.state = InstallationState::Staged;
                        record.updated_at = now_timestamp();
                    }
                } else {
                    self.remove_path(&self.graphs_staging().join(storage_key(&installation_id)))?;
                    state
                        .installations
                        .retain(|record| record.installation_id != installation_id);
                    result.abandoned_graphs += 1;
                }
                state.active_graph = previous_active;
                state.last_good_graph = previous_last_good;
            }
            state.pending = None;
            state.generation = state.generation.saturating_add(1);
            result.recovered_transactions += 1;
            changed = true;
        }

        // Staging is never an activation source after restart unless state.json
        // contains the matching pending transaction.
        if self.graphs_staging().exists() {
            for entry in std::fs::read_dir(&self.graphs_staging()).map_err(io_error)? {
                let entry = entry.map_err(io_error)?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                let protected = match &state.pending {
                    Some(PendingTransaction::Installation {
                        installation_id, ..
                    })
                    | Some(PendingTransaction::Activation {
                        installation_id, ..
                    }) => storage_key(installation_id) == name,
                    _ => false,
                };
                if !protected {
                    self.remove_path(&entry.path())?;
                    result.abandoned_graphs += 1;
                    changed = true;
                }
            }
        }

        if let Some(active) = state.active_graph.clone() {
            if self.verify_graph_ref(&active).is_err() {
                state.active_graph = state
                    .last_good_graph
                    .clone()
                    .filter(|graph| self.verify_graph_ref(graph).is_ok());
                if let Some(record) = state
                    .installations
                    .iter_mut()
                    .find(|record| record.installation_id == active.installation_id)
                {
                    record.state = InstallationState::RolledBack;
                    record.updated_at = now_timestamp();
                }
                if let Some(fallback) = &state.active_graph {
                    if let Some(record) = state
                        .installations
                        .iter_mut()
                        .find(|record| record.installation_id == fallback.installation_id)
                    {
                        record.state = InstallationState::Active;
                        record.updated_at = now_timestamp();
                    }
                }
                state.generation = state.generation.saturating_add(1);
                changed = true;
            }
        }
        if let Some(last_good) = state.last_good_graph.clone() {
            if self.verify_graph_ref(&last_good).is_err() {
                state.last_good_graph = None;
                state.generation = state.generation.saturating_add(1);
                changed = true;
            }
        }
        if changed {
            self.save_state(&state)?;
        }
        Ok(result)
    }

    fn ensure_storage_directory(path: &Path) -> Result<(), ApiError> {
        std::fs::create_dir_all(path).map_err(io_error)?;
        let metadata = std::fs::symlink_metadata(path).map_err(io_error)?;
        if !metadata.is_dir() {
            return Err(validation(
                "avatar storage directory is a symlink or not a directory",
            ));
        }
        Ok(())
    }

    pub async fn initialize() -> Result<(), ApiError> {
        let store = store();
        Self::ensure_storage_directory(&store.root)?;
        Self::ensure_storage_directory(&store.root.join("blobs"))?;
        Self::ensure_storage_directory(&store.root.join("blobs/textures"))?;
        Self::ensure_storage_directory(&store.root.join("blobs/shared-clips"))?;
        Self::ensure_storage_directory(&store.root.join("staging"))?;
        Self::ensure_storage_directory(&store.root.join("staging/blobs"))?;
        Self::ensure_storage_directory(&store.graphs_staging())?;
        Self::ensure_storage_directory(&store.manifests_dir())?;
        let _state = store.state_lock.lock().await;
        let _io = store.io_lock.lock().await;
        store.cleanup_state_temporary()?;
        store.cleanup_blob_temporaries()?;
        store.recover_locked()?;
        Ok(())
    }

    fn cleanup_state_temporary(&self) -> Result<(), ApiError> {
        if !self.root.exists() {
            return Ok(());
        }
        for entry in std::fs::read_dir(&self.root).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with(".state.") && name.ends_with(".tmp") {
                self.remove_path(&entry.path())?;
            }
        }
        Ok(())
    }

    fn cleanup_blob_temporaries(&self) -> Result<(), ApiError> {
        let directory = self.root.join("staging/blobs");
        if !directory.exists() {
            return Ok(());
        }
        for entry in std::fs::read_dir(directory).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            if entry.file_name().to_string_lossy().ends_with(".tmp") {
                self.remove_path(&entry.path())?;
            }
        }
        Ok(())
    }

    fn ensure_blob_pool_capacity(used_bytes: u64, incoming_bytes: u64) -> Result<(), ApiError> {
        let total = used_bytes
            .checked_add(incoming_bytes)
            .ok_or_else(|| validation("avatar blob pool size overflow"))?;
        if total > MAX_BLOB_POOL_BYTES {
            return Err(validation(
                "avatar blob pool exceeds the 512 MiB host disk budget",
            ));
        }
        Ok(())
    }

    async fn stage_bytes(&self, request: StageBlobRequest) -> Result<StageBlobResult, ApiError> {
        let (digest_hex, _) = validate_blob_path(&request.blob_path, &request.digest)?;
        if request.expected_bytes == 0 || request.expected_bytes > MAX_BLOB_BYTES {
            return Err(validation("expectedBytes must be within the host blob cap"));
        }
        let destination = self.root.join("blobs").join(&request.blob_path);
        if destination.exists() {
            let bytes = verify_blob(&self.root, &request.blob_path, &request.digest)?;
            if bytes != request.expected_bytes {
                return Err(validation(
                    "existing blob length does not match expectedBytes",
                ));
            }
            return Ok(StageBlobResult {
                blob_path: request.blob_path,
                digest: request.digest,
                bytes,
                already_present: true,
            });
        }
        let _io = self.io_lock.lock().await;
        self.cleanup_blob_temporaries()?;
        // Recheck after taking the publication lock.
        if destination.exists() {
            let bytes = verify_blob(&self.root, &request.blob_path, &request.digest)?;
            if bytes != request.expected_bytes {
                return Err(validation(
                    "existing blob length does not match expectedBytes",
                ));
            }
            return Ok(StageBlobResult {
                blob_path: request.blob_path,
                digest: request.digest,
                bytes,
                already_present: true,
            });
        }
        let (used_bytes, _) = Self::directory_usage(&self.root.join("blobs"))?;
        Self::ensure_blob_pool_capacity(used_bytes, request.expected_bytes)?;
        std::fs::create_dir_all(
            destination
                .parent()
                .ok_or_else(|| validation("blob has no parent"))?,
        )
        .map_err(io_error)?;
        let temporary = temp_path(&self.root.join("staging/blobs"), &digest_hex);
        let actual = match request.source {
            BlobSource::Bytes { data_base64 } => {
                let estimated = data_base64
                    .len()
                    .checked_mul(3)
                    .ok_or_else(|| validation("base64 length overflow"))?
                    / 4;
                if estimated as u64 > MAX_BLOB_BYTES {
                    return Err(validation("base64 blob exceeds host size cap"));
                }
                let bytes = BASE64
                    .decode(data_base64.as_bytes())
                    .map_err(|error| validation(format!("invalid base64 blob: {error}")))?;
                if bytes.len() as u64 != request.expected_bytes {
                    return Err(validation(
                        "decoded blob length does not match expectedBytes",
                    ));
                }
                let digest = sha256_bytes(&bytes);
                write_and_sync(&temporary, &bytes)?;
                Ok(digest)
            }
            BlobSource::Url { url } => {
                self.download_blob(&url, request.expected_bytes, &temporary)
                    .await
            }
        };
        let actual = match actual {
            Ok(actual) => actual,
            Err(error) => {
                let _ = std::fs::remove_file(&temporary);
                return Err(error);
            }
        };
        if format!("sha256:{actual}") != request.digest {
            let _ = std::fs::remove_file(&temporary);
            return Err(validation("blob SHA-256 verification failed"));
        }
        if let Err(error) = atomic_replace(&temporary, &destination) {
            let _ = std::fs::remove_file(&temporary);
            return Err(error);
        }
        Ok(StageBlobResult {
            blob_path: request.blob_path,
            digest: request.digest,
            bytes: request.expected_bytes,
            already_present: false,
        })
    }

    async fn download_blob(
        &self,
        url: &str,
        expected_bytes: u64,
        temporary: &Path,
    ) -> Result<String, ApiError> {
        use ai00_x_core::util::net_guard::{assert_url_allowed, assert_url_allowed_sync};
        let candidate = reqwest::Url::parse(url)
            .map_err(|error| validation(format!("invalid download URL: {error}")))?;
        validate_download_url(&candidate)?;
        let parsed = tokio::time::timeout(DOWNLOAD_TIMEOUT, assert_url_allowed(url))
            .await
            .map_err(|_| ApiError::Timeout("avatar download URL validation timed out".into()))??;
        validate_download_url(&parsed)?;
        let redirect = reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= REDIRECT_LIMIT {
                return attempt.error("too many avatar download redirects");
            }
            if let Err(error) = validate_download_url(attempt.url()) {
                return attempt.error(error);
            }
            if attempt
                .previous()
                .last()
                .is_some_and(|previous| previous.scheme() == "https")
                && attempt.url().scheme() != "https"
            {
                return attempt.error("HTTPS avatar download cannot redirect to HTTP");
            }
            if let Err(error) = assert_url_allowed_sync(attempt.url()) {
                return attempt.error(error);
            }
            attempt.follow()
        });
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .no_proxy()
            .dns_resolver(std::sync::Arc::new(GuardedDnsResolver))
            .redirect(redirect)
            .build()
            .map_err(|error| ApiError::Http(error))?;
        let download = async {
            let response = client
                .get(parsed)
                .send()
                .await
                .map_err(|error| ApiError::Http(error))?;
            if !response.status().is_success() {
                return Err(ApiError::service(format!(
                    "avatar download returned HTTP {}",
                    response.status()
                )));
            }
            if response
                .content_length()
                .is_some_and(|length| length != expected_bytes)
            {
                return Err(validation(
                    "download Content-Length does not match expectedBytes",
                ));
            }
            let mut options = tokio::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            let mut file = options.open(temporary).await.map_err(io_error)?;
            let mut stream = response.bytes_stream();
            let mut hasher = Sha256::new();
            let mut total = 0u64;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(|error| ApiError::Http(error))?;
                total = total
                    .checked_add(chunk.len() as u64)
                    .ok_or_else(|| validation("download length overflow"))?;
                if total > expected_bytes || total > MAX_BLOB_BYTES {
                    return Err(validation("download exceeds expectedBytes or host cap"));
                }
                hasher.update(&chunk);
                file.write_all(&chunk).await.map_err(io_error)?;
            }
            if total != expected_bytes {
                return Err(validation("download length does not match expectedBytes"));
            }
            file.flush().await.map_err(io_error)?;
            file.sync_all().await.map_err(io_error)?;
            Ok::<String, ApiError>(format!("{:x}", hasher.finalize()))
        };
        tokio::time::timeout(DOWNLOAD_TIMEOUT, download)
            .await
            .map_err(|_| ApiError::Timeout("avatar blob download timed out".into()))?
    }

    async fn read_blob(&self, request: ReadBlobRequest) -> Result<ReadBlobResult, ApiError> {
        let (_, media_type) = validate_blob_path(&request.blob_path, &request.digest)?;
        if request.length == 0 || request.length > MAX_READ_BYTES {
            return Err(validation("read length must be within the host read cap"));
        }
        let expected_hex = parse_digest(&request.digest)?;
        let path = self.root.join("blobs").join(&request.blob_path);
        let offset = request.offset;
        let length = usize::try_from(request.length)
            .map_err(|_| validation("read length does not fit usize"))?;
        let (bytes, total) =
            tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, u64), ApiError> {
                let metadata = std::fs::symlink_metadata(&path).map_err(io_error)?;
                if !metadata.is_file() {
                    return Err(validation("blob is not a regular file"));
                }
                let mut file = File::open(path).map_err(io_error)?;
                let (actual, total) = hash_open_file(&mut file)?;
                if actual != expected_hex {
                    return Err(validation("digest mismatch for avatar blob"));
                }
                if offset >= total || length as u64 > total.saturating_sub(offset) {
                    return Err(validation("read range is outside the blob"));
                }
                file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
                let mut bytes = vec![0u8; length];
                file.read_exact(&mut bytes).map_err(io_error)?;
                Ok((bytes, total))
            })
            .await
            .map_err(|error| ApiError::service(format!("blob read task failed: {error}")))??;
        Ok(ReadBlobResult {
            blob_path: request.blob_path,
            digest: request.digest,
            media_type,
            offset,
            length: request.length,
            total_bytes: total,
            data_base64: BASE64.encode(bytes),
        })
    }

    async fn commit(
        &self,
        request: CommitInstallationRequest,
    ) -> Result<InstallationStatus, ApiError> {
        valid_id(&request.installation_id, "installationId")?;
        valid_id(&request.plan.plan_id, "planId")?;
        parse_digest(&request.graph_revision)?;
        if request.plan.nodes.len() > MAX_MANIFESTS
            || request.manifests.len() != request.plan.nodes.len()
        {
            return Err(validation("manifests must exactly match plan.nodes"));
        }
        if request
            .plan
            .nodes
            .iter()
            .any(|node| node.depth > 64 || node.manifest.as_object().is_none())
        {
            return Err(validation("plan contains an invalid dependency node"));
        }
        valid_package_id(&request.plan.root.package_id)?;
        parse_digest(&request.plan.root.revision)?;
        if !request
            .plan
            .nodes
            .iter()
            .any(|node| node.r#ref == request.plan.root && node.depth == 0)
        {
            return Err(validation(
                "plan root must have a depth-zero dependency node",
            ));
        }
        let mut pack_ids = BTreeSet::new();
        for (node, supplied_manifest) in request.plan.nodes.iter().zip(&request.manifests) {
            valid_package_id(&node.r#ref.package_id)?;
            parse_digest(&node.r#ref.revision)?;
            if canonical_json(&node.manifest)? != canonical_json(supplied_manifest)? {
                return Err(validation(
                    "manifests must match the dependency node manifests",
                ));
            }
            if !pack_ids.insert(node.r#ref.package_id.clone()) {
                return Err(validation("plan contains duplicate package IDs"));
            }
            let canonical = canonical_json(&node.manifest)?;
            if canonical.len() as u64 > MAX_GRAPH_BYTES {
                return Err(validation("manifest exceeds host graph cap"));
            }
        }
        let packs: Vec<PackRef> = request
            .plan
            .nodes
            .iter()
            .map(|node| node.r#ref.clone())
            .collect();
        let mut manifest_pairs: Vec<(PackRef, Value)> =
            packs.iter().cloned().zip(request.manifests).collect();
        manifest_pairs.sort_by(|left, right| left.0.package_id.cmp(&right.0.package_id));
        for (pack_ref, manifest) in &manifest_pairs {
            let package = manifest
                .get("package")
                .ok_or_else(|| validation("manifest.package is required"))?;
            for field in ["packageId", "version", "revision"] {
                let actual = package.get(field).and_then(Value::as_str);
                let expected = match field {
                    "packageId" => Some(pack_ref.package_id.as_str()),
                    "version" => Some(pack_ref.version.as_str()),
                    "revision" => Some(pack_ref.revision.as_str()),
                    _ => None,
                };
                if actual != expected {
                    return Err(validation(format!(
                        "manifest package.{field} does not match plan ref"
                    )));
                }
            }
        }
        let mut declared_blobs = BTreeSet::new();
        for (_, manifest) in &manifest_pairs {
            Self::manifest_blob_paths(manifest, &mut declared_blobs)?;
        }
        let mut planned_blobs = BTreeSet::new();
        for path in request.plan.required.iter().chain(&request.plan.deferred) {
            let digest = format!("sha256:{}", digest_from_blob_path(path)?);
            validate_blob_path(path, &digest)?;
            if !planned_blobs.insert(path.clone()) {
                return Err(validation("plan blob paths must be unique and not overlap"));
            }
            if !declared_blobs.contains(path) {
                return Err(validation(
                    "plan blob path is absent from dependency manifests",
                ));
            }
        }
        let mut shared_blobs = BTreeSet::new();
        for path in &request.plan.shared_blobs {
            let digest = format!("sha256:{}", digest_from_blob_path(path)?);
            validate_blob_path(path, &digest)?;
            if !planned_blobs.contains(path) || !shared_blobs.insert(path.clone()) {
                return Err(validation(
                    "plan.sharedBlobs must be unique planned blob paths",
                ));
            }
        }
        let required: BTreeSet<String> = request.plan.required.iter().cloned().collect();
        if let Some(selection) = &request.selection {
            if selection.get("format").and_then(Value::as_str) != Some("aa-avatar")
                || selection.get("version").and_then(Value::as_u64) != Some(1)
                || selection.get("graphRevision").and_then(Value::as_str)
                    != Some(request.graph_revision.as_str())
            {
                return Err(validation(
                    "selection does not match the aa-avatar graph revision",
                ));
            }
        }
        let graph = StoredGraph {
            schema_version: STATE_SCHEMA_VERSION,
            plan_id: request.plan.plan_id,
            graph_revision: request.graph_revision,
            packs,
            required_blob_paths: required.into_iter().collect(),
            deferred_blob_paths: request.plan.deferred,
            manifests: manifest_pairs
                .into_iter()
                .map(|(r#ref, manifest)| GraphManifest { r#ref, manifest })
                .collect(),
            selection: request.selection,
        };
        let graph_value =
            serde_json::to_value(&graph).map_err(|error| ApiError::parse(error.to_string()))?;
        let graph_bytes = canonical_json(&graph_value)?.into_bytes();
        if graph_bytes.len() as u64 > MAX_GRAPH_BYTES {
            return Err(validation("graph document exceeds host size cap"));
        }

        let _state = self.state_lock.lock().await;
        let _io = self.io_lock.lock().await;
        self.recover_locked()?;
        let mut state = self.load_state()?;
        if state.generation != request.expected_generation {
            return Err(conflict(
                "avatar storage generation changed; refresh and retry",
            ));
        }
        if state.pending.is_some() {
            return Err(conflict("another avatar transaction is pending"));
        }
        for path in &graph.required_blob_paths {
            verify_blob(
                &self.root,
                path,
                &format!("sha256:{}", digest_from_blob_path(path)?),
            )?;
        }
        if state
            .installations
            .iter()
            .any(|record| record.installation_id == request.installation_id)
        {
            let existing = self.record(&state, &request.installation_id)?;
            if existing.plan_id == graph.plan_id
                && existing.active_graph_revision == graph.graph_revision
                && existing.state == InstallationState::Staged
            {
                self.verify_graph(&request.installation_id, true)?;
                return Ok(state.into());
            }
            return Err(conflict("installationId already exists"));
        }
        let staging = self
            .graphs_staging()
            .join(storage_key(&request.installation_id));
        std::fs::create_dir_all(&staging).map_err(io_error)?;
        let temporary = temp_path(&staging, "graph");
        write_and_sync(&temporary, &graph_bytes)?;
        std::fs::rename(&temporary, staging.join("graph.json")).map_err(io_error)?;
        let timestamp = now_timestamp();
        state.installations.push(InstallationRecord {
            installation_id: request.installation_id.clone(),
            plan_id: graph.plan_id,
            active_graph_revision: graph.graph_revision.clone(),
            last_good_graph_revision: None,
            installed_at: timestamp.clone(),
            updated_at: timestamp,
            state: InstallationState::Staged,
            packs: graph.packs,
        });
        state.pending = Some(PendingTransaction::Installation {
            installation_id: request.installation_id,
            graph_revision: graph.graph_revision,
        });
        state.generation = state.generation.saturating_add(1);
        self.save_state(&state)?;
        Ok(state.into())
    }

    async fn activate(&self, request: GenerationRequest) -> Result<InstallationStatus, ApiError> {
        let _state = self.state_lock.lock().await;
        self.recover_locked()?;
        let mut state = self.load_state()?;
        if state.generation != request.expected_generation {
            return Err(conflict(
                "avatar storage generation changed; refresh and retry",
            ));
        }
        let PendingTransaction::Installation {
            installation_id,
            graph_revision,
        } = state
            .pending
            .clone()
            .ok_or_else(|| conflict("no staged avatar installation is pending"))?
        else {
            return Err(conflict("an avatar activation is already pending"));
        };
        let graph = self.verify_graph(&installation_id, true)?;
        if graph.graph_revision != graph_revision {
            return Err(validation("staged graph revision changed"));
        }
        let staging = self.graphs_staging().join(storage_key(&installation_id));
        let destination = self.manifests_dir().join(storage_key(&installation_id));
        if destination.exists() {
            return Err(conflict("manifest destination already exists"));
        }
        let previous_active = state.active_graph.clone();
        let previous_last_good = state.last_good_graph.clone();
        state.pending = Some(PendingTransaction::Activation {
            installation_id: installation_id.clone(),
            graph_revision: graph_revision.clone(),
            previous_active: previous_active.clone(),
            previous_last_good: previous_last_good.clone(),
        });
        state.generation = state.generation.saturating_add(1);
        self.save_state(&state)?;

        std::fs::rename(&staging, &destination).map_err(io_error)?;
        // A crash between rename and this write is completed by recover_locked.
        state.active_graph = Some(GraphRef {
            installation_id: installation_id.clone(),
            graph_revision,
        });
        state.last_good_graph = previous_active;
        if let Some(record) = state
            .installations
            .iter_mut()
            .find(|record| record.installation_id == installation_id)
        {
            record.state = InstallationState::Active;
            record.last_good_graph_revision = state
                .last_good_graph
                .as_ref()
                .map(|graph| graph.graph_revision.clone());
            record.updated_at = now_timestamp();
        }
        if let Some(previous) = state.last_good_graph.as_ref() {
            if let Some(record) = state
                .installations
                .iter_mut()
                .find(|record| record.installation_id == previous.installation_id)
            {
                record.state = InstallationState::RolledBack;
                record.updated_at = now_timestamp();
            }
        }
        state.pending = None;
        state.generation = state.generation.saturating_add(1);
        self.save_state(&state)?;
        Ok(state.into())
    }

    async fn rollback(&self, request: GenerationRequest) -> Result<InstallationStatus, ApiError> {
        let _state = self.state_lock.lock().await;
        self.recover_locked()?;
        let mut state = self.load_state()?;
        if state.generation != request.expected_generation {
            return Err(conflict(
                "avatar storage generation changed; refresh and retry",
            ));
        }
        if matches!(state.pending, Some(PendingTransaction::Activation { .. })) {
            return Err(conflict("cannot roll back while activation is pending"));
        }
        let target = state
            .last_good_graph
            .clone()
            .ok_or_else(|| conflict("no last-good avatar graph is available"))?;
        self.verify_graph_ref(&target)?;
        if state.active_graph.as_ref() == Some(&target) {
            return Ok(state.into());
        }
        if let Some(previous) = state.active_graph.clone() {
            if let Some(record) = state
                .installations
                .iter_mut()
                .find(|record| record.installation_id == previous.installation_id)
            {
                record.state = InstallationState::RolledBack;
                record.updated_at = now_timestamp();
            }
        }
        if let Some(record) = state
            .installations
            .iter_mut()
            .find(|record| record.installation_id == target.installation_id)
        {
            record.state = InstallationState::Active;
            record.updated_at = now_timestamp();
        }
        state.active_graph = Some(target.clone());
        state.last_good_graph = Some(target);
        state.generation = state.generation.saturating_add(1);
        self.save_state(&state)?;
        Ok(state.into())
    }

    async fn list(&self) -> Result<InstallationStatus, ApiError> {
        let _state = self.state_lock.lock().await;
        self.recover_locked()?;
        Ok(self.load_state()?.into())
    }

    async fn abort(
        &self,
        request: AbortInstallationRequest,
    ) -> Result<InstallationStatus, ApiError> {
        let _state = self.state_lock.lock().await;
        self.recover_locked()?;
        let mut state = self.load_state()?;
        if state.generation != request.expected_generation {
            return Err(conflict(
                "avatar storage generation changed; refresh and retry",
            ));
        }
        let pending = match &state.pending {
            Some(PendingTransaction::Installation {
                installation_id, ..
            }) if installation_id == &request.installation_id => true,
            Some(PendingTransaction::Activation {
                installation_id, ..
            }) if installation_id == &request.installation_id => false,
            _ => return Err(conflict("installation is not a pending staged transaction")),
        };
        if !pending {
            return Err(conflict(
                "activation must be recovered or rolled back before abort",
            ));
        }
        let record = self.record(&state, &request.installation_id)?;
        if record.state != InstallationState::Staged {
            return Err(conflict("only staged installations can be aborted"));
        }
        self.remove_path(
            &self
                .graphs_staging()
                .join(storage_key(&request.installation_id)),
        )?;
        state
            .installations
            .retain(|record| record.installation_id != request.installation_id);
        state.pending = None;
        state.generation = state.generation.saturating_add(1);
        self.save_state(&state)?;
        Ok(state.into())
    }

    async fn remove_prunable(
        &self,
        request: RemovePrunableRequest,
    ) -> Result<InstallationStatus, ApiError> {
        let _state = self.state_lock.lock().await;
        let _io = self.io_lock.lock().await;
        self.recover_locked()?;
        let mut state = self.load_state()?;
        if state.generation != request.expected_generation {
            return Err(conflict(
                "avatar storage generation changed; refresh and retry",
            ));
        }
        let mut protected = BTreeSet::new();
        if let Some(graph) = &state.active_graph {
            protected.insert(graph.installation_id.clone());
        }
        if let Some(graph) = &state.last_good_graph {
            protected.insert(graph.installation_id.clone());
        }
        if let Some(pending) = &state.pending {
            protected.insert(match pending {
                PendingTransaction::Installation {
                    installation_id, ..
                }
                | PendingTransaction::Activation {
                    installation_id, ..
                } => installation_id.clone(),
            });
        }
        let mut ids = BTreeSet::new();
        for id in request.installation_ids {
            valid_id(&id, "installationId")?;
            if protected.contains(&id) {
                return Err(conflict(format!(
                    "cannot prune protected installation {id}"
                )));
            }
            if let Some(record) = self.record(&state, &id).ok() {
                if !matches!(
                    record.state,
                    InstallationState::RolledBack | InstallationState::Pruned
                ) {
                    return Err(conflict(format!("installation {id} is not prunable")));
                }
            }
            ids.insert(id);
        }
        let changed = state
            .installations
            .iter()
            .any(|record| ids.contains(&record.installation_id));
        if changed {
            state
                .installations
                .retain(|record| !ids.contains(&record.installation_id));
            state.generation = state.generation.saturating_add(1);
            // Persist the tombstone removal first. A crash before directory/blob
            // cleanup leaves only orphans, which `sweep` can safely collect.
            self.save_state(&state)?;
        }
        for id in &ids {
            self.remove_path(&self.manifests_dir().join(storage_key(id)))?;
        }
        self.sweep_blob_pool(&state, false, &mut SweepResult::default())?;
        Ok(state.into())
    }

    fn directory_usage(path: &Path) -> Result<(u64, u64), ApiError> {
        let mut bytes = 0u64;
        let mut files = 0u64;
        if !path.exists() {
            return Ok((0, 0));
        }
        for entry in std::fs::read_dir(path).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let metadata = std::fs::symlink_metadata(entry.path()).map_err(io_error)?;
            if metadata.is_dir() {
                let (child_bytes, child_files) = Self::directory_usage(&entry.path())?;
                bytes = bytes.saturating_add(child_bytes);
                files = files.saturating_add(child_files);
            } else {
                // Count links themselves; never follow them outside the store.
                bytes = bytes.saturating_add(metadata.len());
                files = files.saturating_add(1);
            }
        }
        Ok((bytes, files))
    }

    async fn usage(&self) -> Result<Usage, ApiError> {
        let _state = self.state_lock.lock().await;
        self.recover_locked()?;
        let (blobs_bytes, blob_count) = Self::directory_usage(&self.root.join("blobs"))?;
        let (manifests_bytes, _) = Self::directory_usage(&self.manifests_dir())?;
        let (staging_bytes, _) = Self::directory_usage(&self.root.join("staging"))?;
        let state_bytes = std::fs::metadata(&self.state_path())
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        let total_bytes = blobs_bytes
            .saturating_add(manifests_bytes)
            .saturating_add(staging_bytes)
            .saturating_add(state_bytes);
        Ok(Usage {
            blobs_bytes,
            manifests_bytes,
            staging_bytes,
            state_bytes,
            total_bytes,
            blob_count,
        })
    }

    fn manifest_blob_paths(
        manifest: &Value,
        output: &mut BTreeSet<String>,
    ) -> Result<(), ApiError> {
        let external = manifest
            .get("externalBlobs")
            .and_then(Value::as_object)
            .ok_or_else(|| validation("manifest.externalBlobs must be an object"))?;
        for (path, digest) in external {
            let digest = digest
                .as_str()
                .ok_or_else(|| validation("manifest external blob digest is not a string"))?;
            validate_blob_path(path, digest)?;
            output.insert(path.clone());
        }
        let assets = manifest
            .get("assets")
            .and_then(Value::as_array)
            .ok_or_else(|| validation("manifest.assets must be an array"))?;
        for asset in assets {
            let variants = asset
                .get("variants")
                .and_then(Value::as_array)
                .ok_or_else(|| validation("manifest asset variants must be an array"))?;
            for variant in variants {
                let digest = variant
                    .get("digest")
                    .and_then(Value::as_str)
                    .ok_or_else(|| validation("manifest asset variant digest is missing"))?;
                let extension = match variant.get("mediaType").and_then(Value::as_str) {
                    Some("image/webp") => "webp",
                    Some("image/png") => "png",
                    _ => return Err(validation("manifest asset variant mediaType is invalid")),
                };
                let path = format!("textures/{}.{extension}", parse_digest(digest)?);
                validate_blob_path(&path, digest)?;
                output.insert(path);
            }
        }
        Ok(())
    }

    fn graph_blob_paths(
        graph: &StoredGraph,
        output: &mut BTreeSet<String>,
    ) -> Result<(), ApiError> {
        for path in graph
            .required_blob_paths
            .iter()
            .chain(&graph.deferred_blob_paths)
        {
            digest_from_blob_path(path)?;
            output.insert(path.clone());
        }
        for entry in &graph.manifests {
            Self::manifest_blob_paths(&entry.manifest, output)?;
        }
        Ok(())
    }

    fn referenced_blob_paths(
        &self,
        state: &AvatarStorageState,
    ) -> Result<BTreeSet<String>, ApiError> {
        let mut referenced = BTreeSet::new();
        for record in &state.installations {
            if record.state == InstallationState::Pruned {
                continue;
            }
            // A known graph that cannot be read blocks GC: never infer that its
            // blobs are unused from a missing or corrupt manifest.
            if record.state == InstallationState::Staged {
                let graph = self.read_graph(&record.installation_id, true)?;
                Self::graph_blob_paths(&graph, &mut referenced)?;
            } else {
                let graph = self.read_graph(&record.installation_id, false)?;
                Self::graph_blob_paths(&graph, &mut referenced)?;
            }
            if matches!(state.pending, Some(PendingTransaction::Activation { ref installation_id, .. }) if installation_id == &record.installation_id)
            {
                if let Ok(graph) = self.read_graph(&record.installation_id, true) {
                    Self::graph_blob_paths(&graph, &mut referenced)?;
                }
            }
        }
        Ok(referenced)
    }

    fn remove_sweep_candidate(
        &self,
        path: &Path,
        dry_run: bool,
        result: &mut SweepResult,
    ) -> Result<(), ApiError> {
        let metadata = std::fs::symlink_metadata(path).map_err(io_error)?;
        let bytes = if metadata.is_dir() {
            Self::directory_usage(path)?.0
        } else {
            metadata.len()
        };
        if !dry_run {
            self.remove_path(path)?;
        }
        result.removed_blobs += 1;
        result.removed_blob_bytes = result.removed_blob_bytes.saturating_add(bytes);
        Ok(())
    }

    fn sweep_blob_pool(
        &self,
        state: &AvatarStorageState,
        dry_run: bool,
        result: &mut SweepResult,
    ) -> Result<(), ApiError> {
        let referenced = self.referenced_blob_paths(state)?;
        let blobs = self.root.join("blobs");
        if !blobs.exists() {
            return Ok(());
        }
        for entry in std::fs::read_dir(&blobs).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let Some(kind) = entry.file_name().to_str().map(str::to_string) else {
                self.remove_sweep_candidate(&entry.path(), dry_run, result)?;
                continue;
            };
            let metadata = std::fs::symlink_metadata(entry.path()).map_err(io_error)?;
            if !matches!(kind.as_str(), "textures" | "shared-clips") || !metadata.is_dir() {
                self.remove_sweep_candidate(&entry.path(), dry_run, result)?;
                continue;
            }
            for blob in std::fs::read_dir(entry.path()).map_err(io_error)? {
                let blob = blob.map_err(io_error)?;
                let Some(name) = blob.file_name().to_str().map(str::to_string) else {
                    self.remove_sweep_candidate(&blob.path(), dry_run, result)?;
                    continue;
                };
                let virtual_path = format!("{kind}/{name}");
                let valid = digest_from_blob_path(&virtual_path)
                    .and_then(|digest| {
                        validate_blob_path(&virtual_path, &format!("sha256:{digest}")).map(|_| ())
                    })
                    .is_ok();
                if valid && referenced.contains(&virtual_path) {
                    continue;
                }
                self.remove_sweep_candidate(&blob.path(), dry_run, result)?;
            }
        }
        Ok(())
    }

    async fn sweep(&self, request: SweepRequest) -> Result<SweepResult, ApiError> {
        let _state = self.state_lock.lock().await;
        let _io = self.io_lock.lock().await;
        let mut result = self.recover_locked()?;
        result.dry_run = request.dry_run;
        let state = self.load_state()?;
        self.sweep_blob_pool(&state, request.dry_run, &mut result)?;
        if !request.dry_run {
            self.cleanup_blob_temporaries()?;
        }
        if self.manifests_dir().exists() {
            let known: BTreeSet<String> = state
                .installations
                .iter()
                .map(|record| storage_key(&record.installation_id))
                .collect();
            for entry in std::fs::read_dir(&self.manifests_dir()).map_err(io_error)? {
                let entry = entry.map_err(io_error)?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if !known.contains(name) {
                    if !request.dry_run {
                        self.remove_path(&entry.path())?;
                    }
                    result.orphan_manifests += 1;
                }
            }
        }
        Ok(result)
    }
}

#[tauri::command]
pub async fn stage_blob(request: StageBlobRequest) -> Result<StageBlobResult, ApiError> {
    store().stage_bytes(request).await
}

#[tauri::command]
pub async fn read_blob(request: ReadBlobRequest) -> Result<ReadBlobResult, ApiError> {
    store().read_blob(request).await
}

#[tauri::command]
pub async fn commit_installation(
    request: CommitInstallationRequest,
) -> Result<InstallationStatus, ApiError> {
    store().commit(request).await
}

#[tauri::command]
pub async fn activate_graph(request: GenerationRequest) -> Result<InstallationStatus, ApiError> {
    store().activate(request).await
}

#[tauri::command]
pub async fn list_installations() -> Result<InstallationStatus, ApiError> {
    store().list().await
}

#[tauri::command]
pub async fn rollback_graph(request: GenerationRequest) -> Result<InstallationStatus, ApiError> {
    store().rollback(request).await
}

#[tauri::command]
pub async fn remove_prunable(
    request: RemovePrunableRequest,
) -> Result<InstallationStatus, ApiError> {
    store().remove_prunable(request).await
}

#[tauri::command]
pub async fn get_usage() -> Result<Usage, ApiError> {
    store().usage().await
}

#[tauri::command]
pub async fn sweep(request: SweepRequest) -> Result<SweepResult, ApiError> {
    store().sweep(request).await
}

#[tauri::command]
pub async fn abort_installation(
    request: AbortInstallationRequest,
) -> Result<InstallationStatus, ApiError> {
    store().abort(request).await
}

/// Startup recovery is deliberately independent from Tauri command dispatch.
pub async fn initialize_aa_avatar_storage() -> Result<(), ApiError> {
    AvatarStore::initialize().await
}

fn file_stream(
    file: tokio::fs::File,
) -> impl futures::Stream<Item = std::io::Result<bytes::Bytes>> {
    futures::stream::unfold(file, |mut file| async move {
        let mut buffer = vec![0u8; 64 * 1024];
        match file.read(&mut buffer).await {
            Ok(0) => None,
            Ok(count) => Some((Ok(bytes::Bytes::copy_from_slice(&buffer[..count])), file)),
            Err(error) => Some((Err(error), file)),
        }
    })
}

/// Narrow local-server seam for renderer texture loading. The URL contains only
/// the contract's digest-bound virtual path; every response is re-hashed and
/// explicitly non-cacheable. No StaticDir or assetProtocol scope is involved.
#[handler]
pub async fn serve_verified_blob(req: &mut Request, res: &mut Response) {
    res.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("no-store, max-age=0, must-revalidate"),
    );
    if let Some(origin) = req.headers().get(ORIGIN) {
        if !origin.to_str().is_ok_and(avatar_origin_allowed) {
            res.status_code(StatusCode::FORBIDDEN);
            res.body("avatar blob origin is not allowed");
            return;
        }
    }
    let blob_path = req.param::<String>("*path").unwrap_or_default();
    let digest = match digest_from_blob_path(&blob_path) {
        Ok(digest) => format!("sha256:{digest}"),
        Err(_) => {
            res.status_code(StatusCode::BAD_REQUEST);
            res.body("invalid avatar blob path");
            return;
        }
    };
    let media_type = match validate_blob_path(&blob_path, &digest) {
        Ok((_, media_type)) => media_type,
        Err(_) => {
            res.status_code(StatusCode::BAD_REQUEST);
            return;
        }
    };
    let path = store().root.join("blobs").join(&blob_path);
    let expected_hex = digest
        .strip_prefix("sha256:")
        .unwrap_or_default()
        .to_string();
    let verified = tokio::task::spawn_blocking(move || -> Result<(File, u64), ApiError> {
        let metadata = std::fs::symlink_metadata(&path).map_err(io_error)?;
        if !metadata.is_file() {
            return Err(not_found("avatar blob not found"));
        }
        let mut file = File::open(path).map_err(io_error)?;
        let (actual, size) = hash_open_file(&mut file)?;
        if actual != expected_hex {
            return Err(not_found("avatar blob failed verification"));
        }
        Ok((file, size))
    })
    .await;
    match verified {
        Ok(Ok((file, size))) => {
            res.headers_mut().insert(
                CACHE_CONTROL,
                HeaderValue::from_static("no-store, max-age=0, must-revalidate"),
            );
            res.headers_mut()
                .insert(CONTENT_TYPE, HeaderValue::from_static(media_type));
            res.headers_mut()
                .insert(CONTENT_LENGTH, HeaderValue::from(size));
            res.headers_mut().insert(
                "x-content-type-options",
                HeaderValue::from_static("nosniff"),
            );
            res.stream(file_stream(tokio::fs::File::from_std(file)));
        }
        Ok(Err(_)) => {
            res.status_code(StatusCode::NOT_FOUND);
            res.headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        }
        Err(_) => {
            res.status_code(StatusCode::INTERNAL_SERVER_ERROR);
            res.headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)] // Inline storage tests use isolated temporary directories.
mod tests {
    use super::*;

    fn temp_root(label: &str) -> PathBuf {
        let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "ai00-aa-avatar-{label}-{}-{counter}",
            std::process::id()
        ))
    }

    fn test_plan(id: &str, required: Vec<String>) -> InstallPlan {
        let reference = PackRef {
            package_id: "aa:test/core-rig/test".into(),
            version: "1.0.0".into(),
            revision: format!("sha256:{}", "1".repeat(64)),
        };
        InstallPlan {
            plan_id: format!("plan-{id}"),
            root: reference.clone(),
            nodes: vec![DependencyNode {
                r#ref: reference.clone(),
                manifest: serde_json::json!({
                    "schemaVersion": 1,
                    "package": reference,
                    "type": "core-rig",
                    "publisher": { "id": "test" },
                    "compatibility": {},
                    "dependencies": [],
                    "assets": [],
                    "externalBlobs": {},
                    "signature": { "algorithm": "ed25519", "keyId": "test", "value": "unused-in-host-test" }
                }),
                depth: 0,
            }],
            assets: vec![],
            shared_blobs: vec![],
            required,
            deferred: vec![],
            prune_candidates: vec![],
            expires_at: "2026-12-01T00:00:00.000Z".into(),
        }
    }

    fn commit_request(id: &str, required: Vec<String>) -> CommitInstallationRequest {
        let plan = test_plan(id, required);
        let manifests = plan
            .nodes
            .iter()
            .map(|node| node.manifest.clone())
            .collect();
        CommitInstallationRequest {
            installation_id: id.into(),
            expected_generation: 0,
            plan,
            graph_revision: format!("sha256:{}", "a".repeat(64)),
            manifests,
            selection: None,
        }
    }

    #[test]
    fn canonical_json_sorts_nested_keys() {
        let value = serde_json::json!({"z": [{"b": 2, "a": 1}], "a": true});
        assert_eq!(
            canonical_json(&value).unwrap(),
            r#"{"a":true,"z":[{"a":1,"b":2}]}"#
        );
    }

    #[test]
    fn blob_paths_are_digest_bound() {
        let digest = format!("sha256:{}", "a".repeat(64));
        assert!(validate_blob_path(&format!("textures/{}.webp", "a".repeat(64)), &digest).is_ok());
        assert!(validate_blob_path("../textures/x.webp", &digest).is_err());
        assert!(validate_blob_path(&format!("textures/{}.webp", "b".repeat(64)), &digest).is_err());
        assert!(validate_blob_path("shared-clips/x.clip.json", &digest).is_err());
        assert!(
            validate_blob_path(&format!("textures//{}.webp", "a".repeat(64)), &digest).is_err()
        );
        assert!(
            validate_blob_path(&format!("textures/{}.webp/", "a".repeat(64)), &digest).is_err()
        );
        assert!(
            validate_blob_path(&format!("textures\\{}.webp", "a".repeat(64)), &digest).is_err()
        );
    }

    #[test]
    fn installation_path_keys_are_windows_safe() {
        let key = storage_key("avatar:user/opaque");
        assert_eq!(key.len(), 64);
        assert!(key.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(key, storage_key("avatar:user-opaque"));
    }

    #[test]
    fn persisted_state_rejects_unsafe_installation_ids() {
        let state = AvatarStorageState {
            schema_version: STATE_SCHEMA_VERSION,
            installations: vec![InstallationRecord {
                installation_id: "../../outside".into(),
                plan_id: "plan-test".into(),
                active_graph_revision: format!("sha256:{}", "a".repeat(64)),
                last_good_graph_revision: None,
                installed_at: now_timestamp(),
                updated_at: now_timestamp(),
                state: InstallationState::Staged,
                packs: vec![],
            }],
            ..AvatarStorageState::default()
        };
        assert!(validate_state(&state).is_err());
    }

    #[test]
    fn url_host_policy_uses_domain_boundaries() {
        assert!(host_allowed("huggingface.co"));
        assert!(host_allowed("cdn.huggingface.co"));
        assert!(!host_allowed("huggingface.co.evil.example"));
        assert!(!host_allowed("127.0.0.1"));
    }

    #[test]
    fn download_url_policy_rejects_unsafe_urls() {
        for accepted in [
            "https://ai00-x.com/avatar.webp",
            "http://raw.githubusercontent.com/org/repo/main/avatar.webp",
        ] {
            assert!(validate_download_url(&reqwest::Url::parse(accepted).unwrap()).is_ok());
        }
        for rejected in [
            "file:///etc/passwd",
            "https://evil.example/avatar.webp",
            "https://ai00-x.com.evil.example/avatar.webp",
            "https://user:pass@ai00-x.com/avatar.webp",
            "https://ai00-x.com:8443/avatar.webp",
            "http://127.0.0.1:2100/avatar.webp",
        ] {
            assert!(validate_download_url(&reqwest::Url::parse(rejected).unwrap()).is_err());
        }
    }

    #[test]
    fn connection_resolver_rejects_restricted_addresses() {
        let public = "8.8.8.8:443".parse::<SocketAddr>().unwrap();
        assert_eq!(checked_resolved_addrs(vec![public]).unwrap(), vec![public]);
        assert!(checked_resolved_addrs(vec![]).is_err());
        assert!(checked_resolved_addrs(vec!["127.0.0.1:443".parse().unwrap()]).is_err());
        assert!(checked_resolved_addrs(vec!["10.0.0.1:443".parse().unwrap()]).is_err());
    }

    #[test]
    fn blob_pool_budget_is_enforced_at_boundary() {
        assert!(AvatarStore::ensure_blob_pool_capacity(MAX_BLOB_POOL_BYTES - 1, 1).is_ok());
        assert!(AvatarStore::ensure_blob_pool_capacity(MAX_BLOB_POOL_BYTES - 1, 2).is_err());
        assert!(AvatarStore::ensure_blob_pool_capacity(u64::MAX, 1).is_err());
    }

    #[test]
    fn blob_server_rejects_untrusted_origins() {
        assert!(avatar_origin_allowed("http://127.0.0.1:2100"));
        assert!(avatar_origin_allowed("http://localhost:1422"));
        assert!(avatar_origin_allowed("tauri://localhost"));
        assert!(avatar_origin_allowed("http://tauri.localhost"));
        assert!(!avatar_origin_allowed("https://example.com"));
        assert!(!avatar_origin_allowed("http://127.0.0.1:9999"));
        assert!(!avatar_origin_allowed("null"));
    }

    #[tokio::test]
    async fn commit_activation_rollback_and_atomic_state_replacement() {
        let root = temp_root("lifecycle");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        std::fs::create_dir_all(store.graphs_staging()).unwrap();
        std::fs::create_dir_all(store.manifests_dir()).unwrap();
        store.recover_locked().unwrap();

        let committed = store.commit(commit_request("one", vec![])).await.unwrap();
        assert_eq!(committed.generation, 1);
        assert!(committed.active_graph.is_none());
        let active = store
            .activate(GenerationRequest {
                expected_generation: 1,
            })
            .await
            .unwrap();
        assert_eq!(active.generation, 3);
        assert_eq!(active.active_graph.unwrap().installation_id, "one");

        let committed = store
            .commit(CommitInstallationRequest {
                expected_generation: 3,
                ..commit_request("two", vec![])
            })
            .await
            .unwrap();
        assert_eq!(committed.generation, 4);
        let active = store
            .activate(GenerationRequest {
                expected_generation: 4,
            })
            .await
            .unwrap();
        assert_eq!(active.active_graph.as_ref().unwrap().installation_id, "two");
        assert_eq!(
            active.last_good_graph.as_ref().unwrap().installation_id,
            "one"
        );
        let rolled_back = store
            .rollback(GenerationRequest {
                expected_generation: 6,
            })
            .await
            .unwrap();
        assert_eq!(
            rolled_back.active_graph.as_ref().unwrap().installation_id,
            "one"
        );
        assert_eq!(rolled_back.generation, 7);
        assert!(store.state_path().exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn colon_installation_id_uses_a_safe_filesystem_key() {
        let root = temp_root("colon-id");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        std::fs::create_dir_all(store.graphs_staging()).unwrap();
        std::fs::create_dir_all(store.manifests_dir()).unwrap();
        store
            .commit(commit_request("avatar:user", vec![]))
            .await
            .unwrap();
        assert!(store.graph_path("avatar:user", true).exists());
        assert!(store.load_state().is_ok());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn startup_cleanup_removes_only_temporary_blob_files() {
        let root = temp_root("temp-sweep");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        std::fs::write(store.root.join("staging/blobs/download.tmp"), b"partial").unwrap();
        std::fs::write(store.root.join("staging/blobs/keep"), b"not-temporary").unwrap();
        store.cleanup_blob_temporaries().unwrap();
        assert!(!store.root.join("staging/blobs/download.tmp").exists());
        assert!(store.root.join("staging/blobs/keep").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn missing_required_blob_blocks_commit_and_activation() {
        let root = temp_root("missing");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        std::fs::create_dir_all(store.graphs_staging()).unwrap();
        std::fs::create_dir_all(store.manifests_dir()).unwrap();
        let path = format!("textures/{}.png", "b".repeat(64));
        let error = store
            .commit(commit_request("missing", vec![path.clone()]))
            .await
            .unwrap_err();
        assert!(matches!(error, ApiError::Io(_)));
        assert!(!store.graph_path("missing", true).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn incomplete_staging_is_abandoned_not_activated() {
        let root = temp_root("recovery");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.graphs_staging().join(storage_key("broken"))).unwrap();
        std::fs::write(store.graph_path("broken", true), b"{partial").unwrap();
        store
            .save_state(&AvatarStorageState {
                schema_version: STATE_SCHEMA_VERSION,
                pending: Some(PendingTransaction::Installation {
                    installation_id: "broken".into(),
                    graph_revision: format!("sha256:{}", "c".repeat(64)),
                }),
                installations: vec![InstallationRecord {
                    installation_id: "broken".into(),
                    plan_id: "plan-broken".into(),
                    active_graph_revision: format!("sha256:{}", "c".repeat(64)),
                    last_good_graph_revision: None,
                    installed_at: now_timestamp(),
                    updated_at: now_timestamp(),
                    state: InstallationState::Staged,
                    packs: vec![],
                }],
                ..AvatarStorageState::default()
            })
            .unwrap();
        let result = store.recover_locked().unwrap();
        assert_eq!(result.recovered_transactions, 1);
        assert!(store.load_state().unwrap().pending.is_none());
        assert!(store.load_state().unwrap().active_graph.is_none());
        assert!(!store.graph_path("broken", true).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn published_activation_is_completed_after_restart() {
        let root = temp_root("activation-recovery");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        std::fs::create_dir_all(store.graphs_staging()).unwrap();
        std::fs::create_dir_all(store.manifests_dir()).unwrap();
        store.commit(commit_request("one", vec![])).await.unwrap();
        store
            .activate(GenerationRequest {
                expected_generation: 1,
            })
            .await
            .unwrap();
        let committed = store
            .commit(CommitInstallationRequest {
                expected_generation: 3,
                ..commit_request("two", vec![])
            })
            .await
            .unwrap();
        let staged = store.read_graph("two", true).unwrap();
        let mut state = store.load_state().unwrap();
        state.pending = Some(PendingTransaction::Activation {
            installation_id: "two".into(),
            graph_revision: staged.graph_revision,
            previous_active: state.active_graph.clone(),
            previous_last_good: state.last_good_graph.clone(),
        });
        state.generation = committed.generation + 1;
        store.save_state(&state).unwrap();
        // Simulate a crash after the same-filesystem directory rename but
        // before the final state write.
        std::fs::rename(
            store.graphs_staging().join(storage_key("two")),
            store.manifests_dir().join(storage_key("two")),
        )
        .unwrap();
        let recovered = store.recover_locked().unwrap();
        assert_eq!(recovered.recovered_transactions, 1);
        let state = store.load_state().unwrap();
        assert_eq!(state.active_graph.unwrap().installation_id, "two");
        assert_eq!(state.last_good_graph.unwrap().installation_id, "one");
        assert!(state.pending.is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn unpublished_activation_returns_to_staging() {
        let root = temp_root("activation-incomplete");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        std::fs::create_dir_all(store.graphs_staging()).unwrap();
        std::fs::create_dir_all(store.manifests_dir()).unwrap();
        store.commit(commit_request("one", vec![])).await.unwrap();
        store
            .activate(GenerationRequest {
                expected_generation: 1,
            })
            .await
            .unwrap();
        store
            .commit(CommitInstallationRequest {
                expected_generation: 3,
                ..commit_request("two", vec![])
            })
            .await
            .unwrap();
        let staged = store.read_graph("two", true).unwrap();
        let mut state = store.load_state().unwrap();
        state.pending = Some(PendingTransaction::Activation {
            installation_id: "two".into(),
            graph_revision: staged.graph_revision,
            previous_active: state.active_graph.clone(),
            previous_last_good: state.last_good_graph.clone(),
        });
        state.generation += 1;
        store.save_state(&state).unwrap();
        store.recover_locked().unwrap();
        let state = store.load_state().unwrap();
        assert_eq!(state.active_graph.unwrap().installation_id, "one");
        assert!(state.last_good_graph.is_none());
        assert!(state.pending.is_none());
        assert!(store.graph_path("two", true).exists());
        assert!(!store.graph_path("two", false).exists());
        assert_eq!(
            state
                .installations
                .iter()
                .find(|record| record.installation_id == "two")
                .unwrap()
                .state,
            InstallationState::Staged
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn failed_atomic_replace_keeps_previous_state() {
        let root = temp_root("atomic-failure");
        std::fs::create_dir_all(&root).unwrap();
        let destination = root.join("state.json");
        std::fs::write(&destination, b"previous").unwrap();
        assert!(atomic_replace(&root.join("missing.tmp"), &destination).is_err());
        assert_eq!(std::fs::read(destination).unwrap(), b"previous");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn atomic_replace_replaces_existing_state_without_a_gap() {
        let root = temp_root("atomic-success");
        std::fs::create_dir_all(&root).unwrap();
        let destination = root.join("state.json");
        std::fs::write(&destination, b"previous").unwrap();
        let temporary = root.join("replacement.tmp");
        std::fs::write(&temporary, b"replacement").unwrap();
        atomic_replace(&temporary, &destination).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"replacement");
        assert!(!temporary.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn prune_removes_only_unreferenced_blobs() {
        let root = temp_root("prune");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        std::fs::create_dir_all(store.graphs_staging()).unwrap();
        std::fs::create_dir_all(store.manifests_dir()).unwrap();
        for bytes in [b"first avatar".as_slice(), b"second avatar".as_slice()] {
            let digest = sha256_bytes(bytes);
            let path = format!("textures/{}.png", parse_digest(&digest).unwrap());
            store
                .stage_bytes(StageBlobRequest {
                    blob_path: path.clone(),
                    digest,
                    expected_bytes: bytes.len() as u64,
                    source: BlobSource::Bytes {
                        data_base64: BASE64.encode(bytes),
                    },
                })
                .await
                .unwrap();
        }
        let first_bytes = b"first avatar";
        let first_digest = sha256_bytes(first_bytes);
        let first_path = format!("textures/{}.png", parse_digest(&first_digest).unwrap());
        let second_bytes = b"second avatar";
        let second_digest = sha256_bytes(second_bytes);
        let second_path = format!("textures/{}.png", parse_digest(&second_digest).unwrap());
        store
            .commit(commit_request("one", vec![first_path.clone()]))
            .await
            .unwrap();
        store
            .activate(GenerationRequest {
                expected_generation: 1,
            })
            .await
            .unwrap();
        store
            .commit(CommitInstallationRequest {
                expected_generation: 3,
                ..commit_request("two", vec![second_path])
            })
            .await
            .unwrap();
        store
            .activate(GenerationRequest {
                expected_generation: 4,
            })
            .await
            .unwrap();
        assert!(store
            .remove_prunable(RemovePrunableRequest {
                installation_ids: vec!["one".into()],
                expected_generation: 6,
            })
            .await
            .is_err());
        let status = store
            .remove_prunable(RemovePrunableRequest {
                installation_ids: vec!["one".into()],
                expected_generation: 6,
            })
            .await
            .unwrap();
        assert_eq!(status.generation, 7);
        assert!(!store.root.join("blobs").join(first_path).exists());
        assert!(store
            .root
            .join("blobs")
            .join(format!(
                "textures/{}.png",
                parse_digest(&second_digest).unwrap()
            ))
            .exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn sweep_collects_invalid_and_unreferenced_blob_entries() {
        let root = temp_root("sweep");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("blobs/textures")).unwrap();
        std::fs::create_dir_all(store.graphs_staging()).unwrap();
        std::fs::create_dir_all(store.manifests_dir()).unwrap();
        std::fs::write(
            store.root.join("blobs/textures/not-a-digest.webp"),
            b"orphan",
        )
        .unwrap();
        std::fs::write(
            store
                .root
                .join(format!("blobs/textures/{}.webp", "d".repeat(64))),
            b"orphan",
        )
        .unwrap();
        let dry_run = store.sweep(SweepRequest { dry_run: true }).await.unwrap();
        assert_eq!(dry_run.removed_blobs, 2);
        assert!(store.root.join("blobs/textures/not-a-digest.webp").exists());
        let swept = store.sweep(SweepRequest { dry_run: false }).await.unwrap();
        assert_eq!(swept.removed_blobs, 2);
        assert_eq!(
            std::fs::read_dir(store.root.join("blobs/textures"))
                .unwrap()
                .count(),
            0
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn stage_and_read_verify_digest_and_ranges() {
        let root = temp_root("blob");
        let store = AvatarStore::new(root.clone());
        std::fs::create_dir_all(store.root.join("staging/blobs")).unwrap();
        let bytes = b"avatar bytes";
        let digest = format!("sha256:{}", sha256_bytes(bytes));
        let path = format!("textures/{}.png", parse_digest(&digest).unwrap());
        let request = StageBlobRequest {
            blob_path: path.clone(),
            digest: digest.clone(),
            expected_bytes: bytes.len() as u64,
            source: BlobSource::Bytes {
                data_base64: BASE64.encode(bytes),
            },
        };
        let staged = store.stage_bytes(request.clone()).await.unwrap();
        assert!(!staged.already_present);
        assert!(store.stage_bytes(request).await.unwrap().already_present);
        let read = store
            .read_blob(ReadBlobRequest {
                blob_path: path,
                digest,
                offset: 7,
                length: 5,
            })
            .await
            .unwrap();
        assert_eq!(BASE64.decode(read.data_base64).unwrap(), b"bytes");
        let _ = std::fs::remove_dir_all(root);
    }
}
