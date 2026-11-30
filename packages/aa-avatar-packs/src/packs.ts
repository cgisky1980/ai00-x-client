import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  assertAssetRef, assertPackManifest, assertPackRef,
  avatarGraphRevision, canonicalAvatarPackRefs, canonicalJson, manifestRevision, sha256Hex, stableAssetKey, stablePackKey, validateClipIndexEntry,
} from 'aa-avatar-contracts';
import type { AssetRef, ClipIndexEntry, ClipRef, DependencyRef, PackLink, PackManifest, PackRef, PackType } from 'aa-avatar-contracts';
import { assetId, blobPath, bytesDigest, digest, jsonBytes, packageRef, packDirectory, PUBLISHER_ID } from './identity.js';
import { ImageBuilder, type ImageReport } from './images.js';
import { DIRECTIONS, meshKey, normalizeDirectionMap, packageRoot, publicDirections, resolveCatalogSourceDirection, resolveMesh, safeRelativePath, sourceArt, sourceDirectionMap, type SourceData, type SourceDirection } from './source.js';

export interface BuiltPack {
  type: PackType;
  name: string;
  ref: PackRef;
  manifest: PackManifest;
  metadata: Record<string, unknown>;
  directory: string;
}

interface AssetDescriptor {
  id: string;
  texture: Awaited<ReturnType<ImageBuilder['texture']>>;
}

interface PackContext {
  source: SourceData;
  images: ImageBuilder;
  outputRoot: string;
  packs: BuiltPack[];
  blobs: Map<string, string>;
}

/**
 * Repo-owned extra sprite for an outfit direction the frozen paper-doll data
 * cannot express. The game still ships these sprites (for example
 * `Albedo_Afro_Big_B`, whose name omits the `Hair_` token, so the source
 * exporter dropped it); the supplement carries the authored mesh and crops.
 */
interface OutfitSupplement {
  name: string;
  directory: string;
  slot: string;
  style: string;
  direction: SourceDirection;
  sourcePath: string;
  file: string;
  mask?: string;
  entry: { width: number; height: number; frameWidth: number; frameHeight: number; pivotX: number; pivotY: number; scaleX: number; scaleY: number };
  mesh: { verts: number[][]; tris: number[] };
  viewSprites: Record<string, Record<string, string>>;
}

async function loadOutfitSupplements(): Promise<OutfitSupplement[]> {
  const root = path.join(packageRoot(), 'supplements');
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const supplements: OutfitSupplement[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    const document = JSON.parse(await readFile(path.join(directory, 'sprite.json'), 'utf8')) as Record<string, unknown>;
    const slot = document.slot;
    const style = document.style;
    const direction = document.direction;
    if (typeof slot !== 'string' || typeof style !== 'string' ||
        !['F', 'B', 'S', 'L', 'R'].includes(direction as string)) {
      throw new Error(`Invalid outfit supplement identity: ${entry.name}`);
    }
    const layout = document.entry as Record<string, unknown> | undefined;
    const mesh = document.mesh as { verts?: unknown; tris?: unknown } | undefined;
    if (!layout || typeof layout !== 'object' || !mesh ||
        !Array.isArray(mesh.verts) || !Array.isArray(mesh.tris)) {
      throw new Error(`Invalid outfit supplement payload: ${entry.name}`);
    }
    const file = typeof document.file === 'string' ? document.file : 'albedo.png';
    const numbers = ['width', 'height', 'frameWidth', 'frameHeight', 'pivotX', 'pivotY', 'scaleX', 'scaleY'];
    for (const key of numbers) if (typeof layout[key] !== 'number') throw new Error(`Supplement ${entry.name} entry.${key} must be a number`);
    supplements.push({
      name: entry.name,
      directory,
      slot,
      style,
      direction: direction as SourceDirection,
      sourcePath: `supplements/${entry.name}/${file}`,
      file,
      ...(typeof document.mask === 'string' ? { mask: document.mask } : {}),
      entry: Object.fromEntries(numbers.map((key) => [key, layout[key] as number])) as OutfitSupplement['entry'],
      mesh: { verts: mesh.verts as number[][], tris: mesh.tris as number[] },
      viewSprites: document.viewSprites && typeof document.viewSprites === 'object' && !Array.isArray(document.viewSprites)
        ? document.viewSprites as Record<string, Record<string, string>>
        : {},
    });
  }
  return supplements.sort((left, right) => left.name.localeCompare(right.name));
}

async function supplementDescriptor(context: PackContext, supplement: OutfitSupplement, role: 'mesh' | 'mask'): Promise<AssetDescriptor> {
  const relative = role === 'mesh' ? supplement.file : supplement.mask;
  if (!relative) throw new Error(`Supplement ${supplement.name} has no ${role} file`);
  safeRelativePath(relative);
  const sourcePath = role === 'mesh' ? supplement.sourcePath : `supplements/${supplement.name}/${relative}`;
  const texture = await context.images.textureBytes(sourcePath, await readFile(path.join(supplement.directory, relative)));
  return { id: assetId(role, sourcePath), texture };
}

