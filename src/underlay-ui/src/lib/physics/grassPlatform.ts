import type { Platform } from './PhysicsSystem';

/** The root of the grass blades sits just inside the top of the painted soil. */
export const SOIL_TOP = -5;
export const GRASS_ROOT = SOIL_TOP + 3;

export function hasGrassPlatform(platform: Platform): boolean {
    return platform.type === 'category' || platform.type === 'widget';
}
