import {
  AVATAR_ERROR_CODES,
  AvatarContractError,
  stableAssetKey,
  stablePackKey,
  validateAvatarSelection,
} from 'aa-avatar-contracts';
import type { AssetRef, AvatarGraph, AvatarSelection, PackRef } from 'aa-avatar-contracts';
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
      !Number.isSafeInteger(release.bytes) || (release.bytes ?? 0) < 1 || (release.bytes ?? 0) > 64 * 1024 * 1024 ||
      !Number.isSafeInteger(release.files) || (release.files ?? 0) < 1 || (release.files ?? 0) > 20_000) {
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
 * Re-binds a saved profile to the bundled installation graph.
 * Only the graphRevision and the selected action revision are refreshed; every
 * slot asset must exist in the installed graph unchanged. If any slot is gone,
 * the profile stays uninstalled instead of silently changing the user's look.
 */
async function migrateProfileSelection(
  installed: BootstrapInstallation,
  selection: AvatarSelection,
  signal?: AbortSignal,
): Promise<AvatarSelection> {
  const source = installed.installer.createInstalledAvatarSource(installed.graphRevision);
  const nodes = await source.loadGraph(installed.selection, signal);
  const byId = new Map(nodes.map((node) => [node.ref.packageId, node]));

  const root = byId.get(selection.root.packageId);
  if (!root || stablePackKey(root.ref) !== stablePackKey(selection.root)) {
    throw new AvatarContractError(AVATAR_ERROR_CODES.NOT_FOUND, 'Profile avatar root is not installed on this device', {
      packageId: selection.root.packageId,
    });
  }
  const slots: Record<string, AssetRef> = {};
  for (const [slot, asset] of Object.entries(selection.slots)) {
    const node = byId.get(asset.packageId);
    if (!node || !node.manifest.assets.some((candidate) => stableAssetKey(candidate) === stableAssetKey(asset))) {
      throw new AvatarContractError(AVATAR_ERROR_CODES.NOT_FOUND, `Profile avatar slot ${slot} is not installed on this device`, {
        packageId: asset.packageId,
      });
    }
    slots[slot] = asset;
  }
  let action: PackRef | undefined;
  if (selection.action) {
    const node = byId.get(selection.action.packageId);
    if (!node || node.manifest.type !== 'action-family') {
      throw new AvatarContractError(AVATAR_ERROR_CODES.NOT_FOUND, 'Profile avatar action is not installed on this device', {
        packageId: selection.action.packageId,
      });
    }
    action = node.ref;
  }
  const migrated: AvatarSelection = {
    ...selection,
    slots,
    action,
    graphRevision: installed.graphRevision,
  };
  // Final validation against the installed graph's exact assets.
  await loadInstalledAvatarCatalog(source, migrated, signal);
  return migrated;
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
    let effectiveSelection = selection;
    if (state.activeGraphRevision !== installed.graphRevision) {
      // The app-bundled bootstrap is the authority for bundled content; activate
      // it before rebinding a saved profile.
      await installed.installer.activateGraph(
        installed.graphRevision,
        state.generation,
        envelope => envelope.graphRevision === installed.graphRevision,
        signal,
      );
    }
    if (selection.graphRevision !== installed.graphRevision) {
      // App-bundled content updates change the graph revision. Re-bind the saved
      // profile to the installed graph instead of rejecting an otherwise valid look.
      effectiveSelection = profile.avatarSetupRequired
        ? installed.selection
        : await migrateProfileSelection(installed, selection, signal);
    }
    signal?.throwIfAborted();
    const source = installed.installer.createInstalledAvatarSource(effectiveSelection.graphRevision);
    const loaded = await loadInstalledAvatarCatalog(source, effectiveSelection, signal);
    return { source, ...loaded };
  };
}
