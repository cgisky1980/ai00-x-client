import * as PIXI from 'pixi.js';
import Matter from 'matter-js';
import type { PhysicsSystem } from '../physics/PhysicsSystem';
import type { GardenManager } from '../world/GardenManager';
import { AvatarBehaviorController } from './AvatarBehaviorController';
import { AVATAR_GROUND_SINK, type AvatarRenderTarget } from './InstalledAvatarView';
import { LAWN_FOOT_INSET } from '../../components/landscape/GroundSystem';

/** 物理圆底半径，沿用旧桌面角色的碰撞尺度。 */
export const AVATAR_SCALE = 0.6;

/**
 * 已安装 aa-avatar 的桌面宿主。
 * 只负责 Matter 物理、行为循环和头顶 UI；渲染、朝向和动作由 target 驱动。
 */
export class UserAvatar {
  private readonly container = new PIXI.Container();
  private physicsBody: Matter.Body | null = null;
  private behaviorController: AvatarBehaviorController | null = null;
  private attached = false;

  constructor(
    app: PIXI.Application,
    private readonly target: AvatarRenderTarget,
    private readonly nickname: string | null = null,
    private readonly physicsSystem: PhysicsSystem | null = null,
    private readonly gardenManager: GardenManager | null = null,
  ) {
    this.container.zIndex = 10;
    this.container.sortableChildren = true;
    this.container.addChild(target.view);
    app.stage.addChild(this.container);
  }

  /** 接入物理与行为。没有 PhysicsSystem 时仅放置角色。 */
  attach(): void {
    if (this.attached) return;
    this.attached = true;

    if (!this.physicsSystem) {
      this.setPosition(window.innerWidth * 0.15, window.innerHeight * 0.75);
      return;
    }

    const startX = window.innerWidth * 0.15;
    const groundY = this.physicsSystem.getGroundTopScreenY();
    this.physicsBody = this.physicsSystem.createPetBody(
      startX,
      groundY - 80,
      40 * AVATAR_SCALE,
    );
    Matter.Sleeping.set(this.physicsBody, false);

    this.behaviorController = new AvatarBehaviorController(
      this.target,
      this.physicsSystem,
      this.physicsBody,
      this.gardenManager ?? undefined,
      this.container,
    );
    if (this.nickname) this.behaviorController.setNickname(this.nickname);
    void this.behaviorController.start();
  }

  /** 由花园唯一 host ticker 调用；renderer 不再自行 render 整个场景。 */
  update(deltaMS: number): void {
    this.syncPhysics();
    this.behaviorController?.update();
    this.target.update(deltaMS);
  }

  private syncPhysics(): void {
    if (!this.physicsBody || !this.physicsSystem) return;
    const position = this.physicsSystem.physicsToScreen(
      this.physicsBody.position.x,
      this.physicsBody.position.y,
    );
    this.target.view.x = position.x;
    // target.view 的原点就是脚底；再下沉几像素抵消美术鞋底与包围盒底边的视觉间隙。
    const footY = position.y + (this.physicsBody.circleRadius ?? 40 * AVATAR_SCALE);
    const lawnGap = this.physicsSystem.getGroundTopScreenY() - footY;
    const lawnInset = Math.max(0, LAWN_FOOT_INSET - Math.max(0, lawnGap));
    this.target.view.y = footY + AVATAR_GROUND_SINK + lawnInset;
  }

  setPosition(x: number, y: number): void {
    this.target.view.position.set(x, y);
  }

  /** 整体缩放桌面角色，不改变安装内容的朝向或内部相机。 */
  setScale(scale: number): void {
    this.target.view.scale.set(Math.abs(scale));
  }

  get behavior(): AvatarBehaviorController | null {
    return this.behaviorController;
  }

  playAnimation(name: string, loop = true): Promise<void> {
    return this.target.setAction(name, loop);
  }

  getAnimations(): string[] {
    return [...this.target.availableActions];
  }

  destroy(): void {
    this.behaviorController?.destroy();
    this.behaviorController = null;
    if (this.physicsBody && this.physicsSystem) {
      this.physicsSystem.removeBody(this.physicsBody);
      this.physicsBody = null;
    }
    if (this.container.parent) this.container.parent.removeChild(this.container);
    this.target.destroy();
    this.container.destroy({ children: true });
  }

  get containerObj(): PIXI.Container {
    return this.container;
  }
}
