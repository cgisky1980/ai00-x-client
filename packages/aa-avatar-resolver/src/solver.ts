import {
  avatarGraphRevision,
  canonicalAvatarPackRefs,
  canonicalJson,
  isPackRef,
  isSemverRange,
  sha256Hex,
  stableAssetKey,
  stablePackKey,
  validateClipIndexEntry,
  validateInstallPlan,
  validatePackRef,
} from 'aa-avatar-contracts';
import type {
  AssetRef,
  ClipDirection,
  ClipIndexEntry,
  ClipPhase,
  Compatibility,
  DependencyNode,
  InstallPlan,
  PackLink,
  PackManifest,
  PackRef,
} from 'aa-avatar-contracts';
import semver from 'semver';
import { AvatarResolverError, canOmitOptional, fail, isResolverError, RESOLVER_FAILURES, throwIfCancelled } from './errors';
import {
  AVATAR_DIRECTIONS,
  CLIP_PHASES,
  MAX_GRAPH_DEPTH,
  MAX_GRAPH_NODES,
} from './types';
import type {
  AssetSelection,
  AvatarRepository,
  ExactResolutionOptions,
  LatestResolutionOptions,
  PackageSelector,
  ResolutionOptions,
  ResolutionResult,
  ResolvedGraph,
} from './types';

const ZERO_REVISION = `sha256:${'0'.repeat(64)}`;
const COMPATIBILITY_KEYS = ['rig', 'socket', 'bone', 'mask', 'action'] as const;
const ASSET_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

interface Constraint {
  range: string;
  optional: boolean;
  from: string;
  relation: 'dependency' | 'link' | 'selection';
}

interface Edge {
  from: string;
  to: string;
  relation: 'dependency' | 'compatibility' | 'linked-part' | 'selection';
}

interface SelectedNode {
  ref: PackRef;
  manifest: PackManifest;
}

interface SearchState {
  constraints: Map<string, Constraint[]>;
  selected: Map<string, SelectedNode>;
  edges: Edge[];
  frontier: string[];
}

interface EdgeResume {
  packageId: string;
  edgeIndex: number;
  parent?: EdgeResume;
}

interface PreparedOptions {
  compatibility?: Compatibility;
  directions: Set<ClipDirection>;
  phases: Set<ClipPhase>;
  assets?: Map<string, Set<string>>;
  previous: PackRef[];
  protectedPacks: PackRef[];
  now: number;
  planTtlMs: number;
  signal?: AbortSignal;
}

function assertPackageId(packageId: string): void {
  const result = validatePackRef({ packageId, version: '0.0.0', revision: ZERO_REVISION });
  if (!result.ok) {
    fail('INVALID_REFERENCE', RESOLVER_FAILURES.INVALID_REFERENCE, `Invalid package ID: ${packageId}`, { errors: result.errors });
  }
}

function normalizeSelector(selector: PackageSelector): { packageId: string; range: string; exact?: PackRef } {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) {
    fail('INVALID_REFERENCE', RESOLVER_FAILURES.MISSING_PACKAGE, 'Package selector must be an object');
  }
  if ('version' in selector || 'revision' in selector) {
    if (!isPackRef(selector) || 'range' in selector) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH, 'An exact package selector must be a complete PackRef without a range');
    }
    return { packageId: selector.packageId, range: selector.version, exact: { ...selector } };
  }
  const record = selector as { packageId?: unknown; range?: unknown };
  if (typeof record.packageId !== 'string') {
    fail('INVALID_REFERENCE', RESOLVER_FAILURES.MISSING_PACKAGE, 'Package selector requires packageId');
  }
  assertPackageId(record.packageId);
  const range = record.range ?? '*';
  if (typeof range !== 'string' || !isSemverRange(range)) {
    fail('INVALID_VERSION', RESOLVER_FAILURES.INVALID_VERSION, `Invalid semver range for ${record.packageId}`);
  }
  return { packageId: record.packageId, range };
}

function normalizeCompatibility(input?: Compatibility): Compatibility | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('INVALID_SCHEMA', RESOLVER_FAILURES.INCOMPATIBLE, 'Compatibility must be an object');
  }
  const output: Compatibility = {};
  for (const key of Object.keys(input)) {
    if (!COMPATIBILITY_KEYS.some((candidate) => candidate === key)) {
      fail('UNKNOWN_FIELD', RESOLVER_FAILURES.INCOMPATIBLE, `Unknown compatibility field ${key}`);
    }
    const value = input[key as keyof Compatibility];
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
      fail('INVALID_VALUE', RESOLVER_FAILURES.INCOMPATIBLE, `Invalid compatibility value for ${key}`);
    }
    output[key as keyof Compatibility] = value;
  }
  return output;
}

