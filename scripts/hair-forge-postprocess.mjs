// AI 发型批处理：去背景 → 接缝修复 → 四向颜色锁定 → 三色 mask → 染色 → 质检接触表。
// 输入：batch/output/<Style>/F.png|B.png|L.png（1024² 白底灰度图）
// 输出：同目录 albedo-*.png / mask-*.png / dye-*-*.png / contact-sheet.png / qa.json
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';

const require = createRequire('c:/work/ai00-x-dev/client/packages/aa-avatar-packs/package.json');
const sharp = require('sharp');

const ROOT = 'C:/work/ai00-x-dev';
const BATCH = path.join(ROOT, '参考/调研素材/aa-avatar-AI发型-2026-11-30/batch');
const OUT_ROOT = path.join(BATCH, 'output');
const CATALOG = path.join(BATCH, 'style-catalog.json');
const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const catalogById = new Map([...catalog.male, ...catalog.female].map((entry) => [entry.id, entry]));
const PALETTES = {
  white: { primary: [255, 255, 255], secondary: [225, 225, 235] },
  brown: { primary: [197, 139, 69], secondary: [90, 58, 42] },
  orange: { primary: [232, 152, 46], secondary: [138, 82, 48] },
};
const mixWhite = (color) => color.map((value) => Math.round(value + (255 - value) * 0.4));
const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
const clamp = (value) => Math.max(0, Math.min(255, value));

// Thin AI outlines can have anti-aliased gaps that let the background flood leak
// into the hair. Dilate dark outline pixels by 2px before flood filling.
function thickenOutline(rgba, width, height, radius = 2) {
  const black = new Uint8Array(width * height);
  for (let index = 0; index < black.length; index++) {
    if (lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]) < 80) black[index] = 1;
  }
  const offsets = [];
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= radius * radius) offsets.push([dx, dy]);
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!black[y * width + x]) continue;
      for (const [dx, dy] of offsets) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const index = ny * width + nx;
        const value = lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
        if (value < 245) {
          rgba[index * 4] = 0;
          rgba[index * 4 + 1] = 0;
          rgba[index * 4 + 2] = 0;
        }
      }
    }
  }
}

function floodBackground(data, width, height, threshold) {
  const count = width * height;
  const background = new Uint8Array(count);
  const stack = [];
  const push = (x, y) => {
    const index = y * width + x;
    if (background[index]) return;
    const offset = index * 4;
    if (Math.min(data[offset], data[offset + 1], data[offset + 2]) >= threshold) {
      background[index] = 1;
      stack.push(index);
    }
  };
  for (let x = 0; x < width; x++) { push(x, 0); push(x, height - 1); }
  for (let y = 0; y < height; y++) { push(0, y); push(width - 1, y); }
  while (stack.length) {
    const index = stack.pop();
    const x = index % width;
    const y = (index / width) | 0;
    if (x > 0) push(x - 1, y);
    if (x + 1 < width) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y + 1 < height) push(x, y + 1);
  }
  return background;
}