// Compatibility IDs are opaque protocol identifiers, not package IDs.
const RIG_ID = 'paper-doll-v1';
const SIGNATURE = { algorithm: 'ed25519' as const, keyId: 'local-unsigned', value: Buffer.alloc(64).toString('base64') };

function safeMetadata(value: unknown): unknown {
  const ancestors = new Set<object>();
  let nodes = 0;
  const visit = (entry: unknown, depth: number): unknown => {
    // The core rig contains the full 1,501-key ViewSprite map and all authored
    // nodes. Keep a generous deterministic build budget while still rejecting
    // cycles, sparse structures and pathological UGC-style metadata.
    if (++nodes > 1_000_000 || depth > 64) throw new Error('Metadata exceeds safe JSON limits');
    if (entry === null || typeof entry !== 'object') {
      canonicalJson(entry);
      return entry;
    }
    if (ancestors.has(entry)) throw new Error('Circular metadata');
    ancestors.add(entry);
    let normalized: unknown;
    if (Array.isArray(entry)) normalized = Array.from(entry, item => visit(item, depth + 1));
    else normalized = Object.fromEntries(Object.entries(entry)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, visit(item, depth + 1)]));
    ancestors.delete(entry);
    return normalized;
  };
  return visit(value, 0);
}

function revisionDigest(manifest: PackManifest): string {
  return manifestRevision(manifest);
}

function dependency(ref: PackRef): DependencyRef {
  return { packageId: ref.packageId, range: ref.version };
}

function link(ref: PackRef): PackLink {
  return { relation: 'linked-part', packageId: ref.packageId, range: ref.version };
}

async function emitPack(
  context: PackContext, type: PackType, name: string,
  assets: AssetDescriptor[], metadata: Record<string, unknown>,
  dependencies: PackRef[] = [], links: PackRef[] = [],
  additionalBlobs: Record<string, string> = {}, socket?: string,
): Promise<BuiltPack> {
  const normalizedMetadata = safeMetadata(metadata) as Record<string, unknown>;
  const boundMetadata = { ...normalizedMetadata, dependencyRefs: dependencies, linkedPartRefs: links };
  safeMetadata(boundMetadata);
  const zero = packageRef(type, name, `sha256:${'0'.repeat(64)}`);
  const provisionalAssets: AssetRef[] = assets.map(({ id: assetID, texture }) => ({
    ...zero, assetId: assetID, pixelDigest: texture.pixelDigest,
    variants: [
      ...(texture.webp
        ? [{ mediaType: 'image/webp' as const, digest: texture.webp.digest, bytes: texture.webp.bytes }]
        : []),
      { mediaType: 'image/png' as const, digest: texture.png.digest, bytes: texture.png.bytes },
    ],
  }));
  const metadataBytes = jsonBytes(boundMetadata);
  const metadataDigest = bytesDigest(metadataBytes);
  const metadataPath = blobPath('metadata', metadataDigest, 'json');
  const externalBlobs: Record<string, string> = { [metadataPath]: metadataDigest, ...additionalBlobs };
  for (const asset of provisionalAssets) for (const variant of asset.variants) {
    const extension = variant.mediaType === 'image/webp' ? 'webp' : 'png';
    externalBlobs[blobPath('textures', variant.digest, extension)] = variant.digest;
  }
  const unsigned = {
    schemaVersion: 1 as const, package: zero, type, publisher: { id: PUBLISHER_ID, name: 'Little Sim World Team' },
    compatibility: { rig: RIG_ID, ...(socket ? { socket } : {}), ...(type === 'action-family' ? { action: name } : {}) }, dependencies: dependencies.map(dependency), assets: provisionalAssets,
    externalBlobs, links: links.map(link),
  };
  const provisionalManifest: PackManifest = { ...unsigned, signature: SIGNATURE };
  const revision = revisionDigest(provisionalManifest);
  const ref = { ...zero, revision };
  const finalAssets = provisionalAssets.map((asset) => ({ ...asset, ...ref }));
  const manifest: PackManifest = { ...unsigned, package: ref, assets: finalAssets, signature: SIGNATURE };
  assertPackManifest(manifest);
  for (const asset of finalAssets) assertAssetRef(asset);
  const relativeDirectory = `packs/${type}/${packDirectory(type, name)}`;
  const directory = path.join(context.outputRoot, relativeDirectory);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'manifest.json'), jsonBytes(manifest));
  await writeFile(path.join(directory, 'metadata.json'), metadataBytes);
  const metadataDestination = path.join(context.outputRoot, metadataPath);
  await mkdir(path.dirname(metadataDestination), { recursive: true });
  await writeFile(metadataDestination, metadataBytes);
  context.blobs.set(metadataPath, metadataDigest);
  const built = { type, name, ref, manifest, metadata: boundMetadata, directory };
  context.packs.push(built);
  return built;
}

