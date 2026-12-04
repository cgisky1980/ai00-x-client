import { useEffect, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow, primaryMonitor } from '@tauri-apps/api/window';
import { celestialPosition, CLOUD_BAND_TOP_FROM_BOTTOM } from './celestialPositions';
import { GroundSystem } from './GroundSystem';
import { CelestialWeather } from './CelestialWeather';
import type { SkyWeather } from './SkySystem';
import './CelestialLayer.css';

const clockFormat = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
});

export function CelestialLayer({ onWeatherChange }: { onWeatherChange: (weather?: SkyWeather) => void }) {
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
                <svg viewBox="0 0 100 100" aria-hidden="true" strokeLinecap="round" strokeLinejoin="round">
                    {isDay ? (
                        <g stroke="#78462d" strokeWidth="2.2">
                            <g className="garden-character-rays" fill="#ffae45">
                                {[0, 45, 90, 135, 180, 225, 270, 315].map(angle => (
                                    <path key={angle} transform={`rotate(${angle} 50 50)`}
                                        d={angle % 90 ? 'M43 22Q43 15 47 5Q49 1 52 5Q58 13 57 22Z' : 'M45 22Q46 16 50 10Q54 15 55 22Z'} />
                                ))}
                            </g>
                            <circle cx="50" cy="50" r="32" fill="#ffc55c" />
                            <path fill="#ffe49b" stroke="none" d="M19 49a31 31 0 0 1 60-10c4 15-10 31-29 32-16 1-29-8-31-22Z" />
                            <path fill="none" stroke="#fff2c7" strokeWidth="3" d="M28 37q5-9 16-12" />
                            <g className="garden-character-eyes" fill="#643d30" stroke="none">
                                <circle cx="39" cy="48" r="4.6" /><circle cx="61" cy="48" r="4.6" />
                            </g>
                            <path stroke="#f49969" strokeWidth="4" d="M29 56l5 1m32 0 5-1" />
                            <path fill="none" d="M45 57q5 7 10 0" />
                        </g>
                    ) : (
                        <g stroke="#534b65" strokeWidth="2.2">
                            {/* A sleeping Lingyin nestles into the open side of a crescent. */}
                            <g transform="rotate(12 55 54)">
                                <path strokeWidth="9" d="M36 35l38 38m0-38L36 73" />
                                <path stroke="#b4aed1" strokeWidth="5" d="M36 35l38 38m0-38L36 73" />
                                <circle cx="55" cy="54" r="20" fill="#ede8ef" />
                                <path fill="none" d="M44 53q3 5 7 0m8 0q3 5 7 0m-13 7q2 2 4 0" />
                                <path stroke="#d7b2bc" strokeWidth="3" d="M42 58h4m18 0h4" />
                            </g>
                            <path fill="#e8c690" d="M42 10C19 15 8 34 10 55c2 24 21 40 44 38 21-2 33-16 36-33-10 13-26 20-42 14-25-9-30-41-6-64Z" />
                            <path fill="#fff0c9" stroke="none" d="M34 16C16 26 10 42 14 58c6 22 31 35 54 24 6-3 11-7 14-12-13 10-27 11-40 5-23-11-29-38-8-59Z" />
                            <path fill="#ffdf91" className="garden-character-star" d="m16 12 2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" />
                            <g fill="none" stroke="#797089">
                                <path className="garden-character-sleep" d="M62 28h6l-6 6h6" />
                                <path className="garden-character-sleep" d="M72 17h8l-8 8h8" />
                            </g>
                        </g>
                    )}
                </svg>
                <time>{localTime}</time>
                <CelestialWeather visible={showWeather} editing={editingWeather} onEditingChange={setEditingWeather}
                    isDay={isDay} onWeatherChange={onWeatherChange} />
            </div>
        </div>
    );
}
