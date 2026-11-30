// AI 发型批量生成器：按 style-catalog.json 逐款生成四向灰度发型层。
// 生成阶段不用 mask；先出 F，再用 F 作参考链生成 B/L；对称发型 R 直接复用 L。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'module';

const require = createRequire('c:/work/ai00-x-dev/client/packages/aa-avatar-packs/package.json');
const sharp = require('sharp');

const ROOT = 'C:/work/ai00-x-dev';
const PIPELINE = path.join(ROOT, 'pet-pipeline');
const SD_CLI = path.join(PIPELINE, 'sdcpp-src/build/bin/Release/sd-cli.exe');
const MODELS = {
  qwen: {
    diffusion: path.join(PIPELINE, 'models/diffusion_models/qwen_image_2.1_int8_convrot.safetensors'),
    vae: path.join(PIPELINE, 'models/vae/qwen_image_2.1_vae_bf16.safetensors'),
    llm: path.join(PIPELINE, 'models/text_encoders/Qwen3VL-8B-Instruct-Q4_K_M.gguf'),
    vision: path.join(PIPELINE, 'models/text_encoders/mmproj-Qwen3VL-8B-Instruct-F16.gguf'),
    cfg: '6.0',
  },
  flux3: {
    diffusion: 'E:/models/flux3-klein/diffusion_models/flux3-image-klein-Q6_K.gguf',
    vae: 'E:/models/flux3-klein/comfy/split_files/vae/flux2-vae.safetensors',
    llm: 'E:/models/flux3-klein/text_encoders/Qwen3VL-4B-Instruct-Q4_K_M.gguf',
    vision: 'E:/models/flux3-klein/text_encoders/mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf',
    cfg: '1.0',
    steps: '16',
  },
};
const CUDA_BIN = 'C:/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v12.8/bin';
const CATALOG = path.join(ROOT, '参考/调研素材/aa-avatar-AI发型-2026-11-30/batch/style-catalog.json');
const OUT_ROOT = path.join(ROOT, '参考/调研素材/aa-avatar-AI发型-2026-11-30/batch/output');
const TEMP_ROOT = path.join(ROOT, '.ai-hair-batch');
const REF_ROOT = path.join(ROOT, '.ai-hair-refs');
const SPRITES = 'C:/baidunetdiskdownload/XD10425/Little Sim World/paper-doll/assets/sprites/Hair';
const REF_SETS = {
  short: {
    B: 'C:/work/ai00-x-dev/参考/调研素材/aa-avatar-AI发型-2026-11-30/prompt-research/v29-back-colorcast-hl.png',
    L: 'C:/work/ai00-x-dev/参考/调研素材/aa-avatar-AI发型-2026-11-30/prompt-research/v28-left-colorcast-hl.png',
  },
  long: { B: 'Albedo_Hair_Long_Straight_SidePart_B__9917.png', L: 'Albedo_Hair_Long_Straight_SidePart_L__19422.png' },
  bun: { B: 'Albedo_Hair_Low_Bun_B__21673.png', L: 'Albedo_Hair_Low_Bun_L__7841.png' },
};
const LOG = path.join(ROOT, '参考/调研素材/aa-avatar-AI发型-2026-11-30/batch/generate-log.jsonl');
const SIDE_NEGATIVE = 'head, face, skin, neck, nape, shoulders, torso, body, ear, ears, ear hole, closed oval, rounded bottom, solid blob';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback;
};
const GENDER = option('gender', 'all');
const LIMIT = Number(option('limit', '0'));
const IDS = option('ids', '').split(',').map((value) => value.trim()).filter(Boolean);
const DIRECTION_ARG = option('directions', 'F,B,L');
const DIRECTIONS = DIRECTION_ARG.split(',').map((value) => value.trim().toUpperCase()).filter(Boolean);
const MODEL = option('model', 'qwen');
const PROFILE = MODELS[MODEL];
if (!PROFILE) throw new Error(`Unknown model profile: ${MODEL}`);
const SIDE_MODEL = option('side-model', MODEL);
const SIDE_PROFILE = MODELS[SIDE_MODEL];
if (!SIDE_PROFILE) throw new Error(`Unknown side model profile: ${SIDE_MODEL}`);
const NO_REFS = args.includes('--no-refs');
const REF_BACK = args.includes('--ref-back');
const FORCE = args.includes('--force');
const SEED_OFFSET = Number(option('seed-offset', '0'));

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
let entries = [
  ...(GENDER === 'female' ? [] : catalog.male.map((entry) => ({ ...entry, gender: 'male' }))),
  ...(GENDER === 'male' ? [] : catalog.female.map((entry) => ({ ...entry, gender: 'female' }))),
];
if (IDS.length) entries = entries.filter((entry) => IDS.includes(entry.id) || IDS.includes(entry.code));
if (LIMIT > 0) entries = entries.slice(0, LIMIT);

