import { useEffect, useRef } from 'react';
import { useAppSpineLayer } from '@underlay/lib/appsprite/useAppSpineLayer';
import { useGarden } from '@underlay/components/MicroGardenLayer';
import { useTodayAppSpirits } from '@underlay/lib/appsprite/usageSpiritBridge';
import { AppSpiritAgent } from '@underlay/lib/appsprite/AppSpiritAgent';
import { createSpiritGrip } from '@underlay/lib/appsprite/spiritDrag';
import type { AppSpirit } from '@underlay/lib/appsprite/AppSpineLayer';
import { LAWN_FOOT_INSET } from './landscape/GroundSystem';

/**
 * 应用精灵：今日使用榜里的应用 → 图标头小人，在地面自由走动/待机/跳跃。
 * 使用时长只驱动亮度；取使用最多的前 10 个，头顶显示 No.1-10 排名。
 */

const MAX_SPIRITS = 10;
const SPIRIT_HEIGHT = 78;
/** 脚底相对地面顶边的下沉量（踩实草地） */
const GROUND_SINK = 2;

interface PlacedSpirit {
    spirit: AppSpirit;
    agent: AppSpiritAgent;
    grip: ReturnType<typeof createSpiritGrip>;
}

export function AppSpiritGrid() {
    const layer = useAppSpineLayer();
    const { physicsSystem, platformManager, bench } = useGarden();
    const apps = useTodayAppSpirits(MAX_SPIRITS);
    // 用 ref 持有最新数据，避免数据变化重建小人
    const stateRef = useRef({ layer, physicsSystem, platformManager, bench, apps });
    stateRef.current = { layer, physicsSystem, platformManager, bench, apps };
    const spiritsRef = useRef<Map<string, PlacedSpirit>>(new Map());
    const gripsRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const grips = gripsRef.current;
        if (!grips) return;
        let raf = 0;
        let lastSync = 0;
        let lastScan = 0;
        let creating = false;
        let cancelled = false;

        const groundY = () =>
            (stateRef.current.physicsSystem?.getGroundTopScreenY() ?? window.innerHeight - 100)
            + GROUND_SINK + LAWN_FOOT_INSET;

        const scan = async () => {
            const { layer: curLayer, apps: list } = stateRef.current;
            if (!curLayer || creating) return;
            if (!(await curLayer.isReady()) || cancelled) return;

            creating = true;
            try {
                const map = spiritsRef.current;
                const keep = new Set<string>();

                for (const [rankIndex, app] of list.entries()) {
                    keep.add(app.key);
                    const existing = map.get(app.key);
                    if (existing) {
                        existing.agent.setIntensity(app.intensity);
                        existing.spirit.setRank(rankIndex + 1);
                        continue;
                    }
                    try {
                        const spirit = await curLayer.createSpirit({ height: SPIRIT_HEIGHT, action: 'Idle' });
                        if (cancelled) {
                            spirit.destroy();
                            break;
                        }
                        spirit.setIcon(app.icon);
                        spirit.randomizeOutfit();
                        spirit.setIntensity(app.intensity);
                        spirit.setRank(rankIndex + 1);
                        const agent = new AppSpiritAgent(spirit, {
                            getGroundY: groundY,
                                getPlatforms: () => {
                                    const { platformManager, bench } = stateRef.current;
                                    const grass = platformManager?.getGrassPlatforms() ?? [];
                                    return bench ? [bench.perch, ...grass] : grass;
                                },
                            intensity: app.intensity,
                        });
                        map.set(app.key, { spirit, agent, grip: createSpiritGrip(grips, spirit, agent) });
                    } catch (err) {
                        console.warn('[AppSpiritGrid] create spirit failed:', err);
                        break;
                    }
                }

                for (const [key, entry] of map) {
                    if (keep.has(key)) continue;
                    entry.grip.destroy();
                    entry.agent.destroy();
                    entry.spirit.destroy();
                    map.delete(key);
                }
            } finally {
                creating = false;
            }
        };

        const tick = (t: number) => {
            if (cancelled) return;
            const dt = Math.min(64, Math.max(0, t - lastSync));
            if (t - lastScan > 800) {   // 每 800ms 同步一次使用榜（新增/移除小人）
                lastScan = t;
                void scan();
            }
            if (dt > 0) {
                lastSync = t;
                const { layer, bench } = stateRef.current;
                for (const { agent, spirit, grip } of spiritsRef.current.values()) {
                    agent.update(dt);
                    layer?.setBehindPeople(spirit, agent.behindPeopleAt(bench?.perch));
                    grip.update();
                }
            }
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);

        return () => {
            cancelled = true;
            cancelAnimationFrame(raf);
            for (const { agent, spirit, grip } of spiritsRef.current.values()) {
                grip.destroy();
                agent.destroy();
                spirit.destroy();
            }
            spiritsRef.current.clear();
        };
    }, []);

    return <div ref={gripsRef} className="app-spirit-grips" aria-hidden="true" />;
}
