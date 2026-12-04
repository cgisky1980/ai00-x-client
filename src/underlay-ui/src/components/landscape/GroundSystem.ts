import * as PIXI from 'pixi.js';

import { meadow, meadowRandom } from './seasons';

/** Visual overlap with the lawn so planted feet sit among the grass roots. */
export const LAWN_FOOT_INSET = 6;

export interface GroundGeometry {
    surfacePoints: { x: number, y: number }[];
    physicsPoints: { x: number, y: number }[];
    turfBottomPoints: { x: number, y: number }[];
    stoneConfig: { x: number, y: number, r: number, opacity: number, colorIndex: number }[];
    waterStartX?: number;
    waterEndX?: number;
    waterDepth?: number;
}

export const generateGroundGeometry = (width: number, height: number): GroundGeometry => {
    const surfacePoints: { x: number, y: number }[] = [];
    const physicsPoints: { x: number, y: number }[] = [];
    const startY = 25;
    // 物理地面必须与草地表面线重合：角色脚底锚点现在直接贴内容底边，不能再上抬
    const PHYSICS_OFFSET = 0;

    const SAMPLE_STEP = 20;
    const numSamples = Math.ceil(width / SAMPLE_STEP) + 1;

    for (let i = 0; i < numSamples; i++) {
        const x = Math.min(i * SAMPLE_STEP, width);
        
        const wave1 = Math.sin(x * 0.008) * 1.5;
        const wave2 = Math.sin(x * 0.023 + 1.7) * 0.8;
        const y = startY + wave1 + wave2;

        surfacePoints.push({ x, y });
        physicsPoints.push({ x, y: y - PHYSICS_OFFSET });
    }

    surfacePoints[0] = { x: 0, y: startY };
    surfacePoints[surfacePoints.length - 1] = { x: width, y: startY };
    physicsPoints[0] = { x: 0, y: startY - PHYSICS_OFFSET };
    physicsPoints[physicsPoints.length - 1] = { x: width, y: startY - PHYSICS_OFFSET };

    const turfBottomPoints: { x: number, y: number }[] = [];
    for (let i = surfacePoints.length - 1; i >= 0; i--) {
        const topPt = surfacePoints[i];
        const thickness = 10 + Math.sin(topPt.x * 0.014) * 2;
        turfBottomPoints.push({ x: topPt.x, y: topPt.y + thickness });
    }

    const random = meadowRandom(width);
    const stones = [];
    const numStones = Math.floor(width / 40);
    for (let i = 0; i < numStones; i++) {
        const sx = 20 + random() * (width - 40);
        const sy = 55 + random() * (height - 75);
        const r = 2 + random() * 3;
        const opacity = 0.15 + random() * 0.3;
        const colorIndex = random() > 0.5 ? 0 : 1;
        stones.push({ x: sx, y: sy, r, opacity, colorIndex });
    }

    return {
        surfacePoints,
        physicsPoints,
        turfBottomPoints,
        stoneConfig: stones,
    };
};