function frontPrompt(entry) {
  return [
    'Front hair overlay for a 2D chibi paper-doll character.',
    'Only short bangs above the eyebrows and side strands beside the cheeks, like a transparent hair PNG layer.',
    'No head, no face, no skin, no neck, no body. No ears, no ear holes, no ear outlines.',
    'The central face area (eyes, nose, mouth, cheeks) must stay completely empty white; no strand crosses the face.',
    'The middle is completely empty and shows the white background; the bottom edge is open,',
    'with separate hair strand tips, not a closed oval, no chin line,',
    'no dark interior, no shadow inside.',
    entry.front,
    'Soft cel shading: a light grey highlight along the top curve of the hair,',
    'a darker grey shadow at the bottom of the side strands,',
    'and a few soft strand shadows on the bangs and sides.',
    'Rounded volume, not a flat silhouette.',
    'Light grey main hair, neutral monochrome greyscale.',
    'Flat 2D sprite, thick black outline, flat cel shading.',
    'Plain pure white background.',
  ].join(' ');
}

function backPrompt(entry, dual) {
  const intro = NO_REFS ? []
    : dual ? (MODEL === 'flux3' ? [
      'Match the light grey cel shading and thick black hair strand lines of the reference hairstyle.',
      'Match the exact back silhouette, length and outline of the second reference.',
    ] : [
      'Use <image1> only for the hairstyle, light grey cel shading and thick black hair strand lines.',
      'Use <image2> only for the exact back silhouette, length and outline.',
    ])
      : [MODEL === 'flux3' ? 'Keep the same hairstyle, light grey cel shading and thick black hair strand lines as the reference image.' : 'Same hairstyle as image1.'];
  return [
    ...intro,
    'Back hair overlay for a 2D chibi paper-doll character.',
    'Only the back hair mass, like a transparent hair PNG layer.',
    'No head, no face, no skin, no neck, no body. No ears, no ear holes, no ear outlines.',
    entry.back,
    'The back layer is solid, with no opening, no chin line, no dark interior, no shadow inside, no 3D wig volume.',
    'Soft cel shading with soft strand shadows; a light grey highlight across the top curve.',
    'Rounded volume, not a flat silhouette.',
    'Light grey main hair, neutral monochrome greyscale.',
    'Flat 2D sprite, thick black outline, flat cel shading.',
    'Plain pure white background.',
  ].join(' ');
}

function sidePrompt(entry, side) {
  const core = side === 'R' && entry.sideRight ? entry.sideRight : entry.side;
  const intro = NO_REFS ? [] : (SIDE_MODEL === 'flux3' ? [
    'Keep the exact side-view composition, C-shaped back mass, deep face notch and strand tips of the first reference.',
    'Match the light grey cel shading and thick black hair strand lines of the second reference.',
  ] : [
    'Edit <image1>: keep its exact side-view composition, the C-shaped back mass, the deep empty face notch and the pointed strand tips.',
    'Use <image2> only for the hairstyle, bangs shape, light grey cel shading and thick black hair strand lines.',
  ]);
  return [
    ...intro,
    `${side === 'R' ? 'Right' : 'Left'} side hair overlay for a 2D chibi paper-doll character.`,
    'This is a pure side view: only one side of the head is visible, never symmetric, never a front view.',
    'Only the hair shell, like a transparent hair PNG layer.',
    'No head, no face, no skin, no neck, no nape, no shoulders, no body.',
    'No nose, no eye, no mouth, no chin, no cheek, no jaw, no profile line.',
    'No ear, no ear hole, no ear outline, no ear-shaped loop.',
    core,
    'The hair wraps the back of the head as a C-shaped mass; below the bangs the front is a deep empty white notch where the face would be.',
    'Every bottom contour is made of separate pointed hair strand tips and stays open, exactly like <image1>; never close the bottom with a smooth rounded outline.',
    'No neck-shaped stem, no nape, no shoulder mass; the lowest shape reads as hair tips, not skin or body.',
    'Soft cel shading: a light grey highlight along the top curve, darker grey shadow at the back and bottom, soft strand shadows.',
    'Rounded volume, not a flat silhouette.',
    'Light grey main hair, neutral monochrome greyscale.',
    'Flat 2D sprite, thick black outline, flat cel shading.',
    'Plain pure white background.',
  ].join(' ');
}

