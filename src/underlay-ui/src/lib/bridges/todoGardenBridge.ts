/**
 * 跨层桥：待办插件里程碑 → 微花园（todoGardenBridge）。
 *
 * overlay 层的待办插件通过宿主命令 `plugin_emit_event` 广播命名空间事件
 * `plugin://com.ai00x.todo/*`；本桥在 underlay 桌面层监听并转成花园动作：
 *  - badge-unlocked（勋章解锁）→ 收集册新增「礼物」条目（勋章纪念）
 *
 * 花园未启用/未初始化时静默空转（无副作用）。
 */
import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getGardenManager } from '../world/GardenManager';

const TODO_EVENT_PREFIX = 'plugin://com.ai00x.todo/';

interface BadgeUnlockedPayload {
    badgeId?: string;
    name?: string;
    tier?: string;
}

export function useTodoGardenBridge(): void {
    useEffect(() => {
        const offs: Array<() => void> = [];

        (async () => {
            try {
                // 勋章解锁 → 收集册礼物（即使花园暂无植物也记录，重开可见）。
                offs.push(
                    await listen<BadgeUnlockedPayload>(`${TODO_EVENT_PREFIX}badge-unlocked`, async (e) => {
                        try {
                            const { badgeId, name, tier } = e.payload || {};
                            if (!badgeId) return;
                            const mgr = getGardenManager();
                            await mgr.init();
                            await mgr.addCollectionItem(
                                'gift',
                                `todo-badge:${badgeId}`,
                                'visitor',
                                `待办勋章 · ${name || badgeId}（${tier || 'bronze'}）`,
                            );
                        } catch {
                            // 静默。
                        }
                    }),
                );
            } catch {
                // listen 注册失败（如测试环境）→ 静默。
            }
        })();

        return () => {
            for (const off of offs) off();
        };
    }, []);
}
