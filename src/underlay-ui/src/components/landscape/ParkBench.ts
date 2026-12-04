import { Graphics } from 'pixi.js';
import type { Platform } from '../../lib/physics/PhysicsSystem';
import { GroundSystem } from './GroundSystem';

export function benchLayout(width: number, height: number) {
    const lawnY = height - GroundSystem.SURFACE_OFFSET_FROM_BOTTOM;
    return {
        x: Math.max(97, Math.min(width - 97, width * 0.28)),
        lawnY,
        seatY: lawnY - 34,
        backY: lawnY - 74,
    };
}

export class ParkBench {
    readonly view = new Graphics({ label: 'park-bench' });
    readonly perch: Platform = { id: 'garden-park-bench', type: 'bench', x: 0, y: 0, width: 172, height: 9 };

    constructor() {
        const g = this.view;
        g.zIndex = 8;
        g.ellipse(0, -1, 92, 4).fill({ color: 0x3e2723, alpha: 0.27 });
        for (const x of [-67, 67]) {
            g.roundRect(x - 3, -71, 6, 66, 2).fill(0x51473b);
            g.moveTo(x, -31).lineTo(x - 6, -2).moveTo(x + 6, -30).lineTo(x + 11, -2)
                .stroke({ color: 0x4e4234, width: 6, cap: 'round' });
        }
        for (const y of [-74, -61, -48]) {
            g.roundRect(-86, y, 172, 10, 4).fill(0x905837);
            g.roundRect(-84, y + 1, 168, 5, 2).fill(0xbb8856);
            for (const x of [-67, 67]) g.circle(x, y + 5, 1.4).fill(0x6b513a);
        }
        g.moveTo(-91, -32).lineTo(-82, -39).lineTo(82, -39).lineTo(91, -32).closePath().fill(0xd49a63);
        g.roundRect(-91, -33, 182, 8, 3).fill(0x98603d);
        g.moveTo(-82, -35).lineTo(82, -35).stroke({ color: 0xab754a, width: 1 });
    }

    resize(width: number, height: number): void {
        const { x, lawnY, backY } = benchLayout(width, height);
        this.view.position.set(x, lawnY);
        Object.assign(this.perch, { x, y: backY });
    }
}
