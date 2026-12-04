//! Legacy A00M archive commands for music sharing.

use serde::Serialize;
// ===========================================================================
// .a00m package format (Ai00 Music)
//
// Bundles a generated song with its full creation context into a single ZIP
// container. Audio is encoded from WAV (32bit float, acestep_generate output)
// to FLAC (16bit PCM, lossless) using the pure-Rust `flacenc` crate. The
// original WAV on disk is left untouched.
//
// Archive layout (v1.0.0):
//   manifest.json, song.json, audio.flac, lyrics.lrc,
//   creation/{request,plan,lego_state}.json, chat.json
// ===========================================================================

/// Package a song into a `.a00m` archive.
///
/// Reads the source WAV (from `acestep_generate` output), encodes to FLAC
/// lossless 16bit PCM, then bundles with lyrics, creation context, and
/// metadata into a ZIP container.
#[tauri::command]
pub async fn acestep_package_song(
    mut request: acestep::package::PackageSongRequest,
) -> Result<acestep::package::PackageSongResult, String> {
    // v1.3.0+: generate embedding from tags + title + genre before packaging.
    // EmbeddingService runs on the desktop side (model2vec 256-dim).
    if request.embedding.is_none() {
        // Pre-generate tags if not provided, so embedding can use them.
        let tags = if let Some(t) = request.song.tags.as_ref() {
            t.clone()
        } else {
            acestep::package::generate_song_tags(
                request.creation_request.as_ref(),
                &request.song.title,
                request.song.artist.as_deref().unwrap_or(""),
                request.song.genre.as_deref().unwrap_or(""),
                0.0, // duration unknown yet, will be filled by package_song
            )
        };

        if !tags.is_empty() {
            let combined = format!(
                "{} {} {} {}",
                request.song.title,
                request.song.artist.as_deref().unwrap_or(""),
                request.song.genre.as_deref().unwrap_or(""),
                tags.join(" ")
            );
            match crate::embedding::embed_text(&combined) {
                Ok(emb) => {
                    request.embedding = Some(emb);
                    log::info!(
                        "[acestep] Generated embedding for song ({} tags)",
                        tags.len()
                    );
                }
                Err(e) => {
                    log::warn!("[acestep] Failed to generate embedding: {}", e.0);
                    // Continue without embedding — song.json will omit the field.
                }
            }
        }
    }

    // spawn_blocking: WAV read + FLAC encode + ZIP write are all CPU/IO heavy.
    tokio::task::spawn_blocking(move || {
        acestep::package::package_song(request).map_err(|e| format!("Failed to package song: {e}"))
    })
    .await
    .map_err(|e| format!("Package task panicked: {e}"))?
}

/// Unpack a `.a00m` archive to a directory.
///
/// If `outputDir` is null, defaults to `<archive_stem>/` next to the archive.
/// Returns the parsed manifest, song metadata, and creation context. Audio is
/// extracted to disk; small JSON files are loaded into memory.
///
/// `password` is required when the archive is a v1.2.0+ encrypted container
/// (magic `A00M`). For standard ZIP archives it is ignored.
#[tauri::command]
pub async fn acestep_unpack_song(
    path: String,
    output_dir: Option<String>,
    password: Option<String>,
) -> Result<acestep::package::UnpackedSong, String> {
    tokio::task::spawn_blocking(move || {
        let archive = std::path::Path::new(&path);
        let out = output_dir.map(std::path::PathBuf::from);
        acestep::package::unpack_song(archive, out.as_deref(), password.as_deref())
            .map_err(|e| format!("Failed to unpack song: {e}"))
    })
    .await
    .map_err(|e| format!("Unpack task panicked: {e}"))?
}

/// Read only the metadata (manifest + song.json) from a `.a00m` archive
/// without extracting the audio. Fast path for previewing a song library.
///
/// For v1.2.0+ encrypted containers, returns an error containing
/// "password required" — frontend should detect this and re-call
/// `acestep_read_song_meta_with_password` (or pre-check with
/// `acestep_is_archive_encrypted`).
#[tauri::command]
pub async fn acestep_read_song_meta(path: String) -> Result<acestep::package::SongMeta, String> {
    tokio::task::spawn_blocking(move || {
        let archive = std::path::Path::new(&path);
        acestep::package::read_song_meta(archive)
            .map(|(_, song)| song)
            .map_err(|e| format!("Failed to read song meta: {e}"))
    })
    .await
    .map_err(|e| format!("Read meta task panicked: {e}"))?
}

