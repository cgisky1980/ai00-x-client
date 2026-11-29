import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const clientRoot = path.resolve(here, '..', '..');
const curatedPath = path.join(clientRoot, 'packages', 'aa-avatar-packs', 'curated-actions.json');

function readBody(request: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function studioApi(): Plugin {
  return {
    name: 'avatar-action-studio-api',
    configureServer(server) {
      server.middlewares.use('/api/curated', async (request, response) => {
        if (request.method !== 'POST') {
          response.statusCode = 405;
          response.end('POST only');
          return;
        }
        try {
          const body = JSON.parse(await readBody(request)) as { actions?: unknown };
          const actions = Array.isArray(body.actions)
            ? body.actions.filter((value): value is string => typeof value === 'string')
            : [];
          await mkdir(path.dirname(curatedPath), { recursive: true });
          await writeFile(curatedPath, `${JSON.stringify({ actions: [...new Set(actions)].sort() }, null, 2)}\n`);
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify({ ok: true, file: curatedPath, count: actions.length }));
        } catch (error) {
          response.statusCode = 500;
          response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
        }
      });

      server.middlewares.use('/api/apply', async (_request, response) => {
        try {
          const { stdout, stderr } = await execFileAsync(
            'pnpm',
            ['--dir', 'packages/aa-avatar-packs', 'run', 'apply:actions'],
            { cwd: clientRoot, shell: true, maxBuffer: 16 * 1024 * 1024 },
          );
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify({ ok: true, stdout, stderr }));
        } catch (error) {
          response.statusCode = 500;
          response.setHeader('Content-Type', 'application/json');
          response.end(JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), studioApi()],
  server: {
    port: 5201,
    strictPort: true,
    fs: { allow: [clientRoot] },
  },
  resolve: {
    dedupe: ['react', 'react-dom', 'pixi.js'],
  },
});
