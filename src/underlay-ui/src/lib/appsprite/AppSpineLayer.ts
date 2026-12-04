import * as PIXI from 'pixi.js';
import { Spine } from '@esotericsoftware/spine-pixi-v8';

/**
 * 应用精灵渲染层：复用花园的 PIXI Application，不创建第二个 canvas / ticker。
 *
 * 素材：自有 Spine 4.2 骨架（public/pet/skeleton/）。
 * 换头：spine.addSlotObject('Base/Head', container)，图标头随骨骼动画摆动。
 * 语义：图标小人是「工具的拟人化」，不是宠物；使用时长只驱动视觉强度。
 */

const SKELETON_ALIAS = 'app-spirit-skeleton';
const ATLAS_ALIAS = 'app-spirit-atlas';
const SKELETON_URL = '/underlay/pet/skeleton/Characters.json';
const ATLAS_URL = '/underlay/pet/skeleton/Characters.atlas';

/** Head slot 在 atlas 里的原始 region 尺寸（offsets），图标需 pad 到此尺寸保形 */
const HEAD_REGION_W = 162;
const HEAD_REGION_H = 148;
/** 图标外框尺寸（正方形，居中于 head region） */
const FRAME_SIZE = 132;
const FRAME_RADIUS = 30;
// Relative to the authored head attachment, so the shoulder clearance scales with the spirit.
const ICON_HEAD_SCALE = 0.86;
const NECK_CLEARANCE = 9;

/** 排名徽章：胶囊高度与相对图标顶边的留白（屏幕像素） */
const RANK_BADGE_HEIGHT = 15;
const RANK_BADGE_GAP = 5;

export interface AppSpiritOptions {
    /** 显示尺寸（屏幕像素高度） */
    height?: number;
    /** 初始动作，默认 Idle */
    action?: string;
    /** 是否自动更新动画，默认 true */
    autoUpdate?: boolean;
}

export interface AppSpirit {
    readonly spine: Spine;
    readonly root: PIXI.Container;
    setIcon(iconBase64: string | undefined): void;
    setAction(action: string, loop?: boolean, durationSeconds?: number): void;
    /** 朝向：1=右，-1=左。只翻转身体，图标头保持正向 */
    setFacing(direction: 1 | -1): void;
    /** 每帧调用：让图标头跟随 Head 骨骼位置与轻微摆动 */
    updateIconFollow(): void;
    /** 随机服装：身体配色 + 外套随机（帽子/围巾不戴） */
    randomizeOutfit(): void;
    /** 降落伞：开/收伞（Umbrella 槽） */
    setParachute(open: boolean): void;
    /** 图标头部排名（今日使用榜 No.1-10）；null 隐藏徽章 */
    setRank(rank: number | null): void;
    setIntensity(intensity: number): void;
    destroy(): void;
}

let assetsReady: Promise<void> | null = null;

/** 加载骨架与 atlas（幂等，全层共享一份） */
function ensureAssets(): Promise<void> {
    if (!assetsReady) {
        assetsReady = (async () => {
            PIXI.Assets.add({ alias: SKELETON_ALIAS, src: SKELETON_URL });
            PIXI.Assets.add({ alias: ATLAS_ALIAS, src: ATLAS_URL });
            await PIXI.Assets.load([SKELETON_ALIAS, ATLAS_ALIAS]);
        })().catch((err) => {
            assetsReady = null; // 失败可重试
            throw err;
        });
    }
    return assetsReady;
}

/** 从皮肤读取 CSS 变量原文（canvas / PIXI 需自行解析） */
function cssVar(name: string, fallback: string): string {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
}

const resolvedColorCache = new Map<string, string>();

/**
 * 皮肤 token → 具体颜色字符串。
 * 语义 token 可能是 color-mix() 公式，canvas 能画，但 PIXI.Text 的 fill 解析不了；
 * 这里用 1×1 canvas 采样成 #rrggbb / rgba()，顺便缓存。
 */