function seedFor(entry, index) {
  return 42 + index * 97;
}

function runSdCli({ prompt, negative, seed, output, references = [], profile, model }) {
  const cli = [
    '--diffusion-model', profile.diffusion,
    '--vae', profile.vae,
    '--llm', profile.llm,
    ...(references.length ? [
      ...(model === 'flux3' ? [] : ['--llm_vision', profile.vision]),
      ...references.flatMap((file) => ['-r', file]),
    ] : []),
    '-p', prompt,
    ...(negative ? ['-n', negative] : []),
    '--cfg-scale', profile.cfg,
    ...(profile.steps ? ['--steps', profile.steps] : []),
    '--sampling-method', 'euler',
    '--offload-to-cpu', '--diffusion-fa', '--vae-tiling',
    '-W', '1024', '-H', '1024', '--seed', String(seed),
    '-o', output,
  ];
  const result = spawnSync(SD_CLI, cli, {
    cwd: PIPELINE,
    env: { ...process.env, PATH: `${CUDA_BIN};${process.env.PATH ?? ''}` },
    encoding: 'utf8',
    timeout: 15 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`sd-cli exited ${result.status}: ${(result.stderr || result.stdout || '').slice(-400)}`);
  if (!existsSync(output)) throw new Error(`sd-cli produced no file: ${output}`);
}

async function validate(file) {
  const meta = await sharp(file).metadata();
  if (meta.width !== 1024 || meta.height !== 1024) throw new Error(`Unexpected image size ${meta.width}x${meta.height}`);
  const stats = await sharp(file).stats();
  const spread = Math.max(...stats.channels.map((channel) => channel.stdev));
  if (!(spread > 4)) throw new Error('Generated image looks blank');
}

function refClass(entry) {
  if (/Bun|Updo|Chignon|Twist|Claw|Space_Buns|Half_Up/.test(entry.id)) return 'bun';
  return entry.length === 'short' ? 'short' : 'long';
}

async function prepareReferences() {
  mkdirSync(REF_ROOT, { recursive: true });
  for (const [group, files] of Object.entries(REF_SETS)) {
    for (const [direction, file] of Object.entries(files)) {
      const target = path.join(REF_ROOT, `${group}-${direction}.png`);
      if (existsSync(target)) continue;
      const source = path.isAbsolute(file) ? file : path.join(SPRITES, file);
      // White hair on a white background is nearly invisible to the edit model, so
      // the side view silently falls back to a front composition. Tint the hair to
      // mid grey (keep outline) for the white sprite references.
      const tint = group === 'short' ? 1 : 0.72;
      const { data, info } = await sharp(source).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const scale = Math.min(900 / info.width, 900 / info.height);
      const width = Math.round(info.width * scale);
      const height = Math.round(info.height * scale);
      const resized = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
        .resize(width, height, { fit: 'fill' })
        .raw().toBuffer({ resolveWithObject: true });
      const canvas = Buffer.alloc(1024 * 1024 * 3, 255);
      const offsetX = Math.round((1024 - width) / 2);
      const offsetY = Math.round((1024 - height) / 2);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const sourceIndex = (y * width + x) * 4;
          if (resized.data[sourceIndex + 3] < 128) continue;
          const grey = Math.round(((resized.data[sourceIndex] + resized.data[sourceIndex + 1] + resized.data[sourceIndex + 2]) / 3) * tint);
          const targetIndex = ((y + offsetY) * 1024 + (x + offsetX)) * 3;
          canvas[targetIndex] = grey;
          canvas[targetIndex + 1] = grey;
          canvas[targetIndex + 2] = grey;
        }
      }
      await sharp(canvas, { raw: { width: 1024, height: 1024, channels: 3 } }).png().toFile(target);
    }
    const mirrored = path.join(REF_ROOT, `${group}-R.png`);
    if (!existsSync(mirrored)) {
      await sharp(path.join(REF_ROOT, `${group}-L.png`)).flop().png().toFile(mirrored);
    }
  }
}