/** Rebind metadata and any late external blobs into the signed manifest revision. */
async function refreshPack(
  context: PackContext,
  built: BuiltPack,
  metadata: Record<string, unknown>,
  externalBlobs: Record<string, string>,
): Promise<void> {
  const normalized = safeMetadata(metadata) as Record<string, unknown>;
  const bytes = jsonBytes(normalized);
  const encoded = bytesDigest(bytes);
  const metadataPath = blobPath('metadata', encoded, 'json');
  const nextBlobs = Object.fromEntries(Object.entries(externalBlobs).filter(([key]) => !key.startsWith('metadata/')));
  nextBlobs[metadataPath] = encoded;
  const zero = { ...built.ref, revision: `sha256:${'0'.repeat(64)}` };
  const provisional: PackManifest = { ...built.manifest, package: zero, externalBlobs: nextBlobs };
  const ref = { ...zero, revision: revisionDigest(provisional) };
  built.ref = ref;
  built.metadata = normalized;
  built.manifest = {
    ...provisional,
    package: ref,
    assets: built.manifest.assets.map((asset) => ({ ...asset, ...ref })),
  };
  assertPackManifest(built.manifest);
  await writeFile(path.join(built.directory, 'manifest.json'), jsonBytes(built.manifest));
  await writeFile(path.join(built.directory, 'metadata.json'), bytes);
  const destination = path.join(context.outputRoot, metadataPath);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, bytes);
  context.blobs.set(metadataPath, encoded);
}

async function descriptor(context: PackContext, sourcePath: string, role: string): Promise<AssetDescriptor> {
  const texture = await context.images.texture(sourcePath);
  return { id: assetId(role, sourcePath), texture };
}

async function buildRig(context: PackContext): Promise<BuiltPack> {
  const s = context.source;
  return emitPack(context, 'core-rig', 'paper-doll-v1', [], {
    schemaVersion: 1, camera: s.library.camera,
    views: Object.fromEntries(['F', 'B', 'S'].map((view) => [view, {
      sourceView: view, publicDirections: publicDirections(view as SourceDirection),
      sourceArt: sourceArt(view as SourceDirection), nodes: s.library.rig[view as 'F' | 'B' | 'S'],
    }])),
    directionProtocol: { public: DIRECTIONS, sourceSideView: 'S', appLSourceArt: 'Right', appRSourceArt: 'Left', mirrorAppR: true },
    canvas: s.data.layout.canvas, slots: s.data.layout.slots, sorting: s.data.layout.sorting,
    heldSockets: s.heldSockets, colorSets: s.library.colorSets,
    dyePalette: s.library.dyePalette.map(color => color.toUpperCase()),
    defaults: s.library.defaults,
    animation: {
      views: s.animActions.views,
      idle: {
        frames: s.animNodes.frames,
        duration: s.animNodes.duration,
        fps: s.animNodes.fps,
      },
    },
    held: {
      ppu: s.heldItems.ppu,
      viewmap: s.heldItems.viewmap,
      socket: {
        offset: (s.heldItems.socket as { offset: [number, number] }).offset,
        sort: Object.fromEntries(['F', 'B', 'S'].map(view => [view, (s.heldItems.socket as { sort: Record<string, unknown> }).sort[view]])),
      },
      events: s.heldItems.events,
      seed: s.heldItems.seed,
      pre: s.heldItems.pre,
    },
  });
}

interface OutfitBuilt extends BuiltPack {
  slot: string;
  style: string;
  assetBySourceDirection: Map<SourceDirection, AssetDescriptor>;
  maskBySourceDirection: Map<SourceDirection, AssetDescriptor>;
}

