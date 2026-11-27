import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { validateAvatarSelection } from 'aa-avatar-contracts';
import {
  avatarSelectionFromRecord,
  avatarSnapshotCacheKey,
  parseAvatarRecord,
  parseAvatarRecordJson,
  serializeAvatarRecord,
} from '../src/avatar-record';
import type { AvatarRecord, AvatarRecordParseResult } from '../src/avatar-record';
import { createAvatarStorage } from '../src/avatarStorage';
import type { StorageLike } from '../src/avatarStorage';

const revision = `sha256:${'1'.repeat(64)}`;
const pixelDigest = `sha256:${'2'.repeat(64)}`;
const webpDigest = `sha256:${'3'.repeat(64)}`;
const pngDigest = `sha256:${'6'.repeat(64)}`;
const graphRevision = `sha256:${'4'.repeat(64)}`;
const snapshotDigest = `sha256:${'5'.repeat(64)}`;

function fixture(): AvatarRecord {
  const root = {
    packageId: 'aa:ai00/default-look/starter',
    version: '1.2.3',
    revision,
  };
  return {
    format: 'aa-avatar',
    version: 1,
    root,
    slots: {
      outfit: {
        ...root,
        assetId: 'starter-outfit',
        pixelDigest,
        variants: [
          { mediaType: 'image/webp', digest: webpDigest, bytes: 2048 },
          { mediaType: 'image/png', digest: pngDigest, bytes: 4096 },
        ],
      },
    },
    colors: { skin: '#F0C8A0', hair: '#112233' },
    secondaryColors: { Top: '#334455', HairBack: '#ABCDEF' },
    action: {
      packageId: 'aa:ai00/action-family/idle',
      version: '2.0.0',
      revision,
    },
    graphRevision,
    snapshot: {
      mediaType: 'image/webp',
      digest: snapshotDigest,
      bytes: 4096,
      width: 128,
      height: 128,
    },
    expectedProfileRevision: 0,
  };
}

function selectionOnly(record: AvatarRecord): Record<string, unknown> {
  return {
    format: record.format,
    version: record.version,
    root: record.root,
    slots: record.slots,
    colors: record.colors,
    secondaryColors: record.secondaryColors,
    action: record.action,
    graphRevision: record.graphRevision,
  };
}

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).reverse().map(([key, entry]) => [key, reverseKeys(entry)]),
  );
}

function expectSetup(result: AvatarRecordParseResult, reason?: string, message?: string): void {
  assert.equal(result.status, 'setup-required', message);
  if (result.status !== 'setup-required') assert.fail('expected setup-required');
  assert.equal(Object.hasOwn(result, 'record'), false);
  if (reason) assert.equal(result.reason, reason);
}

function expectReady(result: AvatarRecordParseResult): AvatarRecord {
  assert.equal(result.status, 'ready');
  if (result.status !== 'ready') assert.fail('expected ready');
  return result.record;
}

function memoryStorage(initial: unknown = null) {
  let value = initial;
  const writes: unknown[] = [];
  const removals: string[] = [];
  const adapter: StorageLike = {
    async getJson<T>(): Promise<T | null> {
      return value as T | null;
    },
    async setJson(_key: string, next: unknown): Promise<void> {
      writes.push(next);
      value = next;
    },
    async remove(key: string): Promise<void> {
      removals.push(key);
      value = null;
    },
  };
  return { adapter, writes, removals, get value() { return value; } };
}

