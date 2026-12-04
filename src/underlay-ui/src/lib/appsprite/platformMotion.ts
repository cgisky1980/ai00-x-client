import type { Platform } from '../physics/PhysicsSystem';
import { GRASS_ROOT } from '../physics/grassPlatform';

export const GRAVITY = 1320; // screen pixels / second²
const MAX_SPEED = 265;
const FOOT_MARGIN = 12;
const HEADROOM = 98;

export function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

/** Usable footprint excludes rounded corners and off-screen portions of a tile. */
export function foothold(p: Platform, width: number) {
    return {
        left: Math.max(FOOT_MARGIN, p.x - p.width / 2 + FOOT_MARGIN),
        right: Math.min(width - FOOT_MARGIN, p.x + p.width / 2 - FOOT_MARGIN),
        y: p.y + (p.type === 'bench' ? 0 : GRASS_ROOT),
    };
}

export interface Hop {
    takeoff: number;
    vx: number;
    vy: number;
    durationSeconds: number;
    target: Platform;
    targetX: number;
}

/** Use the same gravity at selection and in flight; aim for the descending crossing. */
export function findHop(x: number, y: number, width: number, platforms: readonly Platform[],
    support: Platform | undefined, visited: ReadonlySet<string>): Hop | undefined {
    const source = support ? foothold(support, width) : { left: FOOT_MARGIN, right: width - FOOT_MARGIN };
    // On a tall desktop even a default widget can be several hundred pixels above the lawn.
    const maxRise = support ? 360 : Math.max(360, y * 0.78);
    let best: Hop | undefined;
    let bestDistance = Infinity;
    for (const target of platforms) {
        if (visited.has(target.id) || target.id === support?.id) continue;
        const dest = foothold(target, width);
        const rise = y - dest.y;
        if (dest.right < dest.left || dest.y < HEADROOM || rise < -96 || rise > maxRise) continue;
        if (!support && rise <= 0) continue;
        const fromLeft = x < target.x;
        const edge = fromLeft ? dest.left : dest.right;
        const takeoff = clamp(edge + (fromLeft ? -60 : 60), source.left, source.right);
        const inset = Math.min(5, (dest.right - dest.left) / 2);
        const landing = clamp(takeoff, dest.left + inset, dest.right - inset);
        const approach = Math.abs(takeoff - x);
        const apex = Math.min(Math.max(0, rise) + 36, y - HEADROOM);
        if (apex <= 0 || apex <= rise || (!support && approach > 360)) continue;
        const vy = -Math.sqrt(2 * GRAVITY * apex);
        const duration = (-vy + Math.sqrt(2 * GRAVITY * (apex - rise))) / GRAVITY;
        const vx = (landing - takeoff) / duration;
        const distance = approach + Math.abs(landing - takeoff) + Math.abs(rise);
        if (Math.abs(vx) <= MAX_SPEED && distance < bestDistance) {
            best = { takeoff, vx, vy, durationSeconds: duration, target, targetX: target.x };
            bestDistance = distance;
        }
    }
    return best;
}

/** First grass top crossed by the descending feet, even on a slow frame. */
export function crossedPlatform(x: number, y: number, nextX: number, nextY: number,
    width: number, platforms: readonly Platform[], leavingPlatform?: string): Platform | undefined {
    if (nextY <= y) return;
    let first: Platform | undefined;
    for (const p of platforms) {
        if (p.id === leavingPlatform) continue;
        const top = foothold(p, width);
        if (top.y < y || top.y > nextY || (first && first.y <= p.y)) continue;
        const footX = x + (nextX - x) * (top.y - y) / (nextY - y);
        // Allow sub-pixel integration error at the planned landing point.
        if (footX >= top.left - 1 && footX <= top.right + 1) first = p;
    }
    return first;
}