async function buildOutfits(context: PackContext, rig: BuiltPack): Promise<OutfitBuilt[]> {
  const output: OutfitBuilt[] = [];
  const supplements = await loadOutfitSupplements();
  for (const slot of Object.keys(context.source.data.catalog).sort()) {
    const styles = context.source.data.catalog[slot];
    for (const style of Object.keys(styles).sort()) {
      const directions = styles[style];
      const assets: AssetDescriptor[] = [];
      const assetBySourceDirection = new Map<SourceDirection, AssetDescriptor>();
      const maskBySourceDirection = new Map<SourceDirection, AssetDescriptor>();
      const views: Record<string, unknown> = {};
      const entriesByFile = new Map(context.source.data.entries.map(entry => [entry.file, entry]));
      // Catalog direction indexes are not exhaustive: viewSprites can point at
      // authored L/R meshes that have no catalog entry. Package every authorized
      // library mesh for this slot/style so fix16 never silently falls back to F.
      for (const direction of ['F', 'B', 'L', 'R', 'S'] as const) {
        const index = directions[direction];
        const key = meshKey(slot, style, direction);
        const resolved = resolveMesh(context.source, slot, style, direction);
        const mesh = context.source.library.library[resolved.key];
        if (!mesh) continue;
        const entry = index === undefined ? entriesByFile.get(mesh.file) : context.source.data.entries[index];
        if (!entry || entry.file !== mesh.file) throw new Error(`Catalog/mesh file mismatch: ${key} -> ${resolved.key}`);
        const main = await descriptor(context, mesh.file, 'mesh');
        const mask = mesh.mask ? await descriptor(context, mesh.mask, 'mask') : undefined;
        // Several authored directions can reference the exact same source image.
        // Keep one manifest asset per stable ID and let all views point to it.
        if (!assets.some((asset) => asset.id === main.id)) assets.push(main);
        assetBySourceDirection.set(direction, main);
        if (mask) {
          if (!assets.some((asset) => asset.id === mask.id)) assets.push(mask);
          maskBySourceDirection.set(direction, mask);
        }
        views[direction] = {
          sourceDirection: direction, sourceArt: sourceArt(direction), meshKey: key,
          entry: { file: entry.file, width: entry.width, height: entry.height, frameWidth: entry.frameWidth, frameHeight: entry.frameHeight, pivotX: entry.pivotX, pivotY: entry.pivotY, scaleX: entry.scaleX, scaleY: entry.scaleY },
          mesh: { ...mesh, meshAssetId: main.id, ...(mask ? { maskAssetId: mask.id } : {}) },
        };
      }
      // Repo-owned supplements restore authored directions the legacy source
      // exporter dropped (for example Albedo_Afro_Big_B, which the game's
      // ViewSprite record still references for Hair|Afro_Big|1 back).
      const extraViewSprites: Record<string, Record<string, string>> = {};
      for (const supplement of supplements) {
        if (supplement.slot !== slot || supplement.style !== style || views[supplement.direction]) continue;
        const main = await supplementDescriptor(context, supplement, 'mesh');
        const mask = supplement.mask ? await supplementDescriptor(context, supplement, 'mask') : undefined;
        if (!assets.some((asset) => asset.id === main.id)) assets.push(main);
        if (mask && !assets.some((asset) => asset.id === mask.id)) assets.push(mask);
        const key = meshKey(slot, style, supplement.direction);
        assetBySourceDirection.set(supplement.direction, main);
        if (mask) maskBySourceDirection.set(supplement.direction, mask);
        views[supplement.direction] = {
          sourceDirection: supplement.direction, sourceArt: sourceArt(supplement.direction), meshKey: key,
          entry: { file: supplement.sourcePath, ...supplement.entry },
          mesh: {
            verts: supplement.mesh.verts, tris: supplement.mesh.tris, file: supplement.sourcePath,
            meshAssetId: main.id,
            ...(mask ? { mask: `supplements/${supplement.name}/${supplement.mask}`, maskAssetId: mask.id } : {}),
          },
        };
        for (const [spriteKey, directions] of Object.entries(supplement.viewSprites)) {
          extraViewSprites[spriteKey] = { ...(extraViewSprites[spriteKey] ?? {}), ...directions };
        }
      }
      // Hidden source slots are real rig layers, not independent user-selectable outfits.
      // Ship their meshes with the owning Bottom/Hair pack so side/back rigs never lose a layer.
      const companionViews: Record<string, Record<string, unknown>> = {};
      const companionSlot = slot === 'Bottom' ? 'BottomBack' : slot === 'Hair' ? 'HairBack' : undefined;
      if (companionSlot) {
        for (const direction of ['F', 'B', 'L', 'R', 'S'] as const) {
          const key = meshKey(companionSlot, style, direction);
          const mesh = context.source.library.library[key];
          if (!mesh) continue;
          const entry = entriesByFile.get(mesh.file);
          if (!entry) throw new Error(`Companion mesh has no sprite layout: ${key}`);
          const main = await descriptor(context, mesh.file, 'mesh');
          const mask = mesh.mask ? await descriptor(context, mesh.mask, 'mask') : undefined;
          if (!assets.some((asset) => asset.id === main.id)) assets.push(main);
          if (mask && !assets.some((asset) => asset.id === mask.id)) assets.push(mask);
          companionViews[direction] = {
            sourceDirection: direction, sourceArt: sourceArt(direction), meshKey: key,
            entry: { file: entry.file, width: entry.width, height: entry.height, frameWidth: entry.frameWidth, frameHeight: entry.frameHeight, pivotX: entry.pivotX, pivotY: entry.pivotY, scaleX: entry.scaleX, scaleY: entry.scaleY },
            mesh: { ...mesh, meshAssetId: main.id, ...(mask ? { maskAssetId: mask.id } : {}) },
          };
        }
      }
      const thumbLayout = context.source.data.thumbs[slot];
      const thumb = await context.images.thumbnail(slot, style, thumbLayout.styles.indexOf(style), thumbLayout.cols, thumbLayout.cell);
      if (thumb.style !== style) throw new Error(`Thumbnail style missing: ${slot}/${style}`);
      const topArms = slot === 'Top' ? context.source.topArms[style] ?? {} : {};
      const linkedPartRefs: Array<{ slot: string; style: string; ref: PackRef }> = [];
      const linkedPacks: PackRef[] = [];
      for (const part of Object.values(topArms)) {
        const linked = output.find((candidate) => candidate.slot === part.slot && candidate.style === part.style);
        if (linked) {
          linkedPartRefs.push({ slot: part.slot, style: part.style, ref: linked.ref });
          linkedPacks.push(linked.ref);
        }
      }
      const viewSprites: Record<string, Record<string, string>> = Object.fromEntries(
        Object.entries(context.source.viewSprites).filter(([key]) =>
          key.startsWith(`${slot}|${style}|`)).map(([key, value]) => [key, sourceDirectionMap(value)]),
      );
      for (const [spriteKey, directions] of Object.entries(extraViewSprites)) {
        viewSprites[spriteKey] = { ...(viewSprites[spriteKey] ?? {}), ...directions };
      }
      const built = await emitPack(context, 'outfit', `${slot}-${style}`, assets, {
        schemaVersion: 1, slot, style, sourceDirections: Object.keys(views).sort(), views,
        ...(companionSlot ? { companionViews: { [companionSlot]: companionViews } } : {}),
        viewSprites,
        thumbnail: { path: thumb.path, digest: thumb.digest, bytes: thumb.bytes, purpose: 'thumbnail' },
        colorSetRefs: Object.keys(context.source.library.colorSets).filter((key) => key.startsWith(`${slot}|${style}|`)).sort(),
        linkedParts: linkedPartRefs, topArms,
      }, [rig.ref, ...linkedPacks], linkedPacks, { [thumb.path]: thumb.digest }, slot);
      output.push({ ...built, slot, style, assetBySourceDirection, maskBySourceDirection });
    }
  }
  return output;
}

