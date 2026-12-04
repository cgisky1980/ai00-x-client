import * as PIXI from 'pixi.js';
import { GroundSystem } from './GroundSystem';

import { meadow, meadowRandom, type Season } from './seasons';

const GRASS_ROOT_DEPTH = 5;
const FOREGROUND_EXTRA_DEPTH = 12;
const FRONT_BLADE_HEIGHT = 55;
const BACK_BLADE_HEIGHT = 22;

export const generateGrassSvg = (width: number, height: number, colors: string[], density: number = 1, foreground?: Season) => {
    let paths = '';
    const random = meadowRandom(width * 31 + height);
    const groups = Math.max(1, Math.round(width / 13 * density));
    for (let i = 0; i < groups; i++) {
        const root = (i + random() * 0.7) * width / groups;
        const tuft = (0.22 + random() * 0.44) * height;
        for (let leaf = -1; leaf <= 1; leaf++) {
            const x = Math.round(root + leaf * 2);
            const h = Math.round(tuft * (0.5 + random() * 0.5));
            const lean = Math.round(leaf * h * 0.38 + h * 0.15);
            const color = colors[Math.floor(random() * colors.length)];
            paths += `<path d='M${x-2} ${height} q1 ${-h/2} ${lean} ${-h} q1 ${h/2} ${4-lean} ${h}z' fill='${color}'/>`;
        }
    }
    const textureHeight = height + (foreground ? FOREGROUND_EXTRA_DEPTH : 0);
    const ground = foreground && meadow[foreground];
    const cover = ground ? `
        <defs><linearGradient id='root-cover' x2='0' y2='1'>
            <stop stop-color='${ground.turf}'/>
            <stop offset='.6' stop-color='${ground.shade}'/>
            <stop offset='1' stop-color='${ground.earth}'/>
        </linearGradient></defs>
        <path d='M0 ${height - GRASS_ROOT_DEPTH}H${width}V${textureHeight}H0Z' fill='url(#root-cover)'/>
    ` : '';
    return encodeURIComponent(`
        <svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${textureHeight}' viewBox='0 0 ${width} ${textureHeight}'>
            ${paths}
            ${cover}
        </svg>
    `.trim().replace(/\n/g, '').replace(/\s+/g, ' '));
};

export class GrassSystem {
    public meshBack: PIXI.Mesh | null = null;
    public meshFront: PIXI.Mesh | null = null;
    
    private groundSystem: GroundSystem;
    private currentSeason: 'spring' | 'summer' | 'autumn' | 'winter' = 'summer';
    private app: PIXI.Application | null = null;

    constructor(groundSystem: GroundSystem) {
        this.groundSystem = groundSystem;
    }

    public async setSeason(season: 'spring' | 'summer' | 'autumn' | 'winter') {
        if (this.currentSeason === season) return;
        this.currentSeason = season;
        
        if (this.app) {
            await this.rebuildGrass(this.app);
        }
    }

    private async rebuildGrass(app: PIXI.Application) {
        const season = this.currentSeason;
        const colors = meadow[season];
        const isWinter = this.currentSeason === 'winter';
        
        const grassSvgFront = generateGrassSvg(512, FRONT_BLADE_HEIGHT, colors.blades, isWinter ? 0.26 : 1.15, season);
        const grassSvgBack = generateGrassSvg(512, BACK_BLADE_HEIGHT, [colors.shade, colors.turf], isWinter ? 0.3 : 1.3);

        const grassTextureFront = await PIXI.Assets.load(`data:image/svg+xml;charset=utf-8,${grassSvgFront}`);
        const grassTextureBack = await PIXI.Assets.load(`data:image/svg+xml;charset=utf-8,${grassSvgBack}`);

        if (season !== this.currentSeason || app.stage.destroyed) return;
        grassTextureFront.source.style.addressModeU = 'repeat';
        grassTextureFront.source.style.addressModeV = 'clamp-to-edge';
        grassTextureBack.source.style.addressModeU = 'repeat';
        grassTextureBack.source.style.addressModeV = 'clamp-to-edge';

        if (this.meshFront) {
            app.stage.removeChild(this.meshFront);
            this.meshFront.destroy();
        }
        if (this.meshBack) {
            app.stage.removeChild(this.meshBack);
            this.meshBack.destroy();
        }

        this.meshBack = this.createGrassMesh(app, grassTextureBack, -15, BACK_BLADE_HEIGHT);
        this.meshFront = this.createGrassMesh(app, grassTextureFront, 20, FRONT_BLADE_HEIGHT + FOREGROUND_EXTRA_DEPTH);

        app.stage.addChild(this.meshBack);
        app.stage.addChild(this.meshFront);
    }

