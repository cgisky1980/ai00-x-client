import React from 'react';
import { useTranslation } from 'react-i18next';
import { Sun, Moon } from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
import './ThemeSelector.scss';

export interface ThemeSelectorProps {
    mode?: 'compact' | 'full';
    className?: string;
    /** 切换后的皮肤 id */
    onChange?: (skinId: string) => void;
}

/**
 * 明暗快切：皮肤单档化后，切明暗 = 切到第一套相反档位的皮肤。
 * 完整皮肤选择在设置页「外观」的皮肤画廊。
 */
export const ThemeSelector: React.FC<ThemeSelectorProps> = ({
    mode = 'compact',
    className = '',
    onChange,
}) => {
    const { skins, setSkin, isDark, loading } = useTheme();
    const { t } = useTranslation('common');

    const handleThemeTypeToggle = () => {
        const target = skins.find((s) => s.mode === (isDark ? 'light' : 'dark'));
        if (target) {
            void setSkin(target.id);
            onChange?.(target.id);
        }
    };

    if (mode === 'compact') {
        return (
            <div className={`theme-selector theme-selector--compact ${className}`}>
                <button
                    className="theme-selector__mode-btn"
                    onClick={handleThemeTypeToggle}
                    disabled={loading}
                    type="button"
                    title={isDark ? 'Switch to light skin' : 'Switch to dark skin'}
                >
                    {isDark ? <Sun size={14} /> : <Moon size={14} />}
                </button>
            </div>
        );
    }

    return (
        <div className={`theme-selector theme-selector--full ${className}`}>
            <div className="theme-selector__controls">
                <button
                    className="theme-selector__mode-btn"
                    onClick={handleThemeTypeToggle}
                    disabled={loading}
                    type="button"
                >
                    {isDark ? <Sun size={14} /> : <Moon size={14} />}
                    <span>{isDark ? t('theme.light') : t('theme.dark')}</span>
                </button>
            </div>
        </div>
    );
};

export default ThemeSelector;
