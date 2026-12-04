#!/usr/bin/env node
/**
 * pack-runtime.mjs
 *
 * Collects locally-built runtime DLLs into `target/release/runtime/` for
 * bundling into the installer. Core principle: "build what you can compile,
 * package it with the app" — no runtime download for these components.
 *
 * Source → Destination layout (matches `inference::runtime::init` lookups):
 *   .llama-build/bin/Release/llama.dll            → runtime/llama/<ver>-<backend>/llama.dll
 *   .llama-build/bin/Release/ggml-*.dll           → runtime/gguf/ggml-*.dll        (shared)
 *   .llama-build/bin/Release/qwen3_fa.dll         → runtime/gguf/qwen3_fa.dll
 *
 * onnxruntime is NOT compiled from source (compiling ONNX Runtime takes 1-2h
 * and is impractical). It is pre-downloaded from the official GitHub release
 * and bundled with the app. llama + ggml + qwen3_fa are compiled
 * from source and collected below.
 *
 * onnxruntime-<os>-<arch>-<ver>.zip/tgz (downloaded)     → runtime/onnx/<ver>/onnxruntime.*
 *
 * CUDA runtime (cudart/cublas/cublasLt) is a CUDA Toolkit dependency that is
 * NOT part of the local llama build output. It is downloaded from the official
 * llama.cpp release asset `cudart-llama-bin-win-cuda-<ver>-x64.zip` (built
 * with the same CUDA toolchain) into runtime/llama/<ver>-cuda-<x.y>/.
 */
import { existsSync, readdirSync, mkdirSync, copyFileSync, rmSync, statSync, readFileSync, createWriteStream, cpSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join, basename, resolve } from 'path';
import { spawnSync } from 'child_process';
import { pipeline } from 'stream/promises';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const TARGET = join(ROOT, 'target');
const RELEASE = join(TARGET, 'release');
const RUNTIME = join(RELEASE, 'runtime');

const VERSIONS = {
  llama: readFileSync(join(ROOT, 'llama-version.txt'), 'utf8').trim(),
  onnx: '1.23.2',
};

const DLL_EXTS = ['.dll', '.so', '.dylib'];

// GitHub mirrors (kept in sync with inference::runtime::downloader).
const GITHUB_MIRRORS = [
  '',
  'https://ghproxy.net',
  'https://mirror.ghproxy.com',
  'https://gh-proxy.com',
];

// Download a GitHub URL to a file, falling back through mirrors when either
// the connection or the streamed transfer is terminated mid-flight.
async function downloadWithMirrors(originalUrl, destPath) {
  let lastErr = 'no mirrors available';
  for (const mirror of GITHUB_MIRRORS) {
    const url = mirror ? `${mirror}/${originalUrl}` : originalUrl;
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok || !res.body) {
        lastErr = `HTTP ${res.status} for ${url}`;
        continue;
      }
      await pipeline(res.body, createWriteStream(destPath));
      log(`downloaded via ${mirror || 'direct github'}`);
      return;
    } catch (e) {
      lastErr = `${url}: ${e.message}`;
      log(`WARN: mirror failed (${lastErr}), trying next...`);
      rmSync(destPath, { force: true });
    }
  }
  throw new Error(lastErr);
}

function log(msg) {
  console.log(`[pack-runtime] ${msg}`);
}

function isLlamaFile(name) {
  return isLibFile(name) || name === 'llama-server' || name === 'llama-server.exe';
}

function isLibFile(name) {
  return DLL_EXTS.some((ext) => name.endsWith(ext)) || /\.so(?:\.\d+)+$/.test(name);
}

// Prune non-library artifacts (pdb/lib) from a runtime subdir tree.
// Keeps `.active_backend` marker files (written by the runtime).
function pruneNonLibs(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneNonLibs(full);
      // Remove emptied subdirectories (e.g. onnx's `lib/` after .lib pruned).
      if (existsSync(full) && readdirSync(full).length === 0) {
        rmSync(full, { recursive: true, force: true });
        log(`pruned empty dir ${full.replace(ROOT + '\\', '')}`);
      }
    } else if (['.active_backend', '.prebuilt-release'].includes(entry.name)) {
      // preserve runtime state marker
      continue;
    } else if (!isLlamaFile(entry.name)) {
      rmSync(full, { force: true });
      log(`pruned ${full.replace(ROOT + '\\', '')}`);
    }
  }
}