function cssColor(name: string, fallback: string): string {
    const cached = resolvedColorCache.get(name);
    if (cached) return cached;
    const raw = cssVar(name, fallback);
    let resolved = fallback;
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) {
        const SENTINEL = '#123456';
        ctx.fillStyle = SENTINEL;
        ctx.fillStyle = raw;
        if (ctx.fillStyle !== SENTINEL || raw.toLowerCase() === SENTINEL) {
            ctx.fillRect(0, 0, 1, 1);
            const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
            resolved = a === 255
                ? `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
                : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
        }
    }
    resolvedColorCache.set(name, resolved);
    return resolved;
}

function roundedRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
): void {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
}

/**
 * 素材内置外观款式（全部来自 Characters.atlas，不做运行时染色）：
 * - 身体：16 套配色变体（Base + C02..C15）
 * - 外套：2 件（Base/Cloth 红、C15/Cloth 粉）
 * - 帽子 / 围巾：按需求不再佩戴
 */
const BODY_VARIANTS = [
    'Base', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08',
    'C09', 'C10', 'C11', 'C12', 'C13', 'C14', 'C15',
];
const CLOTH_VARIANTS = ['Base/Cloth', 'C15/Cloth'];

/** RegionAttachment 的最小结构（避免直接依赖 spine-core 类型） */
interface RegionAttachmentLike {
    x: number;
    y: number;
    rotation: number;
    scaleX: number;
    scaleY: number;
    width: number;
    height: number;
    region: unknown;
    updateRegion(): void;
}

interface AtlasLike {
    findRegion(name: string): { originalWidth?: number; originalHeight?: number } | null;
}

/**
 * 图标（data URL 或裸 base64）→ 头骨 region 尺寸的 PIXI.Texture。
 * 图标居中 + 圆角外框（皮肤 surface/边框 token），看起来像戴着的「应用徽章」。
 * 必须等 Image.decode() 完成再画，否则 data URL 未解码时会得到空白贴图。
 */
async function makeHeadTexture(icon: string): Promise<PIXI.Texture> {
    const img = new Image();
    img.src = icon.startsWith('data:') ? icon : `data:image/png;base64,${icon}`;
    try {
        await img.decode();
    } catch {
        return PIXI.Texture.EMPTY;
    }
    if (!img.naturalWidth || !img.naturalHeight) return PIXI.Texture.EMPTY;

    const canvas = document.createElement('canvas');
    canvas.width = HEAD_REGION_W;
    canvas.height = HEAD_REGION_H;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, HEAD_REGION_W, HEAD_REGION_H);

    // 外框：圆角方块 + 皮肤描边 + 轻微投影
    const frameX = (HEAD_REGION_W - FRAME_SIZE) / 2;
    const frameY = (HEAD_REGION_H - FRAME_SIZE) / 2;
    ctx.save();
    ctx.beginPath();
    roundedRect(ctx, frameX, frameY, FRAME_SIZE, FRAME_SIZE, FRAME_RADIUS);
    ctx.fillStyle = cssColor('--color-bg-elevated', 'rgba(28, 28, 34, 0.92)');
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 3;
    ctx.fill();
    ctx.restore();

    ctx.beginPath();
    roundedRect(ctx, frameX + 2, frameY + 2, FRAME_SIZE - 4, FRAME_SIZE - 4, FRAME_RADIUS - 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = cssColor('--border-strong', 'rgba(255, 255, 255, 0.45)');
    ctx.stroke();

    // 图标按比例塞进外框内圈
    const inner = FRAME_SIZE - 22;
    const scale = Math.min(inner / img.naturalWidth, inner / img.naturalHeight);
    const w = img.naturalWidth * scale;
    const h = img.naturalHeight * scale;
    ctx.drawImage(img, (HEAD_REGION_W - w) / 2, (HEAD_REGION_H - h) / 2, w, h);
    return PIXI.Texture.from(canvas);
}

export class AppSpineLayer {
    private readonly app: PIXI.Application;
    private readonly container: PIXI.Container;
    private readonly behindPeople = new PIXI.Container({ label: 'app-spirit-bench-layer' });
    private readonly spirits = new Set<AppSpirit>();

    constructor(app: PIXI.Application) {
        this.app = app;
        this.container = new PIXI.Container();
        this.container.label = 'app-spirit-layer';
        this.container.zIndex = 13; // 主角 10、访客 12 在前景精灵之下
        this.behindPeople.zIndex = 9; // 椅子 8 在精灵之后、就座人物之前
        // 不创建第二个 canvas / ticker：直接挂在现有 stage 上
        this.app.stage.addChild(this.behindPeople, this.container);
    }

    setBehindPeople(spirit: AppSpirit, behind: boolean): void {
        const parent = behind ? this.behindPeople : this.container;
        if (spirit.root.parent !== parent) parent.addChild(spirit.root);
    }

    /** 是否支持（骨架资产加载成功） */
    async isReady(): Promise<boolean> {
        try {
            await ensureAssets();
            return true;
        } catch (err) {
            console.warn('[AppSpineLayer] assets not available:', err);
            (window as unknown as { __appSpiritAssetError?: string }).__appSpiritAssetError = String(err);
            return false;
        }
    }

    /** 造一个图标小人 */
    async createSpirit(options: AppSpiritOptions = {}): Promise<AppSpirit> {
        await ensureAssets();
        const spine = Spine.from({
            skeleton: SKELETON_ALIAS,
            atlas: ATLAS_ALIAS,
            autoUpdate: options.autoUpdate ?? true,
            // 用花园 app 的 ticker，而不是 Ticker.shared——生命周期与桌面层一致
            ticker: this.app.ticker,
        });

        const height = options.height ?? 72;
        // 按当前姿态的真实包围盒缩放（图集 region 的 788×504 不是角色高度）。
        // getLocalBounds 在骨架未更新时会自行触发一次 update，拿到 setup 姿态边界。
        const bounds = spine.getLocalBounds();
        const baseScale = height / Math.max(bounds.height, 1);
        const centerX = (bounds.minX + bounds.maxX) / 2;
        spine.scale.set(baseScale);
        // root 原点对齐「脚底中心」：本地包围盒 y 轴向上为负，maxY 才是脚底
        spine.x = -centerX * baseScale;
        spine.y = -bounds.maxY * baseScale;

        const root = new PIXI.Container();
        root.label = 'app-spirit';
        root.addChild(spine);
        this.container.addChild(root);

        // 外部图标头：不用 spine.addSlotObject —— 挂外部纹理时 Spine 本体不渲染。
        // 头部容器挂在 root 上，每帧按 Head 骨骼的世界变换手动跟随。
        const headOverlay = new PIXI.Container();
        headOverlay.label = 'app-spirit-head';
        headOverlay.scale.set(baseScale * ICON_HEAD_SCALE);
        headOverlay.pivot.set(0, FRAME_SIZE / 2);
        root.addChild(headOverlay);

        // 排名徽章（今日使用榜 No.1-10）：挂在 root 上不跟随头部旋转，始终正立；
        // 位置在 updateIconFollow 里按图标顶边跟随。No.1 用反色胶囊，其余为描边胶囊。
        const rankBadge = new PIXI.Container();
        rankBadge.label = 'app-spirit-rank';
        rankBadge.visible = false;
        const rankBg = new PIXI.Graphics();
        const rankText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: cssVar('--font-family-mono', 'Geist Mono, monospace'),
                fontSize: 10,
                fontWeight: 'bold',
                letterSpacing: 0.5,
                fill: cssColor('--color-text-primary', '#f8f8fa'),
            },
        });
        rankText.anchor.set(0.5);
        rankBadge.addChild(rankBg, rankText);
        root.addChild(rankBadge);

        let rankShown = false;

        const placeRankBadge = () => {
            if (!rankShown) return;
            const size = FRAME_SIZE * headOverlay.scale.y;
            const sin = Math.sin(headOverlay.rotation);
            const cos = Math.cos(headOverlay.rotation);
            rankBadge.x = headOverlay.x + sin * size / 2;
            rankBadge.y = headOverlay.y - cos * size / 2
                - (Math.abs(sin) + Math.abs(cos)) * size / 2
                - RANK_BADGE_GAP
                - RANK_BADGE_HEIGHT / 2;
        };

        // 初始动作
        const action = options.action ?? 'Idle';
        if (spine.skeleton.data.findAnimation(action)) {
            spine.state.setAnimation(0, action, true);
        }

        // 用附件自身的横轴确定图标倾斜方向，包括骨架的 yDown 变换。
        const headAttach = spine.skeleton.getAttachmentByName('Head', 'Base/Head') as
            | { rotation?: number }
            | null;
        const headAttachRot = ((headAttach?.rotation ?? -87.65) * Math.PI) / 180;
        const axisX = Math.cos(headAttachRot);
        const axisY = Math.sin(headAttachRot);
        const headBone = spine.skeleton.findBone('Head');

        let iconSprite: PIXI.Sprite | null = null;
        let facing: 1 | -1 = 1;
        let iconToken = 0;
        let destroyed = false;
        const self = this;

        // 关键：骨架里 'Head' 是 slot 名，'Base/Head' 是 attachment 名。
        const HEAD_SLOT = 'Head';

        const spirit: AppSpirit = {
            spine,
            root,
            setIcon(icon) {
                if (destroyed) return;
                const token = ++iconToken;
                if (!icon) {
                    // 无图标 → 恢复骨架原头
                    if (iconSprite) {
                        iconSprite.destroy({ texture: true, textureSource: true });
                        iconSprite = null;
                    }
                    spine.skeleton.setAttachment(HEAD_SLOT, 'Base/Head');
                    spine.skeleton.setAttachment('Eye1', 'Base/Eye1');
                    return;
                }
                // 清掉原头 attachment，让外部图标头成为唯一可见的头
                spine.skeleton.setAttachment(HEAD_SLOT, '');
                spine.skeleton.setAttachment('Eye1', '');
                if (!iconSprite) {
                    iconSprite = new PIXI.Sprite(PIXI.Texture.EMPTY);
                    iconSprite.anchor.set(0.5);
                    headOverlay.addChild(iconSprite);
                }
                const target = iconSprite;

                // 异步解码图标，避免 data URL 尚未 ready 时贴成空白
                void makeHeadTexture(icon).then((texture) => {
                    if (destroyed || token !== iconToken || target.destroyed) {
                        if (texture !== PIXI.Texture.EMPTY) texture.destroy(true);
                        return;
                    }
                    const old = target.texture;
                    target.texture = texture;
                    if (old && old !== PIXI.Texture.EMPTY) old.destroy(true);
                    spirit.updateIconFollow();
                }).catch(() => {});
            },
            setAction(next, loop = true, durationSeconds) {
                if (destroyed) return;
                if (spine.skeleton.data.findAnimation(next)) {
                    const track = spine.state.setAnimation(0, next, loop);
                    if (durationSeconds !== undefined && durationSeconds > 0) {
                        track.timeScale = (track.animationEnd - track.animationStart) / durationSeconds;
                    }
                }
            },
            setFacing(direction) {
                if (destroyed || facing === direction) return;
                facing = direction;
                spine.scale.x = baseScale * direction;
                spine.x = -centerX * baseScale * direction;
            },
            updateIconFollow() {
                if (destroyed) return;
                const body = headBone?.parent;
                if (!headBone || !body) return;
                // 脖子固定在躯干的装配位置。头骨动画中的平移、伸缩不会拉走图标下沿。
                const neckX = headBone.data.x + NECK_CLEARANCE;
                const neckY = headBone.data.y;
                headOverlay.x = spine.x + (body.worldX + body.a * neckX + body.b * neckY) * spine.scale.x;
                headOverlay.y = spine.y + (body.worldY + body.c * neckX + body.d * neckY) * baseScale;
                headOverlay.rotation = facing * Math.atan2(
                    headBone.c * axisX + headBone.d * axisY,
                    headBone.a * axisX + headBone.b * axisY,
                );
                placeRankBadge();
            },
            randomizeOutfit() {
                if (destroyed) return;
                // 帽子 / 围巾按需求不再佩戴
                spine.skeleton.findSlot('Hat')?.setAttachment(null);
                spine.skeleton.findSlot('Scarf')?.setAttachment(null);
                // 清掉历史运行时染色，完全使用图集原色
                for (const name of ['Body', 'Cloth']) {
                    spine.skeleton.findSlot(name)?.color.set(1, 1, 1, 1);
                }

                const atlas = PIXI.Assets.get(ATLAS_ALIAS) as AtlasLike | undefined;
                const data = spine.skeleton.data;
                const bodyIndex = data.findSlot('Body')?.index;
                const baseBody = bodyIndex !== undefined
                    ? (data.defaultSkin?.getAttachment(bodyIndex, 'Base/Body') as
                        | (RegionAttachmentLike & { constructor: new (name: string, path: string) => RegionAttachmentLike })
                        | null)
                    : null;
                if (!atlas || !baseBody) return;
                const RegionAttachmentCtor = baseBody.constructor;

                /** 用图集 region 生成对应 slot 的附件；服装沿用它原本的局部变换 */
                const attach = (slotName: string, regionName: string, baseAttachmentName: string) => {
                    const slot = spine.skeleton.findSlot(slotName);
                    const slotIndex = data.findSlot(slotName)?.index;
                    if (!slot || slotIndex === undefined) return;
                    const region = atlas.findRegion(regionName);
                    if (!region) return;
                    const base = data.defaultSkin?.getAttachment(slotIndex, baseAttachmentName) as RegionAttachmentLike | null;
                    if (!base) return;
                    const att = new RegionAttachmentCtor(regionName, regionName) as RegionAttachmentLike;
                    att.x = base.x;
                    att.y = base.y;
                    att.rotation = base.rotation;
                    att.scaleX = base.scaleX;
                    att.scaleY = base.scaleY;
                    att.width = base.width;
                    att.height = base.height;
                    att.region = region;
                    att.updateRegion();
                    slot.setAttachment(att as unknown as Parameters<typeof slot.setAttachment>[0]);
                };

                const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)];

                // 身体：内置配色变体随机一套
                attach('Body', `${pick(BODY_VARIANTS)}/Body`, 'Base/Body');
                // 外套：两件随机 / 不穿
                if (Math.random() < 0.82) {
                    attach('Cloth', pick(CLOTH_VARIANTS), 'Base/Cloth');
                } else {
                    spine.skeleton.findSlot('Cloth')?.setAttachment(null);
                }
            },
            setParachute(open) {
                if (destroyed) return;
                spine.skeleton.setAttachment('Umbrella', open ? 'Extra/Umbrella' : '');
            },
            setRank(rank) {
                if (destroyed) return;
                if (rank === null) {
                    rankShown = false;
                    rankBadge.visible = false;
                    return;
                }
                const label = `No.${rank}`;
                if (rankText.text !== label) {
                    rankText.text = label;
                    const top1 = rank === 1;
                    const width = Math.ceil(rankText.width) + 12;
                    rankBg.clear()
                        .roundRect(
                            -width / 2,
                            -RANK_BADGE_HEIGHT / 2,
                            width,
                            RANK_BADGE_HEIGHT,
                            RANK_BADGE_HEIGHT / 2,
                        )
                        .fill(top1
                            ? cssColor('--color-text-primary', '#f8f8fa')
                            : cssColor('--color-bg-elevated', 'rgba(28, 28, 34, 0.92)'));
                    if (!top1) {
                        rankBg.stroke({
                            color: cssColor('--border-strong', 'rgba(255, 255, 255, 0.45)'),
                            width: 1,
                        });
                    }
                    rankText.style.fill = top1
                        ? cssColor('--color-bg-base', '#1c1c22')
                        : cssColor('--color-text-primary', '#f8f8fa');
                }
                rankShown = true;
                rankBadge.visible = true;
                placeRankBadge();
            },
            setIntensity(intensity) {
                if (destroyed) return;
                // 使用强度只调节亮度，身体保持不透明。
                const i = Math.max(0, Math.min(1, intensity));
                const shade = Math.round(224 + 31 * i);
                spine.tint = (shade << 16) | (shade << 8) | shade;
            },
            destroy() {
                if (destroyed) return;
                destroyed = true;
                self.spirits.delete(spirit);
                root.destroy({ children: true });
            },
        };

        this.spirits.add(spirit);
        return spirit;
    }

    /** 折叠态/离开桌面时销毁全部实例，避免多 ticker 开销 */
    destroyAll(): void {
        for (const spirit of [...this.spirits]) spirit.destroy();
        this.container.destroy({ children: true });
        this.behindPeople.destroy({ children: true });
    }
}
