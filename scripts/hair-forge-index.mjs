// 生成批量发型总览：每款取 dye-white-F，排成带编号/名称的网格，便于快速验收。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';

const require = createRequire('c:/work/ai00-x-dev/client/packages/aa-avatar-packs/package.json');
const sharp = require('sharp');

const ROOT = 'C:/work/ai00-x-dev';
const BATCH = path.join(ROOT, '参考/调研素材/aa-avatar-AI发型-2026-11-30/batch');
const OUT = path.join(BATCH, 'output');
const catalog = JSON.parse(readFileSync(path.join(BATCH, 'style-catalog.json'), 'utf8'));
const entries = [...catalog.male, ...catalog.female];

const cell = 150;
const label = 30;
const columns = 10;
const rows = Math.ceil(entries.length / columns);
const cells = [];
const texts = [];
for (let index = 0; index < entries.length; index++) {
  const entry = entries[index];
  const styleDir = path.join(OUT, entry.id);
  const file = ['dye-white-F.png', 'albedo-F.png', 'F.png'].map((name) => path.join(styleDir, name)).find((candidate) => existsSync(candidate));
  const fitFile = path.join(styleDir, 'fit.json');
  let verdict = null;
  if (existsSync(fitFile)) {
    try { verdict = JSON.parse(readFileSync(fitFile, 'utf8')).pass; } catch { verdict = null; }
  }
  const labelColor = !file || verdict === false ? '#b91c1c' : '#111';
  const prefix = verdict === false ? '! ' : '';
  const column = index % columns;
  const row = Math.floor(index / columns);
  if (file) {
    const image = await sharp(file)
      .resize(cell - 14, cell - label - 8, { fit: 'contain', background: { r: 245, g: 245, b: 245, alpha: 1 } })
      .flatten({ background: { r: 245, g: 245, b: 245 } })
      .png().toBuffer();
    cells.push({ input: image, left: column * cell + 7, top: row * cell + label + 4 });
  }
  texts.push(`<text x="${column * cell + 7}" y="${row * cell + 18}" font-family="sans-serif" font-size="13" fill="${labelColor}">${prefix}${entry.code} ${entry.name}</text>`);
}
const width = columns * cell;
const height = rows * cell;
const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#f5f5f5"/>${texts.join('')}</svg>`);
await sharp(svg).composite(cells).png().toFile(path.join(BATCH, 'index.png'));
console.log(`index: ${path.join(BATCH, 'index.png')} (${entries.length} styles)`);