function copyLib(src, dst) {
  if (!existsSync(src)) {
    log(`! missing source: ${src}`);
    return false;
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(src, dst);
  log(`copied ${basename(src)} (${Math.round(statSync(src).size / 1024 / 1024 * 10) / 10} MB)`);
  return true;
}

function resolveLlamaBackend() {
  return process.env.LLAMA_BACKEND || ({ win32: 'vulkan', linux: 'cpu', darwin: 'metal' })[process.platform];
}

async function stageLlama(backend, target) {
  const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
  const platform = { win32: 'win', linux: 'ubuntu', darwin: 'macos' }[process.platform];
  const variant = platform === 'macos' || (platform === 'ubuntu' && backend === 'cpu') ? '' : `-${backend}`;
  const ext = platform === 'win' ? 'zip' : 'tar.gz';
  const library = { win: 'llama.dll', ubuntu: 'libllama.so', macos: 'libllama.dylib' }[platform];
  const filename = `llama-${VERSIONS.llama}-bin-${platform}${variant}-${arch}.${ext}`;
  const supplied = process.env.LLAMA_PREBUILT_DIR;
  const stamp = join(target, '.prebuilt-release');
  if (!supplied && existsSync(stamp) && readFileSync(stamp, 'utf8') === filename && existsSync(join(target, library)) && existsSync(join(target, platform === 'win' ? 'llama-server.exe' : 'llama-server'))) return;

  const tmp = join(RUNTIME, 'llama', '.llama-download');
  mkdirSync(tmp, { recursive: true });
  try {
    let source = supplied && resolve(supplied);
    if (!source) {
      const archive = join(tmp, filename);
      await downloadWithMirrors(`https://github.com/ggml-org/llama.cpp/releases/download/${VERSIONS.llama}/${filename}`, archive);
      const extracted = join(tmp, 'extract');
      mkdirSync(extracted, { recursive: true });
      runTar(['-xf', archive, '-C', extracted]);
      const mainLibrary = collectLibFiles(extracted).find(file => basename(file) === library);
      if (!mainLibrary) throw new Error(`Missing ${library} in ${filename}`);
      source = dirname(mainLibrary);
    }
    if (!existsSync(join(source, library))) throw new Error(`Missing ${library} in ${source}`);
    for (const file of readdirSync(source).filter(isLlamaFile)) {
      if (resolve(source) !== resolve(target)) copyLib(join(source, file), join(target, file));
    }
    if (!supplied) writeFileSync(stamp, filename);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}


async function main() {
  mkdirSync(RUNTIME, { recursive: true });

  const pack = process.argv.includes('--pack-zip');
  const backends = !pack || process.env.LLAMA_PREBUILT_DIR ? [resolveLlamaBackend()]
    : process.platform === 'darwin' ? ['metal']
    : process.platform === 'win32' && process.arch === 'x64' ? ['cuda-12.4', 'vulkan', 'cpu']
    : process.platform === 'linux' ? ['vulkan', 'cpu'] : ['cpu'];
  // ── 3. onnxruntime: pre-download official release (not compiled) ──
  // ONNX Runtime is too large / slow to compile from source; download the
  // official prebuilt release and extract only the shared library into
  // runtime/onnx/<ver>/. Skip if already present.
  await downloadOnnxRuntime();


  // ── 4. onnxruntime / llama / gguf: prune non-libs ───────────
  // Keep any existing .active_backend marker file (runtime writes it).
  pruneNonLibs(join(RUNTIME, 'onnx'));
  pruneNonLibs(join(RUNTIME, 'llama'));
  pruneNonLibs(join(RUNTIME, 'gguf'));

  log('done. runtime assembled at ' + RUNTIME);

  // ── 5. optional: pack the assembled runtime into a distributable zip ──
  // `--pack-zip` produces dist/runtime-<os>-<arch>-<segment>.zip (contents at
  // zip root) for the split-installer first-run download channel. The
  // platform tag keeps windows/linux/macos runtimes distinct — the manifest
  // (resources-manifest-<os>-<arch>.json) points each platform at its zip.
  for (const backend of backends) {
    const segment = backend === 'metal' ? VERSIONS.llama : `${VERSIONS.llama}-${backend}`;
    const target = join(RUNTIME, 'llama', segment);
    await stageLlama(backend, target);
    await downloadCudaRuntime(backend, target);
    if (pack) packRuntimeZip(segment, target);
  }
}

// Tauri-style platform id (matches std::env::consts::{OS, ARCH} consumed by
// resource_manager.rs): windows-x86_64 / linux-x86_64 / darwin-aarch64 …
function platformId() {
  const os = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
  return `${os}-${arch}`;
}

// Zip the assembled runtime dir (resolving a possible junction) into
// dist/runtime-<platform>-<segment>.zip via scripts/zip-dir.mjs.
function packRuntimeZip(segment, target) {
  const dist = join(ROOT, 'dist');
  mkdirSync(dist, { recursive: true });
  const dest = join(dist, `runtime-${platformId()}-${segment}.zip`);
  const staging = join(dist, '.runtime-package');
  rmSync(staging, { recursive: true, force: true });
  cpSync(target, join(staging, 'llama', segment), { recursive: true, dereference: true });
  const onnx = join(RUNTIME, 'onnx', VERSIONS.onnx);
  if (existsSync(onnx)) cpSync(onnx, join(staging, 'onnx', VERSIONS.onnx), { recursive: true, dereference: true });
  const realRuntime = staging;
  const r = spawnSync(
    process.execPath,
    [join(__dirname, 'zip-dir.mjs'), realRuntime, dest],
    { stdio: 'inherit' }
  );
  rmSync(staging, { recursive: true, force: true });
  if (r.error || r.status !== 0) {
    log(`WARN: runtime zip packing failed (${r.error ? r.error.message : `exit ${r.status}`})`);
    process.exit(1);
  }
}

// ── onnxruntime predownload ─────────────────────────────────────────
// Official naming: onnxruntime-<os>-<arch>-<ver>.zip (win) / .tgz (linux/osx).
// Download from the official GitHub release, extract the shared lib into
// runtime/onnx/<ver>/. Uses system `tar` (bsdtar) which handles zip/tgz.
// Mirrors the lookup in inference::runtime::downloader::download_onnx_runtime.
function onnxPlatform() {
  const os =
    process.platform === 'win32' ? 'win'
    : process.platform === 'darwin' ? 'osx'
    : process.platform === 'linux' ? 'linux'
    : null;
  const arch =
    process.arch === 'x64' ? 'x64'
    : process.arch === 'arm64' ? 'arm64'
    : null;
  return os && arch ? { os, arch, ext: os === 'win' ? 'zip' : 'tgz' } : null;
}

function runTar(args, cwd) {
  // Prefer the Windows built-in bsdtar (handles zip+tgz). A MSYS/Git-Bash
  // GNU tar on PATH cannot read zip and misparses "C:\..." as host:path.
  const tarExe =
    process.platform === 'win32' && existsSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'))
      ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
  const r = spawnSync(tarExe, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error) throw new Error(`tar error: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`tar exited ${r.status}`);
}

async function downloadOnnxRuntime() {
  const url = 'https://github.com/microsoft/onnxruntime/releases/download';
  const ver = VERSIONS.onnx;
  const ortDir = join(RUNTIME, 'onnx', ver);
  const libName =
    process.platform === 'win32' ? 'onnxruntime.dll'
    : process.platform === 'darwin' ? 'libonnxruntime.dylib'
    : 'libonnxruntime.so';

  if (existsSync(join(ortDir, libName))) {
    log(`onnxruntime ${ver} already present, skipping download`);
    return;
  }

  const plat = onnxPlatform();
  if (!plat) {
    log(`WARN: unsupported platform ${process.platform}/${process.arch}, onnxruntime not downloaded`);
    return;
  }

  const filename = `onnxruntime-${plat.os}-${plat.arch}-${ver}.${plat.ext}`;
  const targetUrl = `${url}/v${ver}/${filename}`;
  const tmpDir = join(RUNTIME, 'onnx', '.onnx-download');
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  const archive = join(tmpDir, filename);

  log(`Downloading onnxruntime ${ver} (${plat.os}-${plat.arch})...`);
  try {
    const res = await fetch(targetUrl, { redirect: 'follow' });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} for ${targetUrl}`);
    }
    await pipeline(res.body, createWriteStream(archive));
  } catch (e) {
    log(`WARN: onnxruntime download failed (${e.message}). TTS will require a manual runtime.`);
    rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  // Extract the shared lib into runtime/onnx/<ver>/. The archive has a
  // top-level dir `onnxruntime-<os>-<arch>-<ver>/lib/<libName>`; strip it.
  const extractDir = join(tmpDir, 'extract');
  mkdirSync(extractDir, { recursive: true });
  try {
    runTar(plat.ext === 'zip' ? ['-xf', archive, '-C', extractDir] : ['-xzf', archive, '-C', extractDir]);
  } catch (e) {
    log(`WARN: onnxruntime extract failed (${e.message}); TTS will require a manual runtime.`);
    rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  // Copy all shared libs (onnxruntime.dll + providers_shared.dll, etc.) into
  // runtime/onnx/<ver>/, mirroring the runtime downloader's full `lib/`
  // extraction. `onnxruntime_providers_shared.dll` is required for the CUDA
  // execution provider used by TTS.
  const found = collectLibFiles(extractDir);
  if (found.length === 0) {
    log(`WARN: no shared libs found in onnxruntime archive; TTS will require a manual runtime.`);
    rmSync(tmpDir, { recursive: true, force: true });
    return;
  }
  mkdirSync(ortDir, { recursive: true });
  for (const src of found) {
    copyFileSync(src, join(ortDir, basename(src)));
    log(`  onnx lib ${basename(src)} (${Math.round(statSync(src).size / 1024 / 1024 * 10) / 10} MB)`);
  }
  rmSync(tmpDir, { recursive: true, force: true });
}

// ── CUDA runtime predownload ───────────────────────────────────────
// Windows CUDA backends need cudart64_*.dll + cublas64_*.dll (+cublasLt)
// next to ggml-cuda.dll. Download the official llama.cpp cudart bundle
// `cudart-llama-bin-win-cuda-<x.y>-x64.zip` for the SAME llama version and
// backend, extract its DLLs into runtime/llama/<ver>-cuda-<x.y>/. Skip when
// the cudart DLL is already present.
async function downloadCudaRuntime(backend, llamaTarget) {
  if (process.platform !== 'win32' || !backend.startsWith('cuda-')) {
    return;
  }

  // Detect an existing cudart for this CUDA major (cudart64_12.dll / 13 ...).
  const cudaMajor = backend.split('-')[1]?.split('.')[0];
  const cudartName = `cudart64_${cudaMajor}.dll`;
  if (existsSync(join(llamaTarget, cudartName))) {
    log(`CUDA runtime (${cudartName}) already present, skipping download`);
    return;
  }

  const filename = `cudart-llama-bin-win-${backend}-x64.zip`;
  const targetUrl = `https://github.com/ggml-org/llama.cpp/releases/download/${VERSIONS.llama}/${filename}`;
  const tmpDir = join(RUNTIME, 'llama', '.cuda-download');
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  const archive = join(tmpDir, filename);

  log(`Downloading CUDA runtime for ${backend} from official llama.cpp release...`);
  try {
    await downloadWithMirrors(targetUrl, archive);
  } catch (e) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }

  const extractDir = join(tmpDir, 'extract');
  mkdirSync(extractDir, { recursive: true });
  try {
    runTar(['-xf', archive, '-C', extractDir]);
  } catch (e) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }

  // The archive holds only the CUDA runtime DLLs (cudart/cublas/cublasLt...).
  const found = collectLibFiles(extractDir);
  if (found.length === 0) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('No shared libraries found in CUDA runtime archive');
  }
  mkdirSync(llamaTarget, { recursive: true });
  for (const src of found) {
    copyFileSync(src, join(llamaTarget, basename(src)));
    log(`  cuda lib ${basename(src)} (${Math.round(statSync(src).size / 1024 / 1024 * 10) / 10} MB)`);
  }
  rmSync(tmpDir, { recursive: true, force: true });
}

function collectLibFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (isLibFile(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

main().catch((e) => {
  console.error('[pack-runtime] fatal:', e);
  process.exit(1);
});
