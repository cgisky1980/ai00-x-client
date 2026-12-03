/**
 * 音乐创作工作台插件 bundle 构建配置。
 *
 * 产物直接写入 `plugins/music-workbench/ui/`：
 * - `music-workbench.js`（单文件 ESM，React/i18n/编辑器全部内联）
 * - `music-workbench.css`
 *
 * 独立于主应用构建：插件页面由内嵌服务器按插件目录提供，不进入 main.zip。
 */

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],

  // 插件目录只放 bundle：不复制 web-ui/public（avatar/fonts/monaco 等应用资产）。
  publicDir: false,

  base: './',

  // 插件 bundle 在浏览器 ESM 环境运行，没有 Node 的 process/global。
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    'process.env': '{}',
    global: 'globalThis',
  },

  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      // 精确匹配：只暴露 design-system web 组件，跳过 Markdown/CodeEditor
      //（mermaid/monaco）等插件 bundle 不需要的重依赖。
      {
        find: /^@\/component-library$/,
        replacement: path.resolve(__dirname, 'src/music-workbench-component-library.ts'),
      },

      { find: '@/shared', replacement: path.resolve(__dirname, './src/shared') },
      { find: '@/core', replacement: path.resolve(__dirname, './src/core') },
      { find: '@/tools', replacement: path.resolve(__dirname, './src/tools') },
      { find: '@/hooks', replacement: path.resolve(__dirname, './src/hooks') },
      { find: '@/styles', replacement: path.resolve(__dirname, './src/component-library/styles') },
      { find: '@/types', replacement: path.resolve(__dirname, './src/shared/types') },
      { find: '@/utils', replacement: path.resolve(__dirname, './src/shared/utils') },
      { find: '@components', replacement: path.resolve(__dirname, './src/component-library/components') },
      { find: '@', replacement: path.resolve(__dirname, './src') },
    ],
  },

  build: {
    outDir: '../../../plugins/music-workbench/ui',
    emptyOutDir: false,
    sourcemap: false,
    cssCodeSplit: false,
    // 字体/图片等资产全部内联，避免插件目录出现相对资产路径。
    assetsInlineLimit: () => true,
    lib: {
      entry: path.resolve(__dirname, 'src/music-workbench-plugin.tsx'),
      formats: ['es'],
      fileName: () => 'music-workbench.js',
      cssFileName: 'music-workbench',
    },
    rollupOptions: {
      output: {
        // lazy 编辑器（Quick/Track/Remix）合并进单文件，插件目录不散落 chunk。
        inlineDynamicImports: true,
      },
    },
  },
});
