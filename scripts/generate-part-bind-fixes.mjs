import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Per-style bind-pose corrections for every skinned avatar part.
//
// Each Unity Sprite stores its own m_Bindpose matrices, but paper-doll's
// skin_library.js kept only one reference set per rig node. Styles whose bind
// pose differs therefore render at a per-style offset. The correction maps the
// style's bind pose back onto the node's reference bind pose:
//   M_i = inv(B_ref_i) * B_style_i
// and is applied to the part's bone matrices at render time (F view).

const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SOURCE = 'C:/baidunetdiskdownload/XD10425/Little Sim World';
const RUNTIME_OUTPUT = path.join(CLIENT_ROOT, 'packages/aa-avatar-runtime/src/partBindFixes.ts');
const REPORT_OUTPUT = path.join(CLIENT_ROOT, 'packages/aa-avatar-packs/reports/part-bind-fixes.json');

function usage() {
  return [
    'Generate per-node/per-style bind-pose corrections from the original game assets.',
    '  node scripts/generate-part-bind-fixes.mjs [--source-root <Little Sim World dir>]',
    `Default source root: ${DEFAULT_SOURCE}`,
  ].join('\n');
}

function parseArgs(argv) {
  let sourceRoot = DEFAULT_SOURCE;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--source-root') {
      const value = argv[index + 1];
      if (!value) throw new Error(`--source-root requires a value\n${usage()}`);
      sourceRoot = value;
      index += 1;
    } else if (argument === '--help' || argument === '-h') {
      throw new Error(usage());
    } else {
      throw new Error(`Unknown argument: ${argument}\n${usage()}`);
    }
  }
  return { sourceRoot: path.resolve(sourceRoot) };
}

function parseAssignment(file, globalName) {
  const text = readFileSync(file, 'utf8');
  const prefix = `window.${globalName}=`;
  const start = text.indexOf(prefix);
  if (start < 0) throw new Error(`Missing ${globalName} in ${file}`);
  return JSON.parse(text.slice(start + prefix.length).trim().replace(/;$/, ''));
}

function multiply(left, right) {
  return [
    left[0] * right[0] + left[1] * right[3],
    left[0] * right[1] + left[1] * right[4],
    left[0] * right[2] + left[1] * right[5] + left[2],
    left[3] * right[0] + left[4] * right[3],
    left[3] * right[1] + left[4] * right[4],
    left[3] * right[2] + left[4] * right[5] + left[5],
  ];
}

function invert(matrix) {
  const determinant = matrix[0] * matrix[4] - matrix[1] * matrix[3];
  if (Math.abs(determinant) < 1e-12) throw new Error('Singular bind-pose matrix');
  return [
    matrix[4] / determinant,
    -matrix[1] / determinant,
    (matrix[1] * matrix[5] - matrix[2] * matrix[4]) / determinant,
    -matrix[3] / determinant,
    matrix[0] / determinant,
    (matrix[2] * matrix[3] - matrix[0] * matrix[5]) / determinant,
  ];
}

function round6(value) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Unity m_Bindpose matrices are 4x4; rendering only needs the 2x3 affine part. */
function readStyleBinds(spriteFile) {
  const text = readFileSync(spriteFile, 'utf8');
  const section = text.split('m_Bindpose:')[1]?.split('m_Bindpose: []')[0];
  if (!section) return null;
  const matrices = [];
  const pattern = /e00: (-?[\d.eE+-]+)\s*\n\s*e01: (-?[\d.eE+-]+)\s*\n\s*e02: (-?[\d.eE+-]+)\s*\n\s*e03: (-?[\d.eE+-]+)\s*\n\s*e10: (-?[\d.eE+-]+)\s*\n\s*e11: (-?[\d.eE+-]+)\s*\n\s*e12: (-?[\d.eE+-]+)\s*\n\s*e13: (-?[\d.eE+-]+)/g;
  let match;
  while ((match = pattern.exec(section))) {
    const values = match.slice(1).map(Number);
    matrices.push([values[0], values[1], values[3], values[4], values[5], values[7]]);
  }
  return matrices;
}

