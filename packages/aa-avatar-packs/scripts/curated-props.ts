/**
 * Builds project-owned held-item props (art + events) into an avatar bootstrap.
 *
 * The frozen game export has no art for the Cardboard / BlowPartyHorn props, so
 * the props are authored in `curated-props/` and emitted here with the same pack
 * layout as generated held items. Both `apply:actions` (pet bootstrap) and
 * `build:preview` (action studio) call this so the props stay identical in the
 * two bundles.
 *
 * Held-item metadata owns the per-clip attach state (`seed`/`events`), which the
 * runtime merges with the rig held events. Ids are deliberately outside the
 * game's source range to avoid colliding with exported items.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  assertPackManifest,
  manifestRevision,
  type PackManifest,
  type PackRef,
} from 'aa-avatar-contracts';
import { ImageBuilder, type TextureRecord } from '../src/images';
import { assetId, blobPath, bytesDigest, jsonBytes, packageRef, packDirectory, PUBLISHER_ID } from '../src/identity';
import { DIRECTIONS, normalizeDirectionMap, sourceArt, type Direction } from '../src/source';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const propsRoot = path.join(packageRoot, 'curated-props');
const SIGNATURE = { algorithm: 'ed25519' as const, keyId: 'local-unsigned', value: Buffer.alloc(64).toString('base64') };
const HELD_PPU = 512;

interface PropViewConfig {
  /** Optional override; defaults to `<view>.svg` inside the prop art directory. */
  file?: string;
  w?: number;
  h?: number;
  ox?: number;
  oy?: number;
  px?: number;
  py?: number;
  flipX?: number;
  flipY?: number;
}

interface PropConfig {
  sourceId: string;
  name: string;
  art: string;
  /** Show the prop even when the frozen clip gates the holding hand to 0. */
  forceVisible?: boolean;
  /** Layer override; frozen clips have no socket sort for these props. */
  sort?: number;
  views: Partial<Record<Direction, PropViewConfig>>;
  seed?: Record<string, Array<['L' | 'R', number]> | Partial<Record<'F' | 'B' | 'S', Array<['L' | 'R', number]>>>>;
  events?: Record<string, Array<[number, 'L' | 'R', number]>>;
}

export interface CuratedPropsInput {
  outputDir: string;
  bootstrap: { packs: PackRef[]; graph: PackRef[]; blobs: string[] };
  registry: { packs: Array<{ path: string; ref: PackRef; bootstrap: boolean; name?: string; type?: string }> };
}

function readConfigs(): PropConfig[] {
  const value = JSON.parse(readFileSync(path.join(propsRoot, 'props.json'), 'utf8')) as { props?: PropConfig[] };
  return value.props ?? [];
}

function hasRef(list: PackRef[], ref: PackRef): boolean {
  return list.some((item) => item.packageId === ref.packageId);
}

