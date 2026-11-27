import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      pixi: fileURLToPath(new URL('../../packages/aa-avatar-runtime/node_modules/pixi.js/lib/index.mjs', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
  },
});