    private createGrassMesh(app: PIXI.Application, texture: PIXI.Texture, zIndex: number, height: number) {
        const segments = Math.ceil(app.screen.width / 40); // Segments for wind
        
        const geometry = new PIXI.PlaneGeometry({
            width: app.screen.width,
            height: height,
            verticesX: segments,
            verticesY: 2
        });
        
        const mesh = new PIXI.Mesh({
            geometry,
            texture
        });
        mesh.zIndex = zIndex;
        mesh.position.set(0, 0); 
        return mesh;
    }

    public async setup(app: PIXI.Application) {
        this.app = app;
        await this.rebuildGrass(app);
    }

    public update(time: number, app: PIXI.Application) {
        if (this.meshBack) this.updateGrassMesh(app, this.meshBack, time, 0.7, 3, BACK_BLADE_HEIGHT, GRASS_ROOT_DEPTH);
        if (this.meshFront) this.updateGrassMesh(app, this.meshFront, time, 1.0, 5,
            FRONT_BLADE_HEIGHT + FOREGROUND_EXTRA_DEPTH, GRASS_ROOT_DEPTH + FOREGROUND_EXTRA_DEPTH);
    }

    private updateGrassMesh(app: PIXI.Application, mesh: PIXI.Mesh, time: number, speed: number, amp: number, fixedHeight: number, depth: number) {
        const geometry = mesh.geometry;
        const verticesBuffer = geometry.getBuffer('aPosition');
        const uvsBuffer = geometry.getBuffer('aUV') || geometry.getBuffer('aTextureCoord');
        
        if (!verticesBuffer || !uvsBuffer) return;

        const vertices = verticesBuffer.data;
        const totalPoints = vertices.length / 2;
        const verticesX = totalPoints / 2;
        
        const w = app.screen.width;
        const segW = w / (verticesX - 1);
        
        for (let i = 0; i < verticesX; i++) {
            const xScreen = i * segW;
            
            const xTexture = xScreen % GroundSystem.STRIP_WIDTH;
            
            let groundY = 25;
            const groundSurfacePoints = this.groundSystem.surfacePoints;
            
            for (let j = 0; j < groundSurfacePoints.length - 1; j++) {
                if (xTexture >= groundSurfacePoints[j].x && xTexture <= groundSurfacePoints[j+1].x) {
                    const p0 = groundSurfacePoints[j];
                    const p1 = groundSurfacePoints[j+1];
                    const t = (xTexture - p0.x) / (p1.x - p0.x);
                    groundY = p0.y + (p1.y - p0.y) * t;
                    break;
                }
            }

            const wind = Math.sin(time * speed + i * 0.2) * amp;
            
            const surfaceScreenY = this.groundSystem.getGroundY(app.screen.height) + groundY;
            
            const bottomY = surfaceScreenY + depth;
            const topY = bottomY - fixedHeight;
            
            vertices[i * 2] = xScreen + wind;
            vertices[i * 2 + 1] = topY; 
            
            vertices[(i + verticesX) * 2] = xScreen;
            vertices[(i + verticesX) * 2 + 1] = bottomY;
        }
        verticesBuffer.update();

        // Update UVs for tiling
        const uvs = uvsBuffer.data;
        const textureW = 512; // Our generated SVG width
        const totalRatio = w / textureW;
        
        for (let i = 0; i < verticesX; i++) {
            const u = (i / (verticesX - 1)) * totalRatio;
            
            // Top UV
            uvs[i * 2] = u;
            uvs[i * 2 + 1] = 0;
            
            // Bottom UV
            uvs[(i + verticesX) * 2] = u;
            uvs[(i + verticesX) * 2 + 1] = 1;
        }
        uvsBuffer.update();
    }

    public resize(_width: number, _height: number) {
        // We just rely on update loop to fix positions based on screen width/height
    }
}
