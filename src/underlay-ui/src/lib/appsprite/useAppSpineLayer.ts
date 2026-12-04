import { useEffect, useRef, useState } from 'react';
import type * as PIXI from 'pixi.js';
import { AppSpineLayer } from './AppSpineLayer';
import { useGarden } from '@underlay/components/MicroGardenLayer';

/**
 * 拿到共享 PIXI Application 上的 AppSpineLayer 实例。
 * 独立 hook，不改 GardenContext 契约；app 就绪后自动初始化，卸载时销毁。
 */
export function useAppSpineLayer(): AppSpineLayer | null {
    const { app } = useGarden();
    const layerRef = useRef<AppSpineLayer | null>(null);
    const [layer, setLayer] = useState<AppSpineLayer | null>(null);

    useEffect(() => {
        if (!app || layerRef.current) return;
        const instance = new AppSpineLayer(app as PIXI.Application);
        layerRef.current = instance;
        // 调试句柄：可在控制台/CDP 直接验证图标头渲染
        (window as unknown as { __appSpineLayer?: AppSpineLayer }).__appSpineLayer = instance;
        setLayer(instance);

        return () => {
            instance.destroyAll();
            layerRef.current = null;
            setLayer(null);
        };
    }, [app]);

    return layer;
}
