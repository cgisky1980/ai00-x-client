import { useEffect, useRef } from 'react';
import type { Application } from 'pixi.js';
import { bindDragGrip } from '../../lib/dragGrip';
import type { ParkBench } from './ParkBench';

export function BenchGrip({ app, bench }: { app: Application; bench: ParkBench }) {
    const ref = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        const grip = ref.current;
        if (!grip) return;
        const sync = () => {
            const { x, y, width, height } = bench.dragBounds;
            grip.style.transform = `translate(${x}px, ${y}px)`;
            grip.style.width = `${width}px`;
            grip.style.height = `${height}px`;
        };
        let offset = 0;
        const unbind = bindDragGrip(grip, event => {
            offset = bench.view.x - event.clientX;
        }, event => {
            bench.moveTo(event.clientX + offset);
            sync();
        }, () => {});
        sync();
        app.renderer.on('resize', sync);
        return () => {
            app.renderer.off('resize', sync);
            unbind();
        };
    }, [app, bench]);

    return (
        <button
            ref={ref}
            type="button"
            className="park-bench-grip"
            aria-label="移动长椅"
            onKeyDown={event => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                bench.moveTo(bench.view.x + (event.key === 'ArrowLeft' ? -20 : 20));
                const { x, y } = bench.dragBounds;
                event.currentTarget.style.transform = `translate(${x}px, ${y}px)`;
            }}
        />
    );
}
