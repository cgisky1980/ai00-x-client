import { createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';
import type { Zippable } from 'fflate';
import sharp from 'sharp';
import {
  assertAssetRef, assertPackManifest, assertPackRef, avatarGraphRevision, canonicalJson,
  isSafeBlobPath, stableAssetKey, stablePackKey, validateClipIndexEntry,
} from 'aa-avatar-contracts';
import type { AssetRef, PackManifest, PackRef } from 'aa-avatar-contracts';
import { safeRelativePath } from './source.js';

export interface ValidationReport {
  ok: boolean;
  outputRoot: string;
  counts: { packs: number; byType: Record<string, number>; assets: number; blobs: number; orphanBlobs: number; clipEntries: number; errors: number };
  errors: string[];
}

function fileDigest(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

async function readJson(root: string, relative: string): Promise<unknown> {
  safeRelativePath(relative);
  const absolute = path.resolve(root, relative);
  if (!inside(root, absolute)) throw new Error(`Path escapes output root: ${relative}`);
  return JSON.parse(await readFile(absolute, 'utf8'));
}

function validateMetadataRefs(value: unknown, errors: string[], label: string): void {
  const ancestors = new Set<object>();
  const visit = (entry: unknown): void => {
    if (entry === null || typeof entry !== 'object') return;
    if (ancestors.has(entry)) {
      errors.push(`${label}: circular metadata`);
      return;
    }
    ancestors.add(entry);
    if (!Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      if (typeof record.packageId === 'string' && typeof record.version === 'string' && typeof record.revision === 'string') {
        if (typeof record.assetId === 'string') {
          const result = validateAsset(record);
          if (!result.ok) errors.push(`${label}: ${result.errors.join('; ')}`);
        } else {
          const result = validateRef(record);
          if (!result.ok) errors.push(`${label}: ${result.errors.join('; ')}`);
        }
      }
    }
    for (const child of Object.values(entry)) visit(child);
    ancestors.delete(entry);
  };
  visit(value);
}

function validateRef(value: unknown): { ok: true } | { ok: false; errors: string[] } {
  // Kept as a small adapter so metadata uses the same contract validator as manifests.
  try {
    assertPackRef(value);
    return { ok: true };
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

function validateAsset(value: unknown): { ok: true } | { ok: false; errors: string[] } {
  try {
    assertAssetRef(value);
    return { ok: true };
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

function validateSharedClipDocument(value: unknown, label: string, errors: string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${label} must be a JSON object`);
    return;
  }
  const source = value as Record<string, unknown>;
  if (source.schemaVersion !== 1) errors.push(`${label}.schemaVersion must be 1`);
  for (const field of ['name', 'sourceView'] as const) {
    if (typeof source[field] !== 'string' || source[field].length === 0) errors.push(`${label}.${field} must be a non-empty string`);
  }
  if (source.available !== false && (typeof source.duration !== 'number' || !Number.isFinite(source.duration) || source.duration <= 0)) errors.push(`${label}.duration must be positive`);
  if (source.available === false) {
    if (source.duration !== 0) errors.push(`${label}.duration must be zero for an unavailable clip`);
    if (typeof source.missingReason !== 'string' || source.missingReason.length === 0) errors.push(`${label}.missingReason must be a non-empty string`);
  }
  if (typeof source.fps !== 'number' || !Number.isFinite(source.fps) || source.fps <= 0) errors.push(`${label}.fps must be positive`);
  if (typeof source.loop !== 'boolean') errors.push(`${label}.loop must be boolean`);
  for (const field of ['heldTracks', 'bodySort'] as const) {
    const tracks = source[field];
    if (tracks === undefined) continue;
    if (!tracks || typeof tracks !== 'object' || Array.isArray(tracks)) {
      errors.push(`${label}.${field} must be an object`);
      continue;
    }
    for (const [clip, viewsValue] of Object.entries(tracks)) {
      if (!viewsValue || typeof viewsValue !== 'object' || Array.isArray(viewsValue)) {
        errors.push(`${label}.${field}.${clip} must be an object`);
        continue;
      }
      for (const [view, handsValue] of Object.entries(viewsValue)) {
        if (view !== 'F' && view !== 'B' && view !== 'S') errors.push(`${label}.${field}.${clip} view must be F, B, or S`);
        if (!handsValue || typeof handsValue !== 'object' || Array.isArray(handsValue)) errors.push(`${label}.${field}.${clip}.${view} must be an object`);
      }
    }
  }
  const deform = source.deformTracks;
  if (deform !== undefined) {
    if (!deform || typeof deform !== 'object' || Array.isArray(deform)) {
      errors.push(`${label}.deformTracks must be an object`);
    } else {
      const document = deform as Record<string, unknown>;
      if (document.version !== 1) errors.push(`${label}.deformTracks.version must be 1`);
      if (!Array.isArray(document.tracks)) {
        errors.push(`${label}.deformTracks.tracks must be an array`);
      } else {
        const meshes = new Set<string>();
        document.tracks.forEach((value, index) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            errors.push(`${label}.deformTracks.tracks[${index}] must be an object`);
            return;
          }
          const track = value as Record<string, unknown>;
          if (typeof track.mesh !== 'string' || track.mesh.length === 0) errors.push(`${label}.deformTracks.tracks[${index}].mesh must be a non-empty string`);
          else if (meshes.has(track.mesh)) errors.push(`${label}.deformTracks has duplicate mesh ${track.mesh}`);
          else meshes.add(track.mesh);
          if (typeof track.v !== 'number' || !Number.isInteger(track.v) || track.v <= 0) errors.push(`${label}.deformTracks.tracks[${index}].v must be a positive integer`);
          if (!Array.isArray(track.k) || track.k.length === 0) errors.push(`${label}.deformTracks.tracks[${index}].k must be a non-empty array`);
        });
      }
    }
  }
}

function validateRuntimeMetadata(manifest: PackManifest, metadata: unknown, errors: string[], label: string): void {
  if (manifest.type !== 'outfit') return;
  const source = metadata as Record<string, unknown>;
  const slot = typeof source.slot === 'string' ? source.slot : '';
  const style = typeof source.style === 'string' ? source.style : '';
  if (!slot || !style) errors.push(`${label}: outfit metadata requires non-empty slot and style`);
  const views = source.views;
  if (!views || typeof views !== 'object' || Array.isArray(views) || Object.keys(views).length === 0) {
    errors.push(`${label}: outfit metadata requires non-empty views`);
  }
  const assetIds = new Set(manifest.assets.map(asset => asset.assetId));
  const meshKeys = new Set<string>();
  const validateMesh = (value: unknown, direction: string, meshSlot: string, meshLabel: string): void => {
    const view = value as Record<string, unknown>;
    const mesh = view?.mesh;
    if (!mesh || typeof mesh !== 'object' || Array.isArray(mesh)) {
      errors.push(`${meshLabel} must be an object`);
      return;
    }
    const entry = mesh as Record<string, unknown>;
    const key = `${meshSlot}|${style}|${direction}`;
    if (view.meshKey !== key) errors.push(`${label}: outfit mesh key mismatch for ${meshSlot}/${style}/${direction}`);
    if (meshKeys.has(key)) errors.push(`${label}: duplicate outfit mesh key ${key}`);
    meshKeys.add(key);
    if (!Array.isArray(entry.verts) || entry.verts.length === 0) errors.push(`${meshLabel}.verts must not be empty`);
    if (!Array.isArray(entry.tris) || entry.tris.length === 0 || entry.tris.length % 3 !== 0) errors.push(`${meshLabel}.tris must contain triangles`);
    if (typeof entry.meshAssetId !== 'string' || !entry.meshAssetId) errors.push(`${meshLabel}.meshAssetId must be a non-empty string`);
    else if (!assetIds.has(entry.meshAssetId)) errors.push(`${meshLabel}.meshAssetId is absent from manifest assets`);
    if (entry.mask !== undefined) {
      if (typeof entry.maskAssetId !== 'string' || !entry.maskAssetId) errors.push(`${meshLabel}.maskAssetId must be a non-empty string`);
      else if (!assetIds.has(entry.maskAssetId)) errors.push(`${meshLabel}.maskAssetId is absent from manifest assets`);
    } else if (entry.maskAssetId !== undefined) {
      errors.push(`${meshLabel} has a mask asset without mask geometry`);
    }
  };
  if (views && typeof views === 'object' && !Array.isArray(views)) {
    for (const [direction, value] of Object.entries(views)) {
      validateMesh(value, direction, slot, `${label}: outfit.metadata.views.${direction}.mesh`);
    }
  }
  if (source.companionViews !== undefined) {
    if (!source.companionViews || typeof source.companionViews !== 'object' || Array.isArray(source.companionViews)) {
      errors.push(`${label}: outfit.metadata.companionViews must be an object`);
    } else {
      const expected = slot === 'Bottom' ? 'BottomBack' : slot === 'Hair' ? 'HairBack' : undefined;
      for (const [companionSlot, directions] of Object.entries(source.companionViews)) {
        if (companionSlot !== expected) errors.push(`${label}: ${slot}/${style} cannot own companion slot ${companionSlot}`);
        if (!directions || typeof directions !== 'object' || Array.isArray(directions)) {
          errors.push(`${label}: companion views for ${companionSlot} must be an object`);
          continue;
        }
        for (const [direction, value] of Object.entries(directions)) {
          validateMesh(value, direction, companionSlot, `${label}: outfit.metadata.companionViews.${companionSlot}.${direction}.mesh`);
        }
      }
    }
  }
}

export function assertBootstrapCoverage(
  registry: { packs: Array<{ ref: PackRef; bootstrap: boolean }> },
  bootstrap: { packs: PackRef[]; graph: PackRef[] },
): void {
  const selected = new Set(registry.packs.filter(pack => pack.bootstrap).map(pack => stablePackKey(pack.ref)));
  const required = new Set([...bootstrap.packs, ...bootstrap.graph].map(stablePackKey));
  for (const key of required) {
    if (!selected.has(key)) throw new Error(`Bootstrap export is missing required pack: ${key}`);
  }
}

export async function validateOutput(outputRoot: string): Promise<ValidationReport> {
  const root = path.resolve(outputRoot);
  const errors: string[] = [];
  const registry = await readJson(root, 'registry.json') as {
    schemaVersion: number; release: string; packs: Array<{ type: string; name: string; ref: PackRef; path: string; bootstrap: boolean }>;
  };
  if (registry.schemaVersion !== 1 || !Array.isArray(registry.packs)) throw new Error('Invalid registry.json');
  const manifests = new Map<string, { manifest: PackManifest; metadata: unknown; relative: string }>();
  const byType: Record<string, number> = {};
  let assetCount = 0;
  let clipEntries = 0;
  const referencedBlobs = new Map<string, string>();
  const referencedAssets = new Map<string, AssetRef>();
  try {
    for (const entry of registry.packs) {
      safeRelativePath(entry.path);
      const manifest = await readJson(root, entry.path) as PackManifest;
      const metadataRelative = path.posix.join(path.posix.dirname(entry.path), 'metadata.json');
      const metadataBytes = await readFile(path.join(root, metadataRelative));
      const metadata: unknown = JSON.parse(metadataBytes.toString('utf8'));
      assertPackManifest(manifest);
      const metadataBlobs = Object.entries(manifest.externalBlobs).filter(([blobPath]) => blobPath.startsWith('metadata/'));
      if (metadataBlobs.length !== 1) errors.push(`${entry.path}: manifest must declare exactly one metadata blob`);
      else {
        const [metadataBlobPath, metadataDigest] = metadataBlobs[0];
        if (fileDigest(metadataBytes) !== metadataDigest) errors.push(`${entry.path}: metadata digest mismatch`);
        const pooled = await readFile(path.join(root, metadataBlobPath));
        if (fileDigest(pooled) !== metadataDigest || !pooled.equals(metadataBytes)) errors.push(`${entry.path}: pooled metadata mismatch`);
      }
      assertPackRef(entry.ref);
      if (stablePackKey(manifest.package) !== stablePackKey(entry.ref)) errors.push(`Registry ref mismatch: ${entry.path}`);
      if (manifest.type !== entry.type || manifest.package.packageId !== entry.ref.packageId) errors.push(`Registry identity mismatch: ${entry.path}`);
      const key = stablePackKey(manifest.package);
      if (manifests.has(key)) errors.push(`Duplicate pack revision: ${key}`);
      manifests.set(key, { manifest, metadata, relative: entry.path });
      byType[manifest.type] = (byType[manifest.type] ?? 0) + 1;
      assetCount += manifest.assets.length;
      for (const asset of manifest.assets) {
        assertAssetRef(asset);
        const assetKey = stableAssetKey(asset);
        const previous = referencedAssets.get(assetKey);
        if (previous && canonicalJson(previous) !== canonicalJson(asset)) errors.push(`Conflicting asset identity: ${assetKey}`);
        referencedAssets.set(assetKey, asset);
        for (const variant of asset.variants) {
          const extension = variant.mediaType === 'image/webp' ? 'webp' : 'png';
          const relative = `textures/${variant.digest.slice(7)}.${extension}`;
          referencedBlobs.set(relative, variant.digest);
        }
      }
      for (const [relative, encoded] of Object.entries(manifest.externalBlobs)) {
        if (!isSafeBlobPath(relative)) errors.push(`Unsafe blob path: ${relative}`);
        referencedBlobs.set(relative, encoded);
      }
      validateMetadataRefs(metadata, errors, entry.path);
      validateRuntimeMetadata(manifest, metadata, errors, entry.path);
      if (manifest.type === 'action-family') {
        const entries = (metadata as { entries?: unknown[] }).entries ?? [];
        clipEntries += entries.length;
        for (const clipEntry of entries) {
          const result = validateClipIndexEntry(clipEntry);
          if (!result.ok) errors.push(`${entry.path}: ${result.errors.join('; ')}`);
        }
      }
    }
    const packageIds = new Set([...manifests.values()].map(entry => entry.manifest.package.packageId));
    for (const { manifest, relative } of manifests.values()) {
      for (const edge of [...manifest.dependencies, ...(manifest.links ?? [])]) {
        if (!packageIds.has(edge.packageId)) errors.push(`${relative}: required graph package is absent from registry: ${edge.packageId}`);
      }
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  try {
    const bootstrap = await readJson(root, 'bootstrap.json') as { root: PackRef; packs: PackRef[]; graph: PackRef[]; blobs: string[]; selection: unknown };
    for (const ref of [...bootstrap.packs, ...(bootstrap.graph ?? [])]) {
      assertPackRef(ref);
      if (!manifests.has(stablePackKey(ref))) errors.push(`Bootstrap pack is absent from registry: ${stablePackKey(ref)}`);
    }
    for (const blob of bootstrap.blobs) if (!referencedBlobs.has(blob)) errors.push(`Bootstrap blob is absent from registry: ${blob}`);
    const selection = bootstrap.selection as { root?: PackRef; slots?: Record<string, AssetRef>; graphRevision?: string };
    if (Array.isArray(bootstrap.graph)) {
      const graphKeys = new Set(bootstrap.graph.map(stablePackKey));
      const reachable = new Set<string>();
      const queue = [bootstrap.root];
      while (queue.length > 0) {
        const ref = queue.shift()!;
        const key = stablePackKey(ref);
        if (reachable.has(key)) continue;
        reachable.add(key);
        const manifest = manifests.get(key)?.manifest;
        if (!manifest) continue;
        for (const edge of [...manifest.dependencies, ...(manifest.links ?? [])]) {
          const target = bootstrap.graph.find(candidate => candidate.packageId === edge.packageId);
          if (target) queue.push(target);
          else errors.push(`Bootstrap graph is missing required edge: ${ref.packageId} -> ${edge.packageId}`);
        }
      }
      for (const key of graphKeys) if (!reachable.has(key)) errors.push(`Bootstrap graph contains unreachable package: ${key}`);
    }
    if (!selection.root || !selection.slots || !selection.graphRevision || !Array.isArray(bootstrap.graph)) errors.push('Bootstrap selection is incomplete');
    else {
      if (selection.graphRevision !== avatarGraphRevision(bootstrap.graph)) errors.push('Bootstrap graph revision mismatch');
      if (stablePackKey(selection.root) !== stablePackKey(bootstrap.root)) errors.push('Bootstrap root mismatch');
      for (const asset of Object.values(selection.slots)) if (!referencedAssets.has(stableAssetKey(asset))) errors.push(`Selection asset is absent: ${stableAssetKey(asset)}`);
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  let blobCount = 0;
  const actualBlobs = new Set<string>();
  const collectBlobs = async (relative: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(path.join(root, relative), { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      errors.push(`Blob directory ${relative}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const entry of entries) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await collectBlobs(child);
      else if (entry.isFile()) actualBlobs.add(child);
      else errors.push(`Blob path is not a regular file: ${child}`);
    }
  };
  for (const directory of ['textures', 'shared-clips', 'metadata']) await collectBlobs(directory);
  const orphanBlobs = [...actualBlobs].filter((relative) => !referencedBlobs.has(relative)).sort();
  for (const relative of orphanBlobs) errors.push(`Orphan blob: ${relative}`);
  for (const [relative, expected] of [...referencedBlobs].sort(([a], [b]) => a.localeCompare(b))) {
    try {
      safeRelativePath(relative);
      const absolute = path.join(root, relative);
      const info = await stat(absolute);
      if (!info.isFile()) throw new Error('not a regular file');
      const bytes = await readFile(absolute);
      blobCount += 1;
      if (fileDigest(bytes) !== expected) errors.push(`Blob digest mismatch: ${relative}`);
      if (relative.startsWith('shared-clips/')) {
        try {
          validateSharedClipDocument(JSON.parse(bytes.toString('utf8')), relative, errors);
        } catch (error) {
          errors.push(`Blob ${relative}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (relative.startsWith('textures/')) {
        const variants = [...referencedAssets.values()].filter((asset) => asset.variants.some((variant) => variant.digest === expected));
        for (const asset of variants) {
          const decoded = await sharp(bytes, { limitInputPixels: 100_000_000 }).ensureAlpha().raw().toBuffer();
          if (`sha256:${createHash('sha256').update(decoded).digest('hex')}` !== asset.pixelDigest) errors.push(`Pixel digest mismatch: ${relative}`);
        }
      }
    } catch (error) {
      errors.push(`Blob ${relative}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    ok: errors.length === 0, outputRoot: root.replaceAll('\\', '/'),
    counts: { packs: manifests.size, byType, assets: assetCount, blobs: blobCount, orphanBlobs: orphanBlobs.length, clipEntries, errors: errors.length },
    errors: errors.sort(),
  };
}

export async function compareTrees(leftRoot: string, rightRoot: string): Promise<{ equal: boolean; files: number; bytes: number; mismatches: string[] }> {
  const walk = async (root: string, relative = ''): Promise<Array<{ path: string; digest: string; bytes: number }>> => {
    const output: Array<{ path: string; digest: string; bytes: number }> = [];
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) output.push(...await walk(root, child));
      else {
        const bytes = await readFile(path.join(root, child));
        output.push({ path: child, digest: fileDigest(bytes), bytes: bytes.length });
      }
    }
    return output;
  };
  const left = await walk(path.resolve(leftRoot));
  const right = await walk(path.resolve(rightRoot));
  const rightMap = new Map(right.map((entry) => [entry.path, entry]));
  const mismatches = left.filter((entry) => rightMap.get(entry.path)?.digest !== entry.digest).map((entry) => entry.path);
  for (const entry of right) if (!left.some((candidate) => candidate.path === entry.path)) mismatches.push(entry.path);
  return { equal: mismatches.length === 0 && left.length === right.length, files: left.length, bytes: left.reduce((sum, entry) => sum + entry.bytes, 0), mismatches: mismatches.sort() };
}

export interface BootstrapArchiveReport {
  path: string;
  digest: string;
  files: number;
  rawBytes: number;
  zipBytes: number;
  rawMiB: number;
  zipMiB: number;
  budgets: { maxRawBytes: number; maxZipBytes: number };
  withinBudget: boolean;
}

/** Build a reproducible ZIP with fixed metadata; decoded peak is the sum of regular-file bytes. */
export async function archiveBootstrap(
  directory: string,
  budgets: { maxRawBytes: number; maxZipBytes: number } = { maxRawBytes: 256 * 1024 * 1024, maxZipBytes: 64 * 1024 * 1024 },
): Promise<BootstrapArchiveReport> {
  const root = path.resolve(directory);
  const files: Array<{ relative: string; bytes: Buffer }> = [];
  const walk = async (relative: string): Promise<void> => {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) files.push({ relative: child.split(path.sep).join('/'), bytes: await readFile(path.join(root, child)) });
      else throw new Error(`Bootstrap contains a non-regular file: ${child}`);
    }
  };
  await walk('');
  files.sort((left, right) => left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0);
  const rawBytes = files.reduce((sum, file) => sum + file.bytes.length, 0);
  const fixedMtime = new Date(1980, 0, 1, 0, 0, 0);
  const entries: Zippable = {};
  for (const file of files) entries[file.relative] = [file.bytes, {
    level: 9, mtime: fixedMtime, os: 3, attrs: 0o100644 << 16,
  }];
  const archive = zipSync(entries, { level: 9 });
  const destination = `${root}.zip`;
  await writeFile(destination, archive);
  const zipBytes = archive.length;
  return {
    path: destination.replaceAll('\\', '/'), digest: fileDigest(archive), files: files.length,
    rawBytes, zipBytes, rawMiB: rawBytes / 1024 / 1024, zipMiB: zipBytes / 1024 / 1024,
    budgets, withinBudget: rawBytes <= budgets.maxRawBytes && zipBytes <= budgets.maxZipBytes,
  };
}
