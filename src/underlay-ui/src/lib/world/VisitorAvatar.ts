// 访客桌面渲染器：只展示服务端/本地预设对应的已安装 aa-avatar，不降级旧头像或 emoji。
import * as PIXI from 'pixi.js';
import { NameTag } from '../avatar/NameTag';
import { SpeechBubbleSystem } from '../avatar/SpeechBubbleSystem';
import { AVATAR_GROUND_SINK, AVATAR_HEAD_ROOM, type AvatarRenderTarget } from '../avatar/InstalledAvatarView';
import { LAWN_FOOT_INSET } from '../../components/landscape/GroundSystem';
import type { ActiveVisitor, AvatarActivity, VisitorPhase } from './types';
import type { ParkBench } from '../../components/landscape/ParkBench';
import { BenchVisit } from '../avatar/BenchVisit';
import type { StandingSpace, StandingSpot } from './StandingSpace';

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
    private direction: 'L' | 'R' | null = null;
    private walkRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private benchVisit: BenchVisit | null = null;
    private benchAvailableAt = 0;
    private readonly standing?: StandingSpot;
    onClick?: (visitor: ActiveVisitor) => void;

    static readonly MOVE_SPEED_MIN = 90;
    static readonly MOVE_SPEED_MAX = 160;

    constructor(
        private readonly app: PIXI.Application,
        visitor: ActiveVisitor,
        private readonly target: AvatarRenderTarget,
        parentLayer?: PIXI.Container,
        standingSpace?: StandingSpace,
    ) {
        this.visitor = { ...visitor };
        this.standing = standingSpace?.track(() => this.visitor.x);
        this.container = new PIXI.Container();
        this.container.position.set(visitor.x, visitor.y);
        this.container.zIndex = 12;
        this.container.interactive = true;
        this.container.cursor = 'pointer';
        this.container.eventMode = 'static';
        this.container.sortableChildren = true;
        this.container.addChild(target.view);
        target.alignPose(0, 0);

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
        // 站位时不播 Walk（走与移动绑定），初始活动等 moveTo 再切步态
        this.playIdleAction();
    }

    setActivity(activity: AvatarActivity): void {
        if (this.visitor.activity === activity) return;
        this.visitor.activity = activity;
        // 移动途中先保持 Walk，到达目标后再切到目标活动（避免「待机平移」）
        if (this.moveTarget || this.benchVisit) return;
        this.playIdleAction();
        if (this.visitor.phase === 'visiting') this.bubble.showForActivity(activity);
    }

    setPhase(phase: VisitorPhase): void {
        if (this.visitor.phase === phase) return;
        this.visitor.phase = phase;
        const emoji = PHASE_BUBBLE[phase];
        if (emoji) this.bubble.show(emoji, phase === 'arriving' ? 3000 : undefined);
        else if (phase === 'visiting' && !this.moveTarget) this.bubble.showForActivity(this.visitor.activity);
    }

    moveTo(x: number, y: number): void {
        this.endBenchVisit();
        if (this.visitor.phase === 'leaving' || !this.standing) {
            this.standing?.clear();
            this.walkTo(x, y);
            return;
        }
        const destination = this.standing.reserve(x);
        if (destination !== undefined) this.walkTo(destination, y);
    }

    private walkTo(x: number, y: number): void {
        this.moveTarget = { x, y };
        this.moveSpeed = VisitorAvatar.MOVE_SPEED_MIN
            + Math.random() * (VisitorAvatar.MOVE_SPEED_MAX - VisitorAvatar.MOVE_SPEED_MIN);
        this.playWalk();
    }

    get usingBench(): boolean { return this.benchVisit !== null; }

    tryBench(bench: ParkBench): boolean {
        if (this.benchVisit || Date.now() < this.benchAvailableAt || !this.target.availableActions.includes('SitIdle')) return false;
        const seat = bench.reserve(this.visitor.x);
        if (!seat) return false;
        this.standing?.clear();
        this.benchVisit = new BenchVisit(seat, this.target, () => {
            this.endBenchVisit();
            this.moveTo(this.visitor.x, this.visitor.y);
            if (!this.moveTarget) this.playIdleAction();
        });
        const { x, lawnY } = seat.layout();
        this.walkTo(x, lawnY);
        return true;
    }

    private endBenchVisit(): void {
        if (!this.benchVisit) return;
        if (this.benchVisit.phase !== 'walking') {
            const bounds = this.target.view.getBounds();
            this.setPosition((bounds.minX + bounds.maxX) / 2, bounds.maxY);
        }
        this.benchVisit.release();
        this.benchVisit = null;
        this.benchAvailableAt = Date.now() + 24_000 + Math.random() * 16_000;
        this.target.alignPose(0, 0);
        this.nameTag.setAnchor(0, -(this.target.height + AVATAR_HEAD_ROOM));
        this.direction = null;
    }

    getVisitor(): ActiveVisitor { return { ...this.visitor }; }

    setPosition(x: number, y: number): void {
        this.visitor.x = x;
        this.visitor.y = y;
        this.container.position.set(x, y);
    }

    /** 非移动状态统一播 Idle：Walk 只与真实位移绑定，站着播 Walk 会变成原地踏步 */
    private playIdleAction(): void {
        if (!this.target.availableActions.includes('Idle')) return;
        void this.target.setAction('Idle', true).catch(error => {
            console.warn('[VisitorAvatar] installed action failed:', error);
        });
    }

    /** 移动途中统一播 Walk（到达后再按目标活动切回） */
    private playWalk(): void {
        if (!this.target.availableActions.includes('Walk')) {
            console.warn('[VisitorAvatar] installed avatar is missing the Walk action');
            return;
        }
        void this.target.setAction('Walk', true).catch(error => {
            console.warn('[VisitorAvatar] installed action failed:', error);
            if (this.isDestroyed || !this.moveTarget || this.walkRetryTimer) return;
            this.walkRetryTimer = setTimeout(() => {
                this.walkRetryTimer = null;
                if (!this.isDestroyed && this.moveTarget) this.playWalk();
            }, 500);
        });
    }

    private tick = (): void => {
        if (this.isDestroyed) return;
        const deltaMS = this.app.ticker.deltaMS;
        this.target.update(deltaMS);
        const visit = this.benchVisit;
        if (visit && visit.phase !== 'walking') {
            const seat = visit.seat.layout();
            const position = visit.position(deltaMS, seat.lawnY + AVATAR_GROUND_SINK + LAWN_FOOT_INSET);
            if (this.benchVisit === visit) {
                this.setPosition(seat.x, seat.lawnY);
                this.target.alignPose(position.x - seat.x, position.y - seat.lawnY);
                this.container.zIndex = position.y;
                this.nameTag.setAnchor(0, this.target.view.y + this.target.view.getLocalBounds().minY - AVATAR_HEAD_ROOM);
            }
            return;
        }
        if (visit) {
            const { x, lawnY } = visit.seat.layout();
            this.moveTarget = { x, y: lawnY };
        } else {
            this.container.zIndex = this.visitor.y;
            if (!this.moveTarget && this.visitor.phase !== 'leaving' && this.standing?.needsSpace(this.visitor.x)) {
                this.moveTo(this.visitor.x, this.visitor.y);
            }
        }
        if (!this.moveTarget) return;

        const dx = this.moveTarget.x - this.visitor.x;
        const dy = this.moveTarget.y - this.visitor.y;
        const distance = Math.hypot(dx, dy);
        if (distance < 2) {
            this.moveTarget = null;
            if (visit) {
                this.bubble.hide();
                const bounds = this.target.view.getBounds();
                const x = (bounds.minX + bounds.maxX) / 2;
                const y = bounds.maxY;
                this.target.alignPose(x - this.visitor.x, y - this.visitor.y);
                visit.arrive(x, y);
                return;
            }
            this.standing?.clear();
            if (this.visitor.phase !== 'leaving' && this.standing?.needsSpace(this.visitor.x)) {
                this.moveTo(this.visitor.x, this.visitor.y);
                if (this.moveTarget) return;
            }
            // 到达后恢复站立动作与目标活动的气泡
            this.playIdleAction();
            if (this.visitor.phase === 'visiting') this.bubble.showForActivity(this.visitor.activity);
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
        this.benchVisit?.release();
        this.standing?.destroy();
        if (this.isDestroyed) return;
        this.isDestroyed = true;
        if (this.walkRetryTimer) {
            clearTimeout(this.walkRetryTimer);
            this.walkRetryTimer = null;
        }
        this.app.ticker.remove(this.tick);
        this.container.removeAllListeners();
        this.bubble.destroy();
        this.nameTag.destroy();
        this.target.destroy();
        this.container.destroy({ children: true });
    }
}
