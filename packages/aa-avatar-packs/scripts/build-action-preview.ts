/**
 * Builds the standalone action-library preview bundle.
 *
 * Base:   dist/avatar-bootstrap/        (rig + outfits + Idle/Walk)
 * Source: git HEAD packs (working tree content is trimmed)
 * Output: tools/avatar-action-studio/public/avatar-preview/avatar/avatar-bootstrap.{zip,release.json}
 *
 * All action-family packs (and their dependency closure) are added to the graph
 * and declared as Idle dependencies so the reachability check accepts them.
 * The bundle is used by the action-library window with its own IndexedDB store;
 * it never replaces the pet's bootstrap.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  avatarGraphRevision,
  canonicalAvatarPackRefs,
  canonicalJson,
  manifestRevision,
  stablePackKey,
  type PackManifest,
  type PackRef,
} from 'aa-avatar-contracts';
import { archiveBootstrap } from '../src/validate';
import { addCuratedProps } from './curated-props';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientRoot = path.resolve(packageRoot, '..', '..');
const contentPrefix = 'packages/aa-avatar-packs/content/aa-avatar';
const baseDir = path.join(clientRoot, 'dist', 'avatar-bootstrap');
const outDir = path.join(clientRoot, 'dist', 'avatar-preview');
const publicDir = path.join(clientRoot, 'tools', 'avatar-action-studio', 'public', 'avatar-preview', 'avatar');

interface RegistryEntry {
  path: string;
  ref: PackRef;
  bootstrap: boolean;
}

/** Reads many `HEAD:path` objects in one `git cat-file --batch` pass. */
function readGitObjects(paths: readonly string[]): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: clientRoot });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => reject(new Error(chunk.toString('utf8'))));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`git cat-file exited with ${code}`));
      const output = Buffer.concat(chunks);
      const result = new Map<string, Buffer>();
      let cursor = 0;
      for (const requested of paths) {
        const headerEnd = output.indexOf(0x0a, cursor);
        if (headerEnd < 0) return reject(new Error(`git cat-file: missing header for ${requested}`));
        const header = output.subarray(cursor, headerEnd).toString('utf8').split(' ');
        cursor = headerEnd + 1;
        if (header[1] === 'missing') return reject(new Error(`git cat-file: missing object ${requested}`));
        const size = Number(header[2]);
        if (!Number.isSafeInteger(size) || size < 0) return reject(new Error(`git cat-file: bad size for ${requested}`));
        result.set(requested, output.subarray(cursor, cursor + size));
        cursor += size + 1;
      }
      resolve(result);
    });
    for (const requested of paths) child.stdin.write(`HEAD:${requested}\n`);
    child.stdin.end();
  });
}

if (!existsSync(baseDir)) throw new Error(`Missing ${baseDir}; run a pack build/export first`);
rmSync(outDir, { recursive: true, force: true });
cpSync(baseDir, outDir, { recursive: true });

const bootstrapPath = path.join(outDir, 'bootstrap.json');
const registryPath = path.join(outDir, 'registry.json');
const selectionPath = path.join(outDir, 'selection.json');
const bootstrap = JSON.parse(readFileSync(bootstrapPath, 'utf8'));
const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as { packs: RegistryEntry[] };
const selection = JSON.parse(readFileSync(selectionPath, 'utf8'));

const registryByPackage = new Map(registry.packs.map((entry) => [entry.ref.packageId, entry]));
const basePackages = new Set<string>(bootstrap.graph.map((ref: PackRef) => ref.packageId));
const manifests = new Map<string, PackManifest>();

