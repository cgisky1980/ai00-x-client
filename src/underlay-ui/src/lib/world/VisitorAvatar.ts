// 访客桌面渲染器：只展示服务端/本地预设对应的已安装 aa-avatar，不降级旧头像或 emoji。
import * as PIXI from 'pixi.js';
import { NameTag } from '../avatar/NameTag';
import { SpeechBubbleSystem } from '../avatar/SpeechBubbleSystem';
import { AVATAR_HEAD_ROOM, type AvatarRenderTarget } from '../avatar/InstalledAvatarView';
import type { ActiveVisitor, AvatarActivity, VisitorPhase } from './types';

const PHASE_BUBBLE: Partial<Record<VisitorPhase, string>> = {
    arriving: '👋',
    leaving: '👋',
};

export class VisitorAvatar {
    private readonly container: PIXI.Container;
    private readonly visitor: ActiveVisitor;
    private readonly nameTag: NameTag;
    private readonly bubble: SpeechBubbleSystem;
    private isDestroyed = false;
    private moveTarget: { x: number; y: number } | null = null;
    private moveSpeed = 125;
    private direction: 'L' | 'R' = 'R';
    onClick?: (visitor: ActiveVisitor) => void;

    static readonly MOVE_SPEED_MIN = 90;
    static readonly MOVE_SPEED_MAX = 160;

    constructor(
        private readonly app: PIXI.Application,
        visitor: ActiveVisitor,
        private readonly target: AvatarRenderTarget,
        parentLayer?: PIXI.Container,
    ) {
        this.visitor = { ...visitor };
        this.container = new PIXI.Container();
        this.container.position.set(visitor.x, visitor.y);
        this.container.zIndex = 12;
        this.container.interactive = true;
        this.container.cursor = 'pointer';
        this.container.eventMode = 'static';
        this.container.sortableChildren = true;
        this.container.addChild(target.view);

        this.nameTag = new NameTag({
            text: visitor.username,
            fillColor: 0x333333,
            strokeColor: 0xffffff,
            fontSize: 13,
            showFlag: true,
            country: visitor.country,
            gender: visitor.gender,
        });
        this.nameTag.setAnchor(0, -(target.height + AVATAR_HEAD_ROOM));
        this.container.addChild(this.nameTag.view);
        this.bubble = new SpeechBubbleSystem(this.container, target.height + 60);
        this.bubble.setAnchor(0, 0);

        this.container.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
            this.onClick?.(this.visitor);
        });
        (parentLayer ?? app.stage).addChild(this.container);
        app.ticker.add(this.tick);
        this.playActivityAction(this.visitor.activity);
    }

    setActivity(activity: AvatarActivity): void {
        if (this.visitor.activity === activity) return;
        this.visitor.activity = activity;
        this.playActivityAction(activity);
        if (this.visitor.phase === 'visiting') this.bubble.showForActivity(activity);
    }

    setPhase(phase: VisitorPhase): void {
        if (this.visitor.phase === phase) return;
        this.visitor.phase = phase;
        const emoji = PHASE_BUBBLE[phase];
        if (emoji) this.bubble.show(emoji, phase === 'arriving' ? 3000 : undefined);
        else if (phase === 'visiting') this.bubble.showForActivity(this.visitor.activity);
    }

    moveTo(x: number, y: number): void {
        this.moveTarget = { x, y };
        this.moveSpeed = VisitorAvatar.MOVE_SPEED_MIN
            + Math.random() * (VisitorAvatar.MOVE_SPEED_MAX - VisitorAvatar.MOVE_SPEED_MIN);
    }

    getVisitor(): ActiveVisitor { return { ...this.visitor }; }

    setPosition(x: number, y: number): void {
        this.visitor.x = x;
        this.visitor.y = y;
        this.container.position.set(x, y);
    }

    private playActivityAction(activity: AvatarActivity): void {
        const action = activity === 'walking' ? 'Walk' : 'Idle';
        if (this.target.availableActions.includes(action)) {
            void this.target.setAction(action, true).catch(error => {
                console.warn('[VisitorAvatar] installed action failed:', error);
            });
        }
    }

    private tick = (): void => {
        if (this.isDestroyed) return;
        this.target.update(this.app.ticker.deltaMS);
        if (!this.moveTarget) return;

        const dx = this.moveTarget.x - this.visitor.x;
        const dy = this.moveTarget.y - this.visitor.y;
        const distance = Math.hypot(dx, dy);
        if (distance < 2) {
            this.moveTarget = null;
            return;
        }
        const step = Math.min(distance, this.moveSpeed * this.app.ticker.deltaMS / 1000);
        this.setPosition(
            this.visitor.x + dx / distance * step,
            this.visitor.y + dy / distance * step,
        );
        if (Math.abs(dx) > 1) {
            const direction = dx > 0 ? 'R' : 'L';
            if (direction !== this.direction) {
                this.direction = direction;
                this.target.setDirection(direction);
            }
        }
    };

    destroy(): void {
        if (this.isDestroyed) return;
        this.isDestroyed = true;
        this.app.ticker.remove(this.tick);
        this.container.removeAllListeners();
        this.bubble.destroy();
        this.nameTag.destroy();
        this.target.destroy();
        this.container.destroy({ children: true });
    }
}
