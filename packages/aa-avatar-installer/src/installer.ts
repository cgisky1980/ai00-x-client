import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  assertInstallPlan,
  avatarGraphRevision,
  canonicalJson,
  sha256Hex,
  stablePackKey,
  validatePackManifest,
} from 'aa-avatar-contracts';
import type { AvatarSelection, DependencyNode, InstallPlan, InstallationRecord, PackManifest, PackRef } from 'aa-avatar-contracts';
import { unsignedManifestPayload } from 'aa-avatar-resolver';
import { MAX_GRAPH_DEPTH, MAX_GRAPH_NODES } from 'aa-avatar-resolver';
import type { AvatarRepository, SignatureVerifier } from 'aa-avatar-resolver';
import type { AvatarStore, StoredBlob, StoredManifest } from './store';
import { manifestStoreKey } from './store';

export interface AvatarInstallState {
  schemaVersion: 1;
  generation: number;
  activeGraphRevision?: string;
  lastGoodGraphRevision?: string;
  pending?: {
    graphRevision: string;
    installationId: string;
    blobDigests: string[];
    manifestKeys: string[];
    createdAt: number;
  };
  pins: string[];
}

export interface InstallationEnvelope {
  graphRevision: string;
  record: InstallationRecord;
  blobDigests: string[];
  manifestKeys: string[];
  createdAt: number;
}

export interface CommitInstallationInput {
  plan: InstallPlan;
  graphRevision: string;
  /** Explicit selected variants; defaults to the plan's required blobs only. */
  blobDigests?: readonly string[];
  /** Explicit manifests; defaults to every node's stable package key. */
  manifestKeys?: readonly string[];
}

export interface InstallerOptions {
  diskBudgetBytes?: number;
  maxBlobBytes?: number;
  maxPendingAgeMS?: number;
  /** Required trust boundary for manifests entering the content-addressed store. */
  verifier?: SignatureVerifier;
  now?: () => number;
}

export interface AvatarUsage {
  bytes: number;
  budgetBytes: number;
  blobCount: number;
  protectedBlobCount: number;
  prunableBlobCount: number;
}

/**
 * Structural runtime host boundary. Keeping this interface here avoids making the
 * installer create Pixi objects while letting `prepareInstalledAvatar()` consume
 * a real resolved and activated installation directly.
 */
export interface InstalledGraphSource {
  loadGraph(selection: AvatarSelection, signal?: AbortSignal): Promise<readonly DependencyNode[]>;
  readBlob(digest: string, signal?: AbortSignal): Promise<Uint8Array | undefined>;
}

const STATE_KEY = 'state';
const SHA256 = /^[a-f0-9]{64}$/;
const MIB = 1024 * 1024;

function initialState(): AvatarInstallState {
  return { schemaVersion: 1, generation: 0, pins: [] };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function failure(code: ConstructorParameters<typeof AvatarContractError>[0], message: string, details: Record<string, unknown> = {}): AvatarContractError {
  return new AvatarContractError(code, message, details);
}

async function digest(bytes: Uint8Array): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const hash = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('');
  }
  return sha256Hex(bytes);
}

function normalizeDigest(value: string): string {
  const bare = value.startsWith('sha256:') ? value.slice(7) : value;
  if (!SHA256.test(bare)) throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Expected a SHA-256 digest', { digest: value });
  return bare;
}

function digestFromBlobPath(path: string): string {
  const match = /^(?:textures|shared-clips|metadata)\/([a-f0-9]{64})\.(?:webp|png|clip\.json|json)$/.exec(path);
  if (!match?.[1]) throw failure(AVATAR_ERROR_CODES.UNSAFE_PATH, 'Invalid content-addressed blob path', { path });
  return match[1];
}

function iso(now: number): string {
  return new Date(now).toISOString();
}