function assetDescriptors(outfit: OutfitBuilt, descriptors: Map<SourceDirection, AssetDescriptor>): Map<SourceDirection, AssetRef> {
  const ids = new Map([...descriptors].map(([direction, item]) => [direction, item.id]));
  return new Map(outfit.manifest.assets.filter((asset) => [...ids.values()].includes(asset.assetId)).map((asset) => {
    const direction = [...ids].find(([, id]) => id === asset.assetId)?.[0];
    return [direction as SourceDirection, asset];
  }));
}

async function buildCatalog(context: PackContext, rig: BuiltPack, outfits: OutfitBuilt[]): Promise<BuiltPack[]> {
  const root = await emitPack(context, 'core-character', 'catalog-v1', [], {
    schemaVersion: 1, description: 'Explicit slot catalogs; no positional mesh identity.', shards: [],
  });
  const slots: BuiltPack[] = [];
  const shards: Array<{ slot: string; name: string; ref: PackRef }> = [];
  for (const slot of Object.keys(context.source.data.catalog).sort()) {
    const selected = outfits.filter((outfit) => outfit.slot === slot);
    const entries = selected.map((outfit) => {
      const main = assetDescriptors(outfit, outfit.assetBySourceDirection);
      const masks = assetDescriptors(outfit, outfit.maskBySourceDirection);
      return {
        slot, style: outfit.style, outfitRef: outfit.ref,
        views: Object.fromEntries(DIRECTIONS.map((direction) => {
          const available = Object.fromEntries([...outfit.assetBySourceDirection.keys()].map((value) => [value, true]));
          const fallback = resolveCatalogSourceDirection(available, direction);
          const mesh = fallback ? main.get(fallback) : undefined;
          if (!fallback || !mesh) throw new Error(`Missing public view: ${slot}/${outfit.style}/${direction}`);
          const sourceDirections = publicDirections(fallback);
          return [direction, {
            appDirection: direction, sourceDirections, sourceArts: sourceDirections.map(sourceArt), meshRef: mesh,
            mirror: direction === 'R',
            maskRefs: masks.has(fallback) ? [masks.get(fallback)] : [],
            colorSetRefs: (outfit.metadata.colorSetRefs as string[]), linkedPartRefs: outfit.metadata.linkedPartRefs,
          }];
        })),
      };
    });
    for (let offset = 0; offset < entries.length; offset += 200) {
      const part = Math.floor(offset / 200);
      const name = `catalog-${slot}-${part}`;
      const built = await emitPack(context, 'core-character', name, [], {
        schemaVersion: 1, slot, part, entries: entries.slice(offset, offset + 200),
        viewSpriteKeys: Object.keys(context.source.viewSprites).filter((key) => key.startsWith(`${slot}|`)).sort(),
      }, [rig.ref, ...selected.slice(offset, offset + 200).map((outfit) => outfit.ref)]);
      slots.push(built);
      shards.push({ slot, name, ref: built.ref });
    }
  }
  // Root depends on shard packs, not on all outfits directly.
  const manifest = root.manifest;
  manifest.dependencies = slots.map((pack) => dependency(pack.ref));
  manifest.links = slots.map((pack) => link(pack.ref));
  root.metadata = { ...root.metadata, shards, dependencyRefs: slots.map((pack) => pack.ref), linkedPartRefs: slots.map((pack) => pack.ref) };
  await refreshPack(context, root, root.metadata, manifest.externalBlobs);
  return [root, ...slots];
}

async function buildHeld(context: PackContext, rig: BuiltPack): Promise<BuiltPack[]> {
  const output: BuiltPack[] = [];
  for (const key of Object.keys(context.source.heldItems.items).sort()) {
    const item = context.source.heldItems.items[key];
    const assets: AssetDescriptor[] = [];
    const views: Record<string, unknown> = {};
    for (const direction of Object.keys(item.dirs).sort() as SourceDirection[]) {
      const view = item.dirs[direction];
      if (!view) continue;
      let asset = assets.find((candidate) => candidate.id === assetId('held-item', view.img));
      if (!asset) {
        asset = await descriptor(context, view.img, 'held-item');
        assets.push(asset);
      }
      views[direction] = { ...view, sourceDirection: direction, sourceArt: sourceArt(direction), assetId: asset.id };
    }
    output.push(await emitPack(context, 'held-item', key, assets, {
      schemaVersion: 1, sourceId: key, name: item.name, ppu: context.source.heldItems.ppu,
      views, publicViews: normalizeDirectionMap(views), viewmap: context.source.heldItems.viewmap,
      directionProtocol: { public: DIRECTIONS, appLSourceArt: 'Right', appRSourceArt: 'Left', mirrorAppR: true },
    }, [rig.ref], [], {}, 'Held'));
  }
  return output;
}

