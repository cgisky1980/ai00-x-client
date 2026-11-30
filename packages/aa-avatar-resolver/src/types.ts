import type {
  AssetRef,
  ClipDirection,
  ClipPhase,
  Compatibility,
  InstallPlan,
  PackManifest,
  PackRef,
} from 'aa-avatar-contracts';

export const AVATAR_DIRECTIONS: readonly ClipDirection[] = ['F', 'B', 'L', 'R'];
export const CLIP_PHASES: readonly ClipPhase[] = ['Start', 'Loop', 'End'];
export const MAX_GRAPH_DEPTH = 64;
export const MAX_GRAPH_NODES = 2048;

/** A range is used only for discovery; an exact ref is never upgraded. */
export type PackageSelector =
  | { packageId: string; range?: string }
  | PackRef;

export interface RegistryMetadata {
  ref: PackRef;
}

export interface RegistryMetadataPage {
  schemaVersion: 1;
  /** Registry snapshot identifier. Pages in one listing must agree. */
  generation: string;
  items: RegistryMetadata[];
  nextCursor?: string;
}

export interface RegistryManifestResponse {
  generation: string;
  manifest: unknown;
}

export interface RegistryTransport {
  listMetadata(request: {
    cursor?: string;
    limit: number;
    signal?: AbortSignal;
  }): Promise<RegistryMetadataPage>;
  getManifest(request: {
    ref: PackRef;
    signal?: AbortSignal;
  }): Promise<RegistryManifestResponse>;
  /** Raw encoded JSON bytes, so the resolver can verify the declared digest. */
  getClipBytes?(request: {
    ref: PackRef;
    blobPath: string;
    digest: string;
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
}

export interface SignatureVerifier {
  /** Payload is canonical JSON of the manifest with only `signature` removed. */
  verify(request: {
    manifest: PackManifest;
    payload: string;
    signal?: AbortSignal;
  }): Promise<boolean>;
}

export interface RegistryClientOptions {
  transport: RegistryTransport;
  verifier: SignatureVerifier;
  now?: () => number;
  metadataCacheTtlMs?: number;
  pageSize?: number;
}

/**
 * Injected I/O boundary. Implementations must return verified manifests only;
 * RegistryClient is the provided implementation that enforces this boundary.
 */
export interface AvatarRepository {
  listVersions(packageId: string, signal?: AbortSignal): Promise<PackRef[]>;
  loadVerifiedManifest(ref: PackRef, signal?: AbortSignal): Promise<PackManifest>;
  loadClipBytes?(request: {
    ref: PackRef;
    blobPath: string;
    digest: string;
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
  /** Verified content-addressed metadata bytes declared by the manifest. */
  loadMetadataBytes?(request: {
    ref: PackRef;
    blobPath: string;
    digest: string;
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
}

export interface AssetSelection {
  packageId: string;
  /** Empty excludes the pack's assets. Omitted packs retain all assets when a filter is supplied. */
  assetIds: readonly string[];
}

export interface PersistedGraph {
  /** Previously persisted exact refs, not selectors or "latest" aliases. */
  packs: readonly PackRef[];
  graphRevision?: string;
}

export interface ResolutionOptions {
  compatibility?: Compatibility;
  action?: PackageSelector;
  directions?: readonly ClipDirection[];
  phases?: readonly ClipPhase[];
  assets?: readonly AssetSelection[];
  previous?: PersistedGraph;
  /** Exact refs that must survive pruning even when absent from the new graph. */
  protectedPacks?: readonly PackRef[];
  now?: number;
  planTtlMs?: number;
  signal?: AbortSignal;
}

export interface ExactResolutionOptions extends Omit<ResolutionOptions, 'root' | 'action'> {
  root: PackRef;
  action?: PackRef;
}

export interface LatestResolutionOptions extends Omit<ResolutionOptions, 'root'> {
  root: PackageSelector;
}

export interface ResolvedGraph {
  root: PackRef;
  action?: PackRef;
  /** Persist these exact refs; never persist a selector or dist-tag. */
  packages: PackRef[];
  graphRevision: string;
}

export interface ResolutionResult {
  resolution: ResolvedGraph;
  plan: InstallPlan;
}

export type { AssetRef, PackManifest, PackRef };