function normalizeDirections(input?: readonly ClipDirection[]): Set<ClipDirection> {
  if (input === undefined) return new Set(AVATAR_DIRECTIONS);
  if (!Array.isArray(input) || input.length === 0) {
    fail('INVALID_VALUE', RESOLVER_FAILURES.INVALID_DIRECTION, 'At least one public direction is required');
  }
  const directions = new Set<ClipDirection>();
  for (const direction of input) {
    if (!AVATAR_DIRECTIONS.some((candidate) => candidate === direction)) {
      fail('UNSUPPORTED_FORMAT', RESOLVER_FAILURES.INVALID_DIRECTION, `Unsupported avatar direction: ${String(direction)}`);
    }
    directions.add(direction);
  }
  return directions;
}

function normalizePhases(input?: readonly ClipPhase[]): Set<ClipPhase> {
  if (input === undefined) return new Set(CLIP_PHASES);
  if (!Array.isArray(input) || input.length === 0) {
    fail('INVALID_VALUE', RESOLVER_FAILURES.INVALID_PHASE, 'At least one clip phase is required');
  }
  const phases = new Set<ClipPhase>();
  for (const phase of input) {
    if (!CLIP_PHASES.some((candidate) => candidate === phase)) {
      fail('UNSUPPORTED_FORMAT', RESOLVER_FAILURES.INVALID_PHASE, `Unsupported clip phase: ${String(phase)}`);
    }
    phases.add(phase);
  }
  return phases;
}

function normalizeRefs(input: readonly PackRef[] | undefined, name: string): PackRef[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_GRAPH_NODES) {
    fail('INVALID_VALUE', RESOLVER_FAILURES.INVALID_REFERENCE, `${name} must contain at most ${MAX_GRAPH_NODES} exact refs`);
  }
  return input.map((ref) => {
    if (!isPackRef(ref)) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.INVALID_REFERENCE, `${name} must contain only exact PackRefs`);
    }
    return { ...ref };
  });
}

function normalizeAssets(input?: readonly AssetSelection[]): Map<string, Set<string>> | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) {
    fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_ASSET_SELECTION, 'Asset selection must be an array');
  }
  const selections = new Map<string, Set<string>>();
  for (const selection of input) {
    if (!selection || typeof selection !== 'object' || typeof selection.packageId !== 'string' || !Array.isArray(selection.assetIds)) {
      fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_ASSET_SELECTION, 'Each asset selection requires packageId and assetIds');
    }
    assertPackageId(selection.packageId);
    if (selections.has(selection.packageId)) {
      fail('DUPLICATE_ID', RESOLVER_FAILURES.INVALID_ASSET_SELECTION, `Duplicate asset selection for ${selection.packageId}`);
    }
    const ids = new Set<string>();
    for (const id of selection.assetIds) {
      if (typeof id !== 'string' || !ASSET_ID.test(id)) {
        fail('INVALID_REFERENCE', RESOLVER_FAILURES.INVALID_ASSET_SELECTION, `Invalid asset ID: ${String(id)}`);
      }
      if (ids.has(id)) {
        fail('DUPLICATE_ID', RESOLVER_FAILURES.INVALID_ASSET_SELECTION, `Duplicate selected asset ${selection.packageId}:${id}`);
      }
      ids.add(id);
    }
    selections.set(selection.packageId, ids);
  }
  return selections;
}

function prepareOptions(options: ResolutionOptions): PreparedOptions {
  const now = options.now ?? Date.now();
  const planTtlMs = options.planTtlMs ?? 15 * 60_000;
  if (!Number.isFinite(now) || !Number.isSafeInteger(planTtlMs) || planTtlMs < 0 || now + planTtlMs > 8.64e15) {
    fail('INVALID_TIMESTAMP', RESOLVER_FAILURES.INVALID_PLAN, 'Invalid plan clock or TTL');
  }
  return {
    compatibility: normalizeCompatibility(options.compatibility),
    directions: normalizeDirections(options.directions),
    phases: normalizePhases(options.phases),
    assets: normalizeAssets(options.assets),
    previous: normalizeRefs(options.previous?.packs, 'previous.packs'),
    protectedPacks: normalizeRefs(options.protectedPacks, 'protectedPacks'),
    now,
    planTtlMs,
    signal: options.signal,
  };
}