function eventData(json: string): Record<string, unknown> | undefined {
  if (!json) return undefined;
  // Frozen Unity exports encode object pointers as Python dict repr. Accept only
  // this exact two-integer shape; never eval or broadly rewrite source text.
  const unityPointer = /^\{'m_FileID': (-?\d+), 'm_PathID': (-?\d+)\}$/.exec(json);
  if (unityPointer) {
    const fileId = Number(unityPointer[1]);
    const pathId = Number(unityPointer[2]);
    if (!Number.isSafeInteger(fileId) || !Number.isSafeInteger(pathId)) throw new Error('Unity event pointer exceeds safe integer range');
    return { m_FileID: fileId, m_PathID: pathId };
  }
  const value: unknown = JSON.parse(json);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Clip event data must be an object');
  return value as Record<string, unknown>;
}

async function sharedClip(context: PackContext, ref: { name: string; phase: string; dir: SourceDirection; loop: boolean }): Promise<{ clip: ClipRef; blob: Record<string, unknown> }> {
  const name = ref.name;
  const baked = context.source.animActions.clips[name];
  const events = (context.source.animActions.events[name] ?? [])
    .filter(([, eventName]) => eventName.length > 0)
    .map(([at, eventName, parameter, json]) => ({
      at, name: eventName, parameter, data: eventData(json),
    }));
  const heldTracks = context.source.heldTracks[name];
  const bodySort = context.source.bodySorts[name];
  const blob = {
    schemaVersion: 1, name, available: Boolean(baked), sourceView: baked?.v ?? (ref.dir === 'L' || ref.dir === 'R' ? 'S' : ref.dir),
    duration: baked ? baked.d : 0, fps: context.source.animActions.fps,
    loop: ref.loop, animation: baked ?? null, events,
    ...(heldTracks && Object.keys(heldTracks).length > 0 ? { heldTracks: { [name]: heldTracks } } : {}),
    ...(bodySort && Object.keys(bodySort).length > 0 ? { bodySort: { [name]: bodySort } } : {}),
    missingReason: baked ? undefined : 'Source directory contains no baked animation; explicit unavailable placeholder.',
  };
  if (blob.missingReason === undefined) delete blob.missingReason;
  const bytes = jsonBytes(blob);
  const encoded = bytesDigest(bytes);
  const relative = blobPath('shared-clips', encoded, 'clip.json');
  if (!context.blobs.has(relative)) {
    context.blobs.set(relative, encoded);
    const destination = path.join(context.outputRoot, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }
  return { clip: { digest: encoded, name, duration: blob.duration, fps: blob.fps, loop: ref.loop }, blob };
}

async function buildActions(context: PackContext, rig: BuiltPack): Promise<BuiltPack[]> {
  const output: BuiltPack[] = [];
  for (const family of [...context.source.actions.actions].sort((a, b) => a.id.localeCompare(b.id))) {
    const entries: ClipIndexEntry[] = [];
    const externalBlobs: Record<string, string> = {};
    for (const ref of family.clips) {
      const shared = await sharedClip(context, ref);
      externalBlobs[blobPath('shared-clips', shared.clip.digest, 'clip.json')] = shared.clip.digest;
      // Unbaked directory entries remain auditable metadata but are not loadable
      // runtime clips. A selected family therefore never exposes duration 0.
      if (!shared.blob.available) continue;
      for (const direction of publicDirections(ref.dir)) {
        const entry: ClipIndexEntry = {
          familyId: assetId('family', family.id), phase: ref.phase, direction, clip: shared.clip,
          events: (shared.blob.events as Array<{ at: number; name: string; data?: Record<string, unknown> }>).map((event) => ({
            at: event.at, name: event.name, ...(event.data ? { data: event.data as never } : {}),
          })),
          held: Object.keys((shared.blob.heldTracks ?? {}) as object).length ? [{ socket: 'held' }] : [],
          bodySort: Object.keys((shared.blob.bodySort ?? {}) as object).length ? [{ layer: 'source-tracks' }] : [],
        };
        const validation = validateClipIndexEntry(entry);
        if (!validation.ok) throw new Error(`Invalid clip index: ${validation.errors.join('; ')}`);
        entries.push(entry);
      }
    }
    const built = await emitPack(context, 'action-family', family.id, [], {
      schemaVersion: 1, familyId: assetId('family', family.id), name: family.name, category: family.category,
      phases: family.phases, sourceDirections: family.dirs, clipCount: family.clipCount,
      entries, unavailableClipNames: [...new Set(family.clips.filter((ref) => !context.source.animActions.clips[ref.name]).map((ref) => ref.name))].sort(),
    }, [rig.ref]);
    await refreshPack(context, built, built.metadata, { ...built.manifest.externalBlobs, ...externalBlobs });
    output.push(built);
  }
  return output;
}

function dependencyClosure(context: PackContext, roots: readonly BuiltPack[]): PackRef[] {
  const byKey = new Map(context.packs.map((pack) => [stablePackKey(pack.ref), pack]));
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const pack = queue.shift();
    if (!pack) continue;
    const key = stablePackKey(pack.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    // Linked parts are required graph edges, not optional discovery metadata.
    const edges = [
      ...(pack.metadata.dependencyRefs as PackRef[]),
      ...(pack.metadata.linkedPartRefs as PackRef[]),
    ];
    for (const ref of edges) {
      const dependency = byKey.get(stablePackKey(ref));
      if (!dependency) throw new Error(`Dependency is absent from build context: ${ref.packageId}`);
      queue.push(dependency);
    }
  }
  return canonicalAvatarPackRefs([...seen].map((key) => byKey.get(key)!.ref));
}

/** Linked outfits are atomic: an authored default in any member selects the whole component. */
function resolveDefaultOutfits(defaults: Record<string, string>, outfits: OutfitBuilt[]): OutfitBuilt[] {
  const byPackageId = new Map(outfits.map((outfit) => [outfit.ref.packageId, outfit]));
  const authored = new Map<string, OutfitBuilt>();
  for (const [slot, style] of Object.entries(defaults)) {
    const outfit = outfits.find((candidate) => candidate.slot === slot && candidate.style === style);
    if (!outfit) throw new Error(`Default outfit is missing: ${slot}/${style}`);
    authored.set(slot, outfit);
  }

  const neighbors = new Map<string, string[]>();
  for (const outfit of outfits) {
    const id = outfit.ref.packageId;
    for (const link of outfit.manifest.links ?? []) {
      if (!byPackageId.has(link.packageId)) throw new Error(`Linked outfit is missing: ${link.packageId}`);
      const forward = neighbors.get(id) ?? [];
      forward.push(link.packageId);
      neighbors.set(id, forward);
    }
  }

  const selected = new Map<string, OutfitBuilt>();
  for (const start of authored.values()) {
    if ((start.manifest.links ?? []).length === 0) continue;
    const queue = [start];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      if (visited.has(current.ref.packageId)) continue;
      visited.add(current.ref.packageId);
      const owner = selected.get(current.slot);
      if (owner && owner !== current) throw new Error(`Default linked outfits conflict at slot ${current.slot}.`);
      selected.set(current.slot, current);
      for (const id of neighbors.get(current.ref.packageId) ?? []) {
        const linked = byPackageId.get(id);
        if (!linked) throw new Error(`Linked outfit is missing: ${id}`);
        queue.push(linked);
      }
    }
  }
  // A selected linked component wins over an incompatible standalone authored default.
  for (const [slot, outfit] of authored) if (!selected.has(slot)) selected.set(slot, outfit);
  return [...selected.values()].sort((left, right) => left.slot.localeCompare(right.slot));
}