/** Fetch manifests in batches until the dependency closure is resolved. */
let pending: string[] = registry.packs
  .filter((entry) => /\/action-family\//.test(entry.ref.packageId) && !basePackages.has(entry.ref.packageId))
  .map((entry) => entry.ref.packageId);
while (pending.length > 0) {
  const batch = pending.filter((packageId) => !manifests.has(packageId) && !basePackages.has(packageId));
  pending = [];
  if (batch.length > 0) {
    const relativePaths = batch.map((packageId) => {
      const entry = registryByPackage.get(packageId);
      if (!entry) throw new Error(`Registry is missing ${packageId}`);
      return `${contentPrefix}/${entry.path}`;
    });
    const bytes = await readGitObjects(relativePaths);
    batch.forEach((packageId, index) => {
      const content = bytes.get(relativePaths[index]);
      if (!content) throw new Error(`Missing manifest ${relativePaths[index]}`);
      manifests.set(packageId, JSON.parse(content.toString('utf8')) as PackManifest);
    });
  }
  for (const manifest of manifests.values()) {
    for (const dependency of manifest.dependencies) {
      if (!manifests.has(dependency.packageId) && !basePackages.has(dependency.packageId)) pending.push(dependency.packageId);
    }
    for (const link of manifest.links ?? []) {
      if (!manifests.has(link.packageId) && !basePackages.has(link.packageId)) pending.push(link.packageId);
    }
  }
  pending = [...new Set(pending)];
}

// Fetch every blob referenced by the newly included packs.
const allBlobPaths = new Set<string>();
for (const manifest of manifests.values()) {
  for (const blob of Object.keys(manifest.externalBlobs)) allBlobPaths.add(blob);
}
const blobBytes = await readGitObjects([...allBlobPaths].map((blob) => `${contentPrefix}/${blob}`));

/** Action-family metadata lives in an external metadata blob, not in the manifest. */
function actionMetadata(manifest: PackManifest): {
  name?: unknown;
  category?: unknown;
  clipCount?: unknown;
  phases?: unknown;
  sourceDirections?: unknown;
  entries?: unknown[];
} | undefined {
  const metadataPath = Object.keys(manifest.externalBlobs).find((blob) => blob.startsWith('metadata/'));
  if (!metadataPath) return undefined;
  const bytes = blobBytes.get(`${contentPrefix}/${metadataPath}`);
  if (!bytes) return undefined;
  return JSON.parse(bytes.toString('utf8')) as {
    name?: unknown;
    category?: unknown;
    clipCount?: unknown;
    phases?: unknown;
    sourceDirections?: unknown;
    entries?: unknown[];
  };
}

/** A family is previewable only when the runtime dataset would accept it. */
function isPlayable(manifest: PackManifest): boolean {
  const metadata = actionMetadata(manifest);
  if (!metadata || !Array.isArray(metadata.entries) || metadata.entries.length === 0) return false;
  const phases = new Map<string, { name: string; digest: string }>();
  for (const value of metadata.entries) {
    const entry = value as {
      direction?: unknown;
      phase?: unknown;
      clip?: { name?: unknown; digest?: unknown; duration?: unknown };
    };
    if (typeof entry.direction !== 'string' || typeof entry.phase !== 'string' ||
        typeof entry.clip?.name !== 'string' || typeof entry.clip.digest !== 'string' ||
        typeof entry.clip.duration !== 'number' || entry.clip.duration <= 0) {
      return false;
    }
    const bytes = blobBytes.get(`${contentPrefix}/shared-clips/${entry.clip.digest.slice(7)}.clip.json`);
    if (!bytes) return false;
    const clip = JSON.parse(bytes.toString('utf8')) as { sourceView?: unknown };
    const expected = entry.direction === 'L' || entry.direction === 'R' ? 'S' : entry.direction;
    if (clip.sourceView !== expected) return false;
    // The runtime rejects multiple different clips for the same phase/view.
    const key = `${entry.phase}:${expected}`;
    const previous = phases.get(key);
    if (previous && (previous.name !== entry.clip.name || previous.digest !== entry.clip.digest)) return false;
    phases.set(key, { name: entry.clip.name, digest: entry.clip.digest });
  }
  return true;
}

// Families with no baked/consistent clips cannot be loaded by the runtime dataset.
for (const [packageId, manifest] of [...manifests]) {
  if (manifest.type !== 'action-family') continue;
  if (!isPlayable(manifest)) manifests.delete(packageId);
}

// The runtime also rejects duplicate action names and conflicting clip references.
const actionNames = new Set<string>();
const clipByName = new Map<string, unknown>();
const clipByDigest = new Map<string, unknown>();
const actionIds = [...manifests.keys()]
  .filter((packageId) => manifests.get(packageId)?.type === 'action-family')
  .sort();
for (const packageId of actionIds) {
  const manifest = manifests.get(packageId);
  if (!manifest) continue;
  const metadata = actionMetadata(manifest);
  const name = typeof metadata?.name === 'string' ? metadata.name : '';
  const compatibility = manifest.compatibility.action;
  if (!name || (compatibility && compatibility !== name) || actionNames.has(name) || !Array.isArray(metadata?.entries)) {
    manifests.delete(packageId);
    continue;
  }
  const conflict = (metadata.entries as Array<{ clip?: { name?: string; digest?: string } }>).some((entry) => {
    const clip = entry.clip;
    if (!clip?.name || !clip.digest) return true;
    const previousName = clipByName.get(clip.name);
    const previousDigest = clipByDigest.get(clip.digest);
    return (previousName !== undefined && canonicalJson(previousName) !== canonicalJson(clip))
      || (previousDigest !== undefined && canonicalJson(previousDigest) !== canonicalJson(clip));
  });
  if (conflict) {
    manifests.delete(packageId);
    continue;
  }
  actionNames.add(name);
  for (const entry of metadata.entries as Array<{ clip?: { name?: string; digest?: string } }>) {
    if (!entry.clip?.name || !entry.clip.digest) continue;
    clipByName.set(entry.clip.name, entry.clip);
    clipByDigest.set(entry.clip.digest, entry.clip);
  }
}

// Keep only the dependency closure of the remaining (playable) action families.
const needed = new Set<string>();
const visit = (packageId: string): void => {
  if (needed.has(packageId) || basePackages.has(packageId)) return;
  const manifest = manifests.get(packageId);
  if (!manifest) return;
  needed.add(packageId);
  for (const dependency of manifest.dependencies) visit(dependency.packageId);
  for (const link of manifest.links ?? []) visit(link.packageId);
};
for (const [packageId, manifest] of manifests) {
  if (manifest.type === 'action-family') visit(packageId);
}
const kept = new Map([...manifests].filter(([packageId]) => needed.has(packageId)));
const keptBlobs = new Set<string>();
for (const manifest of kept.values()) {
  for (const blob of Object.keys(manifest.externalBlobs)) keptBlobs.add(blob);
}

// Catalog consumed by the studio UI (names/categories are not in the manifest).
const catalogActions = [...kept.values()]
  .filter((manifest) => manifest.type === 'action-family')
  .map((manifest) => {
    const metadata = actionMetadata(manifest) ?? {};
    const familyId = manifest.package.packageId.split('/').at(-1) ?? manifest.package.packageId;
    const phasesByDirection: Record<string, string[]> = {};
    const entries = Array.isArray(metadata.entries) ? metadata.entries as Array<{ direction?: unknown; phase?: unknown }> : [];
    for (const entry of entries) {
      if (typeof entry.direction !== 'string' || typeof entry.phase !== 'string') continue;
      const directions = entry.direction === 'L' || entry.direction === 'R' ? ['L', 'R'] : [entry.direction];
      for (const direction of directions) {
        const phases = phasesByDirection[direction] ?? (phasesByDirection[direction] = []);
        if (!phases.includes(entry.phase)) phases.push(entry.phase);
      }
    }
    return {
      packageId: manifest.package.packageId,
      familyId,
      name: typeof metadata.name === 'string' ? metadata.name : familyId,
      category: typeof metadata.category === 'string' ? metadata.category : '其它',
      clipCount: typeof metadata.clipCount === 'number' ? metadata.clipCount : 0,
      phases: Array.isArray(metadata.phases) ? metadata.phases : [],
      directions: Array.isArray(metadata.sourceDirections) ? metadata.sourceDirections : [],
      phasesByDirection,
    };
  })
  .sort((left, right) => left.category.localeCompare(right.category) || left.name.localeCompare(right.name));
mkdirSync(path.dirname(publicDir), { recursive: true });
writeFileSync(path.join(path.dirname(publicDir), 'action-catalog.json'), `${JSON.stringify({ actions: catalogActions }, null, 2)}\n`);

// Copy packs/blobs and mark every included pack as bootstrap content.
for (const [packageId, manifest] of kept) {
  const entry = registryByPackage.get(packageId);
  if (!entry) throw new Error(`Registry is missing ${packageId}`);
  const targetManifest = path.join(outDir, entry.path);
  mkdirSync(path.dirname(targetManifest), { recursive: true });
  writeFileSync(targetManifest, `${JSON.stringify(manifest, null, 2)}\n`);
  entry.bootstrap = true;
  if (!bootstrap.packs.some((ref: PackRef) => stablePackKey(ref) === stablePackKey(entry.ref))) {
    bootstrap.packs.push(entry.ref);
  }
  if (!bootstrap.graph.some((ref: PackRef) => stablePackKey(ref) === stablePackKey(entry.ref))) {
    bootstrap.graph.push(entry.ref);
  }
}
for (const blob of keptBlobs) {
  const bytes = blobBytes.get(`${contentPrefix}/${blob}`);
  if (!bytes) throw new Error(`Missing blob ${blob}`);
  const target = path.join(outDir, blob);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  bootstrap.blobs.push(blob);
}

// Idle becomes the action bundle's anchor so every family is reachable.
const idleEntry = registry.packs.find((entry) => /\/idle-[0-9a-f]+$/.test(entry.ref.packageId));
if (!idleEntry) throw new Error('Registry is missing the Idle action family');
const idleManifestPath = path.join(outDir, idleEntry.path);
const idleManifest = JSON.parse(readFileSync(idleManifestPath, 'utf8')) as PackManifest;
const propRefs = await addCuratedProps({ outputDir: outDir, bootstrap, registry });
const actionRefs = [...kept.values()]
  .filter((manifest) => manifest.type === 'action-family' && !/\/idle-[0-9a-f]+$/.test(manifest.package.packageId))
  .map((manifest) => manifest.package);
for (const ref of [...actionRefs, ...propRefs]) {
  if (!idleManifest.dependencies.some((dependency) => dependency.packageId === ref.packageId)) {
    idleManifest.dependencies.push({ packageId: ref.packageId, range: ref.version });
  }
}
idleManifest.package.revision = manifestRevision(idleManifest);
writeFileSync(idleManifestPath, `${JSON.stringify(idleManifest, null, 2)}\n`);
const idleRef = idleManifest.package;
const upsert = (list: PackRef[], ref: PackRef) => {
  const index = list.findIndex((item) => item.packageId === ref.packageId);
  if (index >= 0) list[index] = ref;
  else list.push(ref);
};
upsert(bootstrap.packs, idleRef);
upsert(bootstrap.graph, idleRef);
idleEntry.ref = idleRef;

// Seal the preview graph and archive.
const activeRefs = canonicalAvatarPackRefs(bootstrap.graph);
const graphRevision = avatarGraphRevision(activeRefs);
bootstrap.graph = activeRefs;
bootstrap.selection.graphRevision = graphRevision;
selection.graphRevision = graphRevision;
bootstrap.blobs = [...new Set<string>(bootstrap.blobs)].sort();
writeFileSync(bootstrapPath, `${JSON.stringify(bootstrap)}\n`);
writeFileSync(registryPath, `${JSON.stringify(registry)}\n`);
writeFileSync(selectionPath, `${JSON.stringify(selection)}\n`);

const report = await archiveBootstrap(outDir);
if (!report.withinBudget) throw new Error(`Preview bootstrap exceeds budget: ${report.zipMiB} MiB`);
const release = { schemaVersion: 1, digest: report.digest, bytes: report.zipBytes, files: report.files };
mkdirSync(publicDir, { recursive: true });
writeFileSync(path.join(publicDir, 'avatar-bootstrap.zip'), readFileSync(report.path));
writeFileSync(path.join(publicDir, 'avatar-bootstrap-release.json'), `${JSON.stringify(release, null, 2)}\n`);
console.log(JSON.stringify({
  actions: actionRefs.length + 1,
  packs: bootstrap.packs.length,
  blobs: bootstrap.blobs.length,
  files: report.files,
  zipMiB: Math.round(report.zipMiB * 10) / 10,
  graphRevision,
}, null, 2));