// Model sometimes draws an ear-shaped outline loop. Its white interior is enclosed
// by black, so flood fill keeps it as a white lobe. Fill that interior with the local
// hair tone, keeping the black arc as an internal lock line.
function removeEnclosedEarLoops(rgba, background, width, height) {
  const count = width * height;
  let hairLeft = width;
  let hairRight = -1;
  for (let index = 0; index < count; index++) {
    if (background[index]) continue;
    const x = index % width;
    if (x < hairLeft) hairLeft = x;
    if (x > hairRight) hairRight = x;
  }
  const hairWidth = Math.max(1, hairRight - hairLeft + 1);
  const light = new Uint8Array(count);
  for (let index = 0; index < count; index++) {
    if (background[index]) continue;
    const value = lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
    if (value >= 200) light[index] = 1;
  }
  const visited = new Uint8Array(count);
  for (let start = 0; start < count; start++) {
    if (!light[start] || visited[start]) continue;
    const component = [];
    const queue = [start];
    visited[start] = 1;
    while (queue.length) {
      const index = queue.pop();
      component.push(index);
      const x = index % width;
      const y = (index / width) | 0;
      const neighbors = [];
      if (x > 0) neighbors.push(index - 1);
      if (x + 1 < width) neighbors.push(index + 1);
      if (y > 0) neighbors.push(index - width);
      if (y + 1 < height) neighbors.push(index + width);
      for (const neighbor of neighbors) {
        if (light[neighbor] && !visited[neighbor]) {
          visited[neighbor] = 1;
          queue.push(neighbor);
        }
      }
    }
    if (component.length < 200) continue;
    let black = 0;
    let hair = 0;
    for (const index of component) {
      const x = index % width;
      const y = (index / width) | 0;
      const neighbors = [];
      if (x > 0) neighbors.push(index - 1);
      if (x + 1 < width) neighbors.push(index + 1);
      if (y > 0) neighbors.push(index - width);
      if (y + 1 < height) neighbors.push(index + width);
      for (const neighbor of neighbors) {
        if (light[neighbor] || background[neighbor]) continue;
        const value = lum(rgba[neighbor * 4], rgba[neighbor * 4 + 1], rgba[neighbor * 4 + 2]);
        if (value < 80) black++;
        else if (value < 200) hair++;
      }
    }
    if (black === 0 || black / (black + hair + 1) < 0.45) continue;
    let cx0 = width;
    let cx1 = -1;
    let cy0 = height;
    let cy1 = -1;
    for (const index of component) {
      const x = index % width;
      const y = (index / width) | 0;
      if (x < cx0) cx0 = x;
      if (x > cx1) cx1 = x;
      if (y < cy0) cy0 = y;
      if (y > cy1) cy1 = y;
    }
    const cw = cx1 - cx0 + 1;
    const ch = cy1 - cy0 + 1;
    const centerX = (cx0 + cx1) / 2;
    const nearSide = centerX < hairLeft + hairWidth * 0.24 || centerX > hairRight - hairWidth * 0.24;
    const earLike = component.length >= 600 && component.length <= 30000
      && cw >= 18 && cw <= 180 && ch >= 18 && ch <= 220 && nearSide;
    if (earLike) {
      for (const index of component) {
        const x = index % width;
        const y = (index / width) | 0;
        for (let dy = -5; dy <= 5; dy++) {
          for (let dx = -5; dx <= 5; dx++) {
            if (dx * dx + dy * dy > 25) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            background[ny * width + nx] = 1;
          }
        }
      }
      continue;
    }
    // Fill other enclosed light regions with the local hair tone.
    const tones = [];
    for (const index of component) {
      const x = index % width;
      const y = (index / width) | 0;
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const neighbor = ny * width + nx;
          if (light[neighbor] || background[neighbor]) continue;
          const value = lum(rgba[neighbor * 4], rgba[neighbor * 4 + 1], rgba[neighbor * 4 + 2]);
          if (value >= 160 && value <= 235) tones.push(value);
        }
      }
    }
    tones.sort((a, b) => a - b);
    const fill = tones.length ? tones[Math.floor(tones.length / 2)] : 200;
    for (const index of component) {
      for (let k = 0; k < 3; k++) rgba[index * 4 + k] = Math.round(fill);
    }
  }
}

// Remove open ear-loop arcs: thin black strokes far from any hair fill, near the
// left/right silhouette at mid height. Distance-based, so the main outline (which
// always has hair within a few pixels) is never touched.
function removeFloatingOutlineLines(rgba, background, width, height) {
  const count = width * height;
  const hairFill = new Uint8Array(count);
  let hairLeft = width;
  let hairRight = -1;
  let hairTop = height;
  let hairBottom = -1;
  for (let index = 0; index < count; index++) {
    if (background[index]) continue;
    const value = lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
    if (value >= 80) hairFill[index] = 1;
    const x = index % width;
    const y = (index / width) | 0;
    if (x < hairLeft) hairLeft = x;
    if (x > hairRight) hairRight = x;
    if (y < hairTop) hairTop = y;
    if (y > hairBottom) hairBottom = y;
  }
  if (hairRight < 0) return;
  const distance = distanceField(hairFill, width, height);
  const hairWidth = Math.max(1, hairRight - hairLeft + 1);
  const y0 = Math.floor(hairTop + (hairBottom - hairTop) * 0.35);
  const y1 = Math.floor(hairTop + (hairBottom - hairTop) * 0.85);
  const remove = new Uint8Array(count);
  for (let y = y0; y <= y1; y++) {
    for (let x = 0; x < width; x++) {
      const nearSide = x < hairLeft + hairWidth * 0.2 || x > hairRight - hairWidth * 0.2;
      if (!nearSide) continue;
      const index = y * width + x;
      if (background[index]) continue;
      if (lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]) >= 80) continue;
      if (distance[index] > 8) remove[index] = 1;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!remove[y * width + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          background[ny * width + nx] = 1;
        }
      }
    }
  }
}

