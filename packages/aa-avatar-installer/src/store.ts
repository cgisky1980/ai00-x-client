import { AVATAR_ERROR_CODES, AvatarContractError } from 'aa-avatar-contracts';
import type { PackManifest } from 'aa-avatar-contracts';
import { stablePackKey } from 'aa-avatar-contracts';

export const AVATAR_STORE_NAME = 'aa-avatar';
export const AVATAR_STORE_VERSION = 1;

export const AVATAR_STORES = ['blobs', 'manifests', 'installations', 'meta'] as const;
export type AvatarStoreName = (typeof AVATAR_STORES)[number];
export type AvatarTransactionMode = 'readonly' | 'readwrite';

/** A narrow IndexedDB-style transaction surface, also implementable by native hosts and tests. */
export interface AvatarTransaction {
  readonly store: IDBObjectStore;
}

export interface AvatarStore {
  transaction<T>(
    stores: readonly AvatarStoreName[],
    mode: AvatarTransactionMode,
    work: (tx: AvatarTransaction) => T | Promise<T>,
  ): Promise<T>;
  get<T>(store: AvatarStoreName, key: IDBValidKey, tx?: AvatarTransaction): Promise<T | undefined>;
  put<T>(store: AvatarStoreName, key: IDBValidKey, value: T, tx?: AvatarTransaction): Promise<void>;
  delete(store: AvatarStoreName, key: IDBValidKey, tx?: AvatarTransaction): Promise<void>;
  getAll<T>(store: AvatarStoreName, tx?: AvatarTransaction): Promise<T[]>;
  listBlobMetadata(tx?: AvatarTransaction): Promise<Array<Pick<StoredBlob, 'digest' | 'lastAccess'> & { bytes: number }>>;
  deleteMany(store: AvatarStoreName, keys: readonly IDBValidKey[], tx?: AvatarTransaction): Promise<void>;
}

export interface StoredBlob {
  digest: string;
  bytes: Uint8Array;
  mediaType?: string;
  lastAccess: number;
}

export interface StoredManifest {
  key: string;
  manifest: PackManifest;
  storedAt: number;
}

export function manifestStoreKey(manifest: PackManifest): string {
  return stablePackKey(manifest.package);
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function requestDone<T>(request: IDBRequest<T>): Promise<void> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('IndexedDB write failed'));
  });
}

/** Browser installation truth. CacheStorage and HTTP caches are deliberately not involved. */
export class IndexedDbAvatarStore implements AvatarStore {
  private database: Promise<IDBDatabase> | undefined;
  private readonly databaseName: string;

  constructor(databaseName = AVATAR_STORE_NAME) {
    this.databaseName = databaseName;
  }

  private open(): Promise<IDBDatabase> {
    if (!this.database) {
      this.database = new Promise<IDBDatabase>((resolve, reject) => {
        if (!globalThis.indexedDB) {
          reject(new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, 'IndexedDB is unavailable'));
          return;
        }
        const request = globalThis.indexedDB.open(this.databaseName, AVATAR_STORE_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          for (const name of AVATAR_STORES) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'key' });
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => db.close();
          resolve(db);
        };
        request.onerror = () => reject(request.error ?? new Error('Unable to open avatar IndexedDB'));
        request.onblocked = () => reject(new AvatarContractError(AVATAR_ERROR_CODES.CONFLICT, 'Avatar database upgrade is blocked'));
      });
    }
    return this.database;
  }

  async transaction<T>(
    stores: readonly AvatarStoreName[],
    mode: AvatarTransactionMode,
    work: (tx: AvatarTransaction) => T | Promise<T>,
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const idb = db.transaction(stores, mode);
      const tx: AvatarTransaction = { store: idb.objectStore(stores[0] ?? 'meta') };
      let result: T;
      let completed = false;
      idb.oncomplete = () => {
        completed = true;
        resolve(result);
      };
      idb.onerror = () => reject(idb.error ?? new Error('Avatar transaction failed'));
      idb.onabort = () => reject(idb.error ?? new AvatarContractError(AVATAR_ERROR_CODES.CONFLICT, 'Avatar transaction aborted'));
      Promise.resolve()
        .then(() => work(tx))
        .then((value) => {
          result = value;
          // Awaiting IDB requests inside work is supported. Do not let a late rejection become unhandled.
        })
        .catch((error: unknown) => {
          completed = true;
          reject(error);
          try { idb.abort(); } catch { /* already aborted */ }
        })
        .finally(() => {
          if (!completed && idb.mode === 'readonly') {
            // Readonly transactions complete automatically; readonly work must not hold them open.
          }
        });
    });
  }

  private store(tx: AvatarTransaction, name: AvatarStoreName): IDBObjectStore {
    if (!('transaction' in tx.store)) throw new Error('Expected IndexedDB transaction');
    return tx.store.transaction.objectStore(name);
  }

  async get<T>(store: AvatarStoreName, key: IDBValidKey, tx?: AvatarTransaction): Promise<T | undefined> {
    if (!tx) {
      return this.transaction([store], 'readonly', (current) => this.get<T>(store, key, current));
    }
    return requestResult<T | undefined>(this.store(tx, store).get(key) as IDBRequest<T | undefined>);
  }

  async put<T>(store: AvatarStoreName, key: IDBValidKey, value: T, tx?: AvatarTransaction): Promise<void> {
    // Every record carries its key explicitly so keyPath stores remain simple and inspectable.
    const record = { ...(value as object), key } as T;
    if (!tx) {
      return this.transaction([store], 'readwrite', (current) => this.put(store, key, record, current));
    }
    await requestDone(this.store(tx, store).put(record) as IDBRequest<IDBValidKey>);
  }

  async delete(store: AvatarStoreName, key: IDBValidKey, tx?: AvatarTransaction): Promise<void> {
    if (!tx) {
      return this.transaction([store], 'readwrite', (current) => this.delete(store, key, current));
    }
    await requestDone(this.store(tx, store).delete(key) as IDBRequest<undefined>);
  }

  async getAll<T>(store: AvatarStoreName, tx?: AvatarTransaction): Promise<T[]> {
    if (!tx) {
      return this.transaction([store], 'readonly', (current) => this.getAll<T>(store, current));
    }
    return requestResult<T[]>(this.store(tx, store).getAll() as IDBRequest<T[]>);
  }

  async listBlobMetadata(tx?: AvatarTransaction): Promise<Array<Pick<StoredBlob, 'digest' | 'lastAccess'> & { bytes: number }>> {
    if (!tx) {
      return this.transaction(['blobs'], 'readonly', (current) => this.listBlobMetadata(current));
    }
    const objectStore = this.store(tx, 'blobs');
    return new Promise((resolve, reject) => {
      const rows: Array<Pick<StoredBlob, 'digest' | 'lastAccess'> & { bytes: number }> = [];
      const request = objectStore.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(rows); return; }
        const value = cursor.value as StoredBlob;
        rows.push({ digest: value.digest, bytes: value.bytes.byteLength, lastAccess: value.lastAccess });
        cursor.continue();
      };
      request.onerror = () => reject(request.error ?? new Error('Unable to enumerate avatar blobs'));
    });
  }

  async deleteMany(store: AvatarStoreName, keys: readonly IDBValidKey[], tx?: AvatarTransaction): Promise<void> {
    if (keys.length === 0) return;
    if (!tx) {
      return this.transaction([store], 'readwrite', (current) => this.deleteMany(store, keys, current));
    }
    const objectStore = this.store(tx, store);
    await Promise.all(keys.map((key) => requestDone(objectStore.delete(key) as IDBRequest<undefined>)));
  }
}
