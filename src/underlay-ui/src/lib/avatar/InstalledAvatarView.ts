import * as PIXI from 'pixi.js';
import type { AvatarSelection } from 'aa-avatar-contracts';
import { openHostedAvatar } from 'aa-avatar-host';
import type { Direction, InstalledAvatarSession, InstalledAvatarSource } from 'aa-avatar-runtime';

/** 64×64 逻辑画布放大到桌面角色尺寸；脚底锚点由 view 的 x/y 表示。 */
export const UNDERLAY_AVATAR_SCALE = 1.75;
const LOGICAL_SIZE = 64;

export interface AvatarRenderTarget {
  readonly view: PIXI.Container;
  readonly availableActions: readonly string[];
  setDirection(direction: Direction): void;
  setAction(action: string, loop?: boolean): Promise<void>;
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

  private constructor(
    private readonly session: InstalledAvatarSession,
    initialDirection: Direction,
    private readonly onError: (error: unknown) => void,
  ) {
    this.direction = initialDirection;
    const root = session.renderer.view;
    if (!root) throw new Error('Avatar renderer did not expose a scene root');
    this.mountRoot(root);
    this.availableActions = [...new Set((session.dataset.animation.actions ?? []).map(action => action.name))];
    if (!this.availableActions.includes('Idle')) throw new Error('Installed avatar graph is missing the Idle action family');
  }

  private mountRoot(root: PIXI.Container): void {
    root.scale.set(UNDERLAY_AVATAR_SCALE);
    root.y = -LOGICAL_SIZE * UNDERLAY_AVATAR_SCALE;
    this.view.addChild(root);
  }

  static async open(
    app: PIXI.Application,
    source: InstalledAvatarSource,
    selection: AvatarSelection,
    options: { direction?: Direction; signal?: AbortSignal; onError?: (error: unknown) => void } = {},
  ): Promise<InstalledAvatarView> {
    const session = await openHostedAvatar(source, selection, {
      application: app,
      signal: options.signal,
      direction: options.direction ?? 'R',
      width: LOGICAL_SIZE,
      height: LOGICAL_SIZE,
      antialias: true,
      textureScaleMode: 'linear',
    });
    return new InstalledAvatarView(
      session,
      options.direction ?? 'R',
      options.onError ?? (error => console.error('[InstalledAvatarView]', error)),
    );
  }

  private direction: Direction = 'R';
  private action = 'Idle';
  private destroyed = false;
  private queue: Promise<void> = Promise.resolve();

  setDirection(direction: Direction): void {
    if (this.destroyed || this.direction === direction) return;
    this.direction = direction;
    const task = this.queue.catch(() => undefined).then(async () => {
      if (this.destroyed || this.session.renderer.isDestroyed) return;
      const look = { ...this.session.look, direction: this.direction };
      await this.session.renderer.setLook(look, this.action, 'Loop');
      if (!this.destroyed) this.session.look = look;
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

  update(deltaMS: number): void {
    if (!this.destroyed) this.session.renderer.update(deltaMS);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.session.destroy();
    if (this.view.parent) this.view.parent.removeChild(this.view);
    this.view.destroy({ children: true });
  }
}