// Drop tiny disconnected outline islands (model artifacts) from the hair mask.
function dropSmallOutlineIslands(rgba, background, width, height) {
  const count = width * height;
  const visited = new Uint8Array(count);
  const components = [];
  for (let start = 0; start < count; start++) {
    if (background[start] || visited[start]) continue;
    const component = [];
    const queue = [start];
    visited[start] = 1;
    while (queue.length) {
      const index = queue.pop();
      component.push(index);
      const x = index % width;
      const y = (index / width) | 0;
      const neighbors = [];
      if (x > 0) neighbors.push(index - 1);
      if (x + 1 < width) neighbors.push(index + 1);
      if (y > 0) neighbors.push(index - width);
      if (y + 1 < height) neighbors.push(index + width);
      for (const neighbor of neighbors) {
        if (!background[neighbor] && !visited[neighbor]) {
          visited[neighbor] = 1;
          queue.push(neighbor);
        }
      }
    }
    components.push(component);
  }
  if (components.length <= 1) return;
  components.sort((a, b) => b.length - a.length);
  const largest = components[0].length;
  for (const component of components.slice(1)) {
    if (component.length >= largest * 0.004) continue;
    let tone = 0;
    for (const index of component) tone += lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
    if (tone / component.length > 90) continue;
    for (const index of component) background[index] = 1;
  }
}

// Front generations sometimes close the bottom into a full oval, so the face
// window stays enclosed and flood fill keeps it as hair. Open the largest central
// light region and cut only the outline that borders the outside background
// (the spurious chin arc), keeping inner hair edges intact.
function openFaceWindow(rgba, background, width, height) {
  const count = width * height;
  const light = new Uint8Array(count);
  for (let index = 0; index < count; index++) {
    if (background[index]) continue;
    // Near-pure white only: light grey hair highlights (~210-240) must not join
    // the face window component, otherwise the window loses its pure-white mean.
    if (lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]) >= 245) light[index] = 1;
  }
  const visited = new Uint8Array(count);
  for (let start = 0; start < count; start++) {
    if (!light[start] || visited[start]) continue;
    const component = [];
    const queue = [start];
    visited[start] = 1;
    while (queue.length) {
      const index = queue.pop();
      component.push(index);
      const x = index % width;
      const y = (index / width) | 0;
      if (x > 0 && light[index - 1] && !visited[index - 1]) { visited[index - 1] = 1; queue.push(index - 1); }
      if (x + 1 < width && light[index + 1] && !visited[index + 1]) { visited[index + 1] = 1; queue.push(index + 1); }
      if (y > 0 && light[index - width] && !visited[index - width]) { visited[index - width] = 1; queue.push(index - width); }
      if (y + 1 < height && light[index + width] && !visited[index + width]) { visited[index + width] = 1; queue.push(index + width); }
    }
    if (component.length < 30000) continue;
    let toneSum = 0;
    for (const index of component) toneSum += lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
    // Only a near-white window is the face; light grey hair fill is also >= 200.
    if (toneSum / component.length < 240) continue;
    let cx0 = width;
    let cx1 = -1;
    let cy0 = height;
    let cy1 = -1;
    for (const index of component) {
      const x = index % width;
      const y = (index / width) | 0;
      if (x < cx0) cx0 = x;
      if (x > cx1) cx1 = x;
      if (y < cy0) cy0 = y;
      if (y > cy1) cy1 = y;
    }
    const boxWidth = cx1 - cx0 + 1;
    const boxHeight = cy1 - cy0 + 1;
    const centerX = (cx0 + cx1) / 2;
    const centered = centerX > width * 0.3 && centerX < width * 0.7;
    const faceLike = boxWidth > width * 0.25 && boxHeight > height * 0.2 && cy0 > height * 0.1 && cy1 < height * 0.995;
    if (!faceLike || !centered) continue;
    const outside = background.slice();
    const outsideDistance = distanceField(outside, width, height);
    for (const index of component) background[index] = 1;
    const reach = 10;
    const nearWindow = new Uint8Array(count);
    for (const index of component) {
      const x = index % width;
      const y = (index / width) | 0;
      for (let dy = -reach; dy <= reach; dy++) {
        for (let dx = -reach; dx <= reach; dx++) {
          if (dx * dx + dy * dy > reach * reach) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          nearWindow[ny * width + nx] = 1;
        }
      }
    }
    const cutBelow = (cy0 + cy1) / 2;
    for (let index = 0; index < count; index++) {
      if (!nearWindow[index] || background[index]) continue;
      if (((index / width) | 0) < cutBelow) continue;
      if (outsideDistance[index] > 6) continue;
      if (lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]) >= 80) continue;
      background[index] = 1;
    }
  }
}