/// Read metadata from a possibly-encrypted `.a00m` archive. Same as
/// `acestep_read_song_meta` but accepts a `password` for v1.2.0+ encrypted
/// containers.
#[tauri::command]
pub async fn acestep_read_song_meta_with_password(
    path: String,
    password: Option<String>,
) -> Result<acestep::package::SongMeta, String> {
    tokio::task::spawn_blocking(move || {
        let archive = std::path::Path::new(&path);
        acestep::package::read_song_meta_with_password(archive, password.as_deref())
            .map(|(_, song)| song)
            .map_err(|e| format!("Failed to read song meta: {e}"))
    })
    .await
    .map_err(|e| format!("Read meta task panicked: {e}"))?
}

/// Check whether a `.a00m` archive is a v1.2.0+ encrypted container
/// (magic `A00M`). Returns `false` for standard ZIP archives.
#[tauri::command]
pub async fn acestep_is_archive_encrypted(path: String) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        let archive = std::path::Path::new(&path);
        Ok(acestep::package::is_archive_encrypted(archive))
    })
    .await
    .map_err(|e| format!("Is-encrypted task panicked: {e}"))?
}

/// Return the default songs output directory (`<exe_dir>/data/songs/`),
/// creating it if missing. Used by the PackageDialog to prefill the
/// output directory input.
#[tauri::command]
pub async fn acestep_get_songs_dir() -> Result<String, String> {
    let pm = ai00_x_core::infrastructure::get_path_manager_arc();
    let dir = pm.songs_dir();
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("Failed to create songs dir: {e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

/// List every `.a00m` file in the songs directory.
///
/// Returns one [`SongEntry`] per file, sorted newest-first by mtime. Each
/// entry carries filesystem info (size / mtime / encryption flag); for
/// unencrypted archives the parsed `song.json` metadata is attached. Encrypted
/// archives return `meta = null` — the frontend must prompt for a password
/// and call `acestep_read_song_meta_with_password` to view their metadata.
#[tauri::command]
pub async fn acestep_list_songs() -> Result<Vec<acestep::package::SongEntry>, String> {
    let pm = ai00_x_core::infrastructure::get_path_manager_arc();
    let dir = pm.songs_dir();
    tokio::task::spawn_blocking(move || {
        acestep::package::list_songs(&dir).map_err(|e| format!("Failed to list songs: {e}"))
    })
    .await
    .map_err(|e| format!("List songs task panicked: {e}"))?
}

/// Delete a `.a00m` file from the songs directory, together with its unpack
/// cache directory (`<songs_dir>/.cache/<stem>`).
///
/// Safety: only files *directly inside* the songs directory with the `.a00m`
/// extension may be deleted — path traversal, subdirectories and foreign
/// paths are refused. The cache cleanup is best-effort (a locked file while
/// the song is playing only logs a warning).
#[tauri::command]
pub async fn acestep_delete_song(path: String) -> Result<(), String> {
    let pm = ai00_x_core::infrastructure::get_path_manager_arc();
    let songs_dir = pm.songs_dir();
    tokio::task::spawn_blocking(move || {
        let target = std::path::Path::new(&path);

        // Extension must be .a00m
        let is_a00m = target
            .extension()
            .map(|e| e.to_string_lossy().eq_ignore_ascii_case("a00m"))
            .unwrap_or(false);
        if !is_a00m {
            return Err(format!("Not a .a00m file: {path}"));
        }

        // Must live directly inside songs_dir (canonicalized comparison).
        let parent = target
            .parent()
            .ok_or_else(|| format!("Invalid path: {path}"))?;
        let canon_parent = parent
            .canonicalize()
            .map_err(|e| format!("Failed to resolve parent dir: {e}"))?;
        let canon_songs = songs_dir
            .canonicalize()
            .map_err(|e| format!("Failed to resolve songs dir: {e}"))?;
        if canon_parent != canon_songs {
            return Err(format!("Refusing to delete file outside songs dir: {path}"));
        }

        std::fs::remove_file(target).map_err(|e| format!("Failed to delete song: {e}"))?;

        // Best-effort cache cleanup (`<songs_dir>/.cache/<stem>`).
        if let Some(stem) = target.file_stem() {
            let cache_dir = canon_songs.join(".cache").join(stem);
            if cache_dir.exists() {
                if let Err(e) = std::fs::remove_dir_all(&cache_dir) {
                    log::warn!(
                        "[acestep] failed to clean cache dir {}: {}",
                        cache_dir.display(),
                        e
                    );
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Delete song task panicked: {e}"))?
}

/// Extract just the cover image from a `.a00m` archive into `output_dir`,
/// returning the absolute path to the written cover file (or `null` when the
/// archive has no cover).
///
/// Fast path for library thumbnails: skips the (much larger) FLAC audio.
/// For encrypted v1.2.0+ containers, `password` must be non-empty.
///
/// When `password` is `None`, the current version's fixed password
/// (`passwords::current_password()`) is used automatically. This lets the
/// library view extract covers from auto-encrypted `.a00m` files without
/// exposing the password to the frontend.
#[tauri::command]
pub async fn acestep_extract_cover(
    path: String,
    output_dir: String,
    password: Option<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let archive = std::path::Path::new(&path);
        let out = std::path::Path::new(&output_dir);
        // Fall back to the current version's password for locally-packaged
        // auto-encrypted archives. Unencrypted archives ignore the password.
        let pw = password.unwrap_or_else(|| {
            String::from_utf8_lossy(acestep::passwords::current_password()).to_string()
        });
        acestep::package::extract_cover(archive, out, Some(&pw))
            .map_err(|e| format!("Failed to extract cover: {e}"))
    })
    .await
    .map_err(|e| format!("Extract cover task panicked: {e}"))?
}

/// Score a generated song's audio quality via pure-Rust signal analysis.
///
/// Reads the WAV file at `audio_path` and computes 5 objective quality
/// metrics (loudness, dynamic range, clipping, tempo stability, spectral
/// balance) plus a weighted overall score.
#[tauri::command]
pub async fn acestep_score_song(audio_path: String) -> Result<acestep::scoring::SongScore, String> {
    tokio::task::spawn_blocking(move || {
        let path = std::path::Path::new(&audio_path);
        acestep::scoring::score_audio(path).map_err(|e| format!("Scoring failed: {e}"))
    })
    .await
    .map_err(|e| format!("Score song task panicked: {e}"))?
}

// ===========================================================================
// v0x51 chunked encryption inspection / streaming commands
// ===========================================================================

/// DTO for a single block index entry (mirrors
/// [`acestep::chunked_crypto::BlockIndexEntry`]).
///
/// `nonce` and `block_aad_hash` are base64-encoded because they are small
/// fixed-length byte arrays (12 bytes each) — base64 keeps the JSON payload
/// compact and human-readable during debugging.
#[derive(Debug, Clone, Serialize)]
pub struct BlockIndexEntryDto {
    /// Absolute offset of this block's ciphertext (excluding the 16-byte tag)
    /// within the A00MPayload ciphertext region.
    pub offset: u32,
    /// Ciphertext length in bytes (excluding the 16-byte tag).
    pub length: u32,
    /// Algorithm ID (1 = AES-256-GCM, 2 = ChaCha20-Poly1305).
    pub algo_id: u8,
    /// Key ID (= password_version, redundant for diagnostics).
    pub key_id: u8,
    /// Flag bits. Bit 0 = is_decoy.
    pub flags: u8,
    /// Whether this block is a decoy (random ciphertext, undecryptable).
    pub is_decoy: bool,
    /// Base64-encoded per-block random nonce (12 bytes).
    pub nonce_base64: String,
    /// Base64-encoded truncated SHA-256 used as part of the AAD (12 bytes).
    pub block_aad_hash_base64: String,
}

impl From<&acestep::chunked_crypto::BlockIndexEntry> for BlockIndexEntryDto {
    fn from(e: &acestep::chunked_crypto::BlockIndexEntry) -> Self {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        Self {
            offset: e.offset,
            length: e.length,
            algo_id: e.algo_id,
            key_id: e.key_id,
            flags: e.flags,
            is_decoy: e.is_decoy(),
            nonce_base64: STANDARD.encode(e.nonce),
            block_aad_hash_base64: STANDARD.encode(e.block_aad_hash),
        }
    }
}

/// DTO for the chunk index of a v0x51 shareable FLAC file.
#[derive(Debug, Clone, Serialize)]
pub struct ChunkIndexDto {
    pub chunk_size: u32,
    pub block_count: u32,
    pub real_block_count: u32,
    pub decoy_ratio_permil: u16,
    pub entries: Vec<BlockIndexEntryDto>,
}

impl From<&acestep::chunked_crypto::ChunkIndex> for ChunkIndexDto {
    fn from(idx: &acestep::chunked_crypto::ChunkIndex) -> Self {
        Self {
            chunk_size: idx.chunk_size,
            block_count: idx.block_count,
            real_block_count: idx.real_block_count,
            decoy_ratio_permil: idx.decoy_ratio_permil,
            entries: idx.entries.iter().map(BlockIndexEntryDto::from).collect(),
        }
    }
}

/// Read the chunk index from a v0x51 shareable FLAC file (`.flac` produced by
/// `write_flac_preview_container_chunked`).
///
/// Returns `Ok(None)` when:
/// - The file has no A00X APPLICATION block.
/// - The file is v0x50 (uses whole-file AES-256 ZIP, no chunk index).
///
/// Frontend uses this to plan streaming downloads: the index tells the client
/// which blocks are real vs decoy and their byte offsets in the ciphertext
/// region (used to compute HTTP Range headers for Phase D/E).
#[tauri::command]
pub async fn acestep_read_chunk_index(path: String) -> Result<Option<ChunkIndexDto>, String> {
    tokio::task::spawn_blocking(move || {
        let flac_bytes =
            std::fs::read(&path).map_err(|e| format!("Failed to read FLAC file '{path}': {e}"))?;
        acestep::flac_container::read_chunk_index(&flac_bytes)
            .map(|opt| opt.as_ref().map(ChunkIndexDto::from))
            .map_err(|e| format!("Failed to read chunk index: {e}"))
    })
    .await
    .map_err(|e| format!("Read chunk index task panicked: {e}"))?
}

/// Decrypt a contiguous range of real blocks `[block_start..=block_end]` from
/// a v0x51 shareable FLAC file.
///
/// `block_start` and `block_end` are **real-block indices** (0-based, ignoring
/// decoy blocks). `block_end` is inclusive.
///
/// Returns the decrypted bytes as a **base64-encoded string** (Tauri IPC does
/// not efficiently transport large `Vec<u8>`; base64 keeps the JSON payload
/// self-contained for testing and small ranges. For full-song streaming, the
/// frontend should call this multiple times with smaller ranges or use the
/// future Phase D streaming proxy endpoint).
///
/// # Errors
///
/// Returns an error string when:
/// - The file path cannot be read.
/// - The file has no A00X APPLICATION block.
/// - The file is v0x50 (no chunked encryption).
/// - The block range is empty or out of bounds.
/// - Any block's AEAD tag fails to verify (wrong password or tampered).
#[tauri::command]
pub async fn acestep_decrypt_block_range(
    path: String,
    password: String,
    block_start: u32,
    block_end: u32,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let flac_bytes =
            std::fs::read(&path).map_err(|e| format!("Failed to read FLAC file '{path}': {e}"))?;
        let plaintext = acestep::flac_container::decrypt_block_range(
            &flac_bytes,
            password.as_bytes(),
            block_start,
            block_end,
        )
        .map_err(|e| format!("Failed to decrypt block range: {e}"))?;
        Ok(STANDARD.encode(&plaintext))
    })
    .await
    .map_err(|e| format!("Decrypt block range task panicked: {e}"))?
}

/// Edit the metadata of an existing `.a00m` archive in place.
///
/// Only `song.json`, `manifest.json` (cover field), and the cover image are
/// rewritten — the audio FLAC and creation context bytes are copied verbatim,
/// so there is no lossy re-encoding. Encrypted archives are re-encrypted with
/// the same password after editing. The original file is atomically replaced.
///
/// # Parameters
///
/// - `path`: absolute path to the `.a00m` file.
/// - `password`: user password (required for encrypted archives; ignored for
///   standard ZIP archives).
/// - `updates`: JSON object with optional `title` / `artist` / `album` /
///   `genre` / `coverPath` fields. `null`/absent fields are left unchanged.
#[tauri::command]
pub async fn acestep_update_song_meta(
    path: String,
    password: Option<String>,
    updates: serde_json::Value,
) -> Result<(), String> {
    let updates: acestep::package::SongMetaUpdates =
        serde_json::from_value(updates).map_err(|e| format!("Invalid updates payload: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let archive_path = std::path::Path::new(&path);
        acestep::package::update_song_meta(archive_path, password.as_deref(), updates)
            .map_err(|e| format!("Failed to update song meta: {e}"))
    })
    .await
    .map_err(|e| format!("Update meta task panicked: {e}"))?
}
