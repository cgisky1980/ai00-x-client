import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  avatarGraphRevision,
  canonicalAvatarPackRefs,
  manifestRevision,
  sha256Hex,
  stablePackKey,
  validateAvatarSelection,
  validateAvatarGraph,
  validatePackManifest,
  validatePackRef,
} from 'aa-avatar-contracts';
import type { AvatarSelection, DependencyNode, InstallPlan, PackManifest, PackRef } from 'aa-avatar-contracts';
import { AvatarInstaller } from 'aa-avatar-installer';
import type { AvatarStore } from 'aa-avatar-installer';
import type { SignatureVerifier } from 'aa-avatar-resolver';
import { unzipSync } from 'fflate';
import type { UnzipFileInfo, Unzipped } from 'fflate';

const BOOTSTRAP_META_KEY = 'bootstrap-release';
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_RAW_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 20_000;
const CONCURRENCY = 4;
const SHA256 = /^[a-f0-9]{64}$/;

export interface AvatarBootstrapRelease {
  schemaVersion: 1;
  digest: string;
  bytes: number;
  files: number;
}

export interface BootstrapInstallation {
  installer: AvatarInstaller;
  graphRevision: string;
  selection: AvatarSelection;
}

interface RegistryEntry {
  path: string;
  ref: PackRef;
  bootstrap: boolean;
}

interface BootstrapDocument {
  root: PackRef;
  graph: PackRef[];
  packs: PackRef[];
  blobs: string[];
  selection: unknown;
}

interface ParsedBootstrap {
  document: BootstrapDocument;
  files: Unzipped;
  selection: AvatarSelection;
  graphRevision: string;
  plan: InstallPlan;
}

interface CachedBootstrap {
  digest: string;
  graphRevision: string;
  selection: AvatarSelection;
}

function failure(code: ConstructorParameters<typeof AvatarContractError>[0], message: string, details: Record<string, unknown> = {}): never {
  throw new AvatarContractError(code, message, details);
}

function parseJson(bytes: Uint8Array, path: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, `Malformed bootstrap JSON: ${path}`);
  }
}

function parseObject(bytes: Uint8Array, path: string): Record<string, unknown> {
  const value = parseJson(bytes, path);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, `Bootstrap JSON must be an object: ${path}`);
  }
  return value as Record<string, unknown>;
}

function safeArchivePath(path: string): boolean {
  if (!path || path.includes('\\') || path.startsWith('/')) return false;
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return false;
  return path === 'bootstrap.json' || path === 'registry.json' || path === 'selection.json' ||
    /^metadata\/[a-f0-9]{64}\.json$/.test(path) ||
    /^textures\/[a-f0-9]{64}\.(?:webp|png)$/.test(path) ||
    /^shared-clips\/[a-f0-9]{64}\.clip\.json$/.test(path) ||
    /^packs\/[a-z0-9-]+\/[a-z0-9-]+\/manifest\.json$/.test(path);
}

function unpackBootstrap(bytes: Uint8Array, release: AvatarBootstrapRelease): Unzipped {
  if (release.schemaVersion !== 1 || !Number.isSafeInteger(release.bytes) || release.bytes < 1 || release.bytes > MAX_ARCHIVE_BYTES ||
      bytes.byteLength !== release.bytes) {
    return failure(AVATAR_ERROR_CODES.INVALID_VALUE, 'Bootstrap archive size does not match its release');
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(release.digest) || `sha256:${sha256Hex(bytes)}` !== release.digest) {
    return failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Bootstrap archive digest mismatch');
  }
  let rawBytes = 0;
  let files = 0;
  const unpacked = unzipSync(bytes, {
    filter: (file: UnzipFileInfo) => {
      files += 1;
      rawBytes += file.originalSize;
      if (files > MAX_FILES || rawBytes > MAX_RAW_BYTES || !safeArchivePath(file.name)) {
        return failure(AVATAR_ERROR_CODES.UNSAFE_PATH, 'Bootstrap archive exceeds safe extraction limits', {
          path: file.name,
          files,
          rawBytes,
        });
      }
      return true;
    },
  });
  if (files !== release.files || Object.keys(unpacked).length !== release.files) {
    return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Bootstrap archive file count does not match its release');
  }
  return unpacked;
}

function requiredFile(files: Unzipped, path: string): Uint8Array {
  const bytes = files[path];
  if (!bytes) return failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Bootstrap archive is missing a required file', { path });
  return bytes;
}

