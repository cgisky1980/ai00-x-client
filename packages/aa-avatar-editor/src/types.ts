import type {
  AssetRef,
  AvatarSelection,
  ClipDirection,
  DependencyNode,
  PackManifest,
  PackRef,
} from 'aa-avatar-contracts';

export interface AvatarEditorColorSet {
  p: string;
  s: string;
  t: 0 | 1 | 2 | 3;
}

/** Optional rig-authored slot metadata (labels, paint group, layering order). */
export interface AvatarEditorSlotMeta {
  label?: string;
  order?: number;
  dye?: string;
}

/** A verified graph snapshot. The editor never resolves or installs packages itself. */
export interface AvatarEditorCatalog {
  graphRevision: string;
  nodes: readonly DependencyNode[];
  /** Omit to treat every catalog node as installed. */
  installedPackageIds?: readonly string[];
  /** Digest-verified core-rig metadata, keyed as `${slot}|${style}`. */
  colorSets?: Readonly<Record<string, AvatarEditorColorSet>>;
  /** The source renderer's authored preset palette, shared by both color channels. */
  dyePalette?: readonly string[];
  /** Digest-verified pack metadata keyed by stable pack identity. */
  packMetadata?: Readonly<Record<string, unknown>>;
  /** Digest-verified core-rig slot metadata keyed by runtime slot id. */
  slots?: Readonly<Record<string, AvatarEditorSlotMeta>>;
  /** Optional picker thumbnails keyed by style id (stable asset key). */
  thumbnails?: Readonly<Record<string, string>>;
}

export interface AvatarEditorStyleOption {
  id: string;
  styleId: string;
  groupId: string;
  name: string;
  slot: string;
  category: string;
  asset: AssetRef;
  pack: PackRef;
  colorKeys: readonly string[];
  colorSet?: AvatarEditorColorSet;
  sourceStyle?: string;
  linked: boolean;
  installed: boolean;
  missingPackageIds: readonly string[];
  installableRefs: readonly PackRef[];
}

export interface AvatarEditorSlotOption {
  id: string;
  label: string;
}

export interface AvatarEditorCategory {
  id: string;
  label: string;
  slots: readonly AvatarEditorSlotOption[];
}

export interface AvatarEditorActionOption {
  id: string;
  name: string;
  pack: PackRef;
  installed: boolean;
}

export interface AvatarEditorColorField {
  key: string;
  channel: 'primary' | 'secondary';
}

export interface AvatarEditorModel {
  categories: readonly AvatarEditorCategory[];
  styles: readonly AvatarEditorStyleOption[];
  actions: readonly AvatarEditorActionOption[];
  dyePalette: readonly string[];
  /** Invalid catalog entries are rejected rather than repaired or silently selected. */
  errors: readonly string[];
}

export interface AvatarEditorInstallRequest {
  refs: readonly PackRef[];
  packageIds: readonly string[];
}

export interface AvatarSaveReadiness {
  ready: boolean;
  errors: readonly string[];
}

export interface AvatarEditorChange {
  selection?: AvatarSelection;
  errors: readonly string[];
}

export interface AvatarPreviewProps {
  selection: AvatarSelection | null;
  direction: ClipDirection;
  ready: boolean;
}

/** Validated metadata retained internally while deriving the editor model. */
export interface CatalogPack {
  node: DependencyNode;
  manifest: PackManifest;
}