function cloneState(state: SearchState): SearchState {
  return {
    constraints: new Map([...state.constraints].map(([id, constraints]) => [id, [...constraints]])),
    selected: new Map(state.selected),
    edges: [...state.edges],
    frontier: [...state.frontier],
  };
}

function satisfiesConstraints(ref: PackRef, constraints: readonly Constraint[]): boolean {
  return constraints.every((constraint) => semver.satisfies(ref.version, constraint.range));
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareRefs(left: PackRef, right: PackRef): number {
  return semver.rcompare(left.version, right.version) || compareText(left.revision, right.revision);
}

function compatibilityMismatch(expected: Compatibility, actual: Compatibility): Array<(typeof COMPATIBILITY_KEYS)[number]> {
  return COMPATIBILITY_KEYS.filter((key) => expected[key] !== undefined && actual[key] !== undefined && expected[key] !== actual[key]);
}

function graphAnalysis(state: SearchState, rootId: string): Map<string, number> {
  if (state.selected.size > MAX_GRAPH_NODES) {
    fail('CONFLICT', RESOLVER_FAILURES.GRAPH_NODE_LIMIT, `Dependency graph exceeds ${MAX_GRAPH_NODES} nodes`, { limit: MAX_GRAPH_NODES });
  }
  const adjacency = new Map<string, string[]>();
  for (const id of state.selected.keys()) adjacency.set(id, []);
  for (const edge of state.edges) {
    if (state.selected.has(edge.from) && state.selected.has(edge.to)) adjacency.get(edge.from)?.push(edge.to);
  }
  const colors = new Map<string, 0 | 1 | 2>();
  const depths = new Map<string, number>();
  const stack: string[] = [];
  let maximumDepth = 0;
  const visit = (id: string, depth: number): void => {
    const color = colors.get(id) ?? 0;
    if (color === 1) {
      const start = stack.indexOf(id);
      fail('CONFLICT', RESOLVER_FAILURES.GRAPH_CYCLE, 'Dependency graph contains a cycle', { path: [...stack.slice(start), id] });
    }
    const knownDepth = depths.get(id) ?? -1;
    if (color === 2 && knownDepth >= depth) return;
    colors.set(id, 1);
    stack.push(id);
    depths.set(id, Math.max(knownDepth, depth));
    maximumDepth = Math.max(maximumDepth, depth);
    for (const target of adjacency.get(id) ?? []) {
      if (state.selected.has(target)) visit(target, depth + 1);
    }
    stack.pop();
    colors.set(id, 2);
  };
  if (!state.selected.has(rootId)) {
    fail('GRAPH_MISMATCH', RESOLVER_FAILURES.MISSING_PACKAGE, 'Resolved graph is missing its root');
  }
  visit(rootId, 0);
  // Selection roots (notably action) are connected synthetically to the plan root.
  for (const id of state.selected.keys()) {
    if (!colors.has(id)) visit(id, 0);
  }
  if (maximumDepth > MAX_GRAPH_DEPTH) {
    fail('CONFLICT', RESOLVER_FAILURES.GRAPH_DEPTH_LIMIT, `Dependency graph exceeds depth ${MAX_GRAPH_DEPTH}`, { limit: MAX_GRAPH_DEPTH, depth: maximumDepth });
  }
  return depths;
}

function manifestEdges(manifest: PackManifest): Array<Omit<Edge, 'from'> & { range: string; optional: boolean }> {
  const edges: Array<Omit<Edge, 'from'> & { range: string; optional: boolean }> = [];
  for (const dependency of manifest.dependencies) {
    edges.push({ to: dependency.packageId, relation: 'dependency', range: dependency.range, optional: dependency.optional === true });
  }
  const links: PackLink[] = [...manifest.links ?? []].sort((left, right) =>
    compareText(left.relation, right.relation) || compareText(left.packageId, right.packageId) || compareText(left.range, right.range));
  for (const link of links) {
    edges.push({ to: link.packageId, relation: link.relation, range: link.range, optional: false });
  }
  return edges.sort((left, right) => compareText(left.relation, right.relation) || compareText(left.to, right.to) || compareText(left.range, right.range));
}

function firstFailure(errors: AvatarResolverError[]): AvatarResolverError {
  return errors[0] ?? new AvatarResolverError('CONFLICT', RESOLVER_FAILURES.VERSION_CONFLICT, 'No compatible dependency solution exists');
}

/** Deterministic backtracking solver. All I/O and trust decisions are injected. */
export class AvatarSolver {
  private readonly repository: AvatarRepository;

  constructor(repository: AvatarRepository) {
    this.repository = repository;
  }

  resolveExact(options: ExactResolutionOptions): Promise<ResolutionResult> {
    if (!isPackRef(options.root)) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH, 'resolveExact requires a complete persisted PackRef');
    }
    if (options.action !== undefined && !isPackRef(options.action)) {
      fail('INVALID_REFERENCE', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH, 'resolveExact action must be a complete PackRef');
    }
    return this.resolve(options.root, options.action, options);
  }

  resolveLatest(options: LatestResolutionOptions): Promise<ResolutionResult> {
    return this.resolve(options.root, options.action, options);
  }

  private async resolve(rootSelector: PackageSelector, actionSelector: PackageSelector | undefined, options: ResolutionOptions): Promise<ResolutionResult> {
    const prepared = prepareOptions(options);
    throwIfCancelled(prepared.signal);
    const root = normalizeSelector(rootSelector);
    const action = actionSelector === undefined ? undefined : normalizeSelector(actionSelector);
    let candidates: PackRef[];
    if (root.exact) candidates = [root.exact];
    else {
      const refs = await this.repository.listVersions(root.packageId, prepared.signal);
      candidates = refs.filter((ref) => ref.packageId === root.packageId && semver.satisfies(ref.version, root.range)).sort(compareRefs);
      if (candidates.length === 0) highestMatch(refs, root.packageId, root.range);
    }
    let solved: SearchState | undefined;
    let expected: Compatibility = {};
    const failures: AvatarResolverError[] = [];
    for (const rootRef of candidates) {
      throwIfCancelled(prepared.signal);
      try {
        const rootManifest = await this.repository.loadVerifiedManifest(rootRef, prepared.signal);
        assertManifestIdentity(rootManifest, rootRef);
        expected = { ...rootManifest.compatibility, ...prepared.compatibility };
        assertCompatible(rootManifest, expected);
        const state: SearchState = {
          constraints: new Map([[root.packageId, [{ range: rootRef.version, optional: false, from: root.packageId, relation: 'selection' }]]]),
          selected: new Map([[root.packageId, { ref: { ...rootRef }, manifest: rootManifest }]]),
          edges: [],
          frontier: [],
        };
        if (action) {
          state.constraints.set(action.packageId, [{ range: action.exact?.version ?? action.range, optional: false, from: root.packageId, relation: 'selection' }]);
          state.edges.push({ from: root.packageId, to: action.packageId, relation: 'selection' });
          state.frontier.push(action.packageId);
        }
        solved = await this.expandEdges(state, root.packageId, 0, root.packageId, expected, prepared);
        break;
      } catch (error) {
        if (!isResolverError(error) || !isGraphRecoverable(error)) throw error;
        failures.push(error);
      }
    }
    if (!solved) throw firstFailure(failures);
    return this.buildResult(solved, root.packageId, action?.packageId, expected, prepared);
  }

  private async search(state: SearchState, rootId: string, expected: Compatibility, options: PreparedOptions, resume?: EdgeResume): Promise<SearchState> {
    throwIfCancelled(options.signal);
    for (const [id, selected] of state.selected) {
      if (!satisfiesConstraints(selected.ref, state.constraints.get(id) ?? [])) {
        fail('CONFLICT', RESOLVER_FAILURES.VERSION_CONFLICT, `Selected ${id}@${selected.ref.version} no longer satisfies all constraints`, { packageId: id });
      }
    }
    let index = state.frontier.findIndex((id) => !state.selected.has(id));
    if (index < 0) {
      if (resume) return this.expandEdges(state, resume.packageId, resume.edgeIndex, rootId, expected, options, resume.parent);
      graphAnalysis(state, rootId);
      return state;
    }
    const packageId = state.frontier[index];
    const constraints = state.constraints.get(packageId) ?? [];
    const refs = await this.repository.listVersions(packageId, options.signal);
    const candidates = refs
      .filter((ref) => ref.packageId === packageId && satisfiesConstraints(ref, constraints))
      .sort(compareRefs);
    if (candidates.length === 0) {
      const reason = refs.length === 0 ? RESOLVER_FAILURES.MISSING_PACKAGE : RESOLVER_FAILURES.VERSION_CONFLICT;
      fail(reason === RESOLVER_FAILURES.MISSING_PACKAGE ? 'NOT_FOUND' : 'CONFLICT', reason,
        refs.length === 0 ? `Missing dependency ${packageId}` : `No version of ${packageId} satisfies all dependency constraints`,
        { packageId, ranges: constraints.map((constraint) => constraint.range) });
    }
    const failures: AvatarResolverError[] = [];
    for (const ref of candidates) {
      throwIfCancelled(options.signal);
      try {
        const manifest = await this.repository.loadVerifiedManifest(ref, options.signal);
        assertManifestIdentity(manifest, ref);
        assertCompatible(manifest, expected);
        if (packageId === actionPackageId(state, rootId) && manifest.type !== 'action-family') {
          fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INCOMPATIBLE, `Selected action ${packageId} is not an action-family`);
        }
        const next = cloneState(state);
        if (next.selected.size >= MAX_GRAPH_NODES) {
          fail('CONFLICT', RESOLVER_FAILURES.GRAPH_NODE_LIMIT, `Dependency graph exceeds ${MAX_GRAPH_NODES} nodes`);
        }
        next.selected.set(packageId, { ref: { ...ref }, manifest });
        next.frontier.splice(index, 1);
        graphAnalysis(next, rootId);
        return await this.expandEdges(next, packageId, 0, rootId, expected, options, resume);
      } catch (error) {
        if (!isResolverError(error) || !isGraphRecoverable(error)) throw error;
        failures.push(error);
      }
    }

    throw firstFailure(failures);
  }

  private async expandEdges(state: SearchState, packageId: string, edgeIndex: number, rootId: string, expected: Compatibility, options: PreparedOptions, resume?: EdgeResume): Promise<SearchState> {
    const manifest = state.selected.get(packageId)?.manifest;
    if (!manifest) {
      fail('GRAPH_MISMATCH', RESOLVER_FAILURES.MISSING_PACKAGE, `Missing selected manifest for ${packageId}`);
    }
    const edges = manifestEdges(manifest);
    if (edgeIndex >= edges.length) return this.search(state, rootId, expected, options, resume);
    const edge = edges[edgeIndex];
    const next = cloneState(state);
    next.edges.push({ from: packageId, to: edge.to, relation: edge.relation });
    const constraints = next.constraints.get(edge.to) ?? [];
    const selected = next.selected.get(edge.to);
    if (selected && !satisfiesConstraints(selected.ref, [...constraints, { range: edge.range, optional: edge.optional, from: packageId, relation: edge.relation === 'dependency' ? 'dependency' : 'link' }])) {
      if (edge.optional) return this.expandEdges(state, packageId, edgeIndex + 1, rootId, expected, options, resume);
      fail('CONFLICT', RESOLVER_FAILURES.VERSION_CONFLICT, `Dependency ${edge.to} conflicts with ${packageId}`, { packageId: edge.to, range: edge.range });
    }
    next.constraints.set(edge.to, [...constraints, {
      range: edge.range,
      optional: edge.optional,
      from: packageId,
      relation: edge.relation === 'dependency' ? 'dependency' : 'link',
    }]);
    if (!next.selected.has(edge.to)) next.frontier.push(edge.to);
    try {
      graphAnalysis(next, rootId);
      const result = next.selected.has(edge.to)
        ? await this.expandEdges(next, packageId, edgeIndex + 1, rootId, expected, options, resume)
        : await this.search(next, rootId, expected, options, { packageId, edgeIndex: edgeIndex + 1, parent: resume });
      return result;
    } catch (error) {
      if (edge.optional && canOmitOptional(error)) {
        return this.expandEdges(state, packageId, edgeIndex + 1, rootId, expected, options, resume);
      }
      throw error;
    }
  }

  private async buildResult(state: SearchState, rootId: string, actionId: string | undefined, expected: Compatibility, options: PreparedOptions): Promise<ResolutionResult> {
    throwIfCancelled(options.signal);
    const depths = graphAnalysis(state, rootId);
    for (const node of state.selected.values()) assertCompatible(node.manifest, expected);
    const nodes: DependencyNode[] = [...state.selected].map(([id, node]) => ({
      ref: { ...node.ref },
      manifest: structuredClone(node.manifest),
      depth: depths.get(id) ?? 0,
    })).sort((left, right) => left.depth - right.depth || compareText(left.ref.packageId, right.ref.packageId) || compareRefs(left.ref, right.ref));
    const root = state.selected.get(rootId)?.ref;
    if (!root) fail('GRAPH_MISMATCH', RESOLVER_FAILURES.MISSING_PACKAGE, 'Resolved graph is missing its root');
    const selectedAssetIds = new Map<string, AssetRef[]>();
    const selectedAssetKeys = new Set<string>();
    for (const node of nodes) {
      const filter = options.assets?.get(node.ref.packageId);
      const assets = node.manifest.assets.filter((asset) => filter === undefined || filter.has(asset.assetId));
      if (filter) {
        for (const id of filter) {
          if (!node.manifest.assets.some((asset) => asset.assetId === id)) {
            fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INVALID_ASSET_SELECTION, `Selected asset ${node.ref.packageId}:${id} is absent from its manifest`);
          }
        }
      }
      selectedAssetIds.set(node.ref.packageId, assets);
      for (const asset of assets) selectedAssetKeys.add(stableAssetKey(asset));
    }
    for (const packageId of options.assets?.keys() ?? []) {
      if (!state.selected.has(packageId)) {
        fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INVALID_ASSET_SELECTION, `Selected asset package ${packageId} is absent from the graph`);
      }
    }
    const assets = nodes.flatMap((node) => selectedAssetIds.get(node.ref.packageId) ?? [])
      .sort((left, right) => compareText(stableAssetKey(left), stableAssetKey(right)));
    const blobReferences = new Map<string, { owners: Set<string>; digest: string }>();
    for (const node of nodes) {
      const localBlobs = new Map<string, string>();
      const addLocal = (path: string, digest: string): void => {
        const existing = localBlobs.get(path);
        if (existing !== undefined && existing !== digest) {
          fail('INVALID_DIGEST', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Conflicting digests for shared blob ${path}`);
        }
        localBlobs.set(path, digest);
      };
      for (const [path, digest] of Object.entries(node.manifest.externalBlobs)) addLocal(path, digest);
      for (const asset of node.manifest.assets) {
        for (const variant of asset.variants) {
          addLocal(`textures/${variant.digest.slice('sha256:'.length)}.${variant.mediaType === 'image/webp' ? 'webp' : 'png'}`, variant.digest);
        }
      }
      for (const [path, digest] of localBlobs) {
        const previous = blobReferences.get(path);
        if (previous && previous.digest !== digest) {
          fail('INVALID_DIGEST', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Conflicting digests for shared blob ${path}`);
        }
        blobReferences.set(path, { owners: new Set([...previous?.owners ?? [], stablePackKey(node.ref)]), digest });
      }
    }
    const required = new Set<string>();
    const deferred = new Set<string>();
    for (const node of nodes) {
      for (const asset of node.manifest.assets) {
        const variants = asset.variants.slice().sort((left, right) =>
          left.bytes - right.bytes || compareText(left.mediaType, right.mediaType) || compareText(left.digest, right.digest));
        const selected = selectedAssetKeys.has(stableAssetKey(asset));
        variants.forEach((variant, index) => {
          const extension = variant.mediaType === 'image/webp' ? 'webp' : 'png';
          const path = `textures/${variant.digest.slice('sha256:'.length)}.${extension}`;
          if (selected && index === 0) required.add(path);
          else deferred.add(path);
        });
      }
    }
    const clipPaths = [...blobReferences.keys()].filter((path) => path.startsWith('shared-clips/')).sort();
    const metadataCache = new Map<string, Promise<ClipIndexEntry[]>>();
    const loadClipIndex = async (owner: SelectedNode): Promise<ClipIndexEntry[]> => {
      const key = stablePackKey(owner.ref);
      const cached = metadataCache.get(key);
      if (cached) return cached;
      const pending = (async (): Promise<ClipIndexEntry[]> => {
        if (owner.manifest.type !== 'action-family') {
          fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, 'Shared clips must be owned by an action-family pack');
        }
        const entry = Object.entries(owner.manifest.externalBlobs).find(([blobPath]) => blobPath.startsWith('metadata/'));
        if (!entry || !this.repository.loadMetadataBytes) {
          fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, 'Verified action-family metadata is required to prune clips');
        }
        const [metadataPath, metadataDigest] = entry;
        required.add(metadataPath);
        const bytes = await this.repository.loadMetadataBytes({ ref: owner.ref, blobPath: metadataPath, digest: metadataDigest, signal: options.signal });
        throwIfCancelled(options.signal);
        if (`sha256:${sha256Hex(bytes)}` !== metadataDigest) {
          fail('INVALID_DIGEST', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Metadata digest mismatch for ${metadataPath}`);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch {
          fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Metadata is not valid UTF-8 JSON: ${metadataPath}`);
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray((parsed as { entries?: unknown }).entries)) {
          fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Action metadata must contain clip entries: ${metadataPath}`);
        }
        return (parsed as { entries: unknown[] }).entries.map((value) => {
          const validation = validateClipIndexEntry(value);
          if (!validation.ok) {
            fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Invalid action metadata entry in ${metadataPath}`, { errors: validation.errors });
          }
          return validation.value;
        });
      })();
      metadataCache.set(key, pending);
      return pending;
    };
    for (const path of clipPaths) {
      const reference = blobReferences.get(path);
      const owner = nodes.find((node) => Object.hasOwn(node.manifest.externalBlobs, path));
      if (!reference || !owner) continue;
      if (!this.repository.loadClipBytes) {
        deferred.add(path);
        continue;
      }
      const bytes = await this.repository.loadClipBytes({ ref: owner.ref, blobPath: path, digest: reference.digest, signal: options.signal });
      throwIfCancelled(options.signal);
      if (`sha256:${sha256Hex(bytes)}` !== reference.digest) {
        fail('INVALID_DIGEST', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Clip blob digest mismatch for ${path}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Clip blob is not valid UTF-8 JSON: ${path}`);
      }
      const document = parseSharedClipDocument(parsed, path);
      if (!document.available) {
        deferred.add(path);
        continue;
      }
      const entries = (await loadClipIndex(owner)).filter((entry) => entry.clip.digest === reference.digest);
      if (entries.length === 0) {
        fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Clip ${path} is not referenced by its action metadata`);
      }
      for (const entry of entries) {
        const expectedView = entry.direction === 'F' ? 'F' : entry.direction === 'B' ? 'B' : 'S';
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
            (parsed as { name?: unknown }).name !== entry.clip.name) {
          fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Clip ${path} name does not match its action metadata`);
        }
        if (document.sourceView !== expectedView) {
          fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `Clip ${path} source view does not match ${entry.direction}`);
        }
      }
      const active = entries.some((entry) => options.directions.has(entry.direction) && options.phases.has(entry.phase));
      ;(active ? required : deferred).add(path);
    }
    // A content-addressed blob needed by any selected asset/active clip is never deferred.
    for (const path of required) deferred.delete(path);
    const sharedBlobs = [...blobReferences].filter(([path, reference]) => reference.owners.size > 1 || path.startsWith('shared-clips/')).map(([path]) => path).sort();
    const currentKeys = new Set(nodes.map((node) => stablePackKey(node.ref)));
    const protectedKeys = new Set(options.protectedPacks.map(stablePackKey));
    protectedKeys.add(stablePackKey(root));
    const pruneCandidates = [...new Set(options.previous.map(stablePackKey))]
      .filter((key) => !currentKeys.has(key) && !protectedKeys.has(key)).sort();
    const graphPackages = canonicalAvatarPackRefs(nodes.map((node) => node.ref));
    const graphRevision = avatarGraphRevision(graphPackages);
    const expiresAt = new Date(options.now + options.planTtlMs).toISOString();
    const action = actionId ? state.selected.get(actionId)?.ref : undefined;
    const resolution: ResolvedGraph = {
      root: { ...root },
      ...(action ? { action: { ...action } } : {}),
      packages: graphPackages,
      graphRevision,
    };
    const planWithoutId = {
      root: resolution.root,
      nodes,
      assets,
      sharedBlobs,
      required: [...required].sort(),
      deferred: [...deferred].sort(),
      pruneCandidates,
      expiresAt,
    };
    const plan: InstallPlan = {
      planId: `plan-${sha256Hex(canonicalJson(planWithoutId)).slice(0, 24)}`,
      ...planWithoutId,
    };
    const validation = validateInstallPlan(plan);
    if (!validation.ok) {
      fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INVALID_PLAN, `Resolver produced an invalid install plan: ${validation.errors.join('; ')}`, { errors: validation.errors });
    }
    return { resolution, plan: structuredClone(validation.value) };
  }
}

function parseSharedClipDocument(value: unknown, path: string): { available: boolean; sourceView: 'F' | 'B' | 'S' } {
  const invalid = (message: string): never => fail('INVALID_SCHEMA', RESOLVER_FAILURES.INVALID_CLIP_BLOB, `${message}: ${path}`);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid('Clip blob must contain a document object');
  const document = value as Record<string, unknown>;
  if (document.schemaVersion !== 1) invalid('Clip schemaVersion must be 1');
  if (typeof document.name !== 'string' || document.name.length === 0) invalid('Clip name is required');
  if (document.sourceView !== 'F' && document.sourceView !== 'B' && document.sourceView !== 'S') invalid('Clip sourceView must be F/B/S');
  const sourceView = document.sourceView as 'F' | 'B' | 'S';
  if (typeof document.fps !== 'number' || !Number.isFinite(document.fps) || document.fps <= 0) invalid('Clip fps must be positive');
  if (typeof document.loop !== 'boolean') invalid('Clip loop must be boolean');
  if (document.available === false) {
    if (document.duration !== 0 || document.animation !== null) invalid('Unavailable clip must have duration 0 and null animation');
    return { available: false, sourceView };
  }
  if (typeof document.duration !== 'number' || !Number.isFinite(document.duration) || document.duration <= 0) invalid('Clip duration must be positive');
  if (document.animation === null || typeof document.animation !== 'object' || Array.isArray(document.animation)) invalid('Clip animation must be an object');
  const animation = document.animation as Record<string, unknown>;
  if (animation.v !== document.sourceView || animation.d !== document.duration || !Array.isArray(animation.f) || animation.f.length === 0) {
    invalid('Clip animation view/duration/frames do not match its document');
  }
  return { available: true, sourceView };
}

function highestMatch(refs: PackRef[], packageId: string, range: string): PackRef {
  const candidates = refs.filter((ref) => ref.packageId === packageId && semver.satisfies(ref.version, range)).sort(compareRefs);
  const selected = candidates[0];
  if (!selected) {
    fail('NOT_FOUND', RESOLVER_FAILURES.MISSING_PACKAGE, `No version of ${packageId} satisfies ${range}`, { packageId, range });
  }
  return { ...selected };
}

function assertManifestIdentity(manifest: PackManifest, ref: PackRef): void {
  if (stablePackKey(manifest.package) !== stablePackKey(ref)) {
    fail('INVALID_REFERENCE', RESOLVER_FAILURES.IMMUTABLE_REF_MISMATCH, 'Manifest identity does not match its exact ref', { requested: ref, received: manifest.package });
  }
}

function assertCompatible(manifest: PackManifest, expected: Compatibility): void {
  const mismatch = compatibilityMismatch(expected, manifest.compatibility);
  if (mismatch.length > 0) {
    fail('GRAPH_MISMATCH', RESOLVER_FAILURES.INCOMPATIBLE, `Pack ${manifest.package.packageId} has incompatible ${mismatch.join(', ')}`, {
      packageId: manifest.package.packageId,
      fields: mismatch,
      expected: Object.fromEntries(mismatch.map((key) => [key, expected[key]])),
      actual: Object.fromEntries(mismatch.map((key) => [key, manifest.compatibility[key]])),
    });
  }
}

function isGraphRecoverable(error: AvatarResolverError): boolean {
  return error.reason === RESOLVER_FAILURES.MISSING_PACKAGE || error.reason === RESOLVER_FAILURES.VERSION_CONFLICT ||
    error.reason === RESOLVER_FAILURES.GRAPH_CYCLE || error.reason === RESOLVER_FAILURES.GRAPH_DEPTH_LIMIT ||
    error.reason === RESOLVER_FAILURES.GRAPH_NODE_LIMIT || error.reason === RESOLVER_FAILURES.INCOMPATIBLE;
}

/** The action is the sole non-root selection edge; dependency links have other relations. */
function actionPackageId(state: SearchState, rootId: string): string | undefined {
  return state.edges.find((edge) => edge.from === rootId && edge.relation === 'selection')?.to;
}
