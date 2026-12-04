import * as PIXI from 'pixi.js';
import { GroundSystem } from './GroundSystem';

import { meadow, meadowRandom, type Season } from './seasons';

const FLOWER_WIDTH = 30;
const ROOT_Y = 56;
const FLOWER_HEIGHT = ROOT_Y + 2;
const FLOWER_ROOT_X = FLOWER_WIDTH / 2;

const blossoms = [
    // Daisy, tulip, poppy, lavender.
    '<path d="M0-8C4-9 5-4 3-2C8-4 10 2 6 4L3 4C6 9 0 11-2 6C-5 10-9 5-5 2C-10 1-7-6-3-3C-5-8-2-10 0-8Z"/><circle r="2.5" fill="#e7ab4c"/>',
    '<path d="M-6-7-2-4 0-9 3-4 6-7Q7 2 0 4Q-7 3-6-7Z"/><path d="M0-7Q4-1 0 3" stroke="#fff" opacity=".45" fill="none"/>',
    '<path d="M0-3C-5-10-11-4-7 1C-8 6-1 7 0 3C4 7 10 3 7-1C10-6 3-9 0-3Z"/><circle r="2" fill="#5a3632"/>',
    '<path d="M0 2V-12" stroke="currentColor"/><ellipse cy="-12" rx="2" ry="3"/><ellipse cx="-2" cy="-8" rx="3" ry="2" transform="rotate(25 -2 -8)"/><ellipse cx="2" cy="-5" rx="3" ry="2" transform="rotate(-25 2 -5)"/><ellipse cx="-2" cy="-2" rx="3" ry="2"/>',
    // Allium, foxglove, coneflower, cosmos.
    '<circle r="5"/><circle cx="-4" cy="-2" r="2.8"/><circle cx="4" cy="-2" r="2.8"/><circle cy="-5" r="2.8"/><circle cx="2" cy="-2" r="1" fill="#fff" opacity=".65"/>',
    '<path d="M0 3V-12" stroke="currentColor"/><path d="M0-11q7-4 6 3q-3 3-6-3M0-7q-8-3-7 4q4 2 7-4M0-3q8-3 7 4q-5 3-7-4Z"/>',
    '<path d="M0 0Q-6-2-9 4Q-6 6-2 2Q-4 9-1 9L1 3Q4 10 7 7L3 2Q8 7 10 3Q6-1 0 0Z"/><ellipse cy="-1" rx="4" ry="2.6" fill="#995036"/>',
    '<path d="M0-2Q-5-11-7-4L-3 0Q-11-1-8 5L-2 3Q-5 10 1 8L2 3Q10 9 9 3L4 1Q12-4 5-6L2-2Q1-12-2-7Z"/><circle r="2.2" fill="#d8993e"/>',
    // Crocus, primrose, snowdrop and hellebore.
    '<path d="M0 5C-9 2-7-6-5-8Q-1-8 0-4Q2-10 5-7Q8-2 0 5Z"/><path d="M0 1V-5" stroke="#e7ab4c"/>',
    '<path d="M0-6Q5-10 5-4Q11-3 6 1Q8 7 2 6Q-3 10-5 4Q-11 2-7-3Q-6-7 0-6Z"/><circle r="2.4" fill="#f3cb57"/>',
    '<path d="M0 0Q1-7 6-5L6-1" stroke="currentColor" fill="none"/><path d="M6-2Q2 0 4 5L6 3 9 6 11 3Q11-1 6-2Z"/><path d="m7 2 1 2" stroke="#8da98f"/>',
    '<path d="M0-5Q5-8 6-2Q11 1 5 4Q5 10 0 6Q-6 9-6 3Q-12-2-5-3Q-5-9 0-5Z"/><circle r="2.3" fill="#8a9861"/>',
];

export function generateFlowerSvg(season: Season, variant: number): string {
    const palette = meadow[season];
    const shapes = season === 'winter' ? [10, 11] : season === 'autumn' ? [0, 2, 3, 4, 6, 7, 11] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const shape = shapes[variant % shapes.length];
    const color = palette.flowers[variant % palette.flowers.length];
    const rng = meadowRandom(37 + variant);
    const stem = season === 'winter' ? '#637e62' : season === 'autumn' ? '#766a3b' : '#41694a';
    const x = FLOWER_ROOT_X + (rng() - 0.5) * 11;
    const y = (season === 'winter' ? 22 : 13) + rng() * 11;
    return encodeURIComponent(`
        <svg xmlns="http://www.w3.org/2000/svg" width="${FLOWER_WIDTH}" height="${FLOWER_HEIGHT}" viewBox="0 0 ${FLOWER_WIDTH} ${FLOWER_HEIGHT}">
            <path d="M${FLOWER_ROOT_X} ${ROOT_Y} Q${FLOWER_ROOT_X} ${(y + ROOT_Y) / 2} ${x} ${y}" fill="none" stroke="${stem}" stroke-width="1.6" stroke-linecap="round"/>
            <path d="M15 50Q6 49 5 42Q13 42 15 50ZM15 44Q18 37 24 37Q23 43 15 44Z" fill="${stem}"/>
            <g transform="translate(${x} ${y})" fill="${color}" color="${stem}">${blossoms[shape]}</g>
        </svg>`);
}

