import type { Texture } from 'pixi.js';
import type { AssetRef, TextureAssetLoader } from './types';

export interface TextureLease {
  texture: Texture;
  /** The verified encoding variant that actually loaded. */
  asset: AssetRef;
  release(): void;
}

interface Entry {
  texture: Texture;
  asset: AssetRef;
  bytes: number;
  refs: number;
  lastUsed: number;
  destroyed: boolean;
}

interface Pending {
  promise: Promise<Entry>;
  refs: number;
  controller: AbortController;
  settled: boolean;
  finished: boolean;
  entry?: Entry;
}

/**
 * Reference-counted LRU keyed by immutable pixelDigest. Encoding fallback is an
 * implementation detail: every lease and renderer lookup retains the same key.
 */
export class TextureCache {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Pending>();
  private readonly loader: TextureAssetLoader;
  private readonly budget: number;
  private readonly signal?: AbortSignal;
  private clock = 0;
  private used = 0;
  private destroyed = false;

  constructor(loader: TextureAssetLoader, options: { budgetBytes?: number; signal?: AbortSignal } = {}) {
    this.loader = loader;
    this.budget = options.budgetBytes ?? 64 * 1024 * 1024;
    this.signal = options.signal;
    if (!Number.isFinite(this.budget) || this.budget <= 0) throw new Error('Texture RAM budget must be positive');
  }

  get size(): number { return this.entries.size; }
  get usageBytes(): number { return this.used; }

  async acquire(asset: AssetRef, signal?: AbortSignal): Promise<TextureLease> {
    if (this.destroyed || this.signal?.aborted) throw new Error('Texture cache is destroyed');
    signal?.throwIfAborted();
    if (!asset.pixelDigest) throw new Error(`Asset ${asset.assetId} has no pixelDigest`);

    const cached = this.entries.get(asset.pixelDigest);
    if (cached) return this.lease(cached);

    let loading = this.pending.get(asset.pixelDigest);
    if (!loading) {
      if (this.signal?.aborted) throw new Error('Texture cache is destroyed');
      const controller = new AbortController();
      const abort = () => controller.abort(this.signal?.reason);
      this.signal?.addEventListener('abort', abort, { once: true });
      loading = {
        // Deferring one microtask installs the reservation before loader code can re-enter acquire().
        promise: Promise.resolve().then(() => this.load(asset, controller.signal)),
        refs: 0,
        controller,
        settled: false,
        finished: false,
      };
      const reserved = loading;
      reserved.promise = reserved.promise.finally(() => {
        reserved.settled = true;
        this.signal?.removeEventListener('abort', abort);
        if (reserved.refs === 0) this.finishPending(asset.pixelDigest, reserved);
      });
      this.pending.set(asset.pixelDigest, reserved);
    }

    loading.refs++;
    let onAbort: (() => void) | undefined;
    try {
      signal?.throwIfAborted();
      let pending = loading.promise;
      if (signal) {
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        });
        pending = Promise.race([loading.promise, aborted]);
      }
      const entry = await pending;
      signal?.throwIfAborted();
      if (this.destroyed) throw new Error('Texture cache is destroyed');
      // The pending reservation is transferred to this lease after all waiters settle.
      return this.lease(entry);
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      loading.refs--;
      if (this.pending.get(asset.pixelDigest) === loading && loading.refs === 0) {
        if (loading.settled) this.finishPending(asset.pixelDigest, loading);
        else {
          // A cancelled final waiter may cancel shared work; a future acquire starts a fresh load.
          this.pending.delete(asset.pixelDigest);
          loading.finished = true;
          loading.controller.abort(new Error('Texture load cancelled'));
        }
      }
    }
  }

  private lease(entry: Entry): TextureLease {
    entry.refs++;
    entry.lastUsed = ++this.clock;
    let released = false;
    return {
      texture: entry.texture,
      asset: entry.asset,
      release: () => {
        if (released || entry.destroyed) return;
        released = true;
        entry.refs--;
        entry.lastUsed = ++this.clock;
        if (entry.refs === 0) this.trim();
      },
    };
  }

  private async load(asset: AssetRef, signal: AbortSignal): Promise<Entry> {
    if (asset.variants.length === 0) throw new Error(`Asset ${asset.assetId} has no variants`);
    let lastError: unknown;
    for (const variant of asset.variants) {
      signal.throwIfAborted();
      try {
        const descriptor: AssetRef = { ...asset, variants: [variant] };
        const texture = await this.loader(descriptor, signal);
        if (signal.aborted || this.destroyed) {
          texture.destroy(true);
          throw this.destroyed ? new Error('Texture cache is destroyed') : signal.reason;
        }
        const bytes = texture.width * texture.height * 4;
        if (!Number.isFinite(bytes) || bytes < 0) throw new Error('Loaded texture has invalid dimensions');
        const entry: Entry = {
          texture,
          asset: descriptor,
          bytes,
          refs: 1, // protected pending-load reservation; budget trimming cannot evict it
          lastUsed: ++this.clock,
          destroyed: false,
        };
        this.entries.set(asset.pixelDigest, entry);
        this.used += bytes;
        this.trim();
        return entry;
      } catch (error) {
        lastError = error;
        if (signal.aborted || this.destroyed) throw error;
      }
    }
    throw new Error(`All variants failed for ${asset.assetId} (pixelDigest ${asset.pixelDigest})`, { cause: lastError });
  }

  private finishPending(key: string, pending: Pending): void {
    if (pending.finished) return;
    pending.finished = true;
    if (this.pending.get(key) === pending) this.pending.delete(key);
    const entry = pending.entry ?? this.entries.get(key);
    if (!entry || entry.destroyed) return;
    entry.refs--; // convert the single reservation into the first lease, or evict an unused load
    if (entry.refs === 0) this.trim();
  }

  private evict(key: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.destroyed || entry.refs !== 0) return;
    entry.destroyed = true;
    this.entries.delete(key);
    this.used -= entry.bytes;
    entry.texture.destroy(true);
  }

  private trim(): void {
    const candidates = [...this.entries.values()].sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of candidates) {
      if (this.used <= this.budget) break;
      if (entry.refs === 0) this.evict(entry.asset.pixelDigest);
    }
  }

  /** Releases every lease and texture. Safe after parent-signal abortion and safe to repeat. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const pending of this.pending.values()) {
      pending.controller.abort(new Error('Texture cache is destroyed'));
    }
    this.pending.clear();
    for (const entry of this.entries.values()) {
      if (entry.destroyed) continue;
      entry.destroyed = true;
      entry.refs = 0;
      entry.texture.destroy(true);
    }
    this.entries.clear();
    this.used = 0;
  }
}