function main() {
  const { sourceRoot } = parseArgs(process.argv.slice(2));
  const data = parseAssignment(path.join(sourceRoot, 'paper-doll/data/data.js'), 'PD_DATA');
  const library = parseAssignment(path.join(sourceRoot, 'paper-doll/data/skin_library.js'), 'PD_SKIN_LIBRARY');
  const spriteRoot = path.join(sourceRoot, 'tools/assetripper/export/ExportedProject/Assets/Sprite');
  const nodesByView = library.rig ?? {};
  const fixes = {};
  const details = [];
  const spriteCache = new Map();

  const bindCache = spriteName => {
    if (!spriteCache.has(spriteName)) {
      try {
        spriteCache.set(spriteName, readStyleBinds(path.join(spriteRoot, `${spriteName}.asset`)));
      } catch {
        spriteCache.set(spriteName, null);
      }
    }
    return spriteCache.get(spriteName);
  };
  const spriteNameFor = (slot, style, view) => {
    const directions = view === 'S' ? ['S', 'L', 'R'] : [view];
    const direction = directions.find(candidate => data.catalog[slot]?.[style]?.[candidate] !== undefined);
    if (!direction) return null;
    const entry = data.entries[data.catalog[slot][style][direction]];
    const file = Array.isArray(entry) ? entry[0] : entry.file;
    return path.basename(file, '.png').replace(/__\d+$/, '');
  };

  for (const view of ['F', 'B', 'S']) {
    for (const node of nodesByView[view] ?? []) {
      if (!node.binds?.length) continue;
      const slots = node.slots ?? (node.slot ? [node.slot] : []);
      for (const slot of slots) {
        const styles = data.catalog[slot];
        if (!styles) continue;
        for (const style of Object.keys(styles)) {
          const spriteName = spriteNameFor(slot, style, view);
          if (!spriteName) continue;
          const binds = bindCache(spriteName);
          if (!binds || binds.length !== node.binds.length) continue;
          const correction = binds.map((bind, index) => multiply(invert(node.binds[index]), bind));
          const maxTranslation = Math.max(...correction.map(matrix => Math.hypot(matrix[2], matrix[5])));
          if (!Number.isFinite(maxTranslation) || maxTranslation > 0.1) {
            details.push({ view, node: node.node, slot, style, spriteName, action: 'rejected', reason: `translation ${maxTranslation.toFixed(4)} exceeds 0.1` });
            continue;
          }
          const rounded = correction.map(matrix => matrix.map(round6));
          const referenceMatrix = [1, 0, 0, 0, 1, 0];
          const isIdentity = rounded.every(matrix => matrix.every((value, index) => value === referenceMatrix[index]));
          // Sub-pixel differences are numerical noise between otherwise identical
          // bind poses and would only bloat the runtime table.
          if (isIdentity || maxTranslation <= 0.5 / 512) continue;
          fixes[`${view}|${node.node}|${style}`] = rounded;
          details.push({
            view, node: node.node, slot, style, spriteName, action: 'applied', bindCount: binds.length,
            translationPx: rounded.map(matrix => [Number((matrix[2] * 512).toFixed(1)), Number((matrix[5] * 512).toFixed(1))]),
          });
        }
      }
    }
  }

  const ordered = Object.fromEntries(Object.keys(fixes).sort().map(key => [key, fixes[key]]));
  const runtimeSource = [
    '/**',
    ' * Generated by client/scripts/generate-part-bind-fixes.mjs.',
    ' * Do not edit by hand: re-run the script against the original game assets.',
    ' * Maps "<view>|<rig node>|<style>" to the affine that takes the style bind pose',
    ' * back onto the shared reference bind pose. Applied to part bone matrices.',
    ' */',
    "import type { AffineMatrix } from './types';",
    '',
    `export const PART_BIND_FIXES: Readonly<Record<string, readonly AffineMatrix[]>> = ${JSON.stringify(ordered, null, 2)};`,
    '',
  ].join('\n');
  mkdirSync(path.dirname(RUNTIME_OUTPUT), { recursive: true });
  mkdirSync(path.dirname(REPORT_OUTPUT), { recursive: true });
  writeFileSync(RUNTIME_OUTPUT, runtimeSource);
  const applied = details.filter(detail => detail.action === 'applied');
  const perNode = {};
  for (const detail of applied) {
    perNode[detail.node] = (perNode[detail.node] ?? 0) + 1;
  }
  writeFileSync(REPORT_OUTPUT, `${JSON.stringify({
    schemaVersion: 1,
    generatedFrom: sourceRoot.replaceAll('\\', '/'),
    fixCount: applied.length,
    perNode,
    translationPx: Object.fromEntries(applied.map(detail => [`${detail.node}|${detail.style}`, detail.translationPx[0]])),
    details,
  }, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    runtime: RUNTIME_OUTPUT,
    report: REPORT_OUTPUT,
    fixCount: applied.length,
    perNode,
  })}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
