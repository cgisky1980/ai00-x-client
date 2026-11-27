import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Texture } from 'pixi.js';
import { TextureCache } from '../src/textureCache';
import { asset, deferred } from './fixtures';

interface FakeTexture {
  width: number;
  height: number;
  destroyed: number;
  destroy(source?: boolean): void;
}

function fakeTexture(width = 2, height = 2): FakeTexture {
  return { width, height, destroyed: 0, destroy() { this.destroyed++; } };
}

function asTexture(texture: FakeTexture): Texture {
  return texture as unknown as Texture;
}

test('concurrent acquisitions share one load and hold independent references', async () => {
  const started = deferred<void>();
  const loading = deferred<Texture>();
  const image = asset('shared');
  let calls = 0;
  const cache = new TextureCache(() => {
    calls++;
    started.resolve();
    return loading.promise;
  });
  const firstPromise = cache.acquire(image);
  const secondPromise = cache.acquire({ ...image, variants: [...image.variants].reverse() });
  await started.promise;
  assert.equal(calls, 1);
  const texture = fakeTexture();
  loading.resolve(asTexture(texture));
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.texture, second.texture);
  assert.equal(cache.size, 1);
  first.release();
  assert.equal(cache.size, 1);
  assert.equal(texture.destroyed, 0);
  second.release();
  assert.equal(cache.size, 1);
  assert.equal(texture.destroyed, 0);
  const retained = await cache.acquire(image);
  assert.equal(retained.texture, texture);
  assert.equal(calls, 1);
  retained.release();
  cache.destroy();
  assert.equal(texture.destroyed, 1);
});

test('fallback variants load in order and leases retain the actual successful encoding', async () => {
  const image = asset('fallback', 'stable-pixels', 'missing-digest');
  image.variants.push({ mediaType: 'image/webp', digest: 'webp-digest', bytes: 4 });
  const calls: string[] = [];
  const texture = fakeTexture(1, 1);
  const cache = new TextureCache(async descriptor => {
    calls.push(descriptor.variants[0].digest);
    if (descriptor.variants[0].digest === 'missing-digest') throw new Error('missing');
    return asTexture(texture);
  });
  const lease = await cache.acquire(image);
  assert.deepEqual(calls, ['missing-digest', 'webp-digest']);
  assert.equal(lease.asset.pixelDigest, 'stable-pixels');
  assert.deepEqual(lease.asset.variants.map(variant => variant.digest), ['webp-digest']);
  lease.release();
});

test('one cancelled waiter does not abort a shared load needed by another waiter', async () => {
  const started = deferred<void>();
  const loading = deferred<Texture>();
  let loadSignal: AbortSignal | undefined;
  const cache = new TextureCache((_asset, signal) => {
    loadSignal = signal;
    started.resolve();
    return loading.promise;
  });
  const controller = new AbortController();
  const image = asset('cancel-one');
  const cancelled = cache.acquire(image, controller.signal);
  const survivor = cache.acquire(image);
  await started.promise;
  controller.abort(new Error('cancelled by caller'));
  await assert.rejects(cancelled, /cancelled by caller/);
  assert.equal(loadSignal?.aborted, false);
  const texture = fakeTexture();
  loading.resolve(asTexture(texture));
  const lease = await survivor;
  lease.release();
  assert.equal(texture.destroyed, 0);
  cache.destroy();
  assert.equal(texture.destroyed, 1);
});

test('cancelling every waiter aborts shared work and leaves no reservation', async () => {
  let calls = 0;
  let signal: AbortSignal | undefined;
  const cache = new TextureCache((_asset, loadSignal) => {
    calls++;
    signal = loadSignal;
    return new Promise<Texture>((_resolve, reject) => {
      loadSignal.addEventListener('abort', () => reject(loadSignal.reason), { once: true });
    });
  });
  const firstController = new AbortController();
  const secondController = new AbortController();
  const image = asset('cancel-all');
  const first = cache.acquire(image, firstController.signal);
  const second = cache.acquire(image, secondController.signal);
  await Promise.resolve();
  firstController.abort(new Error('first cancelled'));
  secondController.abort(new Error('second cancelled'));
  await Promise.all([assert.rejects(first, /first cancelled/), assert.rejects(second, /second cancelled/)]);
  assert.equal(calls, 1);
  assert.equal(signal?.aborted, true);
  assert.equal(cache.size, 0);
  assert.equal(cache.usageBytes, 0);
});

test('LRU trim protects leases but evicts the oldest unreferenced texture', async () => {
  const destroyed: Record<string, FakeTexture> = {};
  const cache = new TextureCache(async descriptor => {
    const texture = fakeTexture(2, 2); // 16 bytes
    destroyed[descriptor.assetId] = texture;
    return asTexture(texture);
  }, { budgetBytes: 20 });
  const a = asset('a');
  const b = asset('b');
  const aLease = await cache.acquire(a);
  const bLease = await cache.acquire(b);
  assert.equal(cache.size, 2); // both reservations/leases are pinned even over budget
  aLease.release();
  assert.equal(destroyed.a.destroyed, 1);
  bLease.release();
  assert.equal(cache.usageBytes, 16);
  assert.equal(cache.size, 1);
  assert.equal(destroyed.b.destroyed, 0);
  cache.destroy();
  assert.equal(destroyed.b.destroyed, 1);
});

test('a loaded texture larger than budget survives its own reservation until release', async () => {
  const texture = fakeTexture(4, 4); // 64 bytes
  const cache = new TextureCache(async () => asTexture(texture), { budgetBytes: 1 });
  const lease = await cache.acquire(asset('oversized'));
  assert.equal(cache.size, 1);
  assert.equal(cache.usageBytes, 64);
  lease.release();
  assert.equal(cache.size, 0);
  assert.equal(texture.destroyed, 1);
});

test('release and destroy are idempotent, including leases released after cache destruction', async () => {
  const texture = fakeTexture();
  const cache = new TextureCache(async () => asTexture(texture));
  const lease = await cache.acquire(asset('idempotent'));
  lease.release();
  lease.release();
  assert.equal(texture.destroyed, 0);
  cache.destroy();
  cache.destroy();
  assert.equal(texture.destroyed, 1);

  const activeTexture = fakeTexture();
  const activeCache = new TextureCache(async () => asTexture(activeTexture));
  const activeLease = await activeCache.acquire(asset('active'));
  activeCache.destroy();
  activeCache.destroy();
  assert.doesNotThrow(() => activeLease.release());
  assert.equal(activeTexture.destroyed, 1);
  assert.equal(activeCache.usageBytes, 0);
});

test('parent-signal abort cancels pending loads and destroy remains safe', async () => {
  const controller = new AbortController();
  const cache = new TextureCache((_asset, signal) => new Promise<Texture>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), { signal: controller.signal });
  const acquisition = cache.acquire(asset('parent-abort'));
  await Promise.resolve();
  controller.abort(new Error('parent aborted'));
  await assert.rejects(acquisition, /parent aborted/);
  assert.doesNotThrow(() => cache.destroy());
  assert.doesNotThrow(() => cache.destroy());
});