export const renderGroundSvg = (width: number, height: number, geo: GroundGeometry, season: 'spring' | 'summer' | 'autumn' | 'winter'): string => {
    const { surfacePoints, turfBottomPoints, stoneConfig } = geo;
    const startY = 25;

    const colors = meadow[season];
    let dirtPath = `M 0 ${height} L 0 ${startY}`;
    for (let i = 0; i < surfacePoints.length - 1; i++) {
        const p0 = surfacePoints[i];
        const p1 = surfacePoints[i + 1];
        const cp1x = p0.x + (p1.x - p0.x) / 3;
        const cp2x = p1.x - (p1.x - p0.x) / 3;
        dirtPath += ` C ${cp1x} ${p0.y}, ${cp2x} ${p1.y}, ${p1.x} ${p1.y}`;
    }
    dirtPath += ` L ${width} ${height} Z`;

    let turfPath = `M 0 ${surfacePoints[0].y}`;
    for (let i = 0; i < surfacePoints.length - 1; i++) {
        const p0 = surfacePoints[i];
        const p1 = surfacePoints[i + 1];
        const cp1x = p0.x + (p1.x - p0.x) / 3;
        const cp2x = p1.x - (p1.x - p0.x) / 3;
        turfPath += ` C ${cp1x} ${p0.y}, ${cp2x} ${p1.y}, ${p1.x} ${p1.y}`;
    }

    const lastSurface = surfacePoints[surfacePoints.length - 1];
    turfPath += ` L ${lastSurface.x} ${turfBottomPoints[0].y}`;

    for (let i = 0; i < turfBottomPoints.length - 1; i++) {
        const p0 = turfBottomPoints[i];
        const p1 = turfBottomPoints[i + 1];
        const cp1x = p0.x + (p1.x - p0.x) / 3;
        const cp2x = p1.x - (p1.x - p0.x) / 3;
        turfPath += ` C ${cp1x} ${p0.y}, ${cp2x} ${p1.y}, ${p1.x} ${p1.y}`;
    }

    turfPath += ' Z';

    let stones = '';
    for (const s of stoneConfig) {
        stones += `<g transform='translate(${s.x.toFixed(1)} ${s.y.toFixed(1)})' opacity='${s.opacity}'>
            <path d='M-${s.r} 1 l2 -3 l${s.r} -1 l3 3 l-2 2z' fill='${colors.mineral}'/>
            <path d='M-${s.r} 1 l2 -3 h${s.r}' fill='none' stroke='${colors.mineral}'/></g>`;
    }

    let roots = '';
    const random = meadowRandom(width);
    for (let x = 8; x < width; x += 18 + random() * 34) {
        const depth = 5 + random() * 14;
        roots += `<path d='M${x} 32 q-3 7 1 ${depth} l-3 4 m3 -4 l4 -4'/>`;
    }
    return encodeURIComponent(`
        <svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}' viewBox='0 0 ${width} ${height}'>
            <defs><linearGradient id='earth' x2='0' y2='1' gradientUnits='objectBoundingBox'>
                <stop stop-color='${colors.earth}'/><stop offset='1' stop-color='${colors.deep}'/>
            </linearGradient><linearGradient id='moss' x2='0' y2='1'>
                <stop stop-color='${colors.blades[2]}'/><stop offset='.3' stop-color='${colors.turf}'/>
                <stop offset='1' stop-color='${colors.shade}'/></linearGradient></defs>
            <path d='${dirtPath}' fill='url(#earth)'/>
            ${stones}
            <g fill='none' stroke='${colors.mineral}' stroke-linecap='round' opacity='.55'>${roots}</g>
            <path d='${turfPath}' fill='url(#moss)'/>
        </svg>
    `.trim().replace(/\n/g, '').replace(/\s+/g, ' '));
};

export class GroundSystem {
    public container: PIXI.Container;
    public surfacePoints: { x: number, y: number }[] = [];
    public physicsPoints: { x: number, y: number }[] = [];
    public groundSprite: PIXI.TilingSprite | null = null;
    public geometry: GroundGeometry | null = null;
    private currentSeason: 'spring' | 'summer' | 'autumn' | 'winter' = 'summer';

    public static readonly STRIP_WIDTH = 2048 * 2;
    /** 贴图高度 = 地表上方留白 + 从地表到屏幕底部的泥土厚度，保证地面下沿贴住屏幕下沿。 */
    public static readonly GROUND_TEXTURE_HEIGHT = 175;
    public static readonly SURFACE_OFFSET_FROM_BOTTOM = 150;
    public static readonly SURFACE_START_Y_IN_TEXTURE = 25;

    constructor() {
        this.container = new PIXI.Container();
        this.container.zIndex = -10;
    }

    public getGroundY(screenHeight: number): number {
        return screenHeight - GroundSystem.SURFACE_OFFSET_FROM_BOTTOM - GroundSystem.SURFACE_START_Y_IN_TEXTURE;
    }

    public async setup(app: PIXI.Application) {
        this.geometry = generateGroundGeometry(GroundSystem.STRIP_WIDTH, GroundSystem.GROUND_TEXTURE_HEIGHT);
        this.surfacePoints = this.geometry.surfacePoints;
        this.physicsPoints = this.geometry.physicsPoints;

        const svg = renderGroundSvg(GroundSystem.STRIP_WIDTH, GroundSystem.GROUND_TEXTURE_HEIGHT, this.geometry, this.currentSeason);
        const groundTexture = await PIXI.Assets.load(`data:image/svg+xml;charset=utf-8,${svg}`);

        this.groundSprite = new PIXI.TilingSprite({
            texture: groundTexture,
            width: app.screen.width,
            height: GroundSystem.GROUND_TEXTURE_HEIGHT
        });

        this.groundSprite.position.set(0, this.getGroundY(app.screen.height));
        this.container.addChild(this.groundSprite);
        app.stage.addChild(this.container);
    }

    public async setSeason(season: 'spring' | 'summer' | 'autumn' | 'winter') {
        if (this.currentSeason === season || !this.geometry || !this.groundSprite) return;
        this.currentSeason = season;

        const svg = renderGroundSvg(GroundSystem.STRIP_WIDTH, GroundSystem.GROUND_TEXTURE_HEIGHT, this.geometry, season);
        const newTexture = await PIXI.Assets.load(`data:image/svg+xml;charset=utf-8,${svg}`);

        if (this.currentSeason === season && !this.groundSprite.destroyed) this.groundSprite.texture = newTexture;
    }

    public resize(width: number, height: number) {
        if (this.groundSprite) {
            this.groundSprite.width = width;
            this.groundSprite.position.y = this.getGroundY(height);
        }
    }
}
