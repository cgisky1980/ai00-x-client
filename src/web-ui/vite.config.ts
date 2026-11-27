import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { createRequire } from "module";
import { versionInjectionPlugin } from "./vite.config.version-plugin";
// file-viewer（交付物预览内核）：自动发现已装 preset 并拷贝 Worker/WASM/字体资产
import { fileViewerRenderers } from "@file-viewer/vite-plugin";

const require = createRequire(import.meta.url);
// 本地端口唯一来源：packages/shared/server-endpoints.json（与 Rust/TS 由同一脚本生成）
const { localPorts } = require("../../packages/shared/server-endpoints.json");

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  const isProduction = mode === 'production' || (command === 'build' && mode !== 'development');
  
  return {
    plugins: [
      react(),
      versionInjectionPlugin(),
      fileViewerRenderers({ copyAssets: true }),
    ],

    base: '/main/',

    // Path resolution
    resolve: {
      dedupe: ['react', 'react-dom', 'pixi.js'],
      alias: {
        "@": path.resolve(__dirname, "./src"),
        "@/shared": path.resolve(__dirname, "./src/shared"),
        "@/core": path.resolve(__dirname, "./src/core"),
        "@/tools": path.resolve(__dirname, "./src/tools"),
        "@/hooks": path.resolve(__dirname, "./src/hooks"),
        "@/styles": path.resolve(__dirname, "./src/component-library/styles"),
        "@/types": path.resolve(__dirname, "./src/shared/types"),
        "@/utils": path.resolve(__dirname, "./src/shared/utils"),
        "@components": path.resolve(__dirname, "./src/component-library/components"),
      },
    },

  css: {
    preprocessorOptions: {
      scss: {
        // SCSS preprocessing options (sourcemap is controlled by build.sourcemap)
      },
    },
    // dev mode enabled, release mode disabled
    devSourcemap: !isProduction,
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: localPorts.webUiDev,
    // Tauri devUrl is fixed to http://localhost:1422.
    // If Vite silently falls back to another port, the desktop webview stays blank.
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: {
      protocol: "ws",
      host: host || "127.0.0.1",
      port: localPorts.webUiHmr,
    },
    // Dev proxy → Salvo（注:fetchWithAuth 用绝对 URL,proxy 主要用于配置一致性）
    proxy: {
      // 会员 API → Salvo（重写 Origin 绕过 CSRF 白名单）
      '/ai00-s': {
        target: `http://localhost:${localPorts.ai00Salvo}`,
        changeOrigin: true,
        headers: {
          Origin: 'http://localhost:3000',
        },
      },
      // Rust API → Salvo（access/refresh token + 401 拦截器路径）
      '/api/v1': {
        target: `http://localhost:${localPorts.ai00Salvo}`,
        changeOrigin: true,
        headers: {
          Origin: 'http://localhost:3000',
        },
      },
    },
    // Allow access to workspace root for dependencies like monaco-editor
    fs: {
      allow: [
        path.resolve(__dirname, '../../'), // Workspace root
      ],
    },
    watch: {
      // 3. tell Vite to ignore watching `src-tauri` and `apps`
      ignored: ["**/src-tauri/**", "**/apps/**"],
      // Increase polling interval for stability (especially on Windows)
      usePolling: true,
      interval: 100,
    },
  },

  // Optimize dependency pre-building
  optimizeDeps: {
    // Exclude dependencies that need to be dynamically loaded
    exclude: [
      // workspace 源码包必须排除：预构建(esbuild)会丢弃包内组件的 .scss 副作用导入，
      // 导致 dev 下 design-system 组件样式整体丢失（按钮裸奔）。
      '@ai00-x/design-system',
      '@ai00-x/shared',
      'aa-avatar-contracts',
      'aa-avatar-runtime',
      'aa-avatar-installer',
      'aa-avatar-editor',
      'aa-avatar-host',
      // Preserve the encoder's bundled WASM asset URLs instead of pre-bundling them.
      '@jsquash/webp',
    ],
    // Force pre-building dependencies
    // Resolve Vite 7 and React 18 compatibility issues
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'mermaid',
      'mermaid/dist/mermaid.esm.min.mjs',
      // @ai00-x/vditor 是 UMD 产物（packages/vditor/dist/index.js，无 ESM export default）。
      // build 靠 commonjsOptions 转换，但 dev 必须靠 optimizeDeps 预构建做 CJS→ESM，
      // 否则 Vite dev 原生 ESM 加载报 "does not provide an export named 'default'"，
      // 导致所有新窗口（音乐/桌宠等）加载失败。
      '@ai00-x/vditor',
    ],
  },

  // Build options
  build: {
    // Enable CSS code splitting
    cssCodeSplit: true,
    // workspace 链接包（如 @ai00-x/vditor，UMD 产物在 packages/ 下、不在 node_modules）
    // 默认不被 commonjs 插件转换 → rollup 按 ESM 解析 UMD 报 "default is not exported"。
    // 显式纳入转换范围。
    commonjsOptions: {
      include: [/node_modules/, /packages[/]+/],
    },
    // release version disable sourcemap, dev/debug version enable
    sourcemap: !isProduction,
    // Output to the project root directory dist/main/
    outDir: '../../dist/main',
    // Empty the output directory
    emptyOutDir: true,
    // 禁用 modulePreload — 避免初始加载 12.6MB JS 文件
    // 懒加载的 chunk 会在实际使用时才下载
    modulePreload: false,
    // Multi-page application: main app + community window + tasks window + design
    // （原 preview.html 壁纸预览窗口已于 2026-09-12 移除，后期做壁纸 agent 时重建）
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        community: path.resolve(__dirname, 'community.html'),
        settings: path.resolve(__dirname, 'settings.html'),
        music: path.resolve(__dirname, 'music.html'),
        workbench: path.resolve(__dirname, 'workbench.html'),
        design: path.resolve(__dirname, 'design.html'),
      },
      // v9 重构：原 webtorrent external 配置已移除。
      // P2P 改用 Tauri 命令调用 Rust fx-torrent，前端不再依赖 webtorrent npm 包。
    },
  }
  };
});
