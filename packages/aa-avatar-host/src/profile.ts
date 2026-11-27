import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  validateAvatarSelection,
} from 'aa-avatar-contracts';
import type { AvatarGraph, AvatarSelection } from 'aa-avatar-contracts';
import type { AvatarEditorCatalog } from 'aa-avatar-editor';
import { IndexedDbAvatarStore } from 'aa-avatar-installer';
import type { AvatarStore } from 'aa-avatar-installer';
import type { InstalledAvatarSource } from 'aa-avatar-runtime';
import { ensureBootstrapInstallation, type AvatarBootstrapRelease, type BootstrapInstallation } from './bootstrap';
import { loadInstalledAvatarCatalog } from './catalog';

/** Only the profile fields needed to select an installed avatar. */
export interface ProfileAvatarIdentity {
  avatarData: string | null;
  avatarSetupRequired: boolean;
}

export interface ProfileAvatarHost {
  source: InstalledAvatarSource;
  catalog: AvatarEditorCatalog;
  graph: AvatarGraph;
  selection: AvatarSelection;
}

export interface ProfileAvatarHostOptions {
  /** Application base URL, including its trailing slash. */
  baseUrl: string;
  store?: AvatarStore;
  fetch?: typeof fetch;
}

export type OpenProfileAvatar = (
  profile: ProfileAvatarIdentity,
  signal?: AbortSignal,
) => Promise<ProfileAvatarHost>;

function invalid(message: string): never {
  throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, message);
}

function parseRelease(value: unknown): AvatarBootstrapRelease {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return invalid('Avatar bootstrap release descriptor is invalid');
  }
  const release = value as Partial<AvatarBootstrapRelease>;
  if (release.schemaVersion !== 1 || typeof release.digest !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(release.digest) ||
      !Number.isSafeInteger(release.bytes) || (release.bytes ?? 0) < 1 || (release.bytes ?? 0) > 8 * 1024 * 1024 ||
      !Number.isSafeInteger(release.files) || (release.files ?? 0) < 1 || (release.files ?? 0) > 512) {
    return invalid('Avatar bootstrap release descriptor is invalid');
  }
  return release as AvatarBootstrapRelease;
}

function profileSelection(profile: ProfileAvatarIdentity, fallback: AvatarSelection): AvatarSelection {
  if (profile.avatarSetupRequired) return fallback;
  if (typeof profile.avatarData !== 'string' || profile.avatarData.length === 0) {
    return invalid('Profile avatar selection is missing');
  }
  let value: unknown;
  try {
    value = JSON.parse(profile.avatarData) as unknown;
  } catch {
    return invalid('Profile avatar selection is malformed');
  }
  const checked = validateAvatarSelection(value);
  if (!checked.ok) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_SCHEMA, 'Profile avatar selection is invalid', {
      errors: checked.errors,
    });
  }
  return checked.value;
}

/**
 * Creates an application-scoped profile opener. The base URL belongs to the
 * caller so this package works in web, loader and desktop hosts without Vite.
 */
export function createProfileAvatarHost(options: ProfileAvatarHostOptions): OpenProfileAvatar {
  if (!options.baseUrl || !options.baseUrl.endsWith('/')) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.INVALID_VALUE, 'Avatar base URL must end with a slash');
  }
  const store = options.store ?? new IndexedDbAvatarStore();
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  let installation: Promise<BootstrapInstallation> | undefined;

  const bootstrap = (signal?: AbortSignal): Promise<BootstrapInstallation> => {
    if (!installation) {
      installation = (async () => {
        const [releaseResponse, archiveResponse] = await Promise.all([
          fetchImpl(`${options.baseUrl}avatar/avatar-bootstrap-release.json`, { signal, cache: 'no-store' }),
          fetchImpl(`${options.baseUrl}avatar/avatar-bootstrap.zip`, { signal, cache: 'no-store' }),
        ]);
        if (!releaseResponse.ok || !archiveResponse.ok) invalid('Bundled avatar content is unavailable');
        const release = parseRelease(await releaseResponse.json() as unknown);
        const bytes = new Uint8Array(await archiveResponse.arrayBuffer());
        signal?.throwIfAborted();
        return ensureBootstrapInstallation(store, bytes, release, signal);
      })().catch(error => {
        installation = undefined;
        throw error;
      });
    }
    return installation;
  };

  return async (profile, signal) => {
    const installed = await bootstrap(signal);
    signal?.throwIfAborted();
    const selection = profileSelection(profile, installed.selection);
    const state = await installed.installer.getState();
    if (state.activeGraphRevision !== selection.graphRevision) {
      if (!profile.avatarSetupRequired) {
        throw new AvatarContractError(AVATAR_ERROR_CODES.NOT_FOUND, 'Profile avatar content is not installed on this device');
      }
      // Mandatory setup may explicitly activate the verified bundled base. A
      // configured profile never silently falls back to another graph.
      await installed.installer.activateGraph(
        installed.graphRevision,
        state.generation,
        envelope => envelope.graphRevision === installed.graphRevision,
        signal,
      );
    }
    signal?.throwIfAborted();
    const source = installed.installer.createInstalledAvatarSource(selection.graphRevision);
    const loaded = await loadInstalledAvatarCatalog(source, selection, signal);
    return { source, ...loaded };
  };
}