// Side generations often grow a neck-shaped stem under the hair mass. Trim the
// narrow bottom below the last wide row, so the sprite reads as hair only.
function trimNarrowBottom(background, width, height) {
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    let widthInRow = 0;
    for (let x = 0; x < width; x++) if (!background[y * width + x]) widthInRow++;
    if (widthInRow === 0) continue;
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (bottom < 0) return;
  let maxWidth = 0;
  for (let y = top; y <= bottom; y++) {
    let count = 0;
    for (let x = 0; x < width; x++) if (!background[y * width + x]) count++;
    maxWidth = Math.max(maxWidth, count);
  }
  const start = Math.round(top + (bottom - top) * 0.55);
  let cutY = bottom + 1;
  for (let y = bottom; y >= start; y--) {
    let count = 0;
    for (let x = 0; x < width; x++) if (!background[y * width + x]) count++;
    if (count >= maxWidth * 0.55) { cutY = y + 1; break; }
  }
  if (cutY > bottom) return;
  for (let y = cutY; y <= bottom; y++) {
    for (let x = 0; x < width; x++) background[y * width + x] = 1;
  }
}

// Remove ear-sized bumps that protrude from the left/right silhouette.
// Ear loops are small (roughly 20-200 rows at 1024) and deviate from the smoothed
// contour; long side strands are taller and survive.
function removeSideEarBumps(background, width, height) {
  const left = new Int32Array(height).fill(-1);
  const right = new Int32Array(height).fill(-1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (background[y * width + x]) continue;
      if (left[y] < 0) left[y] = x;
      right[y] = x;
    }
  }
  const medianFilter = (values) => {
    const result = new Int32Array(height).fill(-1);
    const half = 25;
    for (let y = 0; y < height; y++) {
      if (values[y] < 0) continue;
      const window = [];
      for (let k = y - half; k <= y + half; k++) {
        if (k < 0 || k >= height) continue;
        if (values[k] >= 0) window.push(values[k]);
      }
      if (!window.length) continue;
      window.sort((a, b) => a - b);
      result[y] = window[Math.floor(window.length / 2)];
    }
    return result;
  };
  const smoothLeft = medianFilter(left);
  const smoothRight = medianFilter(right);
  const mark = new Uint8Array(width * height);
  const top = Math.floor(height * 0.3);
  const bottom = Math.floor(height * 0.85);
  for (const side of ['left', 'right']) {
    const actual = side === 'left' ? left : right;
    const smoothed = side === 'left' ? smoothLeft : smoothRight;
    let run = [];
    const flush = () => {
      if (run.length >= 20 && run.length <= 200) {
        for (const y of run) {
          const limit = smoothed[y];
          if (limit < 0) continue;
          const start = side === 'left' ? actual[y] : Math.min(width - 1, limit + 1);
          const end = side === 'left' ? Math.max(0, limit - 1) : actual[y];
          if (side === 'left') {
            for (let x = start; x < limit; x++) mark[y * width + x] = 1;
          } else {
            for (let x = limit + 1; x <= end; x++) mark[y * width + x] = 1;
          }
          void start; void end;
        }
      }
      run = [];
    };
    for (let y = top; y <= bottom; y++) {
      if (actual[y] < 0 || smoothed[y] < 0) { flush(); continue; }
      const deviation = side === 'left' ? smoothed[y] - actual[y] : actual[y] - smoothed[y];
      if (deviation > 12) run.push(y);
      else flush();
    }
    flush();
  }
  for (let index = 0; index < mark.length; index++) {
    if (mark[index]) background[index] = 1;
  }
}

