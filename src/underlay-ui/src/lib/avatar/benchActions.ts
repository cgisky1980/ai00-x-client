import {
  avatarGraphRevision, manifestRevision, validatePackManifest,
  type AvatarSelection, type DependencyNode,
} from 'aa-avatar-contracts';
import type { InstalledAvatarSource } from 'aa-avatar-runtime';

const families = [
  'sitmoveinacw-531c3ba8ed6a', 'sitidle-347e0de031db', 'sitmoveoutacw-a31050313c1a',
  'sitlistening-a5bc1f9cc2aa', 'sitscenicgaze-c71feb9c73b0',
];
const base = import.meta.env.BASE_URL + 'avatar/bench/';

/** Extend the garden renderer's graph with the bundled sitting clips. */
export async function withBenchActions(source: InstalledAvatarSource, selection: AvatarSelection, signal?: AbortSignal) {
  const installed = await source.loadGraph(selection, signal);
  const nodes: DependencyNode[] = [...installed];
  const blobs = new Map<string, string>();
  const added = await Promise.all(families.map(async family => {
    const response = await fetch(base + family + '.json', { signal });
    if (!response.ok) throw new Error('Bench action bundle is unavailable');
    const checked = validatePackManifest(await response.json());
    if (!checked.ok || manifestRevision(checked.value) !== checked.value.package.revision) {
      throw new Error('Bench action manifest is invalid');
    }
    const manifest = checked.value;
    if (installed.some(node => node.ref.packageId === manifest.package.packageId ||
      node.manifest.compatibility.action === manifest.compatibility.action)) return;
    for (const [path, digest] of Object.entries(manifest.externalBlobs)) blobs.set(digest, path);
    return { ref: manifest.package, manifest, depth: 1 };
  }));
  const extra = added.filter(node => node !== undefined);
  if (!extra.length) return { source, selection };
  const rootIndex = nodes.findIndex(node => node.depth === 0);
  const manifest = structuredClone(nodes[rootIndex].manifest);
  for (const { ref } of extra) {
    manifest.dependencies.push({ packageId: ref.packageId, range: ref.version });
  }
  manifest.package.revision = manifestRevision(manifest);
  nodes[rootIndex] = { ref: manifest.package, manifest, depth: 0 };
  nodes.push(...extra);
  const graphRevision = avatarGraphRevision(nodes.map(node => node.ref));
  const gardenSource: InstalledAvatarSource = {
    loadGraph: async (requested, readSignal) => {
      readSignal?.throwIfAborted();
      if (requested.graphRevision !== graphRevision) throw new Error('Unexpected bench avatar graph');
      return nodes;
    },
    async readBlob(digest, readSignal) {
      const path = blobs.get(digest);
      if (!path) return source.readBlob(digest, readSignal);
      const response = await fetch(base + path, { signal: readSignal });
      return response.ok ? new Uint8Array(await response.arrayBuffer()) : undefined;
    },
  };
  return { source: gardenSource, selection: { ...selection, root: manifest.package, graphRevision } };
}
