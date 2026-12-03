/**
 * 音乐创作工作台插件 bundle 入口。
 *
 * 由 `vite.music-workbench.config.ts` 构建为单个 ESM 文件；插件
 * `ui/index.js` 动态 import 后调用 `mount(host)`。自带 i18n / Toast /
 * ConfirmDialog 上下文，不依赖主应用运行时 chunk。
 */

import { createRoot, type Root } from 'react-dom/client';
import { ToastProvider, ConfirmDialogRenderer } from '@/component-library';
import { I18nProvider, i18nService, isLocaleSupported } from '@/infrastructure/i18n';
import MusicWorkbenchApp, {
  type AssistantPatch,
  type MusicWorkbenchAppHandle,
} from './app/MusicWorkbenchApp';
import type { CreationFilePayload } from './app/musicCreationFile';

let root: Root | null = null;

export interface MusicWorkbenchPluginApi {
  /** 当前创作变化（null = 无选中创作）。 */
  onActiveCreation?: (creation: { id: string; title: string } | null) => void;
  /** 创作 JSON 快照（壳层负责落盘）。 */
  onCreationFiles?: (files: CreationFilePayload) => void;
}

let pluginApi: MusicWorkbenchPluginApi = {};

/** 插件壳可调用的句柄：卸载 + 应用对话产物（assistant.json）。 */
export interface MusicWorkbenchPluginHandle {
  dispose: () => void;
  applyAssistantPatch: (patch: AssistantPatch) => void;
}

/** 挂载工作台；重复调用会先卸载旧实例。 */
export function mount(
  host: HTMLElement,
  api?: MusicWorkbenchPluginApi,
): MusicWorkbenchPluginHandle {
  unmount();
  pluginApi = api ?? {};
  const appRef: { current: MusicWorkbenchAppHandle | null } = { current: null };
  root = createRoot(host);
  root.render(
    <I18nProvider>
      <ToastProvider />
      <MusicWorkbenchApp
        ref={appRef}
        onActiveCreation={pluginApi.onActiveCreation}
        onCreationFiles={pluginApi.onCreationFiles}
      />
      <ConfirmDialogRenderer />
    </I18nProvider>,
  );
  // 场景会反复卸载/挂载：挂载时主动对齐宿主语言。
  // （MutationObserver 只捕获挂载后的变化，切走期间的语言切换没有历史事件。）
  setTimeout(() => setLanguage(document.documentElement.lang), 0);
  return {
    dispose: unmount,
    applyAssistantPatch: (patch) => appRef.current?.applyAssistantPatch(patch),
  };
}

/** 卸载工作台（幂等）。 */
export function unmount(): void {
  if (!root) return;
  const current = root;
  root = null;
  pluginApi = {};
  current.unmount();
}

/**
 * 跟随宿主语言切换：挂载时与 `<html lang>` 变化时由插件 index.js 调用。
 * i18n 尚未初始化时先初始化，再切换语言。
 */
export function setLanguage(locale: string): void {
  if (!isLocaleSupported(locale)) return;
  void (async () => {
    if (!i18nService.isInitialized()) {
      await i18nService.initialize();
    }
    if (i18nService.getI18nInstance().language !== locale) {
      await i18nService.changeLanguage(locale);
    }
  })();
}
