# AGENTS.md

## Project Overview

Ai00-X is an AI agent-driven programming environment built with Rust and TypeScript, using Desktop architecture sharing a common core library.

### Architecture Layers

```
src/
├── crates/events/         # Event definitions (platform-agnostic)
├── crates/ai-adapters/    # AI client adapters (Anthropic/OpenAI/Gemini)
├── crates/core/           # Core business logic (95%+ code reuse)
│   ├── util/              # Utilities layer (errors, types, process mgmt)
│   ├── infrastructure/    # Infrastructure layer (AI client, storage, events, filesystem)
│   ├── service/           # Service layer (workspace, config, Git, MCP, LSP, SSH...)
│   ├── routing/           # Smart routing (SmartRouter: R0-R3 classification + tier model mapping)
│   ├── websearch.rs       # Web search client (AnySearch primary + SearXNG fallback)
│   └── miniapp/           # MiniApp runtime (JS Worker, export, permissions)
├── crates/transport/      # Transport adapters (Tauri)
├── crates/webdriver/      # WebDriver implementation (browser automation)
├── apps/desktop/          # Tauri 2.0 desktop app
├── web-ui/                # React frontend
├── underlay-ui/           # Desktop pet / underlying UI
└── loader-ui/             # Loader UI
```

### Key Design Principles

1. **Dependency Injection** - Services receive dependencies via constructors
2. **EventEmitter Pattern** - Use `Arc<dyn EventEmitter>` not `AppHandle`
3. **TransportAdapter Pattern** - Abstract communication across platforms
4. **Platform Agnostic Core** - No platform-specific dependencies in core

### Tech Stack

- **Backend**: Rust 2021, Tokio, Tauri 2.0, Axum, Salvo
- **Frontend**: React 18, TypeScript, Vite, Zustand, SCSS
- **Package Manager**: pnpm (monorepo via workspace)

## Development Commands

**重要提示**：桌面客户端通过统一 API 与 Ai00-Salvo 后端通信。后端源码为私有仓库，不包含在本公开仓库中。启动桌面应用前，请先部署并启动 Ai00-Salvo 服务，并配置客户端连接（含 `AI00_S_INTERNAL_TOKEN` 环境变量，用于 CSRF 豁免）。

```bash
# Desktop
pnpm run desktop:dev             # Dev mode (web + Rust HMR)
pnpm run desktop:dev:raw         # Raw tauri dev (no wrapper script)

# Desktop build
pnpm run desktop:build           # Production build
pnpm run desktop:build:fast      # Quick build (debug, no bundle)
pnpm run desktop:build:exe       # Windows exe
pnpm run desktop:build:nsis      # Windows NSIS installer

# Frontend
pnpm run dev:web                 # Pure web dev
pnpm run build:web               # Build web
pnpm run lint:web                # ESLint
pnpm run lint:web:fix            # Auto-fix
pnpm run type-check:web          # TypeScript type checking

# E2E testing
pnpm run e2e:test                # All E2E tests
pnpm run e2e:test:l0             # Level 0 (basic)
pnpm run e2e:test:l0:all         # Level 0 all
pnpm run e2e:test:l1             # Level 1
pnpm run e2e:test:smoke          # Smoke test
pnpm run e2e:test:chat           # Chat flow test

# MiniApp builds
pnpm run build:all               # web + loader + zip

# Desktop packaging (NSIS on Windows)
pnpm run desktop:build:nsis      # Windows NSIS installer

# Rust commands (always use --release for builds/tests)
cargo fmt --all                          # Format code
cargo clippy --all-targets -- -D warnings # Lint check (see Code Quality rules)
cargo check --release                    # Quick compile check
cargo build --release                    # Production build
cargo run --release                      # Run in release mode
cargo test --release -p ai00-x-core      # Run core tests
cargo test --release -p ai00-x-desktop   # Run desktop tests
cargo test --release -p ai00-x-relay     # Run relay tests
cargo test --release --all               # Run all tests
```

### Desktop Dev Workflow（快速循环，必读）

**改前端 ≠ 重编 Rust**：前端资产（main.zip / loader.zip / underlay.zip）是运行时从 exe 旁边读取的（`src/apps/desktop/src/zip_serve.rs`，优先 exe 同目录），不嵌入 exe。`desktop:build` 全量（重链 168MB exe + MSI/NSIS + 签名，5–10 分钟）只在**发布安装包**时需要。

**前端改动快速循环（~1.5 分钟）**：

```powershell
pnpm run build:web:quick                              # Vditor(增量跳过) + vite build（~80s）
node scripts/zip-dir.mjs dist/main dist/main.zip     # 重打 zip（~7s）
copy dist\main.zip target\release\main.zip           # 替换 exe 旁资产
# 重启客户端（zip 为 Lazy 缓存，必须重启才生效）
```

