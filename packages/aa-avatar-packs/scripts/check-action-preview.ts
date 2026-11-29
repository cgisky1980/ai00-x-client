/**
 * Validates the generated action-preview bundle with the real runtime dataset
 * builder, without a browser. Exits non-zero on the first incompatible family.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stablePackKey, type AvatarSelection, type DependencyNode, type PackManifest, type PackRef } from 'aa-avatar-contracts';
import { assembleRuntimeDataset } from '../../aa-avatar-runtime/src/dataset';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const previewDir = path.resolve(packageRoot, '..', '..', 'dist', 'avatar-preview');

const readJson = (file: string): unknown => JSON.parse(readFileSync(path.join(previewDir, file), 'utf8'));

const bootstrap = readJson('bootstrap.json') as { graph: PackRef[] };
const registry = readJson('registry.json') as { packs: Array<{ path: string; ref: PackRef }> };
const selection = readJson('selection.json') as AvatarSelection;
const pathByPackage = new Map(registry.packs.map((entry) => [entry.ref.packageId, entry.path]));

const nodes: DependencyNode[] = [];
const metadata = new Map<string, unknown>();
for (const ref of bootstrap.graph) {
  const manifestPath = pathByPackage.get(ref.packageId);
  if (!manifestPath) throw new Error(`Registry missing ${ref.packageId}`);
  const manifest = JSON.parse(readFileSync(path.join(previewDir, manifestPath), 'utf8')) as PackManifest;
  nodes.push({ ref, manifest, depth: 0 });
  const metadataPath = Object.keys(manifest.externalBlobs).find((blob) => blob.startsWith('metadata/'));
  if (metadataPath) {
    metadata.set(stablePackKey(ref), JSON.parse(readFileSync(path.join(previewDir, metadataPath), 'utf8')));
  }
}

const idle = bootstrap.graph.find((ref) => /\/idle-[0-9a-f]+$/.test(ref.packageId));
if (!idle) throw new Error('Preview graph is missing the Idle action family');
const activeSelection: AvatarSelection = { ...selection, action: idle };

// Compute installer-style depths from the selection root.
const byPackage = new Map(nodes.map((node) => [node.ref.packageId, node]));
const depths = new Map<string, number>();
const queue: Array<{ packageId: string; depth: number }> = [{ packageId: selection.root.packageId, depth: 0 }];
while (queue.length > 0) {
  const { packageId, depth } = queue.shift()!;
  const existing = depths.get(packageId);
  if (existing !== undefined && existing <= depth) continue;
  depths.set(packageId, depth);
  const node = byPackage.get(packageId);
  if (!node) continue;
  for (const dependency of node.manifest.dependencies) queue.push({ packageId: dependency.packageId, depth: depth + 1 });
  for (const link of node.manifest.links ?? []) queue.push({ packageId: link.packageId, depth: depth + 1 });
}
for (const node of nodes) node.depth = depths.get(node.ref.packageId) ?? 1;

try {
  const dataset = await assembleRuntimeDataset({
    nodes,
    selection: activeSelection,
    graphRevision: selection.graphRevision,
    metadata,
    loadClip: async (digest) => {
      const file = path.join(previewDir, 'shared-clips', `${digest.slice('sha256:'.length)}.clip.json`);
      return JSON.parse(readFileSync(file, 'utf8'));
    },
  });
  console.log(JSON.stringify({ ok: true, actions: dataset.animation.actions?.length ?? 0 }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
