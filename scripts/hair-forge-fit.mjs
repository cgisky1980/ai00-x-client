// 脸型叠加验收：把每款发型按 Short_Bob 基准对齐后叠到头部参考上，
// 输出三向 fit 图 + 头部覆盖率，用于判断刘海位置、后脑覆盖和“是否合格”。
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';

const require = createRequire('c:/work/ai00-x-dev/client/packages/aa-avatar-packs/package.json');
const sharp = require('sharp');

const ROOT = 'C:/work/ai00-x-dev';
const BATCH = path.join(ROOT, '参考/调研素材/aa-avatar-AI发型-2026-11-30/batch');
const OUT = path.join(BATCH, 'output');
const MESH = path.join(ROOT, '参考/调研素材/aa-avatar-AI发型-2026-11-30/aa-preview/mesh');
const SPRITES = 'C:/baidunetdiskdownload/XD10425/Little Sim World/paper-doll/assets/sprites/Hair';
const REFS = {
  F: { file: 'Albedo_Hair_Short_Bob_F__20502.png' },
  B: { file: 'Albedo_Hair_Short_Bob_B__21868.png' },
  L: { file: 'Albedo_Hair_Short_Bob_L__21943.png' },
};
const GAIN = 4;

async function alphaBbox(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let minX = info.width, minY = info.height, maxX = -1, maxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (data[(y * info.width + x) * 4 + 3] > 8) {
        minX = Math.min(minX, x); minY = Math.min(minY, y);
        maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      }
    }
  }
  return { left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1, canvasWidth: info.width, canvasHeight: info.height };
}

async function renderFit(style, direction) {
  const hairFile = path.join(OUT, style, `dye-white-${direction}.png`);
  const headFile = path.join(MESH, `head-in-hair-${direction}.png`);
  const refFile = path.join(SPRITES, REFS[direction].file);
  if (!existsSync(hairFile) || !existsSync(headFile)) return null;
  const hair = await alphaBbox(hairFile);
  const ref = await alphaBbox(refFile);
  // Match the head width, not the bbox height: long hair must extend below the
  // Short_Bob frame instead of being shrunk to fit it (which exposed the scalp
  // on the sides and made fit QA report false B failures).
  const scale = ref.width / hair.width;
  const width = Math.max(1, Math.round(hair.width * scale));
  const height = Math.max(1, Math.round(hair.height * scale));
  const left = Math.round(ref.left + ref.width / 2 - width / 2);
  const top = ref.top;
  const canvasWidth = Math.max(ref.canvasWidth * GAIN, (left + width) * GAIN);
  const canvasHeight = Math.max(ref.canvasHeight * GAIN, (top + height) * GAIN);
  const hairImage = await sharp(hairFile).ensureAlpha()
    .extract({ left: hair.left, top: hair.top, width: hair.width, height: hair.height })
    .resize(width * GAIN, height * GAIN, { fit: 'fill' })
    .png().toBuffer();
  // Tint the head so coverage is easy to judge.
  const headRaw = await sharp(headFile).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < headRaw.data.length; i += 4) {
    if (headRaw.data[i + 3] > 8) {
      headRaw.data[i] = 255;
      headRaw.data[i + 1] = 190;
      headRaw.data[i + 2] = 175;
    }
  }
  const headImage = await sharp(headRaw.data, { raw: { width: headRaw.info.width, height: headRaw.info.height, channels: 4 } }).png().toBuffer();
  const composed = await sharp({ create: { width: canvasWidth, height: canvasHeight, channels: 4, background: { r: 250, g: 250, b: 250, alpha: 1 } } })
    .composite([{ input: headImage, left: 0, top: 0 }, { input: hairImage, left: left * GAIN, top: top * GAIN }])
    .flatten({ background: { r: 250, g: 250, b: 250 } })
    .png().toBuffer();
  // Coverage: head pixels covered by aligned hair alpha.
  const composedRaw = await sharp(composed).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const hairRaw = await sharp(hairImage).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const hairMask = new Uint8Array(width * GAIN * height * GAIN);
  for (let i = 0; i < hairRaw.data.length; i += 4) {
    if (hairRaw.data[i + 3] > 128) hairMask[i / 4] = 1;
  }
  let headPixels = 0;
  let covered = 0;
  const offsetX = left * GAIN;
  const offsetY = top * GAIN;
  let headMinX = headRaw.info.width;
  let headMinY = headRaw.info.height;
  let headMaxX = -1;
  let headMaxY = -1;
  for (let y = 0; y < headRaw.info.height; y++) {
    for (let x = 0; x < headRaw.info.width; x++) {
      const index = y * headRaw.info.width + x;
      if (headRaw.data[index * 4 + 3] <= 8) continue;
      headPixels++;
      if (x < headMinX) headMinX = x;
      if (x > headMaxX) headMaxX = x;
      if (y < headMinY) headMinY = y;
      if (y > headMaxY) headMaxY = y;
      const hx = x - offsetX;
      const hy = y - offsetY;
      if (hx < 0 || hy < 0 || hx >= width * GAIN || hy >= height * GAIN) continue;
      if (hairMask[hy * width * GAIN + hx]) covered++;
    }
  }
  // Central face window (below the bangs): hair here reads as covering the face.
  let facePixels = 0;
  let faceCovered = 0;
  if (headMaxX > headMinX) {
    const boxLeft = Math.round(headMinX + (headMaxX - headMinX) * 0.3);
    const boxRight = Math.round(headMinX + (headMaxX - headMinX) * 0.7);
    const boxTop = Math.round(headMinY + (headMaxY - headMinY) * 0.5);
    const boxBottom = Math.round(headMinY + (headMaxY - headMinY) * 0.88);
    for (let y = boxTop; y <= boxBottom; y++) {
      for (let x = boxLeft; x <= boxRight; x++) {
        const index = y * headRaw.info.width + x;
        if (headRaw.data[index * 4 + 3] <= 8) continue;
        facePixels++;
        const hx = x - offsetX;
        const hy = y - offsetY;
        if (hx < 0 || hy < 0 || hx >= width * GAIN || hy >= height * GAIN) continue;
        if (hairMask[hy * width * GAIN + hx]) faceCovered++;
      }
    }
  }
  void composedRaw;
  return {
    image: composed,
    coverage: headPixels ? covered / headPixels : 0,
    faceCoverage: facePixels ? faceCovered / facePixels : 0,
  };
}