分段耗时参考（实测）：`lint:style` 5s → `type-check:web` 20s → `build:vditor` 增量跳过 4s（全量 23s）→ `vite build` 76s → `verify:monaco-assets` 2s。完整 `build:web` 约 135s（含 prebuild 的 copy-assets / generate-all）。

硬性注意：
1. **编译/链接前必须先关闭客户端进程**（Windows exe 占用导致链接失败）。
2. **`packages/vditor/dist/` 是被 gitignore 的构建产物**（`.gitignore: **/dist`），webpack 的 `CleanWebpackPlugin` 每次构建先清空 dist，再靠 `CopyPlugin` 从 `src/js/` 拷回 387+ 个运行时资源。**若构建被中断，`dist/js/` 会留下空目录**，vite 随后在 `@ai00-x/vditor/dist/js/lute/lute.min.js?url` 上解析失败——症状是"跑很久然后构建失败"，极易误判为前端变慢。
   - 预防：用 `pnpm run build:vditor`（`scripts/build-vditor-guard.mjs`）代替裸 `webpack`，它会在构建前检查关键产物、缺失则重建、重建后仍缺则立即报错。
   - 强制重建：`pnpm run build:vditor:force`。
3. dev 运行若报 `llama.dll not found`（TTS/模型初始化失败）：把 `client\.llama-build\bin\Release\` 的 llama/llama-common/ggml*/qwen3_fa/mtmd dll 复制到 `target\release\runtime\llama\<版本>-cuda-12.4\`，ggml*/qwen3_fa 另复制到 `runtime\gguf\`。
4. 进程"静默退出"（无崩溃日志/事件记录）= panic hook `process::exit(1)`；抓法：前台启动重定向 stderr + `RUST_BACKTRACE=1`，panic 会打 `[PANIC] file:line:col: message`。WER LocalDumps 对主动 exit 无效。约束：`rwkv_llm.rs` 推理池线程是 `std::thread::spawn`（无 tokio 上下文），禁止调用 `block_on`/`tokio::time::*`。
5. **"启动后进程就消失"多半不是崩溃，是单实例机制**：Tauri single-instance 下新实例检测到已有实例，把参数转给它后自己 `exit(0)`。判断存活别看自己启动的 pid，用 `tasklist /FI "IMAGENAME eq ai00-x-desktop.exe"` 找真正的实例（其窗口含 `com.ai00-x.desktop-siw`）。
   - GUI 子系统 exe 不 attach console，`> log 2>&1` 恒为 0 字节，别指望它。要日志用环境变量 `AI00_X_LOG_DIR=<path>` 覆盖（见 `src/apps/desktop/src/logging.rs`）。
   - 命令行启动想不被回收：Python `subprocess.Popen(..., creationflags=0x00000008|0x00000200)`（DETACHED_PROCESS）。
6. WebView2 弹 `msedgewebview2 has stopped working` / `Error launching CrashSender.exe`：多为 Runtime 自动升级后旧缓存不兼容。**修法**：重命名 `%LOCALAPPDATA%\com.ai00-x.desktop\EBWebView`（如加 `.bak-<日期>`），客户端会自动重建。
   - 主窗口 label 是 **`loader`**（title "Ai00-X"），不是 `main`（`main` 只是 vite entry 名）。客户端正常运行时主窗口关闭，只留 overlay 浮层（title 为空格、铺满显示器）+ `siw` 单实例窗口。

### 客户端启动 / 重启（Agent 实机验证，必读）

改完 Rust 要实机验证时按下面流程启动（release exe 在 `client/target/release/ai00-x-desktop.exe`）：

1. **先关旧进程**（Windows 会锁 exe，编译/链接也会失败）：
   ```powershell
   taskkill /IM ai00-x-desktop.exe /F
   ```
2. **用计划任务脱离工具会话启动**。工具里直接 `Start-Process` 起的进程会随命令结束被回收（表现为"启动后进程消失"，不是崩溃）；schtasks 可脱离：
   ```powershell
   # 启动包装脚本（不存在时创建）：%TEMP%\ai00x-launch.cmd
   #   @echo off
   #   set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223
   #   start "" "C:\work\ai00-x-dev\client\target\release\ai00-x-desktop.exe"
   schtasks /create /tn Ai00XDevLaunch /tr "$env:TEMP\ai00x-launch.cmd" /sc once /st 23:59 /f
   schtasks /run /tn Ai00XDevLaunch
   schtasks /delete /tn Ai00XDevLaunch /f
   ```
   - `/tr` 直接指向 `.cmd` 文件，**不要**写 `cmd /c ...`（工具命令过滤器会拦截）；
   - 需要看日志时在 `.cmd` 里加 `set AI00_X_LOG_DIR=<目录>`（默认日志在 `<exe_dir>/data/logs/<时间戳>/ai.log`）。
3. **等待并确认**（约 20-25 秒）：
   ```powershell
   tasklist | findstr /i ai00-x-desktop        # 进程存在
   node test/cdp-drive.mjs targets             # CDP 9223 出现 /main/ 页面
   ```
   - 单实例机制下进程已在运行：新实例会 exit(0)，判存活以 `tasklist` 的实际实例为准；
   - 前端资产（main.zip/loader.zip/underlay.zip）是 Lazy 缓存，**替换后必须重启**才生效。
4. **CDP 调试（9223）**：常用 `node test/cdp-drive.mjs targets | eval-main "<expr>" | eval-at workbench.html "<expr>"`；长表达式先写进 `test/*.txt` 再 `eval-main (Get-Content <file> -Raw)`。
5. **本地 RWKV 预热**：工作台首次发话会上报 `agent` 上下文并自动预热主模型（~9-11s，与 DSH 编排并行）；可用 `invoke('vram_list_engines')` 看 `rwkv-llm.resident`，或日志里的 `agent context active, preloading local model`。
6. **调试模式（窗口读取 Vite dev server，前端 HMR）**：
   ```powershell
   pnpm --dir src/web-ui dev     # vite：http://127.0.0.1:1422/main/（strictPort，必须常驻）
   # 另一个进程用带 AI00_X_DEV_MODE=1 的启动脚本拉起客户端（参考 %TEMP%\ai00x-launch-dev.cmd）
   ```
   - `AI00_X_DEV_MODE=1` 时 `local_web_origin()`（core `server_endpoints.rs`）返回 1422，主窗口/工作台 URL 变成 `http://127.0.0.1:1422/main/<page>.html`，改前端即热更新；可选 `AI00_X_OPEN_DEVTOOLS=1` 自动开 DevTools。
   - loader 仍由内嵌 2100 提供（与正式一致），只有主窗口/工作台走 Vite。
   - Vite 首次启动会 "Re-optimizing dependencies" 并自动整页 reload；工作台首次打开可能白屏十几秒（模块图编译），属正常。
   - 注意：Vite 进程必须常驻（工具会话的后台命令结束会被回收），断掉后窗口刷新即 404。要脱离工具会话常驻，把上面命令写进 `%TEMP%\ai00x-vite-dev.cmd`（输出重定向到 `target/vite-dev.log`）再用 schtasks 跑一次（同第 2 步）。



### 服务器环境（2026-08-28 起）

| 环境 | 地址 | 机器 |
|------|------|------|
| 正式 | https://app.ai00-x.com | 新机 103.143.231.160 |
| 测试 | https://ai00-x.com | 老机 101.132.79.234 |

客户端设置 → AI 模型 → 「服务器切换」一键切换（写 `app.ai00_s_base_url`，web-ui 即时生效）。默认兜底地址 = 正式，来源 `packages/shared/server-endpoints.json`（改后跑 `node scripts/generate-endpoints.cjs` 重新生成 TS + Rust）。发布流水线：先部署测试服（老机）验证，人工确认后发生产——见 `server/deploy/publish.ps1`。

### E2E Test Details

E2E tests live in `tests/e2e/`, built on WebDriverIO + Tauri integration.
- Page objects: `tests/e2e/page-objects/`
- Specs: `tests/e2e/specs/`
- Helpers: `tests/e2e/helpers/`
- Config: `tests/e2e/config/`
- Fixtures: `tests/e2e/fixtures/`

See `tests/e2e/E2E-TESTING-GUIDE.md` for complete details.

## Critical Rules

### Code Quality Standards

#### General Development Rules

1. **Build Configuration**: Always use release mode for Rust builds
   - `cargo run --release` instead of `cargo run`
   - `cargo build --release` instead of `cargo build`
   - Debug mode (`cargo build`) only for quick syntax checks during development

2. **Iterative Development**: Follow "small steps, quick iterations" principle
   - Complete one logical change at a time
   - Verify each step before moving to the next
   - Commit only when a complete, working feature/fix is done
   - Avoid large, monolithic changes spanning multiple unrelated areas

3. **Testing Discipline**
   - Do NOT create test files haphazardly
   - All test files must be placed in the `tests/` directory
   - Clean up test files AND any generated artifacts (logs, temp files, build outputs) after testing
   - Use existing test infrastructure (`tests/e2e/`, `#[cfg(test)]` modules) when possible
   - Prefer inline unit tests (`#[test]` in source) over separate test files for Rust

4. **Reference Directory**
   - Project reference materials are stored in `参考/` directory
   - Important project information, library references, and design documents reside here
   - After completing major milestones or significant changes, document key decisions and findings in `参考/` for future maintenance
   - Check `参考/` first before starting major features to understand existing context

5. **Python Environment**
   - Use `uv` exclusively for Python package management
   - NEVER use `pip` directly
   - Use `uv add`, `uv remove`, `uv run`, `uv pip install` (if needed) for all Python operations

---

#### Rust Project Quality Rules

**Mandatory Checks (run regularly, fix ALL errors and warnings):**

1. **Formatting**: Run `cargo fmt --all` before committing
   - Config: Uses default rustfmt (2021 edition)
   - Ensures consistent code style across the codebase

2. **Linting**: Run `cargo clippy --all-targets --all-features -- -D warnings`
   - **Core anti-pattern lints** (always enforced, treat as errors):
     - `unwrap_used` - Use proper error handling with `?` or `expect()` with descriptive messages
     - `expect_used` - Only use when absolutely certain; prefer `?` for error propagation
     - `panic` - Avoid in production code; use `Result` type instead
     - `todo!()` / `unimplemented!()` - Must be resolved before merging
     - `dbg!()` macro - Must be removed before committing (use proper logging instead)
     - `print_stdout` / `print_stderr` - Use the `log` crate macros instead
   - **Strict lint set** (pedantic/nursery/cargo): Enable selectively via environment variable for focused improvements, not all at once to avoid error avalanches
   - **Test code exception**: Test modules may use `#[allow(clippy::unwrap_used)]` for convenience, but document why
   - Fix warnings in priority order: address highest-count lints first with representative samples, then batch-fix patterns

3. **Error Handling Best Practices**
   - Use `thiserror` for library error types, `anyhow` for application binaries
   - Propagate errors with `?` operator; avoid swallowing errors
   - Provide context when converting errors (use `.context()` from anyhow)
   - Never use empty `catch_unwind` or ignore `Result` values without explicit `let _ =`

4. **Type Safety**
   - Avoid `as` casts for numeric conversions; use `try_from()`/`try_into()`
   - Use newtypes for domain-specific IDs and values instead of raw `u64`/`String`
   - Leverage the type system to prevent invalid states (make illegal states unrepresentable)

5. **Concurrency Safety**
   - Prefer `tokio::sync` primitives over `std::sync` for async code
   - Document locking order when multiple mutexes are held
   - Avoid `unwrap()` on lock guards; handle poisoning explicitly
   - Use `Arc<dyn EventEmitter>` instead of platform-specific handles (see Transport Layer rules)

6. **Async/Await Patterns**
   - Mark async functions with `#[instrument]` from tracing for better diagnostics
   - Use `tokio::spawn` with named tasks via `tracing::Span::current()` for debugging
   - Avoid `.await` while holding non-async locks; use `tokio::sync::Mutex` for async contexts

**Verification Commands:**
```bash
cargo fmt --all -- --check               # Check formatting (CI)
cargo fmt --all                         # Auto-fix formatting
cargo clippy --all-targets -- -D warnings  # Core lint check
cargo test --release --all              # Run all tests in release mode
cargo check --release                   # Quick compile check
```

---

#### JavaScript/TypeScript Project Quality Rules

**Mandatory Checks (run regularly, fix ALL errors and warnings):**

1. **Package Management**
   - Use `pnpm` exclusively for all JS/TS projects (monorepo via pnpm-workspace.yaml)
   - NEVER use `npm` or `yarn` directly
   - Use `pnpm add`, `pnpm remove`, `pnpm run` for all operations
   - Keep `pnpm-lock.yaml` in sync and committed

2. **Type Checking**: TypeScript strict mode is enforced
   - Run type checks before committing: `pnpm run type-check:web` (for web-ui) or `pnpm tsc --noEmit` for other packages
   - No implicit `any` types; use explicit type annotations or proper generics
   - Avoid type assertions (`as T`) unless absolutely necessary; use type guards instead
   - All public APIs must have complete type signatures

3. **Linting**: ESLint with project configuration
   - Run lint: `pnpm run lint:web` (for web-ui)
   - Auto-fix: `pnpm run lint:web:fix`
   - Fix all ESLint errors and warnings before committing
   - Follow existing ESLint config in each package (see `eslint.config.mjs` in web-ui)

4. **React/Frontend Best Practices**
   - Use functional components with hooks exclusively
   - Follow hooks rules: only call hooks at top level, only in React components/custom hooks
   - Memoize expensive computations with `useMemo`/`useCallback` appropriately
   - Use proper key props in lists (avoid index as key when possible)
   - Follow existing infrastructure patterns (see Frontend Reuse section)

5. **State Management**
   - Use Zustand stores following existing patterns (see `flow-chat-manager/store/`)
   - Keep state normalized; avoid deeply nested state objects
   - Use selectors to prevent unnecessary re-renders
   - Prefer local component state for UI-only state; use global stores sparingly

6. **Code Style**
   - Use existing SCSS modules/styled patterns per project
   - Follow component-library conventions for new UI components
   - Use `createLogger('ModuleName')` for all frontend logging (see Logging rules)
   - i18n: All user-facing strings must use `t()` from useI18n hook, no hard-coded strings

7. **Import Organization**
   - Group imports: React/external -> internal absolute -> relative
   - Use path aliases defined in tsconfig.json (`@/`, `~/`, etc.) consistently
   - Avoid circular dependencies

**Verification Commands:**
```bash
pnpm install                           # Install dependencies
pnpm run lint:web                      # Run ESLint
pnpm run lint:web:fix                  # Auto-fix lint issues
pnpm run type-check:web                # TypeScript type check
pnpm run build:web                     # Production build
pnpm run dev:web                       # Development server
```

---

### Logging

**Rules:** English only, no emojis, structured data, avoid verbose logging

- **Frontend**: `src/web-ui/LOGGING.md` - Use `createLogger('ModuleName')`
- **Backend**: `src/crates/LOGGING.md` - Use `log::{info, debug, ...}` macros

### Transport Layer

**Never use platform-specific APIs in core code:**
- ❌ `use tauri::AppHandle`
- ✅ `use ai00_x_events::EventEmitter`

### Tauri Commands

**Naming:** Commands `snake_case`, Rust `snake_case`, TypeScript `camelCase`

**Always use structured request format:**

```rust
#[tauri::command]
pub async fn your_command(
    state: State<'_, AppState>,
    request: YourRequest,
) -> Result<YourResponse, String>
```

```typescript
await api.invoke('your_command', { request: { ... } });
```

### Frontend Reuse

When developing frontend features, reuse existing infrastructure:
- **Theme**: `infrastructure/theme/` - useTheme (skin selection; 明暗由皮肤自带)
- **I18n**: `infrastructure/i18n/` + `locales/` - useI18n, t()
- **Components**: `component-library/` - shared UI components
- **State**: Zustand stores in each module
- **API**: `infrastructure/api/service-api/` - DshAPI, ConfigAPI, MCPAPI, etc.

### Frontend Visual Specification

> **★ 权威来源**：Ai00-X 视觉设计规范 = **[参考/前端视觉设计规范.md](../参考/前端视觉设计规范.md)（v1.2 起 = 总则 + 皮肤目录）**。体系 = **皮肤 = 种子 → 派生**：`packages/design-system/skins/*.ai00skin.json`（taste-skill 发牌生成，format 2 每套皮肤单档 `mode: dark|light`）给出 `--skin-*` 种子，`tokens/semantic.json` 全部语义 token 是种子的 color-mix 公式（`pnpm build` 生成 `css/tokens.css` + `css/skins.css`）。
>
> **Agent 硬规则**：皮肤 accent `--color-accent-*` 是唯一交互色；高亮笔 `--color-brand-seal` 一屏一处；LOGO=`<BrandMark>` 灵印（印色 `--color-brand-glyph` 随皮肤）；品牌名一律 "Ai00-X"；表面走表面层级 token；门面大标题 Display 级（`--font-family-display` 随皮肤）；机器输出 mono+tabular；backdrop-blur 仅浮层；动效只走 taste-skill 微动效层；禁止硬编码色值/px/z-index；**禁止 `root.style.setProperty('--…')` 覆盖 token**。
>
> **皮肤（v1.2，2026-11-29 皮肤单档化）**：`<html data-skin data-theme data-theme-type data-buttons data-radius data-motion>`；ThemeService（`infrastructure/theme/core/ThemeService.ts`）只设属性，用户皮肤写唯一 `<style id="ai00-skin">`。设置·外观有皮肤画廊与编辑器（`infrastructure/config/components/SkinGallery.tsx` / `SkinEditor.tsx`）。JS 侧要字面色值用 `themeConfigFromSkin()`（`infrastructure/theme/presets`）。
>
> 下表为 web-ui 存量 SCSS 编译期体系（`tokens.scss` 仍服务于 web-ui 编译期变量与 mixin；CSS 变量层与 design-system 同名兼容，新代码优先用包 token/组件）。新页面/新前端接入按规范第八节 checklist 逐项检查。

All UI MUST follow the design tokens defined in `src/web-ui/src/component-library/styles/tokens.scss`. Never hardcode spacing, radius, color, or z-index values — always use the corresponding CSS variable or SCSS token.

#### Design Tokens Source of Truth

- **SCSS tokens**: `src/web-ui/src/component-library/styles/tokens.scss`
- **CSS variables**: `@ai00-x/design-system` `css/tokens.css` (+ `css/skins.css` seeds). SCSS `$x` variables are aliases `$x: var(--x)` — never use Sass color functions on them; use `color-mix()`.
- **Usage**: prefer CSS variables (`var(--token, fallback)`) in component SCSS for runtime theme support; use SCSS variables (`$token`) only for compile-time calculations

#### Spacing / Padding (间距)

| Token | CSS Variable | Value | Use Case |
|-------|-------------|-------|----------|
| `$size-gap-1` | `--spacing-1` | 4px | Tight gaps (icon-text, field label-input) |
| `$size-gap-2` | `--spacing-2` | 8px | Default small gap (between related elements) |
| `$size-gap-3` | `--spacing-3` | 12px | Field gap in forms |
| `$size-gap-4` | `--spacing-4` | 16px | Default content padding (modal/panel body) |
| `$size-gap-5` | `--spacing-5` | 20px | Section padding |
| `$size-gap-6` | `--spacing-6` | 24px | Large section gap |
| `$size-gap-8` | `--spacing-8` | 32px | Page-level gaps |

**Rules**:
- Modal/Dialog content padding: `var(--spacing-4, 16px)`
- Form field gap: `var(--spacing-3, 12px)`
- Label-to-input gap: `var(--spacing-1, 4px)`
- Button row gap: `var(--spacing-2, 8px)`

#### Border Radius (圆角)

| Token | CSS Variable | Value | Use Case |
|-------|-------------|-------|----------|
| `$size-radius-sm` | `--radius-sm` | 6px | Small elements (badges, inputs, tags) |
| `$size-radius-base` | `--radius-base` | 8px | Default (buttons, cards, cover previews) |
| `$size-radius-lg` | `--radius-lg` | 12px | Medium cards, radio covers |
| `$size-radius-xl` | `--radius-xl` | 16px | Large panels |
| `$size-radius-2xl` | `--radius-2xl` | 20px | Popups, floating windows (MusicPopup) |
| `$size-radius-full` | `--radius-full` | 9999px | Pills, avatars, circular buttons |

#### Colors (颜色)

**Backgrounds** (use CSS variables, follow light/dark theme):
- `--color-bg-primary` — app background
- `--color-bg-secondary` — panel/sidebar background
- `--color-bg-elevated` — modal/elevated surface
- `--element-bg-subtle` — subtle hover/overlay (rgba 0.10)
- `--element-bg-base` — default element background (rgba 0.19)
- `--element-bg-medium` — medium emphasis (rgba 0.28)

**Text**:
- `--color-text-primary` — primary text (#f8f8fa dark)
- `--color-text-secondary` — secondary text (#d6d6dc)
- `--color-text-muted` — muted/hint text (#b0b0b8)
- `--color-text-disabled` — disabled text

**Accents**:
- `--color-accent-400` / `--color-accent-500` (`#60a5fa`) — primary accent (blue)
- `--color-purple-500` (`#8b5cf6`) — secondary accent (purple)

**Semantic**:
- `--color-success` / `--color-success-bg` / `--color-success-border`
- `--color-warning` / `--color-warning-bg` / `--color-warning-border`
- `--color-error` / `--color-error-bg` / `--color-error-border`

**Borders**:
- `--border-subtle` (rgba 0.26) — subtle dividers
- `--border-base` (rgba 0.35) — default borders
- `--border-medium` (rgba 0.46) — emphasized borders
- `--border-strong` (rgba 0.60) — strong borders (hover/focus)

#### Shadows (阴影)

| Token | Value | Use Case |
|-------|-------|----------|
| `--shadow-xs` | `0 1px 2px rgba(0,0,0,0.9)` | Subtle elevation |
| `--shadow-sm` | `0 2px 4px rgba(0,0,0,0.8)` | Small cards |
| `--shadow-base` | `0 4px 8px rgba(0,0,0,0.7)` | Default elevation |
| `--shadow-lg` | `0 8px 16px rgba(0,0,0,0.6)` | Elevated cards |
| `--shadow-xl` | `0 12px 24px rgba(0,0,0,0.5)` | Modals |
| `--shadow-2xl` | `0 16px 32px rgba(0,0,0,0.4)` | Floating windows |

#### Z-index Layers (层级)

| Token | Value | Use Case |
|-------|-------|----------|
| `$z-base` | 0 | Default content |
| `$z-header` | 10 | Sticky headers |
| `$z-floating` | 50 | Floating elements |
| `$z-dropdown` | 60 | Dropdowns |
| `$z-overlay` | 100 | Overlays |
| `$z-drawer` | 150 | Drawers |
| `$z-modal` | 10000 | Modals (default) |
| `$z-modal-active` | 10050 | Active/dragging modal |
| `$z-toast` | 300 | Toasts |
| `$z-tooltip` | 350 | Tooltips |
| `$z-context-menu` | 500 | Context menus |

**Special high z-index ranges** (for overlay windows that float above modals):
- DynamicIsland: `50010`
- LyricsOverlay: `50011`
- MusicPopup: `50020`
- Modal inside MusicPopup: `50030` (must be higher than the popup that contains it)

**Rule**: When a Modal is opened from within a high-z-index floating window (e.g., MusicPopup), pass `overlayClassName` to the Modal and add a CSS rule to raise its z-index above the parent floating window.

#### Typography (字体)

- **Font family**: `var(--font-family-sans)` (Noto Sans SC, PingFang SC, Microsoft YaHei...)
- **Mono font**: `var(--font-family-mono)` (Fira Code, JetBrains Mono...)
- **Font sizes**: `--font-size-xs` (12px), `--font-size-sm` (13px), `--font-size-base` (14px), `--font-size-lg` (15px), `--font-size-xl` (16px)
- **Font weights**: normal=400, medium=500, semibold=600 (bold also 600 — no 700 to reduce font payload)

#### Motion (动效)

- `--motion-instant` (0.1s) — instant feedback (hover state)
- `--motion-fast` (0.15s) — fast transitions (button hover)
- `--motion-base` (0.3s) — default transitions (panel open/close)
- `--motion-slow` (0.6s) — slow animations (light flow effects)
- Default easing: `var(--easing-standard)` = `cubic-bezier(0.4, 0, 0.2, 1)`

#### Dialog/Modal Conventions (弹窗规范)

1. **Use `Modal` from `@/component-library`** — never create custom overlays
2. **Content padding**: wrap form content in a container with `padding: var(--spacing-4, 16px)`
3. **Form layout**: `display: flex; flex-direction: column; gap: var(--spacing-3, 12px)`
4. **Field layout**: `display: flex; flex-direction: column; gap: var(--spacing-1, 4px)` (label → input)
5. **Action buttons**: right-aligned, `gap: var(--spacing-2, 8px)`, with top border separator
6. **Error messages**: use `--color-error-bg` background, `--color-error` text, `--radius-sm` corners
7. **Z-index**: if opened from a floating window (z-index > 10000), pass `overlayClassName` and override z-index
8. **i18n**: always call `useI18n('namespace')` with the correct namespace — never `useI18n()` without namespace when keys start with a namespace prefix

#### i18n Rules (国际化规范)

1. **Always specify namespace**: `useI18n('acestep')`, `useI18n('vrm')`, etc.
2. **Key format**: when namespace is specified, omit the namespace prefix from keys
   - ✅ `useI18n('acestep')` + `t('share.dialog.title')`
   - ❌ `useI18n()` + `t('acestep.share.dialog.title')` (returns key string, not translation)
3. **Default namespace** is `'common'` — keys not in common.json will return the key string
4. **All user-facing strings** must use `t()` — no hardcoded strings

## AI Agent 栈（dsh）

老自研 agent 栈（CoreAgent/RouterAgent/工具管线/会话持久化等，`core/src/agent/`）已于 2026-09 退役删除；agent 执行由 **dsh 栈** 承担：dsh 前端场景 + dsh 插件运行时 + AI 网关 + MCP + Skills。

### 决策档案纪律

重大架构决策（方向取舍、多文件改动、红线确立）完成后，落
`参考/决策档案/`（四段：背景问题/决策/否决备选及理由/后果与复核条件，
模板见同目录 `_模板.md`，命名 `YYYY-MM-DD-主题.md`）。

### 引擎版本跟进 SOP（上游更新快，按此机制追）

1. **版本雷达**：`node scripts/dsh-version-watch.mjs`——查 npmmirror dist-tags 与钉版差距、
   主包运行时依赖清单 diff、dsh-desktop 前哨钉版（他们 stable 跟进了 = 生产级背书）。
2. **触点验证**：`node scripts/dsh-upgrade-check.mjs <目标版本>`——18 项耦合触点自动检查
  （token 行/CLI 参数/patch 触点包/配置键）。**全绿走快速通道**（bump → generate →
   沙箱 dump-config + 双插件门禁 → exe，约 1 小时）；有红只人工聚焦红项。
3. **节奏纪律**：跟 rc 不跟 alpha；minor 里程碑必跟，rc.N 看雷达决定；前哨未跟时优先等前哨。
4. patch 资产：检查全绿且行为无变化 → 复制版本目录改名即可；有变化才逐行核对。

### 引擎编排 patch 纪律（版本限定资产，必读）

- 编排 patch 的静态模板在 `src/crates/agent-host/patches/<引擎版本>/`（编译期内嵌；`dsh_manager::load_patch_asset` 按 `dsh_versions.gen.rs` 钉的引擎版本取目录，**目录缺失=启动期显式报错，不静默回退**）。
- **patch 行为变更与引擎版本升级分开提交**；升级引擎版本时新建对应版本目录、对照上游变更逐行核对后重建（意图与红线见各目录 `INTENT.md`；新增条目一律走 `insert:` 列表，顶层裸行=覆写；persona 只能覆写 system-prompt 行的 `personaPrefix`）。
- **帮手（worker）→ agent preset**：0.2.2 起 `dsh-tool-subagent` 不再接受 `persona`/`toolFilter`/`backgroundMode`（带上即加载报迁移错误）。`dsh_manager::build_worker_rows` 把每个 `<DSH_HOME>/agent-workers/*.md` 编译成「`@deepseek-ai/dsh-agent-preset` 声明 + 用 `agentPreset` 选它的委派工具行」；工具子集按插件行映射（映射表见 `patches/<版本>/INTENT.md`）。
- **不在引擎主包依赖里的 patch 行插件**（如 0.2.2 起被移出的 `dsh-hooks-claude-code`）必须由 `dsh_manager::ensure_profile_plugin_packages` 装进 **profile**（含 peer）——引擎按 profile 目录解析 patch 行插件，全局（node_dir）安装对它不可见。
- 改动组合后验证：`dsh --profile ai00x --dump-config`（DSH_HOME 指向 dsh_home()）+ 引擎 boot 门禁 `node scripts/dsh-plugin-check.mjs ./dsh-plugins/ai-bridge`。

### Architecture Overview

```
dsh 场景 (web-ui app/scenes dsh, AgentTheater)
    |
    v
dsh 插件运行时 (plugin_api: install/enable/proxy/plugin_data_*)
    |-- @ai00-x/ai-bridge 插件 → AI 网关（统一 LLM 入口）
    |-- MCP servers (service/mcp: 连接池 + resources/prompts catalog 缓存)
    +-- Skills (.ai00-x/skills/*/SKILL.md)
