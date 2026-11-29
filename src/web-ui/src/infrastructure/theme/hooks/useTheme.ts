import { useEffect, useMemo } from 'react';
import { useThemeStore } from '../store/themeStore';
import type { ThemeType } from '../types';

export function useTheme() {
  const {
    currentTheme,
    skinId,
    skins,
    loading,
    error,
    initialize,
    setSkin,
    refreshThemes,
  } = useThemeStore();

  useEffect(() => {
    if (!currentTheme && !loading) {
      initialize();
    }
  }, [currentTheme, loading, initialize]);

  return {
    theme: currentTheme,
    themeType: (currentTheme?.type || 'dark') as ThemeType,
    /** 皮肤（规范 v1.2）：当前 id / 全部皮肤 / 切换；明暗由皮肤自带 */
    skinId,
    skins,
    setSkin,
    loading,
    error,
    refreshThemes,
    isDark: currentTheme?.type === 'dark',
    isLight: currentTheme?.type === 'light',
  };
}

export function useThemeConfig() {
  const { theme } = useTheme();

  return useMemo(() => {
    if (!theme) {
      return null;
    }

    return {
      colors: theme.colors,
      effects: theme.effects,
      motion: theme.motion,
      typography: theme.typography,
    };
  }, [theme]);
}

export function useThemeColors() {
  const { theme } = useTheme();
  return theme?.colors || null;
}

export function useThemeEffects() {
  const { theme } = useTheme();
  return theme?.effects || null;
}

/**
 * 明暗切换 = 切到第一套相反档位的皮肤（皮肤单档化后不再有独立明暗轴）。
 * 标题栏的日/月按钮与 NavBar 的紧凑切换器复用这一语义。
 */
export function useThemeToggle() {
  const { skinId, skins, setSkin, isDark, isLight } = useTheme();

  const currentIndex = skins.findIndex((s) => s.id === skinId);

  const toggleTheme = () => {
    const targetMode = isDark ? 'light' : 'dark';
    const target = skins.find((s) => s.mode === targetMode);
    if (target) void setSkin(target.id);
  };

  const nextTheme = () => {
    if (!skins.length) return;
    const nextIndex = (Math.max(0, currentIndex) + 1) % skins.length;
    void setSkin(skins[nextIndex].id);
  };

  const prevTheme = () => {
    if (!skins.length) return;
    const prevIndex = (Math.max(0, currentIndex) - 1 + skins.length) % skins.length;
    void setSkin(skins[prevIndex].id);
  };

  return {
    toggleTheme,
    nextTheme,
    prevTheme,
    isDark,
    isLight,
  };
}
