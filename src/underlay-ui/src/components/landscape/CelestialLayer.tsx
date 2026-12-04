import { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { celestialPositions } from './celestialPositions';
import './CelestialLayer.css';

export function CelestialLayer() {
    const [positions, setPositions] = useState(() => celestialPositions(new Date()));

    useEffect(() => {
        const refresh = () => setPositions(celestialPositions(new Date()));
        const timer = window.setInterval(refresh, 60_000);
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('focus', refresh);
        return () => {
            window.clearInterval(timer);
            document.removeEventListener('visibilitychange', refresh);
            window.removeEventListener('focus', refresh);
        };
    }, []);

    return (
        <div className="garden-celestial-layer" aria-hidden="true">
            {positions.sun && (
                <Sun className="garden-sun" style={{
                    left: `${positions.sun.x}%`,
                    top: `${positions.sun.y}%`,
                    opacity: positions.sun.opacity,
                }} />
            )}
            {positions.moon && (
                <Moon className="garden-moon" style={{
                    left: `${positions.moon.x}%`,
                    top: `${positions.moon.y}%`,
                    opacity: positions.moon.opacity,
                }} />
            )}
        </div>
    );
}
