import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  canonicalAvatarPackRefs,
  sha256Hex,
  stablePackKey,
  validateAvatarGraph,
  validateAvatarSelection,
} from 'aa-avatar-contracts';
import type { AvatarGraph, AvatarSelection, DependencyNode } from 'aa-avatar-contracts';
import { assembleRuntimeDataset } from './dataset';
import type { AssembledRuntimeDataset } from './dataset';
import { createInstalledTextureLoader } from './hosting';
import { PixiAvatarRenderer } from './renderer/PixiAvatarRenderer';
import type { Direction, LookInput, RendererOptions, TextureAssetLoader } from './types';

const MAX_JSON_BLOB_BYTES = 64 * 1024 * 1024;

/**
 * Host boundary over an active, verified installation. Implementations resolve
 * immutable selection refs and return only declared, digest-verified bytes.
 * Runtime intentionally does not depend on resolver, installer, IndexedDB or Tauri.
 */
export interface InstalledAvatarSource {
  loadGraph(selection: AvatarSelection, signal?: AbortSignal): Promise<readonly DependencyNode[]>;
  readBlob(digest: string, signal?: AbortSignal): Promise<Uint8Array | undefined>;
}

export interface PrepareInstalledAvatarOptions {
  direction?: Direction;
  signal?: AbortSignal;
}

export interface PreparedInstalledAvatar {
  selection: AvatarSelection;
  graph: AvatarGraph;
  dataset: AssembledRuntimeDataset;
  textureLoader: TextureAssetLoader;
  metadata: ReadonlyMap<string, unknown>;
  look: LookInput;
  /** Reassembles runtime data for another selection in the same graph. */
  loadDataset(selection: AvatarSelection, signal?: AbortSignal): Promise<AssembledRuntimeDataset>;
}

export interface OpenInstalledAvatarOptions extends Omit<RendererOptions, 'textureLoader'>, PrepareInstalledAvatarOptions {}

export interface InstalledAvatarSession {
  renderer: PixiAvatarRenderer;
  dataset: AssembledRuntimeDataset;
  selection: AvatarSelection;
  graph: AvatarGraph;
  look: LookInput;
  /** Re-derives the renderer look (slot styles included) for a new selection in the same graph. */
  resolveLook(selection: AvatarSelection, direction?: Direction): LookInput;
  /** Switches slots/styles in place without recreating the Pixi application or canvas. */
  applySelection(selection: AvatarSelection, direction?: Direction): Promise<void>;
  destroy(): void;
}

function fail(code: ConstructorParameters<typeof AvatarContractError>[0], message: string, details: Record<string, unknown> = {}): never {
  throw new AvatarContractError(code, message, details);
}

function metadataDeclaration(node: DependencyNode): { path: string; digest: string } {
  const declarations = Object.entries(node.manifest.externalBlobs)
    .filter(([path]) => /^metadata\/[a-f0-9]{64}\.json$/.test(path));
  if (declarations.length !== 1) {
    fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Avatar pack must declare exactly one metadata document', {
      packageId: node.ref.packageId,
      declarations: declarations.length,
    });
  }
  const [path, digest] = declarations[0];
  if (path !== `metadata/${digest.slice(7)}.json`) {
    fail(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Avatar metadata path does not match its declared digest', { path, digest });
  }
  return { path, digest };
}

async function readJsonBlob(
  source: InstalledAvatarSource,
  declaration: { path: string; digest: string },
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const bytes = await source.readBlob(declaration.digest, signal);
  signal?.throwIfAborted();
  if (!bytes) fail(AVATAR_ERROR_CODES.NOT_FOUND, 'Required avatar JSON blob is not installed', declaration);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_JSON_BLOB_BYTES) {
    fail(AVATAR_ERROR_CODES.INVALID_VALUE, 'Avatar JSON blob exceeds the configured size limit', {
      path: declaration.path,
      bytes: bytes.byteLength,
    });
  }
  if (`sha256:${sha256Hex(bytes)}` !== declaration.digest) {
    fail(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Avatar JSON blob digest mismatch', declaration);
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Avatar JSON blob is malformed', declaration);
  }
}

/** Reads every declared metadata document through the installation's digest boundary. */
export async function loadVerifiedPackMetadata(
  source: InstalledAvatarSource,
  nodes: readonly DependencyNode[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, unknown>> {
  const metadata = new Map<string, unknown>();
  await Promise.all(nodes.map(async node => {
    const document = await readJsonBlob(source, metadataDeclaration(node), signal);
    metadata.set(stablePackKey(node.ref), document);
  }));
  signal?.throwIfAborted();
  return metadata;
}

function assertGraphIdentity(nodes: readonly DependencyNode[], selection: AvatarSelection): AvatarGraph {
  if (nodes.length === 0 || nodes.length > 2048) {
    fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Avatar graph must contain between 1 and 2048 packages', {
      packages: nodes.length,
    });
  }
  const keys = new Set<string>();
  const packageIds = new Set<string>();
  for (const node of nodes) {
    const key = stablePackKey(node.ref);
    if (keys.has(key) || packageIds.has(node.ref.packageId)) {
      fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Avatar graph contains a duplicate package', {
        key,
        packageId: node.ref.packageId,
      });
    }
    keys.add(key);
    packageIds.add(node.ref.packageId);
    if (stablePackKey(node.manifest.package) !== key) {
      fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Avatar graph node ref does not match its manifest', { key });
    }
  }
  const graph: AvatarGraph = {
    graphRevision: selection.graphRevision,
    packs: canonicalAvatarPackRefs(nodes.map(node => node.ref)),
  };
  const validated = validateAvatarGraph(graph);
  if (!validated.ok) {
    fail(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph does not match the persisted selection revision', {
      expected: selection.graphRevision,
      errors: validated.errors,
    });
  }
  return graph;
}