function parseRefs(value: unknown, label: string): PackRef[] {
  if (!Array.isArray(value)) return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label} must be an array`);
  return value.map((item, index) => {
    const checked = validatePackRef(item);
    if (!checked.ok) {
      return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, `${label}[${index}] is invalid`, { errors: checked.errors });
    }
    return checked.value;
  });
}

/** Bundled bytes are authenticated by the application release digest, not by a placeholder signature. */
export const bundledManifestVerifier: SignatureVerifier = {
  async verify({ manifest }) {
    return manifestRevision(manifest) === manifest.package.revision &&
      manifest.assets.every(asset => asset.revision === manifest.package.revision);
  },
};

function parseBootstrap(bytes: Uint8Array, release: AvatarBootstrapRelease): ParsedBootstrap {
  const files = unpackBootstrap(bytes, release);
  const document = parseObject(requiredFile(files, 'bootstrap.json'), 'bootstrap.json');
  const registry = parseObject(requiredFile(files, 'registry.json'), 'registry.json');
  if (document.schemaVersion !== undefined || registry.schemaVersion !== 1 || !Array.isArray(registry.packs)) {
    return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Unsupported bootstrap registry schema');
  }
  const root = validatePackRef(document.root);
  if (!root.ok) return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Bootstrap root is invalid', { errors: root.errors });
  const graph = parseRefs(document.graph, 'Bootstrap graph');
  const packs = parseRefs(document.packs, 'Bootstrap packs');
  const blobs = document.blobs;
  if (!Array.isArray(blobs) || blobs.some(path => typeof path !== 'string' || !safeArchivePath(path))) {
    return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Bootstrap blob list is invalid');
  }
  const entries = new Map<string, RegistryEntry>();
  for (const value of registry.packs) {
    if (!value || typeof value !== 'object') return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Bootstrap registry entry is invalid');
    const entry = value as Partial<RegistryEntry>;
    const ref = validatePackRef(entry.ref);
    if (!ref.ok || typeof entry.path !== 'string' || !safeArchivePath(entry.path) || typeof entry.bootstrap !== 'boolean') {
      return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Bootstrap registry entry is invalid', { errors: ref.ok ? [] : ref.errors });
    }
    const key = stablePackKey(ref.value);
    if (entries.has(key)) return failure(AVATAR_ERROR_CODES.DUPLICATE_ID, 'Bootstrap registry contains a duplicate package', { key });
    entries.set(key, { path: entry.path, ref: ref.value, bootstrap: entry.bootstrap });
  }

  const manifests: PackManifest[] = [];
  for (const ref of packs) {
    const entry = entries.get(stablePackKey(ref));
    if (!entry?.bootstrap) return failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Bootstrap pack is missing from the registry', { ref });
    const checked = validatePackManifest(parseJson(requiredFile(files, entry.path), entry.path));
    if (!checked.ok || stablePackKey(checked.value.package) !== stablePackKey(ref) ||
        manifestRevision(checked.value) !== ref.revision) {
      return failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Bootstrap manifest identity or revision mismatch', {
        packageId: ref.packageId,
        errors: checked.ok ? [] : checked.errors,
      });
    }
    manifests.push(checked.value);
  }
  const idle = manifests.filter(manifest => manifest.type === 'action-family' && /(?:^|\/)idle(?:-|$)/i.test(manifest.package.packageId));
  if (idle.length !== 1) return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Bootstrap must contain exactly one Idle action family');
  const idleRef = idle[0]!.package;
  const activeRefs = canonicalAvatarPackRefs([...new Map([...graph, idleRef].map(ref => [stablePackKey(ref), ref])).values()]);
  const graphCheck = validateAvatarGraph({ graphRevision: avatarGraphRevision(activeRefs), packs: activeRefs });
  if (!graphCheck.ok) {
    return failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Bootstrap graph is invalid', { errors: graphCheck.errors });
  }
  const graphRevision = graphCheck.value.graphRevision;
  const selected = validateAvatarSelection({ ...(document.selection as Record<string, unknown>), action: idleRef, graphRevision });
  if (!selected.ok) return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Bootstrap selection is invalid', { errors: selected.errors });

  const byId = new Map<string, PackManifest>();
  for (const manifest of manifests) {
    if (byId.has(manifest.package.packageId)) {
      return failure(AVATAR_ERROR_CODES.DUPLICATE_ID, 'Bootstrap contains duplicate package IDs', { packageId: manifest.package.packageId });
    }
    byId.set(manifest.package.packageId, manifest);
  }
  const edges = new Map<string, string[]>();
  for (const manifest of manifests) {
    const targets: string[] = [];
    for (const dependency of manifest.dependencies) {
      const target = byId.get(dependency.packageId);
      if (!target) {
        if (dependency.optional === true) continue;
        return failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Bootstrap dependency is missing', { packageId: dependency.packageId });
      }
      if (dependency.range !== target.package.version) {
        return failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Bootstrap dependency version is inconsistent', { packageId: dependency.packageId });
      }
      targets.push(target.package.packageId);
    }
    for (const link of manifest.links ?? []) {
      const target = byId.get(link.packageId);
      if (!target) return failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Bootstrap linked package is missing', { packageId: link.packageId });
      targets.push(target.package.packageId);
    }
    edges.set(manifest.package.packageId, targets);
  }
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const visit = (packageId: string, depth: number): void => {
    if (visiting.has(packageId)) return failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Bootstrap graph contains a cycle', { packageId });
    if ((depths.get(packageId) ?? -1) >= depth) return;
    visiting.add(packageId);
    depths.set(packageId, depth);
    for (const target of edges.get(packageId) ?? []) visit(target, depth + 1);
    visiting.delete(packageId);
  };
  visit(root.value.packageId, 0);
  visit(idleRef.packageId, 1);
  // Dependency traversal may revisit the selected root through the action; its plan depth remains zero.
  depths.set(root.value.packageId, 0);
  if (depths.size !== activeRefs.length || activeRefs.some(ref => !depths.has(ref.packageId))) {
    return failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Bootstrap graph contains an unreachable package');
  }
  const nodes: DependencyNode[] = activeRefs.map(ref => ({
    ref,
    manifest: byId.get(ref.packageId)!,
    depth: depths.get(ref.packageId)!,
  }));
  const required = [...new Set(nodes.flatMap(node => Object.keys(node.manifest.externalBlobs)))].sort();
  const shipped = new Set(blobs as string[]);
  if (required.length !== shipped.size || required.some(path => !shipped.has(path))) {
    return failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Bootstrap blob list does not match the active graph');
  }
  const plan: InstallPlan = {
    planId: `bootstrap-${graphRevision.slice(7, 23)}`,
    root: root.value,
    nodes,
    assets: nodes.flatMap(node => node.manifest.assets),
    sharedBlobs: required.filter(path => path.startsWith('shared-clips/')),
    required,
    deferred: [],
    pruneCandidates: [],
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  return {
    document: { root: root.value, graph, packs, blobs: blobs as string[], selection: document.selection },
    files,
    selection: selected.value,
    graphRevision,
    plan,
  };
}

async function mapLimit<T>(values: readonly T[], limit: number, work: (value: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (cursor < values.length) {
      const value = values[cursor++];
      if (value !== undefined) await work(value);
    }
  }));
}

function blobDigest(path: string): string {
  const match = /^(?:metadata|textures|shared-clips)\/([a-f0-9]{64})\./.exec(path);
  if (!match?.[1] || !SHA256.test(match[1])) return failure(AVATAR_ERROR_CODES.UNSAFE_PATH, 'Invalid bootstrap blob path', { path });
  return match[1];
}

async function activateIfInactive(installer: AvatarInstaller, graphRevision: string): Promise<void> {
  const state = await installer.getState();
  if (state.activeGraphRevision === graphRevision) return;
  if (state.activeGraphRevision) return;
  await installer.activateGraph(graphRevision, state.generation, envelope => envelope.graphRevision === graphRevision);
}

/** Installs the bundled graph atomically. Existing active online graphs are never replaced implicitly. */
export async function ensureBootstrapInstallation(
  store: AvatarStore,
  archive: Uint8Array,
  release: AvatarBootstrapRelease,
  signal?: AbortSignal,
): Promise<BootstrapInstallation> {
  signal?.throwIfAborted();
  const installer = new AvatarInstaller(store, { verifier: bundledManifestVerifier });
  const cached = await store.get<CachedBootstrap>('meta', BOOTSTRAP_META_KEY);
  if (cached?.digest === release.digest && await installer.getInstallation(cached.graphRevision)) {
    const selection = validateAvatarSelection(cached.selection);
    signal?.throwIfAborted();
    if (!selection.ok || selection.value.graphRevision !== cached.graphRevision) {
      return failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Cached bootstrap selection is invalid', {
        errors: selection.ok ? [] : selection.errors,
      });
    }
    await activateIfInactive(installer, cached.graphRevision);
    return { installer, graphRevision: cached.graphRevision, selection: selection.value };
  }
  const parsed = parseBootstrap(archive, release);
  signal?.throwIfAborted();
  for (const manifest of parsed.plan.nodes.map(node => node.manifest)) {
    await installer.stageManifest(manifest, signal);
  }
  await mapLimit(parsed.document.blobs, CONCURRENCY, async path => {
    await installer.stageBlob(blobDigest(path), requiredFile(parsed.files, path), signal);
  });
  signal?.throwIfAborted();
  const state = await installer.getState();
  await installer.commitInstallation({ plan: parsed.plan, graphRevision: parsed.graphRevision }, state.generation, signal);
  await activateIfInactive(installer, parsed.graphRevision);
  await store.put('meta', BOOTSTRAP_META_KEY, {
    digest: release.digest,
    graphRevision: parsed.graphRevision,
    selection: parsed.selection,
  } satisfies CachedBootstrap);
  signal?.throwIfAborted();
  return { installer, graphRevision: parsed.graphRevision, selection: parsed.selection };
}
