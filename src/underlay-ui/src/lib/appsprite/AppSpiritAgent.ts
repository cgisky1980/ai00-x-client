import type { AppSpirit } from './AppSpineLayer';
import type { Platform } from '../physics/PhysicsSystem';
import { clamp, crossedPlatform, findHop, foothold, GRAVITY, type Hop } from './platformMotion';

interface AgentOptions {
    getGroundY: () => number;
    getPlatforms: () => readonly Platform[];
    intensity?: number;
}

type Departure = { kind: 'hop'; hop: Hop } | { kind: 'leave'; direction: 1 | -1 };
type Phase = 'idle' | 'walk' | 'prepare' | 'air' | 'act' | 'held';

const groundActions = ['Confused', 'Throwing', 'Roll'] as const;
const randomBetween = (min: number, max: number) => min + Math.random() * (max - min);

export class AppSpiritAgent {
    private x: number;
    private y: number;
    private facing: 1 | -1;
    private phase: Phase = 'idle';
    private timer = randomBetween(250, 2200);
    private walkTarget = 0;
    private speed = 0;
    private vx = 0;
    private vy = 0;
    private useChute = false;
    private chuteOpen = false;
    private support?: Platform;
    private supportX = 0;
    private leavingPlatform?: string;
    private departure?: Departure;
    private explored = false;
    private visited = new Set<string>();
    private cooldown = 0;
    private destroyed = false;

    constructor(private readonly spirit: AppSpirit, private readonly options: AgentOptions) {
        const margin = Math.min(70, window.innerWidth / 2);
        this.x = randomBetween(margin, window.innerWidth - margin);
        this.y = options.getGroundY();
        this.facing = Math.random() < 0.5 ? -1 : 1;
        spirit.setFacing(this.facing);
        spirit.setIntensity(options.intensity ?? 0.5);
        spirit.root.position.set(this.x, this.y);
    }

    setIntensity(intensity: number): void {
        if (!this.destroyed) this.spirit.setIntensity(clamp(intensity, 0, 1));
    }

    behindPeopleAt(bench: Platform | undefined): boolean {
        return !!bench && this.phase !== 'held' && (this.support?.id === bench.id ||
            (this.phase === 'air' && this.y <= bench.y && Math.abs(this.x - bench.x) <= bench.width / 2));
    }

    destroy(): void {
        this.destroyed = true;
    }

    grab(): void {
        this.phase = 'held';
        this.departure = undefined;
        this.support = undefined;
        this.leavingPlatform = undefined;
        this.visited.clear();
        if (this.chuteOpen) this.spirit.setParachute(false);
        this.chuteOpen = false;
        this.spirit.setAction('Confused', true);
    }

    dragTo(x: number, y: number): void {
        if (this.phase !== 'held') return;
        const margin = Math.min(12, window.innerWidth / 2);
        this.x = clamp(x, margin, window.innerWidth - margin);
        const ground = this.options.getGroundY();
        this.y = clamp(y, Math.min(78, ground), ground);
        this.spirit.root.position.set(this.x, this.y);
    }

    release(): void {
        if (this.phase === 'held') this.startFlight(0, 0, this.options.getGroundY() - this.y > 130);
    }

    update(dtMS: number): void {
        if (this.destroyed) return;
        if (this.phase === 'held') {
            this.spirit.updateIconFollow();
            return;
        }
        const platforms = this.options.getPlatforms();
        const width = window.innerWidth;
        const ground = this.options.getGroundY();
        const margin = Math.min(12, width / 2);
        this.x = clamp(this.x, margin, width - margin);
        this.cooldown = Math.max(0, this.cooldown - dtMS);
        if (this.support) {
            const current = platforms.find(p => p.id === this.support?.id);
            const top = current && foothold(current, width);
            if (current?.type === 'bench') {
                const shift = current.x - this.supportX;
                this.x += shift;
                this.walkTarget += shift;
            }
            if (!top || Math.abs(top.y - this.y) > 1 || this.x < top.left - 1 || this.x > top.right + 1) {
                this.startFlight(0, 0, ground - this.y > 130);
            } else {
                this.support = current;
                this.supportX = current.x;
            }
        } else if (this.phase !== 'air') {
            this.y = ground;
        }

        if (this.phase === 'air') {
            this.fly(dtMS / 1000, platforms, width, ground);
        } else if (this.phase === 'walk') {
            const dx = this.walkTarget - this.x;
            const step = this.speed * dtMS / 1000;
            this.x += clamp(dx, -step, step);
            if (Math.abs(dx) <= step) this.finishWalk();
        } else {
            this.timer -= dtMS;
            if (this.timer <= 0) {
                if (this.phase === 'prepare') this.launch(platforms, ground);
                else if (this.phase === 'act') this.rest(650);
                else this.chooseAction(platforms, width);
            }
        }

        this.spirit.root.position.set(this.x, this.y);
        this.spirit.updateIconFollow();
    }

