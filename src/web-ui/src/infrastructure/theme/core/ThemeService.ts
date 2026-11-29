/**
 * ThemeService —— 皮肤（规范 v1.2：一皮肤一档）
 *
 * 唯一选择：皮肤
 *   themes.skin = 内置皮肤 id 或用户皮肤 id（用户皮肤存 themes.skins: Skin[]）
 * 皮肤自带 mode（dark | light），不再有独立明暗选择；themes.current 仅镜像为 mode id
 * （ai00-x-dark / ai00-x-light），供 Rust 首帧背景与旧消费方读取。
 *
 * 生效方式只有「属性 + 样式表」，**不写任何 inline 变量**：
 *   <html data-skin data-theme data-theme-type data-buttons data-radius data-motion>
 *   内置皮肤的种子块已在 design-system css/skins.css 里；
 *   用户皮肤由 skinCss() 生成后写入唯一的 <style id="ai00-skin">。
 */
import {
  ThemeConfig,
  ThemeId,
  ThemeEventType,
  ThemeEvent,
  ThemeEventListener,
  ThemeHooks,
} from '../types';
import { DEFAULT_DARK_THEME_ID, DEFAULT_LIGHT_THEME_ID, themeConfigFromSkin } from '../presets';
import { configAPI } from '@/infrastructure/api';
import { monacoThemeSync } from '../integrations/MonacoThemeSync';
import { createLogger } from '@/shared/utils/logger';
import {
  builtinSkins,
  checkSkin,
  DEFAULT_SKIN_ID,
  parseSkin,
  skinAttributes,
  skinCss,
  type Skin,
  type SkinMode,
} from '@ai00-x/design-system/skin';

const log = createLogger('ThemeService');

/**
 * 选择项的 localStorage 镜像键：多 WebView2 窗口间 BroadcastChannel 不保证送达，
 * 窗口获得焦点时据此自检收敛（SettingsSyncService.resyncFromStorage）。
 * skin-mode 供首帧脚本决定 data-theme-type；theme-selection 为旧版键，仅读兼容。
 */
export const SKIN_STORAGE_KEY = 'ai00-x:skin';
export const SKIN_MODE_STORAGE_KEY = 'ai00-x:skin-mode';
export const THEME_SELECTION_STORAGE_KEY = 'ai00-x:theme-selection';

const USER_SKIN_STYLE_ID = 'ai00-skin';

function mirrorToStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch (_error) {
    /* 镜像只是兜底通道 */
  }
}

function readMirror(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch (_error) {
    return null;
  }
}

