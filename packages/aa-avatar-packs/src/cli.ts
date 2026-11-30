import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { PackRef } from 'aa-avatar-contracts';
import { jsonBytes } from './identity.js';
import { ImageBuilder } from './images.js';
import { buildPacks } from './packs.js';
import { loadSource, packageRoot } from './source.js';
import { archiveBootstrap, assertBootstrapCoverage, compareTrees, validateOutput } from './validate.js';

interface Options {
  command: 'build' | 'import' | 'validate';
  sourceRoot?: string;
  output?: string;
  all: boolean;
  compare?: string;
  target: 'all' | 'bootstrap' | 'registry';
}

function usage(): string {
  return [
    'Ai00-X avatar pack CLI',
    '  build --source-root <dir> [--output <package-content-dir>] [--target all|bootstrap|registry] [--compare <dir>]',
    '  bootstrap target also writes a deterministic dist/avatar-bootstrap.zip and enforces 64 MiB ZIP / 256 MiB decoded budgets.',
    '  import --source-root <dir>',
    '  validate --all [--output <package-content-dir>]',
    'Source files are read only from the frozen whitelist; --source-root is never hardcoded.',
  ].join('\n');
}

function parse(args: string[]): Options {
  const command = args[0] ?? 'build';
  if (command !== 'build' && command !== 'import' && command !== 'validate') throw new Error(usage());
  const options: Options = { command, all: false, target: 'all' };
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (argument === '--source-root' && value) options.sourceRoot = value;
    else if (argument === '--output' && value) options.output = value;
    else if (argument === '--compare' && value) options.compare = value;
    else if (argument === '--target' && value && ['all', 'bootstrap', 'registry'].includes(value)) options.target = value as Options['target'];
    else if (argument === '--all') options.all = true;
    else if (argument === '--help' || argument === '-h') throw new Error(usage());
    else throw new Error(`Unknown or incomplete argument: ${argument}\n${usage()}`);
    if (value && argument !== '--all') index += 1;
  }
  if ((options.command === 'build' || options.command === 'import') && !options.sourceRoot) throw new Error('--source-root is required');
  return options;
}

function allowedOutput(value: string): string {
  const root = packageRoot();
  const output = path.resolve(value);
  for (const allowed of [path.join(root, 'content'), path.resolve(root, '..', '..', 'dist')]) {
    const relative = path.relative(allowed, output);
    if (relative && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) return output;
  }
  throw new Error(`Output must be below ${path.join(root, 'content')} or client/dist`);
}

async function report(name: string, value: unknown): Promise<string> {
  const directory = path.join(packageRoot(), 'reports');
  await mkdir(directory, { recursive: true });
  const destination = path.join(directory, name);
  await writeFile(destination, jsonBytes(value));
  return destination.replaceAll('\\', '/');
}

async function exportSelection(output: string, target: 'bootstrap' | 'registry'): Promise<string> {
  const registry = JSON.parse(await readFile(path.join(output, 'registry.json'), 'utf8')) as {
    packs: Array<{ path: string; bootstrap: boolean; ref: PackRef }>;
  };
  const bootstrap = target === 'bootstrap'
    ? JSON.parse(await readFile(path.join(output, 'bootstrap.json'), 'utf8')) as { packs: PackRef[]; graph: PackRef[] }
    : undefined;
  if (bootstrap) assertBootstrapCoverage(registry, bootstrap);
  const selected = target === 'registry' ? registry.packs : registry.packs.filter((pack) => pack.bootstrap);
  const destination = path.resolve(packageRoot(), '..', '..', 'dist', target === 'bootstrap' ? 'avatar-bootstrap' : 'aa-avatar-registry');
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  await copyFile(path.join(output, 'registry.json'), path.join(destination, 'registry.json'));
  if (target === 'bootstrap') {
    await copyFile(path.join(output, 'bootstrap.json'), path.join(destination, 'bootstrap.json'));
    await copyFile(path.join(output, 'selection.json'), path.join(destination, 'selection.json'));
  }
  for (const pack of selected) {
    const relativeDirectory = path.posix.dirname(pack.path);
    await mkdir(path.join(destination, relativeDirectory), { recursive: true });
    await copyFile(path.join(output, pack.path), path.join(destination, pack.path));
    // Per-pack metadata is already pooled by digest in metadata/. Do not ship a duplicate copy.
  }
  if (target === 'bootstrap') {
    const bootstrap = JSON.parse(await readFile(path.join(output, 'bootstrap.json'), 'utf8')) as { blobs: string[] };
    for (const blob of bootstrap.blobs) {
      await mkdir(path.dirname(path.join(destination, blob)), { recursive: true });
      await copyFile(path.join(output, blob), path.join(destination, blob));
    }
  }
  return destination.replaceAll('\\', '/');
}

async function main(): Promise<void> {
  const options = parse(process.argv.slice(2));
  if (options.command === 'validate') {
    const output = options.output ? allowedOutput(options.output) : path.join(packageRoot(), 'content', 'aa-avatar');
    const validation = await validateOutput(output);
    const reportPath = await report('validation.json', validation);
    process.stdout.write(`${JSON.stringify(validation.counts)}\n${reportPath}\n`);
    if (!validation.ok) {
      process.stderr.write(`${validation.errors.slice(0, 30).join('\n')}\n`);
      process.exitCode = 1;
    }
    return;
  }
  const loaded = await loadSource(options.sourceRoot as string);
  const auditPath = await report('source-audit.json', loaded.audit);
  if (options.command === 'import') {
    process.stdout.write(`${JSON.stringify(loaded.audit.counts)}\n${auditPath}\n`);
    return;
  }
  const output = allowedOutput(options.output ?? path.join(packageRoot(), 'content', 'aa-avatar'));
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const images = new ImageBuilder(loaded.root, loaded.whitelist, output);
  const result = await buildPacks(loaded.data, images, output);
  const compressionPath = await report('image-compression.json', result.images);
  const validation = await validateOutput(output);
  const validationPath = await report('validation.json', validation);
  let determinism;
  if (options.compare) {
    const compareRoot = allowedOutput(options.compare);
    determinism = await compareTrees(output, compareRoot);
    await report('determinism.json', determinism);
  }
  let exported: string | undefined;
  let archive;
  if (options.target !== 'all') {
    exported = await exportSelection(output, options.target);
    if (options.target === 'bootstrap') archive = await archiveBootstrap(exported);
  }
  const buildReport = {
    schemaVersion: 1, outputRoot: output.replaceAll('\\', '/'), target: options.target,
    sourceCounts: loaded.audit.counts, packCounts: validation.counts,
    compression: result.images.textures, thumbnails: result.images.thumbnails,
    bootstrap: { packs: result.bootstrap.packs.length, blobs: result.bootstrap.blobs.length, ...(archive ? { archive } : {}) },
    reports: { sourceAudit: auditPath, compression: compressionPath, validation: validationPath },
    validationErrors: validation.errors, ...(determinism === undefined ? {} : { determinism }),
  };
  await report('build.json', buildReport);
  process.stdout.write(`${JSON.stringify({ ...buildReport, exported })}\n`);
  if (!validation.ok || determinism?.equal === false || archive?.withinBudget === false) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
