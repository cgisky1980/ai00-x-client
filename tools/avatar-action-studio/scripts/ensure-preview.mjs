import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = path.join(root, 'public', 'avatar-preview', 'avatar', 'avatar-bootstrap.zip');
if (!existsSync(bundle)) {
  console.error([
    '[avatar-action-studio] 缺少全量动作预览包：',
    `  ${bundle}`,
    '请先在 client 目录运行：',
    '  pnpm --dir packages/aa-avatar-packs run build:preview',
  ].join('\n'));
  process.exit(1);
}
console.log('[avatar-action-studio] preview bundle ready');