export function createFlowerSprite(texture: PIXI.Texture): PIXI.Sprite {
    const sprite = new PIXI.Sprite(texture);
    sprite.anchor.set(FLOWER_ROOT_X / FLOWER_WIDTH, ROOT_Y / FLOWER_HEIGHT);
    return sprite;
}

export function loadFlowerTextures(season: Season): Promise<PIXI.Texture[]> {
    return Promise.all(Array.from({ length: 18 }, (_, i) =>
        PIXI.Assets.load(`data:image/svg+xml;charset=utf-8,${generateFlowerSvg(season, i)}`)));
}

interface FlowerInstance {
    sprite: PIXI.Sprite;
    swaySpeed: number;
    swayOffset: number;
}

export class FlowerSystem {
    /** 后层容器（角色后面，zIndex=9 < 角色 zIndex=10） */
    public container: PIXI.Container;
    /** 前层容器（角色前面，zIndex=15 > 角色 zIndex=10） */
    public frontContainer: PIXI.Container;
    private flowers: FlowerInstance[] = [];
    private groundSystem: GroundSystem;
    private currentSeason: 'spring' | 'summer' | 'autumn' | 'winter' = 'summer';
    private app: PIXI.Application | null = null;

    constructor(groundSystem: GroundSystem) {
        this.groundSystem = groundSystem;
        // 后层：角色后面
        this.container = new PIXI.Container();
        this.container.zIndex = 9;
        // 前层：角色前面
        this.frontContainer = new PIXI.Container();
        this.frontContainer.zIndex = 15;
    }

    private spawnVersion = 0;

    public async setSeason(season: 'spring' | 'summer' | 'autumn' | 'winter') {
        if (this.currentSeason === season) return;
        this.currentSeason = season;
        
        if (this.app) {
            await this.spawnFlowers(this.app);
        }
    }

    public async setup(app: PIXI.Application) {
        this.app = app;
        app.stage.addChild(this.container);
        app.stage.addChild(this.frontContainer);
        await this.spawnFlowers(app);
    }

    public async spawnFlowers(app: PIXI.Application) {
        const version = ++this.spawnVersion;
        for (const flower of this.flowers) flower.sprite.destroy();
        this.flowers = [];

        const season = this.currentSeason;
        const textures = await loadFlowerTextures(season);
        if (version !== this.spawnVersion || this.container.destroyed) return;
        const screenW = app.screen.width;
        const spacing = season === 'winter' ? 192 : 86;
        const clusters = Math.max(1, Math.floor(screenW / spacing));
        const groundSurfacePoints = this.groundSystem.surfacePoints;
        const rng = meadowRandom(12345);

        for (let i = 0; i < clusters; i++) {
            const center = (i + 0.35 + rng() * 0.3) * screenW / clusters;
            const size = season !== 'winter' && i % 3 === 0 ? 2 : 1;
            for (let j = 0; j < size; j++) {
                const x = Math.min(screenW - 2, Math.max(2, center + (j - (size - 1) / 2) * (9 + rng() * 4)));
                const sprite = createFlowerSprite(textures[(i * 5 + j * 7) % textures.length]);
                const xTexture = x % GroundSystem.STRIP_WIDTH;
                let groundY = GroundSystem.SURFACE_START_Y_IN_TEXTURE;
                for (let k = 0; k < groundSurfacePoints.length - 1; k++) {
                    const a = groundSurfacePoints[k], b = groundSurfacePoints[k + 1];
                    if (xTexture < a.x || xTexture >= b.x) continue;
                    const t = (xTexture - a.x) / (b.x - a.x);
                    groundY = a.y + (b.y - a.y) * t;
                    break;
                }

                sprite.scale.set(0.64 + rng() * 0.36);
                sprite.position.set(x, this.groundSystem.getGroundY(app.screen.height) + groundY + 2);
                const layer = j === 0 && i % 2 === 0 ? this.frontContainer : this.container;
                layer.addChild(sprite);
                this.flowers.push({ sprite, swaySpeed: 2 + rng() * 2, swayOffset: rng() * Math.PI * 2 });
            }
        }
    }

    public update(time: number) {
        for (const flower of this.flowers) {
            // Wind Sway
            const wind = Math.sin(time * flower.swaySpeed + flower.swayOffset);
            // Rotate around bottom anchor
            // Max rotation around 5-10 degrees (0.08 - 0.17 rad)
            flower.sprite.rotation = wind * 0.1;
        }
    }

    public resize(app: PIXI.Application) {
        // Re-spawn on resize (lazy way to handle distribution)
        this.spawnFlowers(app);
    }
}