function log(record) {
  writeFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, { flag: 'a' });
}

mkdirSync(OUT_ROOT, { recursive: true });
mkdirSync(TEMP_ROOT, { recursive: true });
await prepareReferences();

console.log(`hair-forge: ${entries.length} styles, directions ${DIRECTIONS.join('/')}`);
const started = Date.now();
let done = 0;
for (let index = 0; index < entries.length; index++) {
  const entry = entries[index];
  const styleDir = path.join(OUT_ROOT, entry.id);
  mkdirSync(styleDir, { recursive: true });
  const seed = seedFor(entry, index) + SEED_OFFSET;
  const tempDir = path.join(TEMP_ROOT, entry.id);
  mkdirSync(tempDir, { recursive: true });
  console.log(`[${index + 1}/${entries.length}] ${entry.code} ${entry.id} (${entry.gender}, ${entry.length}) seed=${seed}`);
  for (const direction of DIRECTIONS) {
    const target = path.join(styleDir, `${direction}.png`);
    if (existsSync(target) && !FORCE) {
      console.log(`  ${direction}: skip (exists)`);
      continue;
    }
    if (direction === 'R' && !entry.asymmetric) {
      const left = path.join(styleDir, 'L.png');
      if (!existsSync(left)) {
        console.log('  R: skip (symmetric, L missing)');
        continue;
      }
      copyFileSync(left, target);
      console.log('  R: mirrored from L');
      continue;
    }
    const before = Date.now();
    try {
      const front = path.join(styleDir, 'F.png');
      const frontRef = path.join(tempDir, 'F-ref.png');
      if (direction === 'F') {
        const prompt = frontPrompt(entry);
        writeFileSync(path.join(styleDir, 'prompt-F.txt'), `${prompt}\n`);
        const temp = path.join(tempDir, 'F.png');
        runSdCli({ prompt, seed, output: temp, profile: PROFILE, model: MODEL });
        await validate(temp);
        renameSync(temp, target);
        copyFileSync(target, frontRef);
      } else {
        if (!existsSync(front)) throw new Error('F reference is missing; generate F first');
        if (!existsSync(frontRef)) copyFileSync(front, frontRef);
        const group = refClass(entry);
        const dualBack = direction === 'B' && REF_BACK && group !== 'short';
        const prompt = direction === 'B' ? backPrompt(entry, dualBack) : sidePrompt(entry, direction);
        writeFileSync(path.join(styleDir, `prompt-${direction}.txt`), `${prompt}\n`);
        const temp = path.join(tempDir, `${direction}.png`);
        const references = NO_REFS || (direction === 'B' && !REF_BACK) ? []
          : direction === 'B'
            ? (dualBack ? [frontRef, path.join(REF_ROOT, `${group}-B.png`)] : [frontRef])
            : [path.join(REF_ROOT, `${group}-${direction}.png`), frontRef];
        const profile = direction === 'B' ? PROFILE : SIDE_PROFILE;
        const model = direction === 'B' ? MODEL : SIDE_MODEL;
        const negative = direction !== 'B' && model === 'qwen' ? SIDE_NEGATIVE : undefined;
        runSdCli({ prompt, negative, seed, output: temp, references, profile, model });
        await validate(temp);
        renameSync(temp, target);
      }
      const seconds = Math.round((Date.now() - before) / 1000);
      console.log(`  ${direction}: ok ${seconds}s`);
      log({ style: entry.id, gender: entry.gender, direction, ok: true, seconds, seed, refClass: direction === 'F' ? null : refClass(entry) });
    } catch (error) {
      console.error(`  ${direction}: FAILED ${error instanceof Error ? error.message : error}`);
      log({ style: entry.id, gender: entry.gender, direction, ok: false, error: String(error), seed });
    }
  }
  done++;
  const elapsed = Math.round((Date.now() - started) / 1000);
  const eta = done ? Math.round((elapsed / done) * (entries.length - done)) : 0;
  console.log(`  progress ${done}/${entries.length}, elapsed ${elapsed}s, eta ${eta}s`);
}
console.log('hair-forge done');