    private chooseAction(platforms: readonly Platform[], width: number): void {
        const support = this.support;
        if (support && !this.explored) {
            this.explored = true;
            const top = foothold(support, width);
            if (top.right - top.left < 80) {
                this.face(this.facing === 1 ? -1 : 1);
                this.rest(850);
            } else if (Math.random() < 0.22) {
                this.act('Roll');
            } else {
                this.walk(Math.abs(this.x - top.left) > Math.abs(this.x - top.right) ? top.left : top.right);
            }
            return;
        }

        if (this.cooldown === 0 && this.visited.size < 3 && (support || Math.random() < 0.68)) {
            const hop = findHop(this.x, this.y, width, platforms, support, this.visited);
            if (hop) {
                this.departure = { kind: 'hop', hop };
                this.walk(hop.takeoff);
                return;
            }
        }
        if (support) {
            const top = foothold(support, width);
            const leftRoom = top.left - 12;
            const rightRoom = width - 12 - top.right;
            const direction: 1 | -1 = Math.min(leftRoom, rightRoom) < 64
                ? (rightRoom > leftRoom ? 1 : -1)
                : (Math.random() < 0.5 ? -1 : 1);
            this.departure = { kind: 'leave', direction };
            this.walk(direction === 1 ? top.right : top.left);
            return;
        }

        const roll = Math.random();
        if (roll < 0.44) {
            const margin = Math.min(70, width / 2);
            this.walk(randomBetween(margin, width - margin));
        } else if (roll < 0.72) {
            const chute = roll >= 0.60;
            this.startFlight(chute ? randomBetween(-40, 40) : 0, -Math.sqrt(2 * GRAVITY * (chute ? 210 : 64)), chute);
        } else if (roll < 0.88) {
            this.act(groundActions[Math.floor(Math.random() * groundActions.length)]);
        } else {
            this.rest(randomBetween(1400, 3000));
        }
    }

    private walk(x: number): void {
        this.walkTarget = x;
        if (Math.abs(x - this.x) < 1) {
            this.finishWalk();
            return;
        }
        this.face(x > this.x ? 1 : -1);
        this.phase = 'walk';
        this.speed = randomBetween(50, 84);
        this.spirit.setAction('Walk', true);
    }

    private finishWalk(): void {
        this.rest(randomBetween(700, 1450));
        if (this.departure) {
            this.phase = 'prepare';
            this.timer = 300;
            const d = this.departure;
            this.face(d.kind === 'leave' ? d.direction : d.hop.vx >= 0 ? 1 : -1);
        }
    }

    private launch(platforms: readonly Platform[], ground: number): void {
        const d = this.departure;
        if (d?.kind === 'hop' && platforms.includes(d.hop.target) &&
            d.hop.target.x === d.hop.targetX && Math.abs(this.x - d.hop.takeoff) <= 1) {
            this.startFlight(d.hop.vx, d.hop.vy, false, d.hop.durationSeconds);
        } else if (d?.kind === 'leave') {
            const strength = Math.random();
            const rise = Math.min(12 + 62 * strength, Math.max(0, this.y - 98));
            const vy = -Math.sqrt(2 * GRAVITY * rise);
            const drop = Math.max(0, ground - this.y);
            const chute = drop > 130;
            const flightTime = -vy / GRAVITY + (chute
                ? (rise + drop) / 88
                : Math.sqrt(2 * (rise + drop) / GRAVITY));
            const room = d.direction > 0 ? window.innerWidth - 12 - this.x : this.x - 12;
            const speed = Math.min(randomBetween(85, 165) + 115 * strength,
                Math.max(0, room - 2) / Math.max(0.1, flightTime));
            this.leavingPlatform = this.support?.id;
            this.startFlight(d.direction * speed, vy, chute);
        } else {
            this.departure = undefined;
            this.rest(450);
        }
    }

    private startFlight(vx: number, vy: number, useChute: boolean, rollSeconds?: number): void {
        this.departure = undefined;
        this.support = undefined;
        this.phase = 'air';
        this.vx = vx;
        this.vy = vy;
        this.useChute = useChute;
        this.spirit.setAction(rollSeconds === undefined ? 'Jump' : 'Roll', false, rollSeconds);
    }

    private fly(dt: number, platforms: readonly Platform[], width: number, ground: number): void {
        if (this.useChute && this.vy >= 0 && !this.chuteOpen) {
            this.chuteOpen = true;
            this.spirit.setParachute(true);
            this.spirit.setAction('Fly', true);
        }
        const nextVy = this.chuteOpen ? 88 : this.vy + GRAVITY * dt;
        const nextY = this.y + (this.chuteOpen ? nextVy : (this.vy + nextVy) / 2) * dt;
        const margin = Math.min(12, width / 2);
        const nextX = clamp(this.x + this.vx * dt, margin, width - margin);
        const hit = crossedPlatform(this.x, this.y, nextX, nextY, width, platforms, this.leavingPlatform);
        this.x = nextX;
        this.y = nextY;
        this.vy = nextVy;
        if (hit && foothold(hit, width).y <= ground) {
            const top = foothold(hit, width);
            this.x = clamp(this.x, top.left, top.right);
            this.y = top.y;
            this.support = hit;
            this.supportX = hit.x;
            this.visited.add(hit.id);
            this.explored = false;
        } else if (nextY >= ground) {
            this.y = ground;
            if (this.visited.size) this.cooldown = randomBetween(8000, 15000);
            this.visited.clear();
        } else return;

        if (this.chuteOpen) this.spirit.setParachute(false);
        this.chuteOpen = false;
        this.leavingPlatform = undefined;
        this.rest(randomBetween(700, 1400));
    }

    private rest(ms: number): void {
        this.phase = 'idle';
        this.timer = ms;
        this.spirit.setAction('Idle', true);
    }

    private act(action: string): void {
        this.phase = 'act';
        this.timer = 1000;
        this.spirit.setAction(action, false);
    }

    private face(direction: 1 | -1): void {
        this.facing = direction;
        this.spirit.setFacing(direction);
    }
}
