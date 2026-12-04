import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const destinations = ['src/web-ui/public/avatar', 'src/loader-ui/public/avatar', 'src/underlay-ui/public/avatar'];

// App builds consume the prepared bootstrap shipped with each entry point.
if (process.argv.includes('--verify')) {
  for (const destination of destinations) {
    const directory = path.join(root, destination);
    const archive = await readFile(path.join(directory, 'avatar-bootstrap.zip'));
    const release = JSON.parse(await readFile(path.join(directory, 'avatar-bootstrap-release.json'), 'utf8'));
    const digest = `sha256:${createHash('sha256').update(archive).digest('hex')}`;
    if (release.schemaVersion !== 1 || release.digest !== digest || release.bytes !== archive.byteLength) {
      throw new Error(`Avatar bootstrap archive does not match its release descriptor in ${destination}`);
    }
  }
  process.exit(0);
}

const archivePath = path.join(root, 'dist', 'avatar-bootstrap.zip');
const bytes = await readFile(archivePath);
const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const reportPath = path.join(root, 'packages', 'aa-avatar-packs', 'reports', 'build.json');
const report = JSON.parse(await readFile(reportPath, 'utf8'));
if (report?.bootstrap?.archive?.digest !== digest) {
  throw new Error('Avatar bootstrap archive does not match the pack build report; rebuild the packs first');
}
const release = {
  schemaVersion: 1,
  digest,
  bytes: bytes.byteLength,
  files: report.bootstrap.archive.files,
};
const descriptor = `${JSON.stringify(release, null, 2)}\n`;
for (const destination of destinations) {
  const directory = path.join(root, destination);
  await mkdir(directory, { recursive: true });
  await copyFile(archivePath, path.join(directory, 'avatar-bootstrap.zip'));
  await writeFile(path.join(directory, 'avatar-bootstrap-release.json'), descriptor);
}
process.stdout.write(`${JSON.stringify(release)}\n`);
