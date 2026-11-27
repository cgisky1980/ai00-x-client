import type { AvatarStore, AvatarStoreName, AvatarTransaction } from './store';

interface MemoryRow {
  key: IDBValidKey;
  value: unknown;
}

type MemoryTables = Record<AvatarStoreName, Map<string, MemoryRow>>;

function emptyTables(): MemoryTables {
  return { blobs: new Map(), manifests: new Map(), installations: new Map(), meta: new Map() };
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

function keyString(key: IDBValidKey): string {
  return typeof key === 'string' ? key : JSON.stringify(key);
}

/** Transactional in-memory adapter for unit tests and non-browser hosts. Not persistent. */
export class MemoryAvatarStore implements AvatarStore {
  private tables: MemoryTables = emptyTables();
  private queue: Promise<void> = Promise.resolve();

  private transact<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async transaction<T>(
    stores: readonly AvatarStoreName[],
    _mode: 'readonly' | 'readwrite',
    work: (tx: AvatarTransaction) => T | Promise<T>,
  ): Promise<T> {
    return this.transact(async () => {
      const draft = emptyTables();
      for (const name of stores) {
        for (const [key, row] of this.tables[name]) draft[name].set(key, cloneValue(row));
      }
      const tx: AvatarTransaction = {
        store: {
          get name() { return stores[0] ?? 'meta'; },
          get draft() { return draft; },
        } as unknown as IDBObjectStore,
      };
      try {
        const result = await work(tx);
        for (const name of stores) this.tables[name] = draft[name];
        return result;
      } catch (error) {
        throw error;
      }
    });
  }

  private draft(tx?: AvatarTransaction): MemoryTables {
    if (!tx) throw new Error('MemoryAvatarStore operations require a transaction');
    return (tx.store as unknown as { draft: MemoryTables }).draft;
  }

  async get<T>(store: AvatarStoreName, key: IDBValidKey, tx?: AvatarTransaction): Promise<T | undefined> {
    if (!tx) return this.transaction([store], 'readonly', (current) => this.get<T>(store, key, current));
    const value = this.draft(tx)[store].get(keyString(key))?.value;
    return value === undefined ? undefined : cloneValue(value) as T;
  }

  async put<T>(store: AvatarStoreName, key: IDBValidKey, value: T, tx?: AvatarTransaction): Promise<void> {
    if (!tx) return this.transaction([store], 'readwrite', (current) => this.put(store, key, value, current));
    this.draft(tx)[store].set(keyString(key), { key, value: cloneValue({ ...(value as object), key }) });
  }

  async delete(store: AvatarStoreName, key: IDBValidKey, tx?: AvatarTransaction): Promise<void> {
    if (!tx) return this.transaction([store], 'readwrite', (current) => this.delete(store, key, current));
    this.draft(tx)[store].delete(keyString(key));
  }

  async getAll<T>(store: AvatarStoreName, tx?: AvatarTransaction): Promise<T[]> {
    if (!tx) return this.transaction([store], 'readonly', (current) => this.getAll<T>(store, current));
    return Array.from(this.draft(tx)[store].values(), (row) => cloneValue(row.value) as T);
  }

  async listBlobMetadata(tx?: AvatarTransaction): Promise<Array<Pick<import('./store').StoredBlob, 'digest' | 'lastAccess'> & { bytes: number }>> {
    if (!tx) return this.transaction(['blobs'], 'readonly', (current) => this.listBlobMetadata(current));
    return Array.from(this.draft(tx).blobs.values(), (row) => {
      const value = row.value as import('./store').StoredBlob;
      return { digest: value.digest, bytes: value.bytes.byteLength, lastAccess: value.lastAccess };
    });
  }

  async deleteMany(store: AvatarStoreName, keys: readonly IDBValidKey[], tx?: AvatarTransaction): Promise<void> {
    if (!tx) return this.transaction([store], 'readwrite', (current) => this.deleteMany(store, keys, current));
    const table = this.draft(tx)[store];
    for (const key of keys) table.delete(keyString(key));
  }
}