/** Coordinates staged content and atomic active/last-good graph switches. */
export class AvatarInstaller {
  private readonly store: AvatarStore;
  private readonly diskBudgetBytes: number;
  private readonly maxBlobBytes: number;
  private readonly maxPendingAgeMS: number;
  private readonly verifier?: SignatureVerifier;
  private readonly now: () => number;

  constructor(store: AvatarStore, options: InstallerOptions = {}) {
    this.store = store;
    this.diskBudgetBytes = options.diskBudgetBytes ?? 512 * MIB;
    this.maxBlobBytes = options.maxBlobBytes ?? 64 * MIB;
    this.maxPendingAgeMS = options.maxPendingAgeMS ?? 24 * 60 * 60 * 1000;
    this.verifier = options.verifier;
    this.now = options.now ?? Date.now;
  }

  private async readState(tx?: Parameters<AvatarStore['get']>[2]): Promise<AvatarInstallState> {
    const value = await this.store.get<AvatarInstallState>('meta', STATE_KEY, tx);
    if (!value) return initialState();
    if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.generation) || value.generation < 0 || !Array.isArray(value.pins)) {
      throw failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Invalid persisted avatar installation state');
    }
    return value;
  }

  private async writeState(state: AvatarInstallState, tx?: Parameters<AvatarStore['put']>[3]): Promise<void> {
    await this.store.put('meta', STATE_KEY, state, tx);
  }

  private throwIfAborted(signal?: AbortSignal): void {
    signal?.throwIfAborted();
  }

  async stageBlob(expectedDigest: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    this.throwIfAborted(signal);
    const normalizedDigest = normalizeDigest(expectedDigest);
    if (bytes.byteLength === 0 || bytes.byteLength > this.maxBlobBytes) {
      throw failure(AVATAR_ERROR_CODES.INVALID_VALUE, 'Avatar blob exceeds the configured size limit', { bytes: bytes.byteLength });
    }
    const actual = await digest(bytes);
    this.throwIfAborted(signal);
    if (actual !== normalizedDigest) throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Avatar blob digest mismatch', { expectedDigest: normalizedDigest, actual });
    await this.store.transaction(['blobs'], 'readwrite', async (tx) => {
      const previous = await this.store.get<StoredBlob>('blobs', normalizedDigest, tx);
      if (previous) {
        // Content-addressed identity means existing bytes are immutable. Validate rather than overwrite.
        if (previous.bytes.byteLength !== bytes.byteLength || (await digest(previous.bytes)) !== normalizedDigest) {
          throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Existing avatar blob is corrupt');
        }
        return;
      }
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await this.store.put<StoredBlob>('blobs', normalizedDigest, {
        digest: normalizedDigest,
        bytes: copy,
        lastAccess: this.now(),
      }, tx);
    });
    return normalizedDigest;
  }

  async stageManifest(manifest: PackManifest, signal?: AbortSignal): Promise<string> {
    this.throwIfAborted(signal);
    const validation = validatePackManifest(manifest);
    if (!validation.ok) throw failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Invalid avatar pack manifest', { errors: validation.errors });
    if (!this.verifier) throw failure(AVATAR_ERROR_CODES.INVALID_SIGNATURE, 'A manifest signature verifier is required');
    if (!(await this.verifier.verify({ manifest, payload: unsignedManifestPayload(manifest), signal }))) {
      throw failure(AVATAR_ERROR_CODES.INVALID_SIGNATURE, 'Avatar pack manifest signature was rejected');
    }
    const key = manifestStoreKey(manifest);
    await this.store.transaction(['manifests'], 'readwrite', async (tx) => {
      const previous = await this.store.get<StoredManifest>('manifests', key, tx);
      if (previous && canonicalJson(previous.manifest) !== canonicalJson(manifest)) {
        throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Immutable manifest key already contains different content', { key });
      }
      if (!previous) {
        await this.store.put<StoredManifest>('manifests', key, { key, manifest, storedAt: this.now() }, tx);
      }
    });
    return key;
  }

  async readBlob(expectedDigest: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
    this.throwIfAborted(signal);
    const normalizedDigest = normalizeDigest(expectedDigest);
    let result: Uint8Array | undefined;
    await this.store.transaction(['blobs'], 'readwrite', async (tx) => {
      const blob = await this.store.get<StoredBlob>('blobs', normalizedDigest, tx);
      if (!blob) return;
      if ((await digest(blob.bytes)) !== normalizedDigest) throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Cached avatar blob is corrupt', { digest: normalizedDigest });
      blob.lastAccess = this.now();
      await this.store.put('blobs', normalizedDigest, blob, tx);
      const copy = new Uint8Array(blob.bytes.byteLength);
      copy.set(blob.bytes);
      result = copy;
    });
    return result;
  }

  async readManifest(key: string): Promise<PackManifest | undefined> {
    return (await this.store.get<StoredManifest>('manifests', key))?.manifest;
  }

  /** Resolver/assembler I/O over the same verified installation truth; no URL or local-path input. */
  createRepository(): AvatarRepository {
    const loadDeclaredBytes = async (
      request: { ref: PackRef; blobPath: string; digest: string; signal?: AbortSignal },
      prefix: string,
    ): Promise<Uint8Array> => {
      this.throwIfAborted(request.signal);
      if (!request.blobPath.startsWith(prefix)) throw failure(AVATAR_ERROR_CODES.UNSAFE_PATH, 'Unexpected avatar blob kind', { path: request.blobPath });
      const manifest = await this.readManifest(stablePackKey(request.ref));
      if (!manifest) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Avatar pack manifest is not installed', { ref: request.ref });
      if (manifest.externalBlobs[request.blobPath] !== request.digest || digestFromBlobPath(request.blobPath) !== request.digest.slice(7)) {
        throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Avatar blob is not declared by this exact pack revision', { path: request.blobPath });
      }
      const bytes = await this.readBlob(request.digest, request.signal);
      if (!bytes) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Avatar blob is not installed', { digest: request.digest });
      return bytes;
    };
    return {
      listVersions: async (packageId, signal) => {
        this.throwIfAborted(signal);
        const manifests = await this.store.getAll<StoredManifest>('manifests');
        return manifests.map((entry) => entry.manifest.package).filter((ref) => ref.packageId === packageId);
      },
      loadVerifiedManifest: async (ref, signal) => {
        this.throwIfAborted(signal);
        const manifest = await this.readManifest(stablePackKey(ref));
        if (!manifest) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Avatar pack manifest is not installed', { ref });
        const validation = validatePackManifest(manifest);
        if (!validation.ok || stablePackKey(validation.value.package) !== stablePackKey(ref)) {
          throw failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Installed avatar manifest failed validation', { errors: validation.ok ? [] : validation.errors });
        }
        return validation.value;
      },
      loadClipBytes: (request) => loadDeclaredBytes(request, 'shared-clips/'),
      loadMetadataBytes: (request) => loadDeclaredBytes(request, 'metadata/'),
    };
  }

  /**
   * Binds the runtime to one exact active graph. The returned source exposes only
   * that installation's declared, digest-verified blobs; it never resolves URLs,
   * upgrades refs, or reads a different active graph after binding.
   */
  createInstalledAvatarSource(graphRevision: string): InstalledGraphSource {
    const boundRevision = `sha256:${normalizeDigest(graphRevision)}`;
    let loaded: { nodes: DependencyNode[]; blobDigests: Set<string> } | undefined;

    const load = async (selection: AvatarSelection, signal?: AbortSignal): Promise<{ nodes: DependencyNode[]; blobDigests: Set<string> }> => {
      this.throwIfAborted(signal);
      if (selection.graphRevision !== boundRevision) {
        throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Avatar selection is bound to a different installation', {
          expected: boundRevision,
          actual: selection.graphRevision,
        });
      }
      const result = await this.store.transaction(
        ['blobs', 'manifests', 'installations', 'meta'],
        'readonly',
        async (tx) => {
          const state = await this.readState(tx);
          if (state.activeGraphRevision !== boundRevision) {
            throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Avatar graph is not active', { graphRevision: boundRevision, active: state.activeGraphRevision });
          }
          const envelope = await this.verifyGraph(boundRevision, tx);
          const record = envelope.record;
          if (record.packs.length > MAX_GRAPH_NODES || avatarGraphRevision(record.packs) !== boundRevision) {
            throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed pack list does not match the graph revision', { graphRevision: boundRevision });
          }
          const refs = new Map<string, PackRef>();
          for (const ref of record.packs) {
            if (refs.has(ref.packageId)) throw failure(AVATAR_ERROR_CODES.DUPLICATE_ID, 'Installed graph contains a duplicate package', { packageId: ref.packageId });
            refs.set(ref.packageId, ref);
          }
          const root = refs.get(selection.root.packageId);
          if (!root || stablePackKey(root) !== stablePackKey(selection.root)) {
            throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph is missing the selected root', { root: selection.root });
          }
          if (selection.action) {
            const action = refs.get(selection.action.packageId);
            if (!action || stablePackKey(action) !== stablePackKey(selection.action)) {
              throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph is missing the selected action', { action: selection.action });
            }
          }

          const manifests = new Map<string, PackManifest>();
          for (const ref of record.packs) {
            const key = stablePackKey(ref);
            const stored = await this.store.get<StoredManifest>('manifests', key, tx);
            const validation = stored ? validatePackManifest(stored.manifest) : undefined;
            if (!validation?.ok || stablePackKey(validation.value.package) !== key) {
              throw failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Installed graph contains an invalid manifest', { key });
            }
            manifests.set(ref.packageId, validation.value);
          }

          const declaredDigests = new Set<string>();
          for (const manifest of manifests.values()) {
            for (const [path, digest] of Object.entries(manifest.externalBlobs)) {
              if (digestFromBlobPath(path) !== digest.slice(7)) {
                throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Installed graph contains a misaddressed blob', { path, digest });
              }
              declaredDigests.add(`sha256:${digest.slice(7)}`);
            }
          }
          if (envelope.blobDigests.some(digest => !declaredDigests.has(`sha256:${digest}`))) {
            throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installation contains a blob outside its manifests', { graphRevision: boundRevision });
          }

          const edges = new Map<string, string[]>();
          for (const manifest of manifests.values()) {
            const targets: string[] = [];
            for (const dependency of manifest.dependencies) {
              const target = refs.get(dependency.packageId);
              if (!target) {
                if (dependency.optional === true) continue;
                throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph is missing a required dependency', {
                  packageId: manifest.package.packageId,
                  dependency: dependency.packageId,
                });
              }
              targets.push(target.packageId);
            }
            for (const link of manifest.links ?? []) {
              if (!refs.has(link.packageId)) {
                throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph is missing a linked package', {
                  packageId: manifest.package.packageId,
                  linked: link.packageId,
                });
              }
              targets.push(link.packageId);
            }
            edges.set(manifest.package.packageId, targets);
          }
          if (selection.action) edges.get(selection.root.packageId)!.push(selection.action.packageId);

          const depths = new Map<string, number>();
          const visiting = new Set<string>();
          const visit = (packageId: string, depth: number): void => {
            if (visiting.has(packageId)) throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph contains a cycle', { packageId });
            if (depth > MAX_GRAPH_DEPTH) throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph exceeds maximum depth', { packageId, depth });
            if ((depths.get(packageId) ?? -1) >= depth) return;
            visiting.add(packageId);
            depths.set(packageId, depth);
            for (const target of edges.get(packageId) ?? []) visit(target, depth + 1);
            visiting.delete(packageId);
          };
          visit(selection.root.packageId, 0);
          // The selected root stays depth zero even when an action also depends on it.
          depths.set(selection.root.packageId, 0);
          if (depths.size !== record.packs.length) {
            throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installed graph contains an unreachable package', { graphRevision: boundRevision });
          }
          const nodes = record.packs.map(ref => ({ ref, manifest: manifests.get(ref.packageId)!, depth: depths.get(ref.packageId)! }));
          return { nodes, blobDigests: new Set(envelope.blobDigests.map(digest => `sha256:${digest}`)) };
        },
      );
      this.throwIfAborted(signal);
      return result;
    };

    return {
      loadGraph: async (selection, signal) => {
        const value = await load(selection, signal);
        loaded = value;
        return value.nodes;
      },
      readBlob: async (digest, signal) => {
        this.throwIfAborted(signal);
        if (!loaded) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Avatar graph must be loaded before reading blobs');
        const normalized = `sha256:${normalizeDigest(digest)}`;
        if (!loaded.blobDigests.has(normalized)) return undefined;
        return this.readBlob(normalized, signal);
      },
    };
  }

  async commitInstallation(input: CommitInstallationInput, expectedGeneration: number, signal?: AbortSignal): Promise<InstallationRecord> {
    this.throwIfAborted(signal);
    assertInstallPlan(input.plan);
    const normalizedGraphRevision = `sha256:${normalizeDigest(input.graphRevision)}`;
    const now = this.now();
    if (!Number.isFinite(Date.parse(input.plan.expiresAt)) || Date.parse(input.plan.expiresAt) <= now) {
      throw failure(AVATAR_ERROR_CODES.EXPIRED, 'Install plan has expired');
    }
    const blobDigests = unique([
      ...(input.blobDigests ?? input.plan.required.map(digestFromBlobPath)).map(normalizeDigest),
    ]);
    const declaredBlobDigests = new Set([...input.plan.required, ...input.plan.deferred, ...input.plan.sharedBlobs].map(digestFromBlobPath));
    if (blobDigests.some((value) => !declaredBlobDigests.has(value))) {
      throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Installation includes a blob outside its plan');
    }
    const manifestKeys = unique(input.manifestKeys ?? input.plan.nodes.map((node) => stablePackKey(node.ref)));
    if (blobDigests.length === 0 || manifestKeys.length === 0) {
      throw failure(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Installation has no required content');
    }
    const identity = sha256Hex(canonicalJson({
      planId: input.plan.planId,
      graphRevision: normalizedGraphRevision,
      root: input.plan.root,
      blobDigests,
      manifestKeys,
    }));
    const installationId = `avatar:${identity}`;

    return this.store.transaction(['blobs', 'manifests', 'installations', 'meta'], 'readwrite', async (tx) => {
      const state = await this.readState(tx);
      if (state.generation !== expectedGeneration) throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Stale installation generation', { expected: expectedGeneration, actual: state.generation });
      const existing = await this.store.get<InstallationEnvelope>('installations', normalizedGraphRevision, tx);
      if (existing) {
        if (existing.record.installationId !== installationId || canonicalJson(existing.blobDigests) !== canonicalJson(blobDigests)) {
          throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Graph revision already identifies different content');
        }
        if (state.activeGraphRevision === normalizedGraphRevision) return existing.record;
        if (state.pending && state.pending.graphRevision !== normalizedGraphRevision) {
          throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Another installation is pending');
        }
        state.pending = { graphRevision: normalizedGraphRevision, installationId, blobDigests, manifestKeys, createdAt: existing.createdAt };
        await this.writeState(state, tx);
        return existing.record;
      }

      for (const value of blobDigests) {
        const blob = await this.store.get<StoredBlob>('blobs', value, tx);
        if (!blob) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Required avatar blob is not staged', { digest: value });
        if ((await digest(blob.bytes)) !== value) throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Staged avatar blob is corrupt', { digest: value });
      }
      for (const node of input.plan.nodes) {
        const key = stablePackKey(node.ref);
        const stored = await this.store.get<StoredManifest>('manifests', key, tx);
        if (!stored || canonicalJson(stored.manifest) !== canonicalJson(node.manifest)) {
          throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Required manifest is missing or differs from the plan', { key });
        }
      }
      for (const key of manifestKeys) {
        if (!(await this.store.get<StoredManifest>('manifests', key, tx))) {
          throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Required manifest is not staged', { key });
        }
      }

      const record: InstallationRecord = {
        installationId,
        planId: input.plan.planId,
        activeGraphRevision: normalizedGraphRevision,
        lastGoodGraphRevision: state.lastGoodGraphRevision,
        installedAt: iso(now),
        updatedAt: iso(now),
        state: 'staged',
        packs: input.plan.nodes.map((node) => node.ref),
      };
      const envelope: InstallationEnvelope = { graphRevision: normalizedGraphRevision, record, blobDigests, manifestKeys, createdAt: now };
      await this.store.put('installations', normalizedGraphRevision, envelope, tx);
      state.pending = { graphRevision: normalizedGraphRevision, installationId, blobDigests, manifestKeys, createdAt: now };
      await this.writeState(state, tx);
      return record;
    });
  }

  async getInstallation(graphRevision: string): Promise<InstallationRecord | undefined> {
    return (await this.store.get<InstallationEnvelope>('installations', graphRevision))?.record;
  }

  async listInstallations(): Promise<InstallationRecord[]> {
    const rows = await this.store.getAll<InstallationEnvelope>('installations');
    return rows.map((row) => row.record);
  }

  async getState(): Promise<AvatarInstallState> {
    return this.readState();
  }

  private async verifyGraph(graphRevision: string, tx: Parameters<AvatarStore['get']>[2]): Promise<InstallationEnvelope> {
    const envelope = await this.store.get<InstallationEnvelope>('installations', graphRevision, tx);
    if (!envelope) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Avatar graph is not installed', { graphRevision });
    for (const value of envelope.blobDigests) {
      const blob = await this.store.get<StoredBlob>('blobs', value, tx);
      if (!blob || (await digest(blob.bytes)) !== value) {
        throw failure(AVATAR_ERROR_CODES.INVALID_DIGEST, 'Installed avatar graph has missing or corrupt content', { graphRevision, digest: value });
      }
    }
    for (const key of envelope.manifestKeys) {
      if (!(await this.store.get<StoredManifest>('manifests', key, tx))) {
        throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Installed avatar graph has a missing manifest', { graphRevision, key });
      }
    }
    return envelope;
  }

  async activateGraph(
    graphRevision: string,
    expectedGeneration: number,
    revalidate: (envelope: InstallationEnvelope) => boolean | Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<InstallationRecord> {
    this.throwIfAborted(signal);
    const preview = await this.store.get<InstallationEnvelope>('installations', graphRevision);
    if (!preview) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Avatar graph is not staged', { graphRevision });
    if (!(await revalidate(preview))) throw failure(AVATAR_ERROR_CODES.ENTITLEMENT_REQUIRED, 'Avatar graph entitlement was rejected');
    this.throwIfAborted(signal);
    return this.store.transaction(['blobs', 'manifests', 'installations', 'meta'], 'readwrite', async (tx) => {
      const state = await this.readState(tx);
      if (state.generation !== expectedGeneration) throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Stale activation generation', { expected: expectedGeneration, actual: state.generation });
      const envelope = await this.verifyGraph(graphRevision, tx);
      const previous = state.activeGraphRevision;
      state.activeGraphRevision = graphRevision;
      if (previous && previous !== graphRevision) state.lastGoodGraphRevision = previous;
      state.pending = undefined;
      state.generation += 1;
      envelope.record.state = 'active';
      envelope.record.activeGraphRevision = graphRevision;
      envelope.record.lastGoodGraphRevision = state.lastGoodGraphRevision;
      envelope.record.updatedAt = iso(this.now());
      await this.store.put('installations', graphRevision, envelope, tx);
      await this.writeState(state, tx);
      return envelope.record;
    });
  }

  async rollbackGraph(
    targetGraphRevision: string | undefined,
    expectedGeneration: number,
    revalidate: (envelope: InstallationEnvelope) => boolean | Promise<boolean>,
    signal?: AbortSignal,
  ): Promise<InstallationRecord> {
    this.throwIfAborted(signal);
    const state = await this.readState();
    const target = targetGraphRevision ?? state.lastGoodGraphRevision;
    if (!target) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'No last-good avatar graph is available');
    const preview = await this.store.get<InstallationEnvelope>('installations', target);
    if (!preview) throw failure(AVATAR_ERROR_CODES.NOT_FOUND, 'Rollback target is not installed', { target });
    if (!(await revalidate(preview))) throw failure(AVATAR_ERROR_CODES.ENTITLEMENT_REQUIRED, 'Rollback entitlement was rejected');
    this.throwIfAborted(signal);
    return this.store.transaction(['blobs', 'manifests', 'installations', 'meta'], 'readwrite', async (tx) => {
      const current = await this.readState(tx);
      if (current.generation !== expectedGeneration) throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Stale rollback generation', { expected: expectedGeneration, actual: current.generation });
      const envelope = await this.verifyGraph(target, tx);
      current.activeGraphRevision = target;
      current.lastGoodGraphRevision = target;
      current.pending = undefined;
      current.generation += 1;
      envelope.record.state = 'active';
      envelope.record.activeGraphRevision = target;
      envelope.record.lastGoodGraphRevision = target;
      envelope.record.updatedAt = iso(this.now());
      await this.store.put('installations', target, envelope, tx);
      await this.writeState(current, tx);
      return envelope.record;
    });
  }

  async pinBlobs(digests: readonly string[], expectedGeneration?: number): Promise<void> {
    const normalizedDigests = digests.map(normalizeDigest);
    await this.store.transaction(['meta'], 'readwrite', async (tx) => {
      const state = await this.readState(tx);
      if (expectedGeneration !== undefined && state.generation !== expectedGeneration) {
        throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Stale pin generation');
      }
      state.pins = unique([...state.pins, ...normalizedDigests]);
      await this.writeState(state, tx);
    });
  }

  async unpinBlobs(digests: readonly string[], expectedGeneration?: number): Promise<void> {
    await this.store.transaction(['meta'], 'readwrite', async (tx) => {
      const state = await this.readState(tx);
      if (expectedGeneration !== undefined && state.generation !== expectedGeneration) {
        throw failure(AVATAR_ERROR_CODES.CONFLICT, 'Stale unpin generation');
      }
      const removed = new Set(digests.map(normalizeDigest));
      state.pins = state.pins.filter((value) => !removed.has(value));
      await this.writeState(state, tx);
    });
  }

  private async protectedDigests(state: AvatarInstallState, tx: Parameters<AvatarStore['get']>[2]): Promise<Set<string>> {
    const protectedValues = new Set(state.pins);
    const graphs = unique([state.activeGraphRevision, state.lastGoodGraphRevision, state.pending?.graphRevision].filter((value): value is string => Boolean(value)));
    for (const graph of graphs) {
      const envelope = await this.store.get<InstallationEnvelope>('installations', graph, tx);
      if (!envelope) throw failure(AVATAR_ERROR_CODES.GRAPH_MISMATCH, 'Protected avatar graph is incomplete', { graph });
      for (const value of envelope.blobDigests) protectedValues.add(value);
    }
    return protectedValues;
  }

  async getUsage(): Promise<AvatarUsage> {
    return this.store.transaction(['blobs', 'installations', 'meta'], 'readonly', async (tx) => {
      const state = await this.readState(tx);
      const protectedValues = await this.protectedDigests(state, tx);
      const rows = await this.store.listBlobMetadata(tx);
      const protectedRows = rows.filter((row) => protectedValues.has(row.digest));
      return {
        bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
        budgetBytes: this.diskBudgetBytes,
        blobCount: rows.length,
        protectedBlobCount: protectedRows.length,
        prunableBlobCount: rows.length - protectedRows.length,
      };
    });
  }

  async removePrunable(dryRun = false): Promise<string[]> {
    return this.store.transaction(['blobs', 'installations', 'meta'], 'readwrite', async (tx) => {
      const state = await this.readState(tx);
      const protectedValues = await this.protectedDigests(state, tx);
      let rows = (await this.store.listBlobMetadata(tx)).filter((row) => !protectedValues.has(row.digest));
      const before = rows.reduce((sum, row) => sum + row.bytes, 0);
      const allBytes = (await this.store.listBlobMetadata(tx)).reduce((sum, row) => sum + row.bytes, 0);
      if (allBytes <= this.diskBudgetBytes) return [];
      rows = rows.sort((a, b) => a.lastAccess - b.lastAccess);
      const remove: string[] = [];
      let remaining = before;
      for (const row of rows) {
        if (allBytes - (before - remaining) <= this.diskBudgetBytes) break;
        remove.push(row.digest);
        remaining -= row.bytes;
      }
      if (!dryRun) {
        await this.store.deleteMany('blobs', remove, tx);
        const protectedGraphs = new Set([state.activeGraphRevision, state.lastGoodGraphRevision, state.pending?.graphRevision]);
        const installations = await this.store.getAll<InstallationEnvelope>('installations', tx);
        const stale = installations.filter((row) => !protectedGraphs.has(row.graphRevision));
        await this.store.deleteMany('installations', stale.map((row) => row.graphRevision), tx);
        const usedManifests = new Set(installations.filter((row) => protectedGraphs.has(row.graphRevision)).flatMap((row) => row.manifestKeys));
        const manifests = await this.store.getAll<StoredManifest>('manifests', tx);
        await this.store.deleteMany('manifests', manifests.filter((row) => !usedManifests.has(row.key)).map((row) => row.key), tx);
      }
      return remove;
    });
  }

  async sweep(): Promise<{ abandonedGraphs: string[]; removedBlobs: string[] }> {
    return this.store.transaction(['blobs', 'manifests', 'installations', 'meta'], 'readwrite', async (tx) => {
      const state = await this.readState(tx);
      const now = this.now();
      const abandoned: string[] = [];
      if (state.pending && now - state.pending.createdAt > this.maxPendingAgeMS) {
        abandoned.push(state.pending.graphRevision);
        state.pending = undefined;
        await this.writeState(state, tx);
      }
      const installations = await this.store.getAll<InstallationEnvelope>('installations', tx);
      const expired = installations.filter((row) =>
        now - row.createdAt > this.maxPendingAgeMS &&
        row.graphRevision !== state.activeGraphRevision &&
        row.graphRevision !== state.lastGoodGraphRevision &&
        row.graphRevision !== state.pending?.graphRevision);
      await this.store.deleteMany('installations', expired.map((row) => row.graphRevision), tx);
      const protectedValues = await this.protectedDigests(state, tx);
      const rows = await this.store.listBlobMetadata(tx);
      const referenced = new Set(installations
        .filter((row) => row.graphRevision === state.activeGraphRevision || row.graphRevision === state.lastGoodGraphRevision || row.graphRevision === state.pending?.graphRevision)
        .flatMap((row) => row.blobDigests));
      const removed = rows.filter((row) => !protectedValues.has(row.digest) && !referenced.has(row.digest)).map((row) => row.digest);
      await this.store.deleteMany('blobs', removed, tx);
      return { abandonedGraphs: abandoned, removedBlobs: removed };
    });
  }
}