describe('aa-avatar record parser', () => {
  test('round-trips a valid record through contracts and canonical JSON', () => {
    const record = fixture();
    const input = fixture();
    const parsed = expectReady(parseAvatarRecord(input));
    assert.deepEqual(parsed, record);
    input.colors.skin = '#FFFFFF';
    assert.equal(parsed.colors.skin, '#F0C8A0');

    const contractsSelection = avatarSelectionFromRecord(parsed);
    assert.equal(validateAvatarSelection(contractsSelection).ok, true);
    assert.equal(Object.hasOwn(contractsSelection, 'snapshot'), false);
    assert.equal(Object.hasOwn(contractsSelection, 'expectedProfileRevision'), false);

    const serialized = serializeAvatarRecord(parsed);
    assert.deepEqual(expectReady(parseAvatarRecordJson(serialized)), record);
    assert.equal(serializeAvatarRecord(reverseKeys(record)), serialized);
  });

  test('rejects every legacy, snapshot-only and unknown representation', () => {
    const legacy: Array<[string, unknown]> = [
      ['Spine selection', { parts: { head: '3' }, colors: { Head: '#112233' } }],
      ['Spine format', { format: 'spine', version: 1, parts: {} }],
      ['BoneDoll', { format: 'bone-doll', version: 1, bones: {} }],
      ['data image', 'data:image/webp;base64,AAAA'],
      ['old URL', 'https://example.com/avatar.png'],
      ['avatarUrl field', { avatarUrl: 'https://example.com/avatar.png' }],
      ['avatar_url field', { avatar_url: '/pet/avatar.png' }],
      ['snapshot only', { snapshot: 'data:image/webp;base64,AAAA' }],
      ['snapshot metadata only', { snapshot: fixture().snapshot }],
      ['unknown format', { ...fixture(), format: 'static-url' }],
      ['unknown version', { ...fixture(), version: 2 }],
    ];
    for (const [name, input] of legacy) {
      expectSetup(parseAvatarRecord(input), name === 'unknown version' ? 'invalid' : 'legacy');
    }
    expectSetup(parseAvatarRecordJson('{"format":'), 'invalid');
  });

  test('rejects malformed digests and references without yielding a selection', () => {
    const mutations: Array<[string, (record: AvatarRecord) => void]> = [
      ['root revision', (record) => { record.root.revision = 'sha256:bad'; }],
      ['package id', (record) => { record.root.packageId = 'ai00/default-look/starter'; }],
      ['graph revision', (record) => { record.graphRevision = '4'.repeat(64); }],
      ['asset pixel digest', (record) => { record.slots.outfit.pixelDigest = 'sha256:nope'; }],
      ['variant digest', (record) => { record.slots.outfit.variants[0].digest = 'sha256:ABC'; }],
      ['snapshot digest', (record) => { record.snapshot.digest = 'not-a-digest'; }],
      ['snapshot bytes', (record) => { record.snapshot.bytes = 0; }],
      ['snapshot dimensions', (record) => { record.snapshot.width = 1.5; }],
    ];
    for (const [name, mutate] of mutations) {
      const record = fixture();
      mutate(record);
      expectSetup(parseAvatarRecord(record), 'invalid', name);
    }
  });

  test('rejects PNG snapshot metadata', () => {
    expectSetup(parseAvatarRecord({
      ...fixture(),
      snapshot: { ...fixture().snapshot, mediaType: 'image/png' },
    }), 'invalid');
  });

  test('never throws for cyclic or hostile persisted objects', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.doesNotThrow(() => expectSetup(parseAvatarRecord(cyclic), 'invalid'));
    const hostile = new Proxy({}, { getPrototypeOf() { throw new Error('hostile prototype'); } });
    assert.doesNotThrow(() => expectSetup(parseAvatarRecord(hostile), 'invalid'));
  });

  test('distinguishes null, missing, snapshot-missing and invalid null fields', () => {
    expectSetup(parseAvatarRecord(null), 'missing');
    expectSetup(parseAvatarRecord(undefined), 'missing');
    expectSetup(parseAvatarRecord({}), 'invalid');
    expectSetup(parseAvatarRecord(selectionOnly(fixture())), 'snapshot-missing');
    expectSetup(parseAvatarRecord({ ...fixture(), snapshot: null }), 'invalid');
    expectSetup(parseAvatarRecord({ ...fixture(), expectedProfileRevision: null }), 'invalid');
    expectSetup(parseAvatarRecord({ ...fixture(), expectedProfileRevision: -1 }), 'invalid');
    expectSetup(parseAvatarRecord({ ...fixture(), expectedProfileRevision: 1.5 }), 'invalid');

    const omitted = fixture();
    delete omitted.expectedProfileRevision;
    assert.deepEqual(expectReady(parseAvatarRecord(omitted)), omitted);
  });
});

