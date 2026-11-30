/**
 * Applies the curated action list to the exported avatar bootstrap.
 *
 * Input:  dist/avatar-bootstrap/ (produced by the pack build / registry export)
 *         packages/aa-avatar-packs/curated-actions.json
 * Output: dist/avatar-bootstrap.zip (merged archive) + src/*\/public/avatar/*
 *
 * Curated action packs are added to the bootstrap graph and declared as Idle
 * dependencies so the reachability check accepts them; the Idle pack revision
 * is re-sealed. Existing profile selections are re-bound by the host at runtime
 * (aa-avatar-host profile migration), so the look survives the graph update.
 *
 * Pack manifests/blobs are read from git HEAD because the working tree keeps a
 * trimmed content set; run this after the source packs are committed.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  avatarGraphRevision,
  canonicalAvatarPackRefs,
  manifestRevision,
  stablePackKey,
  type PackManifest,
  type PackRef,
} from 'aa-avatar-contracts';
import { archiveBootstrap } from '../src/validate';
import { addCuratedProps } from './curated-props';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientRoot = path.resolve(packageRoot, '..', '..');
const sourceContent = 'packages/aa-avatar-packs/content/aa-avatar';
const baseDir = path.join(clientRoot, 'dist', 'avatar-bootstrap');
const mergeDir = path.join(clientRoot, 'dist', 'avatar-bootstrap-curated');
const curated = JSON.parse(readFileSync(path.join(packageRoot, 'curated-actions.json'), 'utf8')) as {
  actions?: string[];
};

function gitShow(relative: string): Buffer {
  return execFileSync('git', ['show', `HEAD:${relative}`], { cwd: clientRoot, maxBuffer: 64 * 1024 * 1024 });
}

if (!existsSync(baseDir)) {
  throw new Error(`Missing ${baseDir}; run a pack build/export first`);
}
rmSync(mergeDir, { recursive: true, force: true });
cpSync(baseDir, mergeDir, { recursive: true });

const bootstrapPath = path.join(mergeDir, 'bootstrap.json');
const registryPath = path.join(mergeDir, 'registry.json');
const selectionPath = path.join(mergeDir, 'selection.json');
const bootstrap = JSON.parse(readFileSync(bootstrapPath, 'utf8'));
const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
const selection = JSON.parse(readFileSync(selectionPath, 'utf8'));

const addedRefs: PackRef[] = [];
const addedBlobs = new Set<string>();
for (const family of curated.actions ?? []) {
  const manifestRelative = `${sourceContent}/packs/action-family/${family}/manifest.json`;
  const manifest = JSON.parse(gitShow(manifestRelative).toString('utf8')) as PackManifest;
  const targetManifest = path.join(mergeDir, 'packs', 'action-family', family, 'manifest.json');
  mkdirSync(path.dirname(targetManifest), { recursive: true });
  writeFileSync(targetManifest, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const blob of Object.keys(manifest.externalBlobs)) {
    const target = path.join(mergeDir, blob);
    mkdirSync(path.dirname(target), { recursive: true });
    if (!existsSync(target)) writeFileSync(target, gitShow(`${sourceContent}/${blob}`));
    addedBlobs.add(blob);
  }
  addedRefs.push(manifest.package);
  const entry = registry.packs.find((pack: { ref: PackRef }) => stablePackKey(pack.ref) === stablePackKey(manifest.package));
  if (!entry) throw new Error(`Registry entry missing for ${manifest.package.packageId}`);
  entry.bootstrap = true;
}

// Curated props are authored in-pack; add them before Idle's dependency seal.
const propRefs = await addCuratedProps({ outputDir: mergeDir, bootstrap, registry });
addedRefs.push(...propRefs);

const hasRef = (list: PackRef[], ref: PackRef) => list.some((item) => stablePackKey(item) === stablePackKey(ref));
const upsert = (list: PackRef[], ref: PackRef) => {
  const index = list.findIndex((item) => item.packageId === ref.packageId);
  if (index >= 0) list[index] = ref;
  else list.push(ref);
};
for (const ref of addedRefs) {
  if (!hasRef(bootstrap.packs, ref)) bootstrap.packs.push(ref);
  if (!hasRef(bootstrap.graph, ref)) bootstrap.graph.push(ref);
}
const idleEntry = registry.packs.find((pack: { ref: PackRef }) => /\/idle-[0-9a-f]+$/.test(pack.ref.packageId));
if (!idleEntry) throw new Error('Bootstrap registry is missing the Idle action family');
const idleManifestPath = path.join(mergeDir, idleEntry.path);
const idleManifest = JSON.parse(readFileSync(idleManifestPath, 'utf8')) as PackManifest;
for (const ref of addedRefs) {
  if (!idleManifest.dependencies.some((dependency) => dependency.packageId === ref.packageId)) {
    idleManifest.dependencies.push({ packageId: ref.packageId, range: ref.version });
  }
}
idleManifest.package.revision = manifestRevision(idleManifest);
writeFileSync(idleManifestPath, `${JSON.stringify(idleManifest, null, 2)}\n`);
const idleRef = idleManifest.package;
upsert(bootstrap.packs, idleRef);
upsert(bootstrap.graph, idleRef);
idleEntry.ref = idleRef;

const activeRefs = canonicalAvatarPackRefs(bootstrap.graph);
const graphRevision = avatarGraphRevision(activeRefs);
bootstrap.graph = activeRefs;
bootstrap.selection.graphRevision = graphRevision;
selection.graphRevision = graphRevision;
bootstrap.blobs = [...new Set([...bootstrap.blobs, ...addedBlobs])].sort();
writeFileSync(bootstrapPath, `${JSON.stringify(bootstrap)}\n`);
writeFileSync(registryPath, `${JSON.stringify(registry)}\n`);
writeFileSync(selectionPath, `${JSON.stringify(selection)}\n`);

const report = await archiveBootstrap(mergeDir);
const release = { schemaVersion: 1, digest: report.digest, bytes: report.zipBytes, files: report.files };
const zip = readFileSync(report.path);
for (const target of ['src/underlay-ui/public/avatar', 'src/web-ui/public/avatar', 'src/loader-ui/public/avatar']) {
  const directory = path.join(clientRoot, target);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'avatar-bootstrap.zip'), zip);
  writeFileSync(path.join(directory, 'avatar-bootstrap-release.json'), `${JSON.stringify(release, null, 2)}\n`);
}
console.log(JSON.stringify({
  applied: addedRefs.map((ref) => ref.packageId),
  graphRevision,
  packs: bootstrap.packs.length,
  blobs: bootstrap.blobs.length,
  files: report.files,
  zipMiB: report.zipMiB,
  withinBudget: report.withinBudget,
}, null, 2));