```

### AI 网关（ai_gateway.rs）

挂在本地内嵌 Salvo（2100 端口，仅本机监听）：

- `POST /ai00-internal/llm/v1/chat/completions` — OpenAI 兼容（含 SSE 流式）
- `GET  /ai00-internal/llm/v1/models` — 逻辑模型列表
- 鉴权：`X-Ai00-Internal-Token` 头（匹配 `AI00_S_INTERNAL_TOKEN`，回退默认值）

按请求 `model` 字段分流：
- `ai00-auto`（默认）→ SmartRouter 分级转发
- `rwkv-local` → 强制本地 RWKV
- `ai00-api` → 强制远程转发（AI00-API primary 模型；`ai00-salvo` 仅为兼容别名，不再通告）
- 其他引用（`ai00s:<子模型>` / `gguf-local:<路径>` / 自定义 id）→ client_factory 解析转发（与讨论通道 plugin_ai_complete 同一解析链）

### SmartRouter（core/src/routing/）

每请求分类为复杂度层级 R0-R3 并映射模型：

1. trivial-ack 规则短路（零成本 → R0，不污染 sticky 表）
2. RWKV 本地分类（mean-pooled hidden state + MLP 分类头 `router_head.json`，热重载见 `reload_router_head`）
3. 后处理规则栈（安全升级 / sticky 层级）
4. tier → 模型映射（`AIConfig.router.tier_models`）

`route_preview` 为无状态预览（设置页测试框用，不读/不写会话 sticky）。

### MCP

`service/mcp`：server 连接池 + lifecycle/reconnect + resources/prompts catalog 缓存（`warm_catalog_caches`）。远端 server 仅支持 StreamableHttp transport。

## Frontend Architecture

### Core Modules

- **infrastructure/** - Theme, I18n, Config, State management, Event bus, Service API adapters
- **component-library/** - Shared UI components library
- **flow_chat/** - Chat flow UI:
  - `FlowChatManager` - Unified manager (singleton)
  - `flow-chat-manager/` - Modular implementation (EventHandler, Message, Session, ToolEvent, TextChunk...)
  - `state-machine/` - State machine (SessionStateMachine)
  - `store/` - Zustand state management (FlowChatStore)
  - `hooks/` - React hooks (useFlowChat, useMessageSender, useAutoScroll...)
- **app/** - Application scenes (dsh, session, settings, profile, skills, plugins, mcp-tools...)
- **tools/** - Feature modules (editor, git, terminal, file-explorer, lsp, mermaid, snapshot)
- **features/** - Features (ssh-remote)
- **locales/** - Translation files (en-US, zh-CN)

## Frontend Debugging

A local log receiver server is available at `scripts/debug-log-server.mjs`.

**Start the server:**
```bash
node scripts/debug-log-server.mjs
# Listens on http://127.0.0.1:7469, writes logs to debug-agent.log
```

**Instrument code (one-liner fetch):**
```typescript
fetch('http://127.0.0.1:7469/log',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'file.ts:LINE',message:'desc',data:{k:v},timestamp:Date.now()})}).catch(()=>{});
```

**Clear logs between runs:**
```bash
curl -X POST http://127.0.0.1:7469/clear
```

Logs are written to `debug-agent.log` in project root as NDJSON.

## graphify

This project has a graphify knowledge graph at graphify-out/.

Rules:
- Before answering architecture or codebase questions, read graphify-out/GRAPH_REPORT.md for god nodes and community structure
- If graphify-out/wiki/index.md exists, navigate it instead of reading raw files
- For cross-module "how does X relate to Y" questions, prefer `graphify query "<question>"`, `graphify path "<A>" "<B>"`, or `graphify explain "<concept>"` over grep — these traverse the graph's EXTRACTED + INFERRED edges instead of scanning files
- After modifying code files in this session, run `graphify update .` to keep the graph current (AST-only, no API cost)
