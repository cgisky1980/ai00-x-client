import { useEffect, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow, primaryMonitor } from '@tauri-apps/api/window';
import { celestialPosition, CLOUD_BAND_TOP_FROM_BOTTOM } from './celestialPositions';
import { GroundSystem } from './GroundSystem';
import { CelestialWeather } from './CelestialWeather';
import './CelestialLayer.css';

const clockFormat = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
});

export function CelestialLayer() {
    const [now, setNow] = useState(() => new Date());
    const bodyRef = useRef<HTMLDivElement>(null);
    const [showWeather, setShowWeather] = useState(false);
    const [editingWeather, setEditingWeather] = useState(false);
    const [primaryBounds, setPrimaryBounds] = useState<{ left: number; width: number }>();
    const { isDay, x, elevation } = celestialPosition(now);
    const localTime = clockFormat.format(now);

    useEffect(() => {
        let hovering = false;
        let timer: number | undefined;
        const close = () => {
            if (editingWeather) return;
            hovering = false;
            window.clearTimeout(timer);
            setShowWeather(false);
        };
        // The desktop dispatches synthetic mousemove events, including over empty wallpaper.
        const move = (event: MouseEvent) => {
            const rect = bodyRef.current?.getBoundingClientRect();
            const insideBody = rect && event.clientX >= rect.left && event.clientX <= rect.right
                && event.clientY >= rect.top && event.clientY <= rect.bottom;
            const card = bodyRef.current?.querySelector('.garden-weather')?.getBoundingClientRect();
            const inside = insideBody || (card && rect && event.clientX >= card.left
                && event.clientX <= card.right && event.clientY >= card.top && event.clientY <= rect.top);
            if (inside && !hovering) {
                hovering = true;
                timer = window.setTimeout(() => setShowWeather(true), 250);
            } else if (!inside) {
                close();
            }
        };
        window.addEventListener('mousemove', move, true);
        document.documentElement.addEventListener('mouseleave', close);
        window.addEventListener('blur', close);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener('mousemove', move, true);
            document.documentElement.removeEventListener('mouseleave', close);
            window.removeEventListener('blur', close);
        };
    }, [editingWeather]);

    useEffect(() => {
        if (!isTauri()) return;

        const desktopWindow = getCurrentWindow();
        let request = 0;
        const refreshBounds = async () => {
            const currentRequest = ++request;
            try {
                const [monitor, origin, scale] = await Promise.all([
                    primaryMonitor(),
                    desktopWindow.innerPosition(),
                    desktopWindow.scaleFactor(),
                ]);
                if (currentRequest !== request) return;
                setPrimaryBounds(monitor ? {
                    left: (monitor.position.x - origin.x) / scale,
                    width: monitor.size.width / scale,
                } : undefined);
            } catch {
                if (currentRequest === request) setPrimaryBounds(undefined);
            }
        };
        void refreshBounds();
        window.addEventListener('resize', refreshBounds);
        window.addEventListener('focus', refreshBounds);
        return () => {
            request++;
            window.removeEventListener('resize', refreshBounds);
            window.removeEventListener('focus', refreshBounds);
        };
    }, []);

    useEffect(() => {
        const refresh = () => setNow(new Date());
        const timer = window.setInterval(refresh, 1_000);
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('focus', refresh);
        return () => {
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', refresh);
            window.removeEventListener('focus', refresh);
        };
    }, []);

    return (
        <div className="garden-celestial-layer" style={{
            left: primaryBounds?.left,
            width: primaryBounds?.width,
            bottom: `min(${GroundSystem.SURFACE_OFFSET_FROM_BOTTOM}px, 50%)`,
            top: `max(19%, calc(100% - ${CLOUD_BAND_TOP_FROM_BOTTOM}px - var(--spacing-8)))`,
        }}>
            <div ref={bodyRef} className={`garden-celestial-body ${isDay ? 'garden-sun' : 'garden-moon'}`}
                data-weather-align={x < 30 ? 'left' : x > 70 ? 'right' : 'center'} style={{
                left: `${x}%`,
                bottom: `${elevation * 100}%`,
            }}>
                {isDay ? (
                    <svg viewBox="0 0 100 100" aria-hidden="true">
                        <g className="garden-character-outline">
                            <g className="garden-character-rays" fill="none">
                                <path className="garden-character-corners" d="M19 19 31 31m38 0 12-12M19 81l12-12m38 0 12 12" />
                                <path className="garden-character-short-rays" d="M50 5v7m0 76v7M5 50h7m76 0h7" />
                            </g>
                            <circle className="garden-character-face" cx="50" cy="50" r="32" />
                        </g>
                        <path className="garden-character-shadow" d="M22 60c14 16 43 20 58-5a31 31 0 0 1-58 5Z" />
                        <path className="garden-character-glint" d="M28 39q5-10 15-13m4-1h3" />
                        <g className="garden-character-eyes">
                            <circle className="garden-character-ink" cx="39" cy="48" r="5" />
                            <circle className="garden-character-ink" cx="62" cy="48" r="5" />
                            <path className="garden-character-glint" d="M38 46h.1m23 0h.1" />
                        </g>
                        <path className="garden-character-blush" d="M29 58h7m29 0h7" />
                        <path className="garden-character-outline garden-character-ink" d="M43 57q7 4 14 0-2 10-7 10t-7-10Z" />
                    </svg>
                ) : (
                    <svg viewBox="0 0 100 100" aria-hidden="true">
                        <path className="garden-character-outline garden-character-corners" fill="none"
                            d="M17 20 27 30M16 81l13-12m35 5 12 11" />
                        <path className="garden-character-outline garden-character-face" d="M61 8C35 4 14 21 11 45 7 72 27 93 53 92c17-1 29-11 36-25-18 7-35 1-42-11-9-16-4-35 14-48Z" />
                        <path className="garden-character-shadow" d="M13 57c10 19 45 39 73 13-19 33-63 27-73-13Z" />
                        <path className="garden-character-glint" d="M20 39q6-15 19-20m5-2 4-1" />
                        <path className="garden-character-outline" fill="none" d="M20 48q4 5 8 0m5 1q4 5 8 0m-13 10q5 5 10 0" />
                        <path className="garden-character-blush" d="M18 56h5m16 0h4" />
                        <path className="garden-character-outline garden-character-face garden-character-star" d="M76 21q2 9 10 11-8 2-10 11-2-9-10-11 8-2 10-11Z" />
                        <circle className="garden-character-ink garden-character-star" cx="89" cy="48" r="2" />
                        <g className="garden-character-outline" fill="none">
                            <path className="garden-character-sleep" d="M51 53h6l-6 6h6" />
                            <path className="garden-character-sleep" d="M58 40h7l-7 7h7" />
                            <path className="garden-character-sleep" d="M66 13h9l-9 9h9" />
                        </g>
                    </svg>
                )}
                <time>{localTime}</time>
                {showWeather && <CelestialWeather editing={editingWeather} onEditingChange={setEditingWeather} isDay={isDay} />}
            </div>
        </div>
    );
}