/** Slots whose alternatives ship inside the bootstrap graph so they are immediately selectable. */
const APPEARANCE_SLOTS = new Set(['Blush', 'Expression', 'Eyes', 'FacialHair', 'Hair', 'HairBack', 'Head', 'Mouth']);

async function buildDefaultLook(context: PackContext, outfits: OutfitBuilt[], held: BuiltPack[], actions: BuiltPack[]): Promise<{ pack: BuiltPack; selection: unknown; blobPaths: string[]; graphPackages: PackRef[] }> {
  const defaults = resolveDefaultOutfits(context.source.library.defaults.sel, outfits);
  const slots: Record<string, AssetRef> = {};
  const dependencies: PackRef[] = [];
  for (const outfit of defaults) {
    const { slot, style } = outfit;
    const sourceDirection: SourceDirection = Object.hasOwn(context.source.data.catalog[slot][style], 'F') ? 'F' : 'S';
    const asset = outfit.manifest.assets.find((candidate) => candidate.assetId === outfit.assetBySourceDirection.get(sourceDirection)?.id);
    if (!asset) throw new Error(`Default outfit asset is missing: ${slot}/${style}`);
    slots[slot] = asset;
    dependencies.push(outfit.ref);
  }
  // A look graph pins the independently versioned movement families it ships.
  // Runtime sessions select one family at a time without changing the profile graph.
  // Appearance alternatives are pinned into the same graph so the editor can
  // switch face/hair/eye/mouth styles without an install round trip.
  const selectedIds = new Set(dependencies.map((ref) => stablePackKey(ref)));
  const appearanceExtras = outfits
    .filter((outfit) => APPEARANCE_SLOTS.has(outfit.slot) && !selectedIds.has(stablePackKey(outfit.ref)))
    .map((outfit) => outfit.ref)
    .sort((left, right) => stablePackKey(left).localeCompare(stablePackKey(right)));
  const packDependencies = [
    ...dependencies,
    ...appearanceExtras,
    ...held.map(item => item.ref),
    ...actions.map(action => action.ref),
  ];
  // The source defaultLook() deliberately clears primary/secondary overrides so
  // each selected style's factory ColorSet supplies its authored colors.
  const colors = {};
  const pack = await emitPack(context, 'default-look', 'default-v1', [], {
    schemaVersion: 1, slots, colors,
    heldItems: held.map((item) => item.ref), outfitRefs: dependencies,
  }, packDependencies);
  const graphPackages = dependencyClosure(context, [pack]);
  const graphRevision = avatarGraphRevision(graphPackages);
  const selection = { format: 'aa-avatar', version: 1, root: pack.ref, slots, colors, graphRevision };
  const blobPaths = [...new Set(graphPackages.flatMap((ref) => {
    const dependencyPack = context.packs.find((candidate) => stablePackKey(candidate.ref) === stablePackKey(ref));
    return dependencyPack ? Object.keys(dependencyPack.manifest.externalBlobs) : [];
  }))].sort();
  return { pack, selection, blobPaths, graphPackages };
}