/** Emits curated held-item packs into an already-copied bootstrap directory. */
export async function addCuratedProps(input: CuratedPropsInput): Promise<PackRef[]> {
  const props = readConfigs();
  if (props.length === 0) return [];
  const rigEntry = input.registry.packs.find((entry) => /\/core-rig\//.test(entry.ref.packageId));
  if (!rigEntry) throw new Error('Bootstrap registry is missing the core rig');
  const rig = rigEntry.ref;
  const images = new ImageBuilder('', {} as never, input.outputDir);
  const refs: PackRef[] = [];

  for (const config of props) {
    const textures = new Map<string, TextureRecord>();
    const assets: Array<{ id: string; texture: TextureRecord }> = [];
    const views: Record<string, Record<string, unknown>> = {};

    for (const direction of DIRECTIONS) {
      const view = config.views[direction];
      if (!view) continue;
      const relative = `curated-props/${config.art}/${view.file ?? `${direction}.svg`}`;
      const source = readFileSync(path.join(propsRoot, view.file ?? `${config.art}/${direction}.svg`));
      const png = await sharp(source).png().toBuffer();
      const image = await sharp(png).metadata();
      let texture = textures.get(relative);
      if (!texture) {
        texture = await images.textureBytes(relative, png);
        textures.set(relative, texture);
      }
      const width = view.w ?? image.width;
      const height = view.h ?? image.height;
      if (!width || !height) throw new Error(`Curated prop ${config.name} ${direction} has no pixel size`);
      const id = assetId('held-item', relative);
      if (!assets.some((asset) => asset.id === id)) assets.push({ id, texture });
      views[direction] = {
        img: relative, assetId: id, offset: [0, 0],
        w: width, h: height, rw: width, rh: height,
        ox: view.ox ?? 0, oy: view.oy ?? 0, px: view.px ?? 0.5, py: view.py ?? 0.5,
        flipX: view.flipX ?? 0, flipY: view.flipY ?? 0,
        sourceArt: sourceArt(direction), sourceDirection: direction,
      };
    }
    if (Object.keys(views).length === 0) throw new Error(`Curated prop ${config.name} has no views`);

    const zero = packageRef('held-item', config.sourceId, `sha256:${'0'.repeat(64)}`);
    const provisionalAssets = assets.map(({ id, texture }) => ({
      ...zero,
      assetId: id,
      pixelDigest: texture.pixelDigest,
      variants: [
        ...(texture.webp ? [{ mediaType: 'image/webp' as const, digest: texture.webp.digest, bytes: texture.webp.bytes }] : []),
        { mediaType: 'image/png' as const, digest: texture.png.digest, bytes: texture.png.bytes },
      ],
    }));
    const metadata = {
      schemaVersion: 1,
      sourceId: config.sourceId,
      name: config.name,
      ppu: HELD_PPU,
      views,
      publicViews: normalizeDirectionMap(views),
      viewmap: { F: 'F', B: 'B', S: 'R' },
      directionProtocol: { public: DIRECTIONS, appLSourceArt: 'Right', appRSourceArt: 'Left', mirrorAppR: true },
      ...(config.forceVisible ? { forceVisible: true } : {}),
      ...(config.sort === undefined ? {} : { sort: config.sort }),
      ...(config.seed ? { seed: config.seed } : {}),
      ...(config.events ? { events: config.events } : {}),
      dependencyRefs: [rig],
      linkedPartRefs: [],
    };
    const metadataBytes = jsonBytes(metadata);
    const metadataDigest = bytesDigest(metadataBytes);
    const metadataPath = blobPath('metadata', metadataDigest, 'json');
    const externalBlobs: Record<string, string> = { [metadataPath]: metadataDigest };
    for (const asset of provisionalAssets) {
      for (const variant of asset.variants) {
        externalBlobs[blobPath('textures', variant.digest, variant.mediaType === 'image/webp' ? 'webp' : 'png')] = variant.digest;
      }
    }
    const unsigned = {
      schemaVersion: 1 as const,
      package: zero,
      type: 'held-item' as const,
      publisher: { id: PUBLISHER_ID, name: 'Little Sim World Team' },
      compatibility: { rig: 'paper-doll-v1', socket: 'Held' },
      dependencies: [{ packageId: rig.packageId, range: rig.version }],
      assets: provisionalAssets,
      externalBlobs,
      links: [],
    };
    const provisional: PackManifest = { ...unsigned, signature: SIGNATURE };
    const revision = manifestRevision(provisional);
    const ref = { ...zero, revision };
    const manifest: PackManifest = {
      ...unsigned,
      package: ref,
      assets: provisionalAssets.map((asset) => ({ ...asset, ...ref })),
      signature: SIGNATURE,
    };
    assertPackManifest(manifest);

    const directory = `packs/held-item/${packDirectory('held-item', config.sourceId)}`;
    mkdirSync(path.join(input.outputDir, directory), { recursive: true });
    writeFileSync(path.join(input.outputDir, directory, 'manifest.json'), jsonBytes(manifest));
    // The archive allowlist accepts only manifest.json inside pack directories;
    // metadata ships once via the digest-addressed metadata/ blob.
    mkdirSync(path.dirname(path.join(input.outputDir, metadataPath)), { recursive: true });
    writeFileSync(path.join(input.outputDir, metadataPath), metadataBytes);

    if (!input.registry.packs.some((entry) => entry.ref.packageId === ref.packageId)) {
      input.registry.packs.push({ bootstrap: true, name: config.sourceId, path: `${directory}/manifest.json`, ref, type: 'held-item' });
    }
    if (!hasRef(input.bootstrap.packs, ref)) input.bootstrap.packs.push(ref);
    if (!hasRef(input.bootstrap.graph, ref)) input.bootstrap.graph.push(ref);
    for (const blob of Object.keys(externalBlobs)) {
      if (!input.bootstrap.blobs.includes(blob)) input.bootstrap.blobs.push(blob);
    }
    refs.push(ref);
  }
  return refs;
}