function distanceField(seed, width, height) {
  const count = width * height;
  const distance = new Int32Array(count).fill(1e9);
  const queue = [];
  for (let index = 0; index < count; index++) {
    if (seed[index]) { distance[index] = 0; queue.push(index); }
  }
  let head = 0;
  while (head < queue.length) {
    const index = queue[head++];
    const x = index % width;
    const y = (index / width) | 0;
    const next = distance[index] + 1;
    if (x > 0 && distance[index - 1] > next) { distance[index - 1] = next; queue.push(index - 1); }
    if (x + 1 < width && distance[index + 1] > next) { distance[index + 1] = next; queue.push(index + 1); }
    if (y > 0 && distance[index - width] > next) { distance[index - width] = next; queue.push(index - width); }
    if (y + 1 < height && distance[index + width] > next) { distance[index + width] = next; queue.push(index + width); }
  }
  return distance;
}

// Detect a full-width horizontal tone step and cancel it with a smooth ramp.
function fixHorizontalSeam(rgba, width, height, name) {
  const tones = new Float64Array(width * height);
  for (let index = 0; index < width * height; index++) {
    tones[index] = lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
  }
  const alpha = (index) => rgba[index * 4 + 3];
  const usable = (index) => alpha(index) > 128 && tones[index] >= 170 && tones[index] <= 245;
  let best = null;
  for (let y = Math.floor(height * 0.35); y <= Math.floor(height * 0.75); y++) {
    let columns = 0;
    let sum = 0;
    for (let x = 0; x < width; x++) {
      const upper = (y - 3) * width + x;
      const lower = (y + 3) * width + x;
      if (!usable(upper) || !usable(lower)) continue;
      const difference = tones[upper] - tones[lower];
      if (Math.abs(difference) >= 1.5) { columns++; sum += difference; }
    }
    if (columns < width * 0.3) continue;
    const mean = sum / columns;
    if (Math.abs(mean) < 1.2) continue;
    if (!best || Math.abs(mean) > Math.abs(best.step)) best = { y, step: mean };
  }
  if (!best) return { fixed: false };
  const half = 18;
  const y0 = Math.max(0, best.y - half);
  const y1 = Math.min(height - 1, best.y + half);
  for (let x = 0; x < width; x++) {
    const sample = (from, to) => {
      let total = 0;
      let count = 0;
      for (let y = from; y <= to; y++) {
        const index = y * width + x;
        if (!usable(index)) continue;
        total += tones[index];
        count++;
      }
      return count ? total / count : null;
    };
    const above = sample(Math.max(0, best.y - 26), Math.max(0, best.y - 8));
    const below = sample(Math.min(height - 1, best.y + 8), Math.min(height - 1, best.y + 26));
    if (above === null || below === null) continue;
    const step = above - below;
    if (Math.abs(step) < 0.5) continue;
    for (let y = y0; y <= y1; y++) {
      const index = y * width + x;
      if (alpha(index) <= 128) continue;
      const t = (y - y0) / Math.max(1, y1 - y0);
      const smooth = t * t * (3 - 2 * t);
      const correction = step * (0.5 - smooth);
      for (let k = 0; k < 3; k++) {
        rgba[index * 4 + k] = clamp(Math.round(rgba[index * 4 + k] + correction));
      }
    }
  }
  return { fixed: true, y: best.y, step: Math.round(best.step * 100) / 100 };
}

function percentile(sorted, ratio) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)))];
}

// Shift each view's median hair tone to the middle of the primary dye band.
// Stretching narrow distributions amplifies noise into mottled patches, so this
// is a pure offset: shadows stay shadows, flat backs stay flat.
function calibrateTones(rgba, background, width, height) {
  const values = [];
  for (let index = 0; index < width * height; index++) {
    if (background[index]) continue;
    const value = lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
    if (value < 80 || value > 250) continue;
    values.push(value);
  }
  if (values.length < 100) return null;
  values.sort((a, b) => a - b);
  const p10 = percentile(values, 0.1);
  const p50 = percentile(values, 0.5);
  const p92 = percentile(values, 0.92);
  const p99 = percentile(values, 0.99);
  const shift = Math.max(-70, Math.min(70, 195 - p50));
  if (shift !== 0) {
    for (let index = 0; index < width * height; index++) {
      if (background[index]) continue;
      const value = lum(rgba[index * 4], rgba[index * 4 + 1], rgba[index * 4 + 2]);
      if (value < 80) continue;
      for (let k = 0; k < 3; k++) rgba[index * 4 + k] = clamp(Math.round(rgba[index * 4 + k] + shift));
    }
  }
  return { p10, p50, p92, p99, shift };
}

