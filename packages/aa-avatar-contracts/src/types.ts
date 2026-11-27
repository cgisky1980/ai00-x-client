/** JSON values accepted in declarative avatar metadata. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type PackType =
  | 'core-rig'
  | 'core-character'
  | 'default-look'
  | 'outfit'
  | 'action-family'
  | 'held-item';

export interface PackRef {
  packageId: string;
  version: string;
  revision: string;
}

export interface ImageVariant {
  mediaType: 'image/webp' | 'image/png';
  digest: string;
  bytes: number;
}

export interface AssetRef extends PackRef {
  assetId: string;
  pixelDigest: string;
  variants: ImageVariant[];
}

export interface DependencyRef {
  packageId: string;
  range: string;
  optional?: boolean;
}

export interface Publisher {
  id: string;
  name?: string;
  publicKey?: string;
}

export interface Compatibility {
  rig?: string;
  socket?: string;
  bone?: string;
  mask?: string;
  action?: string;
}

export interface ManifestSignature {
  algorithm: 'ed25519';
  keyId: string;
  value: string;
}

export interface PackLink {
  relation: 'compatibility' | 'linked-part';
  packageId: string;
  range: string;
}

/** Safe global blob path -> SHA-256 of its encoded bytes. */
export type ExternalBlobs = Record<string, string>;

export interface PackManifest {
  schemaVersion: 1;
  package: PackRef;
  type: PackType;
  publisher: Publisher;
  compatibility: Compatibility;
  dependencies: DependencyRef[];
  assets: AssetRef[];
  externalBlobs: ExternalBlobs;
  links?: PackLink[];
  signature: ManifestSignature;
}

export interface ClipRef {
  digest: string;
  name: string;
  /** Duration in seconds. */
  duration: number;
  fps: number;
  loop: boolean;
}

export interface ClipEvent {
  /** Event time in seconds from the start of the clip. */
  at: number;
  name: string;
  data?: Record<string, JsonValue>;
}

export type ClipPhase = 'Start' | 'Loop' | 'End';
export type ClipDirection = 'F' | 'B' | 'L' | 'R';

export interface HeldTrack {
  socket?: string;
  item?: AssetRef;
  visibility?: ClipVisibility[];
}

export interface ClipVisibility {
  from: number;
  to: number;
  visible: boolean;
}

export interface BodySortRule {
  layer: string;
  before?: string[];
  after?: string[];
}

export interface ClipIndexEntry {
  familyId: string;
  phase: ClipPhase;
  direction: ClipDirection;
  clip: ClipRef;
  events?: ClipEvent[];
  held?: HeldTrack[];
  bodySort?: BodySortRule[];
}

export interface AvatarSelection {
  format: 'aa-avatar';
  version: 1;
  root: PackRef;
  slots: Record<string, AssetRef>;
  colors: Record<string, string>;
  /** Independent source secondary-channel overrides, keyed by rig-authored slot. */
  secondaryColors?: Record<string, string>;
  action?: PackRef;
  graphRevision: string;
}

/** Exact immutable package closure persisted atomically with a profile selection. */
export interface AvatarGraph {
  graphRevision: string;
  packs: PackRef[];
}

export interface DependencyNode {
  ref: PackRef;
  manifest: PackManifest;
  depth: number;
}

export interface InstallPlan {
  planId: string;
  root: PackRef;
  nodes: DependencyNode[];
  assets: AssetRef[];
  sharedBlobs: string[];
  required: string[];
  deferred: string[];
  pruneCandidates: string[];
  expiresAt: string;
}

export interface DownloadGrant {
  grantId: string;
  memberId: string;
  planId: string;
  revision: string;
  digest: string;
  expiresAt: string;
  offlineUntil?: string;
  signature: ManifestSignature;
}

export interface InstallationRecord {
  installationId: string;
  planId: string;
  activeGraphRevision: string;
  lastGoodGraphRevision?: string;
  installedAt: string;
  updatedAt: string;
  state: 'staged' | 'active' | 'rolled-back' | 'pruned';
  packs: PackRef[];
}

export interface Entitlement {
  memberId: string;
  packageId: string;
  revision?: string;
  source: 'operator' | 'future_payment';
  expiresAt?: string;
  revoked: boolean;
}

export interface AvatarSetupStatus {
  required: boolean;
  reason?: 'missing' | 'legacy' | 'invalid' | 'snapshot-missing';
}