function lookForSelection(
  selection: AvatarSelection,
  metadata: ReadonlyMap<string, unknown>,
  direction: Direction,
): LookInput {
  const styles: Record<string, string> = {};
  for (const [slot, asset] of Object.entries(selection.slots)) {
    const document = metadata.get(stablePackKey(asset));
    const style = document && typeof document === 'object' && !Array.isArray(document)
      ? (document as Record<string, unknown>).style
      : undefined;
    if (typeof style !== 'string' || style.length === 0) {
      fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `Selected avatar asset has no outfit style for ${slot}`, {
        packageId: asset.packageId,
        assetId: asset.assetId,
      });
    }
    styles[slot] = style;
  }
  return {
    direction,
    slots: styles,
    colors: selection.colors,
    ...(selection.secondaryColors === undefined ? {} : { secondaryColors: selection.secondaryColors }),
    selection,
  };
}

/** Builds renderer inputs from a verified installation without creating Pixi objects. */
export async function prepareInstalledAvatar(
  source: InstalledAvatarSource,
  input: AvatarSelection,
  options: PrepareInstalledAvatarOptions = {},
): Promise<PreparedInstalledAvatar> {
  options.signal?.throwIfAborted();
  const validated = validateAvatarSelection(input);
  if (!validated.ok) fail(AVATAR_ERROR_CODES.INVALID_SCHEMA, `Invalid avatar selection: ${validated.errors.join('; ')}`, { errors: validated.errors });
  const selection = validated.value;
  const nodes = await source.loadGraph(selection, options.signal);
  options.signal?.throwIfAborted();
  const graph = assertGraphIdentity(nodes, selection);

  const metadata = await loadVerifiedPackMetadata(source, nodes, options.signal);
  options.signal?.throwIfAborted();

  const declarations = new Map<string, { path: string; digest: string }>();
  for (const node of nodes) {
    for (const [path, digest] of Object.entries(node.manifest.externalBlobs)) {
      if (!path.startsWith('shared-clips/')) continue;
      if (path !== `shared-clips/${digest.slice(7)}.clip.json`) {
        fail(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Avatar clip path does not match its declared digest', { path, digest });
      }
      declarations.set(digest, { path, digest });
    }
  }

  const loadDataset = (next: AvatarSelection, signal?: AbortSignal) => assembleRuntimeDataset({
    nodes,
    selection: next,
    graphRevision: next.graphRevision,
    metadata,
    loadClip: async digest => {
      const declaration = declarations.get(digest);
      if (!declaration) fail(AVATAR_ERROR_CODES.INVALID_REFERENCE, 'Avatar clip is not declared by the selected graph', { digest });
      return readJsonBlob(source, declaration, signal);
    },
  });
  const dataset = await loadDataset(selection, options.signal);
  options.signal?.throwIfAborted();
  return {
    selection,
    graph,
    dataset,
    textureLoader: createInstalledTextureLoader(source),
    metadata,
    look: lookForSelection(selection, metadata, options.direction ?? 'F'),
    loadDataset,
  };
}

/** Shared install → assemble → render session used by desktop, web and editor hosts. */
export async function openInstalledAvatar(
  source: InstalledAvatarSource,
  selection: AvatarSelection,
  options: OpenInstalledAvatarOptions = {},
): Promise<InstalledAvatarSession> {
  const prepared = await prepareInstalledAvatar(source, selection, options);
  const renderer = await PixiAvatarRenderer.create(prepared.dataset, {
    ...options,
    textureLoader: prepared.textureLoader,
  });
  try {
    await renderer.setLook(prepared.look, 'Idle', 'Loop');
  } catch (error) {
    renderer.destroy();
    throw error;
  }
  let destroyed = false;
  const session: InstalledAvatarSession = {
    renderer,
    dataset: prepared.dataset,
    selection: prepared.selection,
    graph: prepared.graph,
    look: prepared.look,
    resolveLook: (next, direction) => lookForSelection(next, prepared.metadata, direction ?? prepared.look.direction),
    applySelection: async (next, direction) => {
      const checked = validateAvatarSelection(next);
      if (!checked.ok) {
        throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Invalid avatar selection', {
          errors: checked.errors,
        });
      }
      if (checked.value.graphRevision !== prepared.graph.graphRevision) {
        throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Selection belongs to a different avatar graph');
      }
      const dataset = await prepared.loadDataset(checked.value, options.signal);
      renderer.replaceDataset(dataset);
      const look = lookForSelection(checked.value, prepared.metadata, direction ?? session.look.direction);
      await renderer.setLook(look, 'Idle', 'Loop');
      session.dataset = dataset;
      session.selection = checked.value;
      session.look = look;
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      renderer.destroy();
    },
  };
  return session;
}
