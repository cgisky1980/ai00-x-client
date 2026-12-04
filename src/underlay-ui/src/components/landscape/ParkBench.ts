import { Graphics } from 'pixi.js';
import type { Platform } from '../../lib/physics/PhysicsSystem';
import { GroundSystem } from './GroundSystem';

const HALF_BACK = 111;
const HALF_SEAT = 116;
const SEAT_OFFSET = 49;

export interface BenchSeat {
    layout(): { x: number; lawnY: number; seatY: number };
    release(): void;
}

export class ParkBench {
    readonly view = new Graphics({ label: 'park-bench' });
    readonly perch: Platform = { id: 'garden-park-bench', type: 'bench', x: 0, y: 0, width: HALF_BACK * 2, height: 9 };
    private readonly seats: (BenchSeat | undefined)[] = [undefined, undefined];
    private screenWidth = 0;
    private horizontalPosition = 0.28;

    constructor() {
        const g = this.view;
        g.zIndex = 8;
        g.ellipse(0, -1, HALF_SEAT, 4).fill({ color: 0x3e2723, alpha: 0.27 });
        for (const x of [-91, 91]) {
            g.roundRect(x - 3, -71, 6, 66, 2).fill(0x51473b);
            g.moveTo(x, -31).lineTo(x - 6, -2).moveTo(x + 6, -30).lineTo(x + 11, -2)
                .stroke({ color: 0x4e4234, width: 6, cap: 'round' });
        }
        for (const y of [-74, -61, -48]) {
            g.roundRect(-HALF_BACK, y, HALF_BACK * 2, 10, 4).fill(0x905837);
            g.roundRect(2 - HALF_BACK, y + 1, HALF_BACK * 2 - 4, 5, 2).fill(0xbb8856);
            for (const x of [-91, 91]) g.circle(x, y + 5, 1.4).fill(0x6b513a);
        }
        g.moveTo(-HALF_SEAT, -32).lineTo(-107, -39).lineTo(107, -39).lineTo(HALF_SEAT, -32).closePath().fill(0xd49a63);
        g.roundRect(-HALF_SEAT, -33, HALF_SEAT * 2, 8, 3).fill(0x98603d);
        g.moveTo(-107, -35).lineTo(107, -35).stroke({ color: 0xab754a, width: 1 });
    }

    get occupied(): boolean {
        return this.seats.some(Boolean);
    }

    get dragBounds() {
        return { x: this.view.x - HALF_SEAT, y: this.perch.y, width: HALF_SEAT * 2, height: 49 };
    }

    get standingClearance(): { left: number; right: number } {
        const half = HALF_SEAT + 51;
        return { left: this.view.x - half, right: this.view.x + half };
    }

    reserve(fromX: number): BenchSeat | undefined {
        const preferred = fromX < this.view.x ? 0 : 1;
        const index = this.seats[preferred] ? 1 - preferred : preferred;
        if (this.seats[index]) return;
        const seat: BenchSeat = {
            layout: () => ({
                x: this.view.x + (index === 0 ? -SEAT_OFFSET : SEAT_OFFSET),
                lawnY: this.view.y,
                seatY: this.view.y - 34,
            }),
            release: () => { if (this.seats[index] === seat) this.seats[index] = undefined; },
        };
        this.seats[index] = seat;
        return seat;
    }

    resize(width: number, height: number): void {
        this.screenWidth = width;
        const lawnY = height - GroundSystem.SURFACE_OFFSET_FROM_BOTTOM;
        this.view.y = lawnY;
        this.perch.y = lawnY - 74;
        this.setX(width * this.horizontalPosition);
    }

    moveTo(x: number): void {
        this.setX(x);
        if (this.screenWidth > 0) this.horizontalPosition = this.view.x / this.screenWidth;
    }

    private setX(x: number): void {
        const margin = Math.min(HALF_SEAT + 6, this.screenWidth / 2);
        this.view.x = Math.max(margin, Math.min(this.screenWidth - margin, x));
        this.perch.x = this.view.x;
    }
}