async function loadView(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { rgba: Buffer.from(data), width: info.width, height: info.height };
}

function flipView(view) {
  const { width, height } = view;
  const rowBytes = width * 4;
  const flipped = Buffer.alloc(view.rgba.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = y * width + (width - 1 - x);
      const target = y * width + x;
      for (let k = 0; k < 4; k++) flipped[target * 4 + k] = view.rgba[source * 4 + k];
    }
  }
  view.rgba = flipped;
  const background = new Uint8Array(view.width * view.height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      background[y * width + x] = view.background[y * width + (width - 1 - x)];
    }
  }
  view.background = background;
}

function hairMaskOf(rgba, background, width, height) {
  const mask = new Uint8Array(width * height);
  for (let index = 0; index < mask.length; index++) {
    if (!background[index] && rgba[index * 4 + 3] > 128) mask[index] = 1;
  }
  return mask;
}

function intersectionOverUnion(a, b) {
  let intersection = 0;
  let union = 0;
  for (let index = 0; index < a.length; index++) {
    if (a[index] && b[index]) intersection++;
    if (a[index] || b[index]) union++;
  }
  return union ? intersection / union : 0;
}

// Scale/position invariant mask signature: crop to the alpha bbox, then sample a
// fixed grid. Raw-pixel IoU is dominated by canvas placement, which made the
// L/R orientation check miss obvious mirrored results.
function maskSignature(mask, width, height, size = 128) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;
  const boxWidth = maxX - minX + 1;
  const boxHeight = maxY - minY + 1;
  const signature = new Uint8Array(size * size);
  for (let gy = 0; gy < size; gy++) {
    for (let gx = 0; gx < size; gx++) {
      const x = minX + Math.min(boxWidth - 1, Math.floor(((gx + 0.5) / size) * boxWidth));
      const y = minY + Math.min(boxHeight - 1, Math.floor(((gy + 0.5) / size) * boxHeight));
      if (mask[y * width + x]) signature[gy * size + gx] = 1;
    }
  }
  return signature;
}

function mirrorSignature(signature, size = 128) {
  const mirrored = new Uint8Array(signature.length);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) mirrored[y * size + x] = signature[y * size + (size - 1 - x)];
  }
  return mirrored;
}

async function referenceMask(group, direction) {
  const file = path.join(ROOT, '.ai-hair-refs', `${group}-${direction}.png`);
  if (!existsSync(file)) return null;
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const mask = new Uint8Array(info.width * info.height);
  for (let index = 0; index < mask.length; index++) {
    const value = (data[index * 4] + data[index * 4 + 1] + data[index * 4 + 2]) / 3;
    if (data[index * 4 + 3] > 128 && value < 250) mask[index] = 1;
  }
  return { mask, width: info.width, height: info.height };
}

function refGroupOf(styleId) {
  if (/Bun|Updo|Chignon|Twist|Claw|Space_Buns|Half_Up/.test(styleId)) return 'bun';
  return 'short';
}

// Ensure the authored side faces the same way as the reference silhouette.
async function normalizeOrientation(view, direction, styleId, catalogEntry) {
  if (direction !== 'L' && direction !== 'R') return false;
  const group = refGroupOf(styleId) === 'bun' ? 'bun' : (catalogEntry?.length === 'short' ? 'short' : 'long');
  const reference = await referenceMask(group, direction);
  if (!reference) return false;
  const mask = hairMaskOf(view.rgba, view.background, view.width, view.height);
  const signature = maskSignature(mask, view.width, view.height);
  const referenceSignature = maskSignature(reference.mask, reference.width, reference.height);
  if (!signature || !referenceSignature) return false;
  const direct = intersectionOverUnion(signature, referenceSignature);
  const mirrored = intersectionOverUnion(signature, mirrorSignature(referenceSignature));
  if (mirrored > direct + 0.01) {
    flipView(view);
    return true;
  }
  return false;
}

