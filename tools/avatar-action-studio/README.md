# Ai00-X 动作库（独立 Node 包）

用于预览 aa-avatar 原游戏的全部可播放动作、手工筛选，并把白名单写入
`packages/aa-avatar-packs/curated-actions.json` 的独立本地工具。它不参与
客户端运行时，也不会把 30MB 预览包打进主应用。

## 使用

```bash
# 1) 首次/内容更新后生成全量动作预览包（约 30MB，写入本包 public/，已 gitignore）
pnpm --dir packages/aa-avatar-packs run build:preview

# 2) 启动工具（Vite，默认 http://localhost:5201）
pnpm --dir tools/avatar-action-studio run dev
```

- 左侧按分类/关键词浏览全部可播放动作；点击行预览，勾选加入待选。
- 切换动作复用同一个 Pixi 会话（只调用 `renderer.setAction`），不会重建 canvas/场景。
- 前/后/左/右切换预览方向；动作没有的方向会自动禁用并切到可用方向。
- 起/循环/收 阶段可切换，另有「重播」；只有 Start 的动作也能预览。
- **保存到工程**：只写入 `packages/aa-avatar-packs/curated-actions.json`。
- **应用并打包**：写入白名单并执行 `apply:actions`，重新生成桌宠 bootstrap。
- 之后重新构建 underlay（`pnpm run build:underlay`）并重启客户端生效。

## 预览包过滤

`build-action-preview.ts` 只收录 runtime dataset 真正能加载的动作族：

- 至少有一个已烘焙 clip；
- 每个 clip 的 `sourceView` 与公开方向一致；
- 同一 `phase/view` 没有冲突 clip；
- `compatibility.action` 与 metadata name 一致；
- 动作名与 clip 引用全局不冲突。

构建后会立刻用 `check-action-preview.ts`（真实 `assembleRuntimeDataset`）校验，
失败则退出非零，避免把坏包交给浏览器。

## 目录

- `src/App.tsx` — 列表、预览、勾选、保存/应用
- `vite.config.ts` — dev server + `/api/curated`、`/api/apply` 本地写回接口
- `scripts/ensure-preview.mjs` — dev 前检查预览包是否存在
- `public/avatar-preview/` — 生成物（gitignore）