describe('snapshot cache identity', () => {
  test('is canonical and includes selection, graph, renderer and pose', () => {
    const record = fixture();
    const context = { renderer: 'pixi-avatar-renderer@8.23.0', pose: 'Idle/F/Loop/tick-0' };
    const key = avatarSnapshotCacheKey(record, context);
    assert.match(key, /^sha256:[a-f0-9]{64}$/);
    const reordered = expectReady(parseAvatarRecord(reverseKeys(record)));
    assert.equal(avatarSnapshotCacheKey(reordered, context), key);

    const changedColor = fixture();
    changedColor.colors.skin = '#FFFFFF';
    assert.notEqual(avatarSnapshotCacheKey(changedColor, context), key);
    const changedSecondary = fixture();
    changedSecondary.secondaryColors!.Top = '#FFFFFF';
    assert.notEqual(avatarSnapshotCacheKey(changedSecondary, context), key);
    const changedGraph = fixture();
    changedGraph.graphRevision = `sha256:${'6'.repeat(64)}`;
    assert.notEqual(avatarSnapshotCacheKey(changedGraph, context), key);
    assert.notEqual(avatarSnapshotCacheKey(record, { ...context, renderer: 'renderer@2' }), key);
    assert.notEqual(avatarSnapshotCacheKey(record, { ...context, pose: 'Idle/B/Loop/tick-0' }), key);
  });
});

describe('strict avatar storage', () => {
  test('loads only valid records and never writes a default for invalid local data', async () => {
    const legacy = memoryStorage({ parts: { head: '3' }, colors: {} });
    const store = createAvatarStorage(legacy.adapter);
    expectSetup(await store.loadAvatarLocal(), 'legacy');
    assert.deepEqual(legacy.value, { parts: { head: '3' }, colors: {} });
    assert.equal(legacy.writes.length, 0);
    assert.equal(legacy.removals.length, 0);

    const missing = createAvatarStorage(memoryStorage().adapter);
    expectSetup(await missing.loadAvatarLocal(), 'missing');
  });

  test('rejects invalid saves and round-trips a valid canonical record', async () => {
    const memory = memoryStorage();
    const store = createAvatarStorage(memory.adapter);
    const rejected = await store.saveAvatarLocal({ parts: {}, colors: {} });
    assert.equal(rejected.status, 'invalid');
    const missingSnapshot = selectionOnly(fixture());
    assert.equal((await store.saveAvatarLocal(missingSnapshot)).status, 'invalid');
    const unknownVersion = { ...fixture(), version: 2 };
    assert.equal((await store.saveAvatarLocal(unknownVersion)).status, 'invalid');
    assert.equal(memory.writes.length, 0);

    const record = fixture();
    const saved = await store.saveAvatarLocal(record);
    assert.equal(saved.status, 'saved');
    assert.equal(memory.writes.length, 1);
    assert.deepEqual(memory.writes[0], JSON.parse(serializeAvatarRecord(record)));
    assert.deepEqual(expectReady(await store.loadAvatarLocal()), record);
  });

  test('reports an in-flight save as superseded and persists the newer generation', async () => {
    let value: unknown = null;
    let starts = 0;
    const releases: Array<() => void> = [];
    const adapter: StorageLike = {
      async getJson<T>(): Promise<T | null> { return value as T | null; },
      async setJson(_key: string, next: unknown): Promise<void> {
        starts += 1;
        await new Promise<void>((resolve) => releases.push(() => { value = next; resolve(); }));
      },
      async remove(): Promise<void> { value = null; },
    };
    const store = createAvatarStorage(adapter);
    const first = fixture();
    const second = fixture();
    second.colors.skin = '#FFFFFF';

    const firstResult = store.saveAvatarLocal(first);
    await Promise.resolve();
    assert.equal(starts, 1);
    const secondResult = store.saveAvatarLocal(second);
    releases[0]();
    assert.equal((await firstResult).status, 'superseded');
    await Promise.resolve();
    assert.equal(starts, 2);
    releases[1]();
    assert.equal((await secondResult).status, 'saved');
    assert.deepEqual(expectReady(await store.loadAvatarLocal()), second);
  });
});
