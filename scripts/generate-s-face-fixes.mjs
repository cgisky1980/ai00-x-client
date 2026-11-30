import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Side-view facial sockets in the original game live under bn_head:
//   bn_head -> FaceSocket -> EyesSocket / MouthSocket / CheeksSocket
// The paper-doll layout source lost the FaceSocket offset for facial parts, and
// B/S rigs omit FacialHair/Glasses/Hat entirely (completeRig synthesises them
// from front-view offsets). This script rebuilds the head-relative SideView
// matrices from Fake_Player.prefab and emits a right-multiply correction:
//   correctedRest = headRest * inv(headPrefab) * spritePrefab
//   fix           = inv(currentRest) * correctedRest
// so the animated pose stays intact while the part sits on its authored socket.

const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SOURCE = 'C:/baidunetdiskdownload/XD10425/Little Sim World';
const RUNTIME_OUTPUT = path.join(CLIENT_ROOT, 'packages/aa-avatar-runtime/src/sFaceFixes.ts');
const REPORT_OUTPUT = path.join(CLIENT_ROOT, 'packages/aa-avatar-packs/reports/s-face-fixes.json');
const PPU = 512;
const CAMERA_X = 350;
const CAMERA_Y = 780;
const FACE_NODES = ['EyesSprite', 'MouthSprite', 'CheeksSprite', 'FacialHairSprite', 'GlassesSprite', 'HatSprite'];

