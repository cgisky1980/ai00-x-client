import * as PIXI from 'pixi.js';
import type { AvatarSelection } from 'aa-avatar-contracts';
import { openHostedAvatar } from 'aa-avatar-host';
import type { Direction, InstalledAvatarSession, InstalledAvatarSource } from 'aa-avatar-runtime';

/** 桌宠目标身高（屏幕像素）：按内容真实包围盒缩放，脚底贴 view 原点。 */
export const UNDERLAY_AVATAR_HEIGHT = 140;
/** 名字标签相对角色头顶的留白（屏幕像素）。 */
export const AVATAR_HEAD_ROOM = 16;
/** 脚底下沉量：抵消内容包围盒底边与美术鞋底之间约 5px 的视觉间隙，让脚踩在草地上。 */
export const AVATAR_GROUND_SINK = 5;
/** 安装会话的逻辑画布尺寸（内容寻址内容按 64×64 设计）。 */
const LOGICAL_SIZE = 64;

/**
 * 桌面世界朝向 → 运行时 Direction。
 * 运行时按美术方向协议把 app L 映射到源右手视图（当前安装内容下屏幕朝向与 app 值相反），
 * 桌宠世界沿用 GardenManager 的 1=右 / -1=左，因此在适配层翻一次。
 */
function toRuntimeDirection(direction: Direction): Direction {
  return direction === 'L' ? 'R' : direction === 'R' ? 'L' : direction;
}

export interface AvatarRenderTarget {
  readonly view: PIXI.Container;
  /** 角色内容在屏幕上的实际高度（像素，脚底到头顶） */
  readonly height: number;
  readonly availableActions: readonly string[];
  setDirection(direction: Direction): void;
  setAction(action: string, loop?: boolean): Promise<void>;
  /** 动画播放速率（1 = 作者速度），用于让步态匹配移动速度 */
  setPlaybackSpeed(speed: number): void;
  alignPose(centerX: number, feetY: number): void;
  update(deltaMS: number): void;
  destroy(): void;
}

/**
 * 桌面世界适配器：复用花园的 Pixi Application 与 ticker，不创建第二个 canvas。
 * 颜色、朝向和动作共用同一安装会话；任何失败都由宿主报告，不降级到旧头像。
 */
export class InstalledAvatarView implements AvatarRenderTarget {
  readonly view = new PIXI.Container();
  readonly availableActions: readonly string[];
  /** 角色内容屏幕高度（relayout 后 ≈ UNDERLAY_AVATAR_HEIGHT） */
  height = UNDERLAY_AVATAR_HEIGHT;

  private readonly root: PIXI.Container;
  private poseAlignment: { centerX: number; feetY: number } | null = null;

  private constructor(
    private readonly session: InstalledAvatarSession,
    initialDirection: Direction,
    private readonly onError: (error: unknown) => void,
  ) {
    this.direction = initialDirection;
    const root = session.renderer.view;
    if (!root) throw new Error('Avatar renderer did not expose a scene root');
    this.root = root;
    this.view.addChild(root);
    this.view.onRender = this.applyPoseAlignment;
    this.relayout();
    this.availableActions = [...new Set((session.dataset.animation.actions ?? []).map(action => action.name))];
    if (!this.availableActions.includes('Idle')) throw new Error('Installed avatar graph is missing the Idle action family');
  }

  /**
   * 依据安装内容的真实包围盒锚定：水平居中、脚底贴 view 原点、身高固定。
   * 64×64 画布里角色只占中间一小块（约 16×32），直接按画布尺寸缩放会又小又悬空。
   */
  private relayout(): void {
    this.root.scale.set(1);
    this.root.position.set(0, 0);
    const bounds = this.root.getLocalBounds();
    if (!(bounds.width > 0) || !(bounds.height > 0)) return;
    const scale = UNDERLAY_AVATAR_HEIGHT / bounds.height;
    this.root.scale.set(scale);
    this.root.x = -(bounds.x + bounds.width / 2) * scale;
    this.root.y = -(bounds.y + bounds.height) * scale;
    this.height = bounds.height * scale;
    this.layoutReady = true;
  }

  static async open(
    app: PIXI.Application,
    source: InstalledAvatarSource,
    selection: AvatarSelection,
    options: { direction?: Direction; signal?: AbortSignal; onError?: (error: unknown) => void } = {},
  ): Promise<InstalledAvatarView> {
    const direction = options.direction ?? 'R';
    const session = await openHostedAvatar(source, selection, {
      application: app,
      signal: options.signal,
      direction: toRuntimeDirection(direction),
      width: LOGICAL_SIZE,
      height: LOGICAL_SIZE,
      antialias: true,
      textureScaleMode: 'linear',
    });
    return new InstalledAvatarView(
      session,
      direction,
      options.onError ?? (error => console.error('[InstalledAvatarView]', error)),
    );
  }

  private direction: Direction = 'R';
  private action = 'Idle';
  private destroyed = false;
  private queue: Promise<void> = Promise.resolve();
  /** 首次渲染前包围盒可能为空，等首帧后再锚定 */
  private layoutReady = false;

  setDirection(direction: Direction): void {
    if (this.destroyed || this.direction === direction) return;
    this.direction = direction;
    const task = this.queue.catch(() => undefined).then(async () => {
      if (this.destroyed || this.session.renderer.isDestroyed) return;
      const look = { ...this.session.look, direction: toRuntimeDirection(this.direction) };
      await this.session.renderer.setLook(look, this.action, 'Loop');
      if (!this.destroyed) {
        this.session.look = look;
        // 换朝向会切换到另一组视图，内容包围盒可能变化，重新贴地居中
        this.relayout();
      }
    });
    this.queue = task;
    void task.catch(error => {
      if (!this.destroyed) this.onError(error);
    });
  }

  async setAction(action: string, loop = true): Promise<void> {
    if (this.destroyed) return;
    if (!this.availableActions.includes(action)) {
      throw new Error(`Avatar action is not installed: ${action}`);
    }
    this.action = action;
    const task = this.queue.catch(() => undefined).then(async () => {
      if (this.destroyed || this.session.renderer.isDestroyed) return;
      await this.session.renderer.setAction(action, loop ? 'Loop' : 'Start');
    });
    this.queue = task;
    await task;
  }

  setPlaybackSpeed(speed: number): void {
    if (this.destroyed) return;
    this.session.renderer.setSpeed(speed);
  }

  alignPose(centerX: number, feetY: number): void {
    this.poseAlignment = { centerX, feetY };
    this.applyPoseAlignment();
  }

  // Action rebuilds can render immediately between host ticks.
  private applyPoseAlignment = (): void => {
    const align = this.poseAlignment;
    if (!align) return;
    const bounds = this.view.getLocalBounds();
    this.view.position.set(
      align.centerX - (bounds.minX + bounds.maxX) / 2,
      align.feetY - bounds.maxY,
    );
  };

  update(deltaMS: number): void {
    if (this.destroyed) return;
    this.session.renderer.update(deltaMS);
    // 构造时若还没有可测内容（首帧未绘制），首帧后再补一次锚定
    if (!this.layoutReady) this.relayout();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.session.destroy();
    if (this.view.parent) this.view.parent.removeChild(this.view);
    this.view.destroy({ children: true });
  }
}