const styles = readdirSync(OUT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(path.join(OUT, entry.name, 'dye-white-F.png')))
  .map((entry) => entry.name);
console.log('fit check', styles.length, 'styles');
for (const style of styles) {
  const results = {};
  for (const direction of ['F', 'B', 'L']) {
    results[direction] = await renderFit(style, direction);
  }
  if (!results.F) continue;
  const cell = 420;
  const label = 30;
  const cells = [];
  const texts = [];
  let column = 0;
  const qa = { style, coverage: {} };
  for (const [direction, result] of Object.entries(results)) {
    if (!result) continue;
    const fitted = await sharp(result.image).resize(cell - 16, cell - label - 8, { fit: 'contain', background: { r: 250, g: 250, b: 250, alpha: 1 } }).png().toBuffer();
    cells.push({ input: fitted, left: column * cell + 8, top: label + 4 });
    texts.push(`<text x="${column * cell + 8}" y="22" font-family="sans-serif" font-size="18" fill="#111">${direction} ${Math.round(result.coverage * 100)}%</text>`);
    qa.coverage[direction] = Math.round(result.coverage * 1000) / 1000;
    if (direction === 'F') qa.face = Math.round(result.faceCoverage * 1000) / 1000;
    column++;
  }
  const limits = { F: [0.4, 0.88], B: [0.95, 1.01], L: [0.45, 0.95] };
  const failures = [];
  for (const [direction, [min, max]] of Object.entries(limits)) {
    const value = qa.coverage[direction];
    if (value === undefined) failures.push(`${direction}:missing`);
    else if (value < min) failures.push(`${direction}:low`);
    else if (value > max) failures.push(`${direction}:high`);
  }
  if (qa.face !== undefined && qa.face > 0.7) failures.push('face:high');
  qa.pass = failures.length === 0;
  qa.failures = failures;
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${cell * column}" height="${cell}" ><rect width="100%" height="100%" fill="#fafafa"/>${texts.join('')}</svg>`);
  await sharp(svg).composite(cells).png().toFile(path.join(OUT, style, 'fit-sheet.png'));
  writeFileSync(path.join(OUT, style, 'fit.json'), `${JSON.stringify(qa, null, 1)}\n`);
  console.log(style, qa.pass ? 'PASS' : `FAIL ${failures.join(',')}`, JSON.stringify(qa.coverage), 'face', qa.face);
}
console.log('fit check done');
