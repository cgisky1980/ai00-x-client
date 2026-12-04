/**
 * 跨层桥：今日使用统计 → 应用精灵（策划案 §5.3）。
 *
 * 硬约束：
 *  - 小人只由「今日使用榜」决定：TopApp 的 exe_path / icon 直接建精灵。
 *  - 使用时长「只做视觉强度」——亮度，无阈值、无评判、无奖励、无数字。
 *  - AFK 时段不计入（采集端已用 is_afk 区分，topApps 只累计 active 时长）。
 *  - 数据纯本地（usageStatsApi 走 Tauri invoke），不上报服务端。
 *  - 60 秒轮询，复用 ClockWidget 已验证的节奏。
 */
import { useEffect, useState } from 'react';
import { usageStatsApi, localDateStr } from '@underlay/lib/api/usageStatsApi';

/** 今日使用榜中的一个应用精灵数据源 */
export interface TodayAppSpirit {
    /** 去重键：归一化 exe_path，回退进程名 */
    key: string;
    /** 展示名（仅内部/调试用） */
    name: string;
    /** 图标 data URL（后端已编码为 data:image/png;base64,...） */
    icon: string;
    /** 归一化使用强度 0..1，只驱动亮度 */
    intensity: number;
}

function normalizeExePath(path: string): string {
    return path.replace(/\\/g, '/').toLowerCase();
}

/** 60 秒轮询今日 TopApps，取有图标的前 limit 个应用（已按使用时长降序） */
export function useTodayAppSpirits(limit = 8, enabled = true): TodayAppSpirit[] {
    const [spirits, setSpirits] = useState<TodayAppSpirit[]>([]);

    useEffect(() => {
        if (!enabled) {
            setSpirits([]);
            return;
        }
        let cancelled = false;

        const refresh = async () => {
            try {
                const today = localDateStr(new Date());
                const apps = await usageStatsApi.topApps(today, today, 50);
                if (cancelled) return;

                const withIcon = apps.filter((a) => !!a.icon);
                const max = Math.max(...withIcon.map((a) => a.total_secs), 1);
                const seen = new Set<string>();
                const next: TodayAppSpirit[] = [];
                for (const app of withIcon) {
                    const key = normalizeExePath(app.exe_path || app.process_name);
                    if (!key || seen.has(key)) continue;
                    seen.add(key);
                    next.push({
                        key,
                        name: app.process_name,
                        icon: app.icon as string,
                        intensity: Math.max(0, Math.min(1, app.total_secs / max)),
                    });
                    if (next.length >= limit) break;
                }
                setSpirits(next);
            } catch {
                // 采集不可用（macOS/Linux 无数据）→ 静默空转
                if (!cancelled) setSpirits([]);
            }
        };

        refresh();
        const timer = window.setInterval(refresh, 60_000);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [enabled, limit]);

    return spirits;
}