function usage() {
  return [
    'Generate side-view facial socket corrections from Fake_Player.prefab.',
    '  node scripts/generate-s-face-fixes.mjs [--source-root <Little Sim World dir>]',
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
  if (Math.abs(determinant) < 1e-12) throw new Error(`Singular transform matrix ${JSON.stringify(matrix)}`);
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

function parsePrefab(file) {
  const text = readFileSync(file, 'utf8');
  const chunks = text.split(/^--- /m).slice(1);
  const gameObjects = new Map();
  const transforms = new Map();
  for (const chunk of chunks) {
    const header = chunk.split('\n', 1)[0];
    const match = /^!u!(\d+) &(\d+)/.exec(header);
    if (!match) continue;
    const [, type, id] = match;
    const body = chunk.slice(header.length + 1);
    if (type === '1') {
      const name = /m_Name: (.+)/.exec(body);
      if (name) gameObjects.set(id, name[1].trim());
    } else if (type === '4' || type === '224') {
      const vector = key => {
        const found = new RegExp(`${key}: \\{x: ([^,}]+), y: ([^,}]+), z: ([^,}]+)(?:, w: ([^}]+))?\\}`).exec(body);
        return found ? [Number(found[1]), Number(found[2]), Number(found[3]), found[4] === undefined ? undefined : Number(found[4])] : null;
      };
      const father = /m_Father: \{fileID: (\d+)\}/.exec(body);
      const gameObject = /m_GameObject: \{fileID: (\d+)\}/.exec(body);
      transforms.set(id, {
        gameObject: gameObject?.[1] ?? null,
        father: father?.[1] && father[1] !== '0' ? father[1] : null,
        position: vector('m_LocalPosition') ?? [0, 0, 0],
        rotation: vector('m_LocalRotation') ?? [0, 0, 0, 1],
        scale: vector('m_LocalScale') ?? [1, 1, 1],
      });
    }
  }
  const nameOf = id => {
    const transform = transforms.get(id);
    return transform?.gameObject ? gameObjects.get(transform.gameObject) ?? '' : '';
  };
  const localMatrix = transform => {
    const angle = 2 * Math.atan2(transform.rotation[2], transform.rotation[3]);
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    // AffineMatrix = [a, b, tx, c, d, ty] (x' = a*x + b*y + tx).
    return [
      cosine * transform.scale[0], -sine * transform.scale[1], transform.position[0],
      sine * transform.scale[0], cosine * transform.scale[1], transform.position[1],
    ];
  };
  const worldMatrix = id => {
    const chain = [];
    const seen = new Set();
    let current = id;
    while (current && transforms.has(current) && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      current = transforms.get(current).father;
    }
    let matrix = [1, 0, 0, 0, 1, 0];
    for (const transformId of chain.reverse()) matrix = multiply(matrix, localMatrix(transforms.get(transformId)));
    return matrix;
  };
  return { transforms, nameOf, worldMatrix };
}

function findRigMetadata() {
  const dir = path.join(CLIENT_ROOT, 'packages/aa-avatar-packs/content/aa-avatar/metadata');
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const document = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
    if (Array.isArray(document.views?.F?.nodes) && document.defaults?.sel && document.camera) {
      return { file, document };
    }
  }
  throw new Error('Rig metadata not found');
}

function restOf(view, node) {
  const entry = view.nodes.find(candidate => candidate.node === node);
  if (!entry?.rest?.length) return null;
  return entry.rest[0];
}

/** Mirror completeRig(): synthesise accessory rests from front-view local offsets. */
function synthesisedRest(view, node) {
  const anchors = { HatSprite: 'HairSprite', GlassesSprite: 'EyesSprite', FacialHairSprite: 'MouthSprite' };
  const anchor = anchors[node];
  const target = restOf(view.S, anchor);
  const sourceAnchor = restOf(view.F, anchor);
  const source = restOf(view.F, node);
  if (!target || !sourceAnchor || !source) return null;
  return multiply(target, multiply(invert(sourceAnchor), source));
}

function main() {
  const { sourceRoot } = parseArgs(process.argv.slice(2));
  const prefabFile = path.join(sourceRoot, 'tools/assetripper/export/ExportedProject/Assets/GameObject/Fake_Player.prefab');
  const prefab = parsePrefab(prefabFile);
  const { file: rigFile, document: rig } = findRigMetadata();
  const headRest = restOf(rig.views.S, 'HeadSprite');
  if (!headRest) throw new Error('S HeadSprite rest missing');

  const findTransform = name => {
    for (const [id] of prefab.transforms) {
      if (prefab.nameOf(id) === name) return id;
    }
    return null;
  };
  // There are FrontView and SideView hierarchies with identical child names;
  // pick the transform whose ancestry contains SideView.
  const sideViewRoot = findTransform('SideView');
  if (!sideViewRoot) throw new Error('SideView transform missing');
  const underSideView = id => {
    const seen = new Set();
    let current = id;
    while (current && prefab.transforms.has(current) && !seen.has(current)) {
      if (current === sideViewRoot) return true;
      seen.add(current);
      current = prefab.transforms.get(current).father;
    }
    return false;
  };
  const sideTransform = name => {
    for (const [id] of prefab.transforms) {
      if (prefab.nameOf(id) === name && underSideView(id)) return id;
    }
    return null;
  };

  const headTransform = sideTransform('HeadSprite');
  const headPrefab = headTransform ? prefab.worldMatrix(headTransform) : null;
  if (!headPrefab) throw new Error('SideView HeadSprite transform missing');
  let headPrefabInverse;
  try {
    headPrefabInverse = invert(headPrefab);
  } catch (error) {
    throw new Error(`headPrefab ${JSON.stringify(headPrefab)}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const fixes = {};
  const details = [];
  for (const node of FACE_NODES) {
    const transformId = sideTransform(node);
    if (!transformId) {
      details.push({ node, action: 'skipped', reason: 'missing SideView transform' });
      continue;
    }
    const currentRest = restOf(rig.views.S, node) ?? synthesisedRest(rig.views, node);
    if (!currentRest) {
      details.push({ node, action: 'skipped', reason: 'missing current rest' });
      continue;
    }
    const spritePrefab = prefab.worldMatrix(transformId);
    const corrected = multiply(headRest, multiply(headPrefabInverse, spritePrefab));
    let fix;
    try {
      fix = multiply(invert(currentRest), corrected);
    } catch (error) {
      throw new Error(`${node} currentRest ${JSON.stringify(currentRest)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const rounded = fix.map(round6);
    fixes[node] = rounded;
    const deltaPx = [
      Number(((corrected[2] - currentRest[2]) * PPU).toFixed(2)),
      Number(((corrected[5] - currentRest[5]) * PPU).toFixed(2)),
    ];
    details.push({
      node,
      action: Math.hypot(deltaPx[0], deltaPx[1]) <= 0.5 ? 'identity' : 'applied',
      currentRest: currentRest.map(round6),
      correctedRest: corrected.map(round6),
      prefabSrc: [
        Number((CAMERA_X + spritePrefab[2] * PPU).toFixed(2)),
        Number((CAMERA_Y - spritePrefab[5] * PPU).toFixed(2)),
      ],
      deltaPx,
      fix: rounded,
    });
  }

  const ordered = Object.fromEntries(Object.keys(fixes).sort().map(key => [key, fixes[key]]));
  const runtimeSource = [
    '/**',
    ' * Generated by client/scripts/generate-s-face-fixes.mjs.',
    ' * Do not edit by hand: re-run the script against the original game assets.',
    ' * Head-relative SideView socket corrections for facial/accessory nodes.',
    ' * Applied to S-view part matrices as animated * inv(rest) * correctedRest.',
    ' */',
    "import type { AffineMatrix } from './types';",
    '',
    `export const S_FACE_FIXES: Readonly<Record<string, AffineMatrix>> = ${JSON.stringify(ordered, null, 2)};`,
    '',
  ].join('\n');
  mkdirSync(path.dirname(RUNTIME_OUTPUT), { recursive: true });
  mkdirSync(path.dirname(REPORT_OUTPUT), { recursive: true });
  writeFileSync(RUNTIME_OUTPUT, runtimeSource);
  writeFileSync(REPORT_OUTPUT, `${JSON.stringify({
    schemaVersion: 1,
    generatedFrom: sourceRoot.replaceAll('\\', '/'),
    rigMetadata: rigFile,
    ppu: PPU,
    details,
  }, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({
    runtime: RUNTIME_OUTPUT,
    report: REPORT_OUTPUT,
    applied: details.filter(detail => detail.action === 'applied').map(detail => [detail.node, detail.deltaPx]),
  })}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