export interface BuildResult {
  packs: BuiltPack[];
  images: ImageReport;
  bootstrap: { root: PackRef; packs: PackRef[]; graph: PackRef[]; blobs: string[]; selection: unknown };
  registry: { schemaVersion: 1; release: string; packs: Array<{ type: PackType; name: string; ref: PackRef; path: string; bootstrap: boolean }> };
}

export async function buildPacks(source: SourceData, images: ImageBuilder, outputRoot: string): Promise<BuildResult> {
  const context: PackContext = { source, images, outputRoot, packs: [], blobs: new Map() };
  const rig = await buildRig(context);
  const outfits = await buildOutfits(context, rig);
  await buildCatalog(context, rig, outfits);
  const held = await buildHeld(context, rig);
  const actions = await buildActions(context, rig);
  const idlePacks = actions.filter((pack) => /(?:^|\/)idle(?:-|$)/i.test(pack.ref.packageId));
  const walkPacks = actions.filter((pack) => /(?:^|\/)walk(?:-|$)/i.test(pack.ref.packageId));
  if (idlePacks.length !== 1) throw new Error('Bootstrap requires exactly one Idle action family');
  if (walkPacks.length !== 1) throw new Error('Bootstrap requires exactly one Walk action family');
  const defaultActions = [idlePacks[0]!, walkPacks[0]!];
  const look = await buildDefaultLook(context, outfits, held, defaultActions);
  // refreshPack replaces provisional metadata. Remove only pooled metadata that no
  // final manifest references; shared blobs may be reused by another family.
  const finalMetadata = new Set(context.packs.flatMap((pack) => Object.keys(pack.manifest.externalBlobs).filter((blob) => blob.startsWith('metadata/'))));
  const metadataDirectory = path.join(outputRoot, 'metadata');
  const pooledMetadata = await readdir(metadataDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const file of pooledMetadata) {
    const relative = `metadata/${file}`;
    if (!finalMetadata.has(relative)) await rm(path.join(outputRoot, relative), { force: true });
  }
  const bootstrapPacks = [rig, look.pack, ...defaultActions];
  const bootstrapDependencies = new Set(dependencyClosure(context, bootstrapPacks).map(stablePackKey));
  const bootstrapRegistryPacks = context.packs.filter((pack) => bootstrapDependencies.has(stablePackKey(pack.ref)));
  const bootstrap = {
    root: look.pack.ref,
    packs: bootstrapRegistryPacks.map((pack) => pack.ref),
    graph: look.graphPackages,
    blobs: [...new Set(bootstrapRegistryPacks.flatMap((pack) => Object.keys(pack.manifest.externalBlobs)))].sort(),
    selection: look.selection,
  };
  const registry = {
    schemaVersion: 1 as const, release: digest(context.packs.map((pack) => pack.ref).sort((a, b) => stablePackKey(a).localeCompare(stablePackKey(b)))),
    packs: context.packs.map((pack) => ({ type: pack.type, name: pack.name, ref: pack.ref, path: `packs/${pack.type}/${packDirectory(pack.type, pack.name)}/manifest.json`, bootstrap: bootstrapDependencies.has(stablePackKey(pack.ref)) }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
  for (const [relative, value] of Object.entries({ 'registry.json': registry, 'bootstrap.json': bootstrap, 'selection.json': look.selection })) {
    safeMetadata(value);
    const destination = path.join(outputRoot, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, jsonBytes(value));
  }
  // Validate every emitted asset reference and pack identity after final revision assignment.
  for (const pack of context.packs) {
    assertPackManifest(pack.manifest);
    assertPackRef(pack.ref);
    for (const asset of pack.manifest.assets) assertAssetRef(asset);
    if (pack.ref.revision !== revisionDigest(pack.manifest)) {
      throw new Error(`Revision mismatch: ${pack.ref.packageId}`);
    }
  }
  return { packs: context.packs, images: images.report(), bootstrap, registry };
}

export function assetKey(ref: AssetRef): string {
  return stableAssetKey(ref);
}

export function sourceFileDigest(value: string): string {
  return `sha256:${sha256Hex(value)}`;
}

export function assertOutputRelative(value: string): void {
  safeRelativePath(value);
}