function systemPreferredMode(): SkinMode {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** 旧镜像兼容：优先 skin-mode，其次旧版明暗选择，最后跟随系统 */
function readMirrorMode(): SkinMode | null {
  const mode = readMirror(SKIN_MODE_STORAGE_KEY);
  if (mode === 'dark' || mode === 'light') return mode;
  const legacy = readMirror(THEME_SELECTION_STORAGE_KEY);
  if (legacy === DEFAULT_LIGHT_THEME_ID) return 'light';
  if (legacy === DEFAULT_DARK_THEME_ID) return 'dark';
  return null;
}

const isBuiltinSkin = (id: string) => builtinSkins.some((s) => s.id === id);

/** 首次启动（无任何保存）时取与系统明暗一致的第一套内置皮肤 */
function defaultSkinForMode(mode: SkinMode): string {
  return builtinSkins.find((s) => s.mode === mode)?.id ?? DEFAULT_SKIN_ID;
}

export class ThemeService {
  private skinId: string = DEFAULT_SKIN_ID;
  private userSkins: Skin[] = [];
  private currentTheme: ThemeConfig;
  private listeners: Map<ThemeEventType, Set<ThemeEventListener>> = new Map();
  private hooks: ThemeHooks = {};
  /** initialize 幂等守卫（入口与 themeStore 都会调） */
  private initPromise: Promise<void> | null = null;

  constructor() {
    this.currentTheme = themeConfigFromSkin(this.getSkin());
  }

  async initialize(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInitialize();
    }
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    try {
      const fallbackMode = readMirrorMode() ?? systemPreferredMode();
      await this.loadUserSkins(fallbackMode);
      this.skinId = await this.loadSkinSelection(fallbackMode);

      this.currentTheme = themeConfigFromSkin(this.getSkin());
      this.render();
      await this.syncThemeIdMirror();

      const themeId = this.resolveThemeId();
      this.emitEvent('theme:after-change', themeId, this.currentTheme);
      this.emitEvent('skin:after-change', themeId, this.currentTheme);
      log.info('Skin applied', { id: this.skinId, mode: this.getMode(), source: 'boot' });
    } catch (error) {
      log.error('Theme system initialization failed', error);
      this.skinId = DEFAULT_SKIN_ID;
      this.render();
    }
  }

  /* ---------------- 读写配置 ---------------- */

  private async saveThemeIdMirror(themeId: ThemeId): Promise<void> {
    mirrorToStorage(THEME_SELECTION_STORAGE_KEY, themeId);
    try {
      await configAPI.setConfig('themes.current', themeId);
    } catch (error) {
      log.warn('Failed to save current theme ID', error);
    }
  }

  /** 把当前皮肤的 mode 同步成 themes.current（Rust 首帧背景 / 旧消费方读取） */
  private async syncThemeIdMirror(): Promise<void> {
    const themeId = this.resolveThemeId();
    mirrorToStorage(SKIN_MODE_STORAGE_KEY, this.getMode());
    mirrorToStorage(THEME_SELECTION_STORAGE_KEY, themeId);
    try {
      const current = (await configAPI.getConfig('themes.current', { skipRetryOnNotFound: true })) as string | undefined;
      if (current !== themeId) await this.saveThemeIdMirror(themeId);
    } catch (error) {
      log.warn('Failed to sync theme id mirror', error);
    }
  }

  /**
   * 皮肤选择：配置优先；配置缺失/失效时回落 localStorage 镜像并自愈写回配置。
   * 旧版本的 ThemesConfig 没有 skin 字段，选择只存在于镜像里 —— 不自愈就会每次启动先落默认皮肤。
   */
  private async loadSkinSelection(fallbackMode: SkinMode): Promise<string> {
    let configured: string | null = null;
    try {
      const raw = await configAPI.getConfig('themes.skin', { skipRetryOnNotFound: true });
      if (typeof raw === 'string' && this.hasSkin(raw)) configured = raw;
    } catch (_error) {
      /* 未设置 */
    }
    const mirror = readMirror(SKIN_STORAGE_KEY);
    const recovered = !configured && mirror && this.hasSkin(mirror) ? mirror : null;
    const selected = configured ?? recovered ?? defaultSkinForMode(fallbackMode);
    if (selected !== configured) {
      if (recovered) log.info('Recovered skin selection from localStorage mirror', { id: recovered });
      await this.saveSkinSelection(selected);
    } else if (mirror !== selected) {
      // 配置优先时顺手修复过期的镜像，避免下次 focus 兜底把旧皮肤又套回来
      mirrorToStorage(SKIN_STORAGE_KEY, selected);
    }
    return selected;
  }

  private async saveSkinSelection(id: string): Promise<void> {
    mirrorToStorage(SKIN_STORAGE_KEY, id);
    try {
      await configAPI.setConfig('themes.skin', id);
    } catch (error) {
      log.warn('Failed to save skin id', error);
    }
  }

  /** 读用户皮肤（逐个 parse；坏数据丢弃并记日志，不阻断启动） */
  async loadUserSkins(legacyMode: SkinMode = 'dark'): Promise<void> {
    try {
      const raw = await configAPI.getConfig('themes.skins', { skipRetryOnNotFound: true });
      const list = Array.isArray(raw) ? raw : [];
      this.userSkins = list.flatMap((item) => {
        const { skin, errors } = parseSkin(item, { legacyMode });
        if (!skin || isBuiltinSkin(skin.id)) {
          if (errors.length) log.warn('Dropped invalid user skin', { errors });
          return [];
        }
        return [skin];
      });
    } catch (_error) {
      this.userSkins = [];
    }
  }

  private async saveUserSkins(): Promise<void> {
    try {
      await configAPI.setConfig('themes.skins', this.userSkins);
    } catch (error) {
      log.warn('Failed to save user skins', error);
    }
  }

  /* ---------------- 皮肤 ---------------- */

  getSkinId(): string {
    return this.skinId;
  }

  getSkin(id: string = this.skinId): Skin {
    return (
      this.userSkins.find((s) => s.id === id) ??
      builtinSkins.find((s) => s.id === id) ??
      builtinSkins.find((s) => s.id === DEFAULT_SKIN_ID)!
    );
  }

  /** 当前皮肤自带的明暗档 */
  getMode(): SkinMode {
    return this.getSkin().mode;
  }

  hasSkin(id: string): boolean {
    return isBuiltinSkin(id) || this.userSkins.some((s) => s.id === id);
  }

  isBuiltinSkin(id: string): boolean {
    return isBuiltinSkin(id);
  }

  /** 内置在前、用户皮肤在后 */
  getSkins(): Skin[] {
    return [...builtinSkins, ...this.userSkins];
  }

  /** 当前皮肤 mode 对应的旧主题 id（只作兼容镜像） */
  getCurrentThemeId(): ThemeId {
    return this.resolveThemeId();
  }

  getCurrentTheme(): ThemeConfig {
    return this.currentTheme;
  }

  private resolveThemeId(): ThemeId {
    return this.getMode() === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID;
  }

  async applySkin(id: string, options: { persist?: boolean } = {}): Promise<void> {
    const next = this.hasSkin(id) ? id : DEFAULT_SKIN_ID;
    const persist = options.persist !== false;
    const oldTheme = this.currentTheme;
    this.skinId = next;
    if (persist) await this.saveSkinSelection(next);

    const nextTheme = themeConfigFromSkin(this.getSkin());
    await this.hooks.beforeChange?.(nextTheme, oldTheme);
    const themeId = this.resolveThemeId();
    this.emitEvent('theme:before-change', themeId, nextTheme, oldTheme);

    this.render();
    await this.syncThemeIdMirror();

    await this.hooks.afterChange?.(this.currentTheme, oldTheme);
    this.emitEvent('theme:after-change', themeId, this.currentTheme, oldTheme);
    this.emitEvent('skin:after-change', themeId, this.currentTheme, oldTheme);
    log.info('Skin applied', { id: next, mode: this.getMode(), persisted: persist });
    if (persist) {
      import('@/infrastructure/services/infra/SettingsSyncService').then(({ settingsSyncService }) => {
        settingsSyncService.broadcast('skin:changed', next);
      });
    }
  }

  /**
   * 保存（新建或覆盖）一份用户皮肤。对比度 error 拒绝保存；内置 id 不可覆盖。
   * format 1 旧皮肤按当前档升级。返回规范化后的皮肤。
   */
  async saveUserSkin(raw: unknown): Promise<Skin> {
    const { skin, errors } = parseSkin(raw, { legacyMode: this.getMode() });
    if (!skin) throw new Error(errors.join('\n'));
    if (isBuiltinSkin(skin.id)) throw new Error(`「${skin.id}」是内置皮肤 id，请换一个`);
    const bad = checkSkin(skin).filter((i) => i.level === 'error');
    if (bad.length) {
      throw new Error(bad.map((i) => `${i.mode === 'dark' ? '暗色' : '亮色'}·${i.label} ${i.ratio.toFixed(2)} < ${i.min}`).join('\n'));
    }
    const idx = this.userSkins.findIndex((s) => s.id === skin.id);
    if (idx >= 0) this.userSkins[idx] = skin;
    else this.userSkins.push(skin);
    await this.saveUserSkins();
    if (this.skinId === skin.id) {
      const oldTheme = this.currentTheme;
      this.render();
      this.emitEvent('theme:after-change', this.resolveThemeId(), this.currentTheme, oldTheme);
    }
    this.emitEvent('skin:register', this.resolveThemeId(), this.currentTheme);
    this.broadcastSkinsChanged();
    return skin;
  }

  async deleteUserSkin(id: string): Promise<boolean> {
    if (isBuiltinSkin(id)) return false;
    const before = this.userSkins.length;
    this.userSkins = this.userSkins.filter((s) => s.id !== id);
    if (this.userSkins.length === before) return false;
    await this.saveUserSkins();
    if (this.skinId === id) await this.applySkin(DEFAULT_SKIN_ID);
    this.emitEvent('skin:unregister', this.resolveThemeId(), this.currentTheme);
    this.broadcastSkinsChanged();
    return true;
  }

  /** 导出为 .ai00skin.json 文本 */
  exportSkin(id: string): string {
    const { format, ...rest } = this.getSkin(id);
    return `${JSON.stringify({ format, ...rest }, null, 2)}\n`;
  }

  private broadcastSkinsChanged(): void {
    import('@/infrastructure/services/infra/SettingsSyncService').then(({ settingsSyncService }) => {
      settingsSyncService.broadcast('skins:changed', this.skinId);
    });
  }

  /** 其他窗口改了用户皮肤：重读配置并重绘 */
  async reloadUserSkins(): Promise<void> {
    await this.loadUserSkins(this.getMode());
    if (!this.hasSkin(this.skinId)) this.skinId = DEFAULT_SKIN_ID;
    this.render();
    this.emitEvent('skin:register', this.resolveThemeId(), this.currentTheme);
  }

  /**
   * 预览：把一份未保存的皮肤临时套到界面上（编辑器实时预览用）。传 null 结束预览。
   * 不持久化、不广播。
   */
  previewSkin(skin: Skin | null): void {
    this.render(skin ?? undefined);
  }

  /* ---------------- 渲染：只写属性与一个 <style> ---------------- */

  private render(override?: Skin): void {
    const skin = override ?? this.getSkin();
    this.currentTheme = themeConfigFromSkin(skin);
    if (typeof document === 'undefined') return;

    const root = document.documentElement;
    root.setAttribute('data-theme', skin.mode === 'light' ? DEFAULT_LIGHT_THEME_ID : DEFAULT_DARK_THEME_ID);
    root.setAttribute('data-theme-type', skin.mode);
    for (const [k, v] of Object.entries(skinAttributes(skin))) root.setAttribute(k, v);

    // 内置皮肤由 css/skins.css 供给；用户皮肤 / 预览写唯一的 <style>
    let style = document.getElementById(USER_SKIN_STYLE_ID) as HTMLStyleElement | null;
    if (override || !isBuiltinSkin(skin.id)) {
      if (!style) {
        style = document.createElement('style');
        style.id = USER_SKIN_STYLE_ID;
        document.head.appendChild(style);
      }
      style.textContent = skinCss(skin, `html[data-skin='${skin.id}']`);
    } else if (style) {
      style.remove();
    }

    try {
      monacoThemeSync.syncTheme(this.currentTheme);
    } catch (error) {
      log.warn('Monaco Editor theme sync failed', error);
    }
  }

  /* ---------------- 事件 ---------------- */

  on(eventType: ThemeEventType, listener: ThemeEventListener): () => void {
    if (!this.listeners.has(eventType)) this.listeners.set(eventType, new Set());
    this.listeners.get(eventType)!.add(listener);
    return () => {
      this.listeners.get(eventType)?.delete(listener);
    };
  }

  private emitEvent(type: ThemeEventType, themeId: ThemeId, theme?: ThemeConfig, previousTheme?: ThemeConfig): void {
    const event: ThemeEvent = { type, themeId, theme, previousTheme, timestamp: Date.now() };
    this.listeners.get(type)?.forEach((listener) => {
      try {
        listener(event);
      } catch (error) {
        log.error('Event listener execution failed', { type, error });
      }
    });
  }

  registerHooks(hooks: ThemeHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }
}

export const themeService = new ThemeService();
