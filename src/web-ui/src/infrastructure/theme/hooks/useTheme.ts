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
