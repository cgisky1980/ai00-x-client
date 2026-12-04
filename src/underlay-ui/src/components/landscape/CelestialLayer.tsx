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
                        <defs>
                            <radialGradient id="garden-sun-disc" cx="35%" cy="30%" r="74%">
                                <stop stopColor="var(--garden-sky-light)" />
                                <stop offset=".58" stopColor="var(--color-feedback-star)" />
                                <stop offset="1" stopColor="var(--garden-sun-edge)" />
                            </radialGradient>
                        </defs>
                        <circle cx="50" cy="50" r="46" fill="currentColor" opacity=".09" />
                        {Array.from({ length: 12 }, (_, i) => (
                            <path key={i} d="M48 16 Q50 1 52 16 Q50 22 48 16Z"
                                transform={`rotate(${i * 30} 50 50)`} fill="currentColor" />
                        ))}
                        <circle cx="50" cy="50" r="28" fill="url(#garden-sun-disc)" />
                        <path d="M30 46 Q32 34 43 30" fill="none" stroke="var(--garden-sky-light)"
                            strokeWidth="2" strokeLinecap="round" opacity=".8" />
                    </svg>
                ) : (
                    <svg viewBox="0 0 100 100" aria-hidden="true">
                        <defs>
                            <linearGradient id="garden-moon-silver" x2=".75" y2="1">
                                <stop stopColor="var(--garden-sky-light)" />
                                <stop offset=".68" stopColor="currentColor" />
                                <stop offset="1" stopColor="var(--garden-moon-edge)" />
                            </linearGradient>
                        </defs>
                        <path d="M56 10 C30 12 13 32 15 55 C17 81 43 94 66 84
                            Q80 78 87 63 C69 73 49 66 41 51 C33 35 39 19 56 10Z"
                            fill="url(#garden-moon-silver)" />
                        <g fill="var(--garden-moon-edge)" opacity=".45">
                            <ellipse cx="27" cy="53" rx="3" ry="4" />
                            <circle cx="37" cy="67" r="4" />
                            <circle cx="47" cy="74" r="2" />
                        </g>
                        <path d="M71 20 Q72 28 79 29 Q72 30 71 38 Q70 30 63 29 Q70 28 71 20Z"
                            fill="var(--garden-sky-light)" />
                    </svg>
                )}
                <time>{localTime}</time>
                {showWeather && <CelestialWeather editing={editingWeather} onEditingChange={setEditingWeather} isDay={isDay} />}
            </div>
        </div>
    );
}