async function processStyle(style) {
  const entry = catalogById.get(style);
  const styleDir = path.join(OUT_ROOT, style);
  const views = {};
  for (const direction of ['F', 'B', 'L', ...(entry?.asymmetric ? ['R'] : [])]) {
    const file = path.join(styleDir, `${direction}.png`);
    if (!existsSync(file)) continue;
    const view = await loadView(file);
    thickenOutline(view.rgba, view.width, view.height);
    view.background = floodBackground(view.rgba, view.width, view.height, 235);
    if (direction === 'F') openFaceWindow(view.rgba, view.background, view.width, view.height);
    removeEnclosedEarLoops(view.rgba, view.background, view.width, view.height);
    removeFloatingOutlineLines(view.rgba, view.background, view.width, view.height);
    dropSmallOutlineIslands(view.rgba, view.background, view.width, view.height);
    removeSideEarBumps(view.background, view.width, view.height);
    if (direction === 'L' || direction === 'R') {
      await normalizeOrientation(view, direction, style, entry);
      trimNarrowBottom(view.background, view.width, view.height);
    }
    view.distBackground = distanceField(view.background, view.width, view.height);
    const black = new Uint8Array(view.width * view.height);
    for (let index = 0; index < black.length; index++) {
      if (!view.background[index] && lum(view.rgba[index * 4], view.rgba[index * 4 + 1], view.rgba[index * 4 + 2]) < 80) black[index] = 1;
    }
    view.distBlack = distanceField(black, view.width, view.height);
    views[direction] = view;
  }
  if (!views.F) throw new Error(`${style}: F.png is required`);

  // 1. Add a top-rim highlight to any view whose art lacks highlight tones.
  for (const view of Object.values(views)) {
    let max = 0;
    const histogram = new Uint32Array(256);
    for (let index = 0; index < view.width * view.height; index++) {
      if (view.background[index]) continue;
      histogram[Math.round(lum(view.rgba[index * 4], view.rgba[index * 4 + 1], view.rgba[index * 4 + 2]))]++;
    }
    let total = 0;
    for (const value of histogram) total += value;
    let accumulated = 0;
    for (let value = 0; value < 256; value++) {
      accumulated += histogram[value];
      if (accumulated >= total * 0.99) { max = value; break; }
    }
    if (max < 220) {
      for (let index = 0; index < view.width * view.height; index++) {
        if (view.background[index]) continue;
        const value = lum(view.rgba[index * 4], view.rgba[index * 4 + 1], view.rgba[index * 4 + 2]);
        if (value < 80) continue;
        const y = (index / view.width) | 0;
        if (y >= view.height * 0.55 || view.distBackground[index] > 48) continue;
        const t = 1 - view.distBackground[index] / 48;
        const boost = 34 * t;
        view.rgba[index * 4] = clamp(Math.round(view.rgba[index * 4] + boost * 1.05));
        view.rgba[index * 4 + 1] = clamp(Math.round(view.rgba[index * 4 + 1] + boost * 0.95));
        view.rgba[index * 4 + 2] = clamp(Math.round(view.rgba[index * 4 + 2] + boost * 0.9));
      }
    }
  }

  // 2. Remove the light rim just inside the outline.
  for (const view of Object.values(views)) {
    for (let index = 0; index < view.width * view.height; index++) {
      if (view.background[index]) continue;
      const value = lum(view.rgba[index * 4], view.rgba[index * 4 + 1], view.rgba[index * 4 + 2]);
      if (value >= 80 && view.distBackground[index] <= 32 && view.distBlack[index] <= 16 && value > 215) {
        const scale = 190 / value;
        for (let k = 0; k < 3; k++) view.rgba[index * 4 + k] = clamp(Math.round(view.rgba[index * 4 + k] * scale));
      }
    }
  }

  // 3. Calibrate every view into consistent dye bands.
  const colorLock = {};
  for (const [direction, view] of Object.entries(views)) {
    colorLock[direction] = calibrateTones(view.rgba, view.background, view.width, view.height);
  }

  // 4. Cancel horizontal patch seams.
  const seams = {};
  for (const [direction, view] of Object.entries(views)) {
    seams[direction] = fixHorizontalSeam(view.rgba, view.width, view.height, direction);
  }

  // 5. Write albedo + mask + dyes.
  const qa = { style, views: {}, colorLock, seams };
  for (const [direction, view] of Object.entries(views)) {
    const { width, height } = view;
    const albedo = Buffer.alloc(width * height * 4);
    const mask = Buffer.alloc(width * height * 4);
    const classes = new Array(width * height);
    const counts = { base: 0, secondary: 0, primary: 0, highlight: 0, transparent: 0 };
    for (let index = 0; index < width * height; index++) {
      if (view.background[index]) { classes[index] = null; counts.transparent++; continue; }
      const r = view.rgba[index * 4];
      const g = view.rgba[index * 4 + 1];
      const b = view.rgba[index * 4 + 2];
      const value = lum(r, g, b);
      const category = value < 80 ? 'base' : value < 175 ? 'secondary' : value < 220 ? 'primary' : 'highlight';
      classes[index] = category;
      counts[category]++;
      albedo[index * 4] = Math.round(value);
      albedo[index * 4 + 1] = Math.round(value);
      albedo[index * 4 + 2] = Math.round(value);
      albedo[index * 4 + 3] = 255;
      const maskColor = category === 'secondary' ? [0, 255, 0]
        : category === 'primary' ? [255, 0, 0]
          : category === 'highlight' ? [255, 0, 255]
            : [255, 255, 255];
      mask[index * 4] = maskColor[0];
      mask[index * 4 + 1] = maskColor[1];
      mask[index * 4 + 2] = maskColor[2];
      mask[index * 4 + 3] = 255;
    }
    await sharp(albedo, { raw: { width, height, channels: 4 } }).png().toFile(path.join(styleDir, `albedo-${direction}.png`));
    await sharp(mask, { raw: { width, height, channels: 4 } }).png().toFile(path.join(styleDir, `mask-${direction}.png`));
    for (const [paletteName, palette] of Object.entries(PALETTES)) {
      const primary = palette.primary;
      const secondary = palette.secondary;
      const highlight = mixWhite(primary);
      const dyed = Buffer.alloc(width * height * 4);
      for (let index = 0; index < width * height; index++) {
        const category = classes[index];
        if (!category) continue;
        const value = albedo[index * 4];
        const color = category === 'secondary' ? secondary
          : category === 'primary' ? primary
            : category === 'highlight' ? highlight
              : [255, 255, 255];
        dyed[index * 4] = Math.round(color[0] * value / 255);
        dyed[index * 4 + 1] = Math.round(color[1] * value / 255);
        dyed[index * 4 + 2] = Math.round(color[2] * value / 255);
        dyed[index * 4 + 3] = 255;
      }
      await sharp(dyed, { raw: { width, height, channels: 4 } }).png().toFile(path.join(styleDir, `dye-${paletteName}-${direction}.png`));
    }
    qa.views[direction] = { width, height, counts };
  }

  // 6. Contact sheet: rows = F/B/L, columns = white/brown/orange.
  const cell = 320;
  const header = 40;
  const label = 60;
  const directions = Object.keys(views);
  const sheetWidth = label + cell * 3;
  const sheetHeight = header + cell * directions.length;
  const cells = [];
  for (let row = 0; row < directions.length; row++) {
    for (let column = 0; column < 3; column++) {
      const palette = ['white', 'brown', 'orange'][column];
      const buffer = await sharp(path.join(styleDir, `dye-${palette}-${directions[row]}.png`))
        .resize(cell - 12, cell - 12, { fit: 'contain', background: { r: 245, g: 245, b: 245, alpha: 1 } })
        .flatten({ background: { r: 245, g: 245, b: 245 } })
        .png().toBuffer();
      cells.push({ input: buffer, left: label + column * cell + 6, top: header + row * cell + 6 });
    }
  }
  const texts = [
    ...['WHITE', 'BROWN', 'ORANGE'].map((text, index) => `<text x="${label + index * cell + 12}" y="28" font-family="sans-serif" font-size="18" fill="#111">${text}</text>`),
    ...directions.map((text, index) => `<text x="8" y="${header + index * cell + 30}" font-family="sans-serif" font-size="20" fill="#111">${text}</text>`),
  ].join('');
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${sheetWidth}" height="${sheetHeight}"><rect width="100%" height="100%" fill="#f5f5f5"/>${texts}</svg>`);
  await sharp(svg).composite(cells).png().toFile(path.join(styleDir, 'contact-sheet.png'));
  writeFileSync(path.join(styleDir, 'qa.json'), `${JSON.stringify(qa, null, 1)}\n`);
  return qa;
}

const styles = readdirSync(OUT_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(path.join(OUT_ROOT, entry.name, 'F.png')))
  .map((entry) => entry.name);
if (styles.length === 0) throw new Error('No generated styles found under batch/output');
for (const style of styles) {
  const qa = await processStyle(style);
  console.log(style, JSON.stringify(qa.seams), JSON.stringify(qa.views.F?.counts));
}
console.log('hair-forge postprocess done');
