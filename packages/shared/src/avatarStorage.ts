/** Avatar record persistence shared by the Tauri KV and localStorage adapters. */

import {
  parseAvatarRecord,
  serializeAvatarRecord,
} from './avatar-record';
import type {
  AvatarRecord,
  AvatarRecordParseResult,
  AvatarSetupRequiredReason,
} from './avatar-record';

/** Minimal asynchronous storage contract used by all three clients. */
export interface StorageLike {
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export type AvatarSaveResult =
  | { status: 'saved'; generation: number; record: AvatarRecord }
  | { status: 'superseded'; generation: number; currentGeneration: number }
  | { status: 'invalid'; reason: AvatarSetupRequiredReason; errors?: string[] }
  | { status: 'error'; generation: number; error: unknown };

export interface AvatarStorage {
  saveAvatarLocal(avatar: unknown): Promise<AvatarSaveResult>;
  loadAvatarLocal(): Promise<AvatarRecordParseResult>;
  clearAvatarLocal(): Promise<void>;
}

const STORAGE_KEY = 'ai00-x-avatar';

/**
 * Creates a strict aa-avatar store. Invalid data is reported, never removed or
 * replaced with defaults. Writes are serialized and stale generations cannot
 * start a later write or be reported as the current successful save.
 */
export function createAvatarStorage(storage: StorageLike): AvatarStorage {
  let generation = 0;
  let operations: Promise<void> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = operations.then(operation, operation);
    operations = result.then(() => undefined, () => undefined);
    return result;
  }

  return {
    async saveAvatarLocal(avatar: unknown): Promise<AvatarSaveResult> {
      const parsed = parseAvatarRecord(avatar);
      if (parsed.status !== 'ready') {
        return {
          status: 'invalid',
          reason: parsed.reason,
          ...(parsed.errors ? { errors: parsed.errors } : {}),
        };
      }

      const saveGeneration = ++generation;
      const serialized = serializeAvatarRecord(parsed.record);
      // Preserve canonical property order even when an adapter uses JSON.stringify.
      const canonicalValue: unknown = JSON.parse(serialized);
      return enqueue(async (): Promise<AvatarSaveResult> => {
        if (saveGeneration !== generation) {
          return { status: 'superseded', generation: saveGeneration, currentGeneration: generation };
        }
        try {
          await storage.setJson(STORAGE_KEY, canonicalValue);
        } catch (error) {
          if (saveGeneration !== generation) {
            return { status: 'superseded', generation: saveGeneration, currentGeneration: generation };
          }
          return { status: 'error', generation: saveGeneration, error };
        }
        return saveGeneration === generation
          ? { status: 'saved', generation: saveGeneration, record: parsed.record }
          : { status: 'superseded', generation: saveGeneration, currentGeneration: generation };
      });
    },

    loadAvatarLocal(): Promise<AvatarRecordParseResult> {
      return enqueue(async (): Promise<AvatarRecordParseResult> => {
        try {
          return parseAvatarRecord(await storage.getJson<unknown>(STORAGE_KEY));
        } catch (error) {
          return {
            status: 'setup-required',
            reason: 'invalid',
            errors: [`avatar storage: ${error instanceof Error ? error.message : 'read failed'}`],
          };
        }
      });
    },

    clearAvatarLocal(): Promise<void> {
      generation += 1;
      return enqueue(async (): Promise<void> => {
        try {
          await storage.remove(STORAGE_KEY);
        } catch (error) {
          console.warn('[avatarStorage] clear failed:', error);
        }
      });
    },
  };
}
