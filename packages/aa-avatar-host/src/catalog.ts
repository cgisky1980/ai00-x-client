import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  avatarGraphRevision,
  canonicalAvatarPackRefs,
  stableAssetKey,
  stablePackKey,
  validateAvatarGraph,
  validateAvatarSelection,
} from 'aa-avatar-contracts';
import type { AssetRef, AvatarGraph, AvatarSelection, DependencyNode } from 'aa-avatar-contracts';
import type { AvatarEditorCatalog } from 'aa-avatar-editor';
import { loadVerifiedPackMetadata, openInstalledAvatar } from 'aa-avatar-runtime';
import type { InstalledAvatarSource, OpenInstalledAvatarOptions, InstalledAvatarSession } from 'aa-avatar-runtime';

const THUMBNAIL_TYPES = new Set(['default-look', 'outfit', 'held-item']);

/**
 * Renders one picker thumbnail per selectable style from the installed graph.
 * Uses the style's own primary texture so the card always matches the worn look;
 * the game's 96x96 UI sheet is stale for some styles (e.g. Ducktail).
 * Best effort: hosts without Blob/URL support simply show the color dot.
 */
async function loadStyleThumbnails(
  source: InstalledAvatarSource,
  nodes: readonly DependencyNode[],
  signal?: AbortSignal,
): Promise<Readonly<Record<string, string>> | undefined> {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const node of nodes) {
    const manifest = node.manifest;
    if (!THUMBNAIL_TYPES.has(manifest.type) || manifest.assets.length === 0) continue;
    const firstBySlot = new Map<string, AssetRef>();
    for (const asset of manifest.assets) {
      const slot = manifest.compatibility.socket ?? asset.assetId;
      if (!firstBySlot.has(slot)) firstBySlot.set(slot, asset);
    }
    for (const asset of firstBySlot.values()) {
      const variant = asset.variants[0];
      const id = stableAssetKey(asset);
      if (!variant || out[id]) continue;
      try {
        const bytes = await source.readBlob(variant.digest, signal);
        if (!bytes) continue;
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        out[id] = URL.createObjectURL(new Blob([buffer], { type: variant.mediaType }));
      } catch {
        // Thumbnails are decoration; a missing blob never blocks editing.
      }
    }
  }
  return out;
}

export interface LoadedAvatarCatalog {
  catalog: AvatarEditorCatalog;
  graph: AvatarGraph;
  selection: AvatarSelection;
}

/** Loads the exact active graph again; callers must not build a catalog from staging data. */
export async function loadInstalledAvatarCatalog(
  source: InstalledAvatarSource,
  input: AvatarSelection,
  signal?: AbortSignal,
): Promise<LoadedAvatarCatalog> {
  signal?.throwIfAborted();
  const validated = validateAvatarSelection(input);
  if (!validated.ok) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Invalid avatar selection', {
      errors: validated.errors,
    });
  }
  const selection = validated.value;
  const nodes = await source.loadGraph(selection, signal);
  signal?.throwIfAborted();
  if (nodes.length === 0) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed avatar graph is empty');
  }
  const graph: AvatarGraph = {
    graphRevision: selection.graphRevision,
    packs: canonicalAvatarPackRefs(nodes.map(node => node.ref)),
  };
  const checked = validateAvatarGraph(graph);
  if (!checked.ok || checked.value.graphRevision !== selection.graphRevision) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph does not match its selection', {
      errors: checked.ok ? [] : checked.errors,
    });
  }
  const metadata = await loadVerifiedPackMetadata(source, nodes, signal);
  signal?.throwIfAborted();
  const rigs = nodes.filter(node => node.manifest.type === 'core-rig');
  if (rigs.length !== 1) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed avatar graph must contain exactly one core rig');
  }
  const rigDocument = metadata.get(stablePackKey(rigs[0]!.ref));
  const rigMetadata = rigDocument && typeof rigDocument === 'object' && !Array.isArray(rigDocument)
    ? rigDocument as Record<string, unknown>
    : undefined;
  if (!rigMetadata || rigMetadata.colorSets === null || typeof rigMetadata.colorSets !== 'object' ||
      Array.isArray(rigMetadata.colorSets) || !Array.isArray(rigMetadata.dyePalette)) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Installed core rig color metadata is invalid');
  }
  const rigSlots = rigMetadata.slots !== null && typeof rigMetadata.slots === 'object' && !Array.isArray(rigMetadata.slots)
    ? rigMetadata.slots as Record<string, { label?: unknown; order?: unknown; dye?: unknown }>
    : undefined;
  return {
    selection,
    graph: checked.value,
    catalog: {
      graphRevision: checked.value.graphRevision,
      nodes,
      installedPackageIds: nodes.map(node => node.ref.packageId),
      colorSets: rigMetadata.colorSets as AvatarEditorCatalog['colorSets'],
      dyePalette: rigMetadata.dyePalette as string[],
      packMetadata: Object.fromEntries(metadata),
      slots: rigSlots as AvatarEditorCatalog['slots'],
      thumbnails: await loadStyleThumbnails(source, nodes, signal),
    },
  };
}

export function graphFromCatalog(catalog: AvatarEditorCatalog): AvatarGraph {
  const graph: AvatarGraph = {
    graphRevision: catalog.graphRevision,
    packs: canonicalAvatarPackRefs(catalog.nodes.map(node => node.ref)),
  };
  const checked = validateAvatarGraph(graph);
  if (!checked.ok || checked.value.graphRevision !== catalog.graphRevision ||
      avatarGraphRevision(checked.value.packs) !== catalog.graphRevision) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Editor catalog has an inconsistent graph revision', {
      errors: checked.ok ? [] : checked.errors,
    });
  }
  return checked.value;
}

/** Shared open boundary for previews and non-profile consumers. */
export function openHostedAvatar(
  source: InstalledAvatarSource,
  selection: AvatarSelection,
  options: OpenInstalledAvatarOptions = {},
): Promise<InstalledAvatarSession> {
  return openInstalledAvatar(source, selection, options);
}
