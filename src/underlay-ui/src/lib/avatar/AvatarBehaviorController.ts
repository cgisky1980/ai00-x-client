import Matter from 'matter-js'
import * as PIXI from 'pixi.js'
import type { PhysicsSystem } from '../physics/PhysicsSystem'
import type { GardenManager } from '../world/GardenManager'
import type { AvatarActivity, AvatarMood } from '../world/types'
import { SpeechBubbleSystem } from './SpeechBubbleSystem'
import { NameTag } from './NameTag'
import { AVATAR_HEAD_ROOM, type AvatarRenderTarget } from './InstalledAvatarView'
import type { StandingSpot } from '../world/StandingSpace'

export type AvatarState = 'Idle' | 'Walk' | 'Run' | 'Jump' | 'Fly' | 'Roll'

type BehaviorAction =
  | { type: 'explore'; targetX: number }
  | { type: 'idle'; duration: number }
  | { type: 'jump' }
  | { type: 'roll' }
  | { type: 'rest' }
  | { type: 'read' }
  | { type: 'continue' }

/** 桌面行为控制器：决策与物理保持不变，只通过已安装动作接口驱动 aa-avatar。 */
export class AvatarBehaviorController {
  private bubble: SpeechBubbleSystem
  private currentState: AvatarState = 'Idle'
  private currentActivity: AvatarActivity = 'idle'
  private currentMood: AvatarMood = 'neutral'
  private isRunning = false
  private nameTag: NameTag | null = null
  private behaviorTimer: ReturnType<typeof setTimeout> | null = null
  private readonly transitionTimers = new Set<ReturnType<typeof setTimeout>>()

  private walkTargetX: number | null = null
  private walkSpeedFactor = 0.85 + Math.random() * 0.15
  /** 长距离探索用跑：有 Run 动作族就播 Run，没有则加速 Walk */
  private runMode = false
  /** 动作请求失败后的重试守卫（避免重建竞态导致「平移无动作」时反复弹错） */
  private retryPending = false
  /** GardenManager 持久化口径仍是 1=右、-1=左；渲染方向由 target 单独表达。 */
  private facing: 1 | -1 = 1
  /** 待机随机到 F/B 后，起步时必须强制把朝向刷回左右。 */
  private directionDirty = false
  private readonly maxSpeedX = 12
  /**
   * Matter 速度单位 = 屏幕像素/帧（60fps）。
   * 步态匹配：Walk 侧视周期 2.5s，走路按 ≈120px/s、跑按 ≈270px/s。
   */
  private readonly walkBaseSpeed = 2
  private readonly runBaseSpeed = 4.5
  /** 没有 Run 资源时，用加速的 Walk 兜底 */
  private readonly runFallbackPlayback = 2
  /** 上一次待机动作，避免连续重复同一变体 */
  private lastIdleAction: string | null = null
  private activityEndsAt = 0
  private isExternalWalkPending = false
  private onArrivedCallback: (() => void) | null = null
  private _lastSyncAt = 0

  constructor(
    private readonly target: AvatarRenderTarget,
    private readonly physicsSystem: PhysicsSystem,
    private readonly body: Matter.Body,
    private readonly gardenManager: GardenManager | null = null,
    bubbleParent?: PIXI.Container,
    private readonly standing?: StandingSpot,
  ) {
    const parent = bubbleParent ?? target.view.parent ?? new PIXI.Container()
    this.bubble = new SpeechBubbleSystem(parent, this.target.height + 60)
    this.nameTag = new NameTag({
      text: '我',
      fillColor: 0x333333,
      strokeColor: 0xffd700,
      fontSize: 14,
      showFlag: false,
    })
    this.nameTag.view.zIndex = 99
    parent.addChild(this.nameTag.view)
  }

  async start(): Promise<void> {
    if (this.isRunning) return
    this.isRunning = true

    if (this.gardenManager) {
      const snap = this.gardenManager.getSnapshot()
      this.setFacing(snap.avatar.facing)

      const screenW = window.innerWidth
      const safeMaxY = this.physicsSystem.getGroundTopScreenY() - 30
      if (
        snap.avatar.x > 0 && snap.avatar.x < screenW &&
        snap.avatar.y > 0 && snap.avatar.y < safeMaxY &&
        snap.avatar.activity !== 'visiting' && snap.avatar.activity !== 'returning'
      ) {
        Matter.Body.setPosition(this.body, this.physicsSystem.screenToPhysics(snap.avatar.x, snap.avatar.y))
      }

      const staleActivities = ['visiting', 'returning', 'greeting', 'playing', 'chatting']
      if (staleActivities.includes(snap.avatar.activity)) {
        this.currentActivity = 'idle'
        this.currentMood = 'neutral'
        void this.gardenManager.setAvatarActivity('idle', 'neutral')
      } else {
        this.currentActivity = snap.avatar.activity
        this.currentMood = snap.avatar.mood
      }
    }

    this.setPlaybackSpeed(1)
    this.playIdle()
    this.bubble.showForActivity(this.currentActivity)
    this.scheduleNextDecision()
  }

  stop(): void {
    this.isRunning = false
    if (this.behaviorTimer) {
      clearTimeout(this.behaviorTimer)
      this.behaviorTimer = null
    }
    for (const timer of this.transitionTimers) clearTimeout(timer)
    this.transitionTimers.clear()
    this.retryPending = false
    this.standing?.clear()
    this.stopMoving()
    this.bubble.hide()
  }

  resumeAfterBench(): void {
    this.isRunning = true
    this.currentState = 'Idle'
    this.directionDirty = true
    this.setPlaybackSpeed(1)
    this.playIdle()
    this.scheduleNextDecision()
  }

  findStandingSpace(): void {
    this.walkToFreeSpace(this.physicsSystem.physicsToScreen(this.body.position.x, this.body.position.y).x)
  }

  update(): void {
    if (this.nameTag) {
      const bounds = this.isRunning ? null : this.target.view.getLocalBounds()
      this.nameTag.setAnchor(
        this.target.view.x + (bounds ? (bounds.minX + bounds.maxX) / 2 : 0),
        this.target.view.y + (bounds?.minY ?? -this.target.height) - AVATAR_HEAD_ROOM,
      )
    }
    if (!this.isRunning) return
    this.bubble.setAnchor(this.target.view.x, this.target.view.y)

    this.updatePhysics()
    this.updateStateMachine()
    this.bubble.update()

    if (this.activityEndsAt > 0 && Date.now() >= this.activityEndsAt) {
      this.activityEndsAt = 0
      void this.setActivity('idle', 'neutral')
    }

    const now = performance.now()
    if (this.gardenManager && now - this._lastSyncAt > 1000) {
      this._lastSyncAt = now
      const screenPos = this.physicsSystem.physicsToScreen(this.body.position.x, this.body.position.y)
      void this.gardenManager.updateAvatarPosition(screenPos.x, screenPos.y, this.facing)
    }
  }

  async setActivity(activity: AvatarActivity, mood: AvatarMood = 'neutral', durationMs = 0): Promise<void> {
    this.currentActivity = activity
    this.currentMood = mood
    const state = this.activityToState(activity)
    if (state) this.setState(state)
    this.bubble.showForActivity(activity)
    this.activityEndsAt = durationMs > 0 ? Date.now() + durationMs : 0
    if (this.gardenManager) await this.gardenManager.setAvatarActivity(activity, mood)
  }

  getActivity(): AvatarActivity { return this.currentActivity }
  getMood(): AvatarMood { return this.currentMood }

  walkToTarget(targetX: number, onArrived?: () => void): void {
    this.standing?.clear()
    this.isExternalWalkPending = true
    this.onArrivedCallback = onArrived ?? null
    this.walkTo(targetX)
    void this.setActivity('walking', 'neutral')
  }

  setNickname(name: string): void { this.nameTag?.setText(name) }

  private activityToState(activity: AvatarActivity): AvatarState | null {
    switch (activity) {
      case 'walking': return this.runMode ? 'Run' : 'Walk'
      case 'jumping': return 'Jump'
      case 'rolling': return 'Roll'
      case 'flying': return 'Fly'
      case 'visiting': return null
      default: return 'Idle'
    }
  }

  private scheduleNextDecision(): void {
    if (!this.isRunning) return
    this.behaviorTimer = setTimeout(() => {
      this.makeDecision()
      this.scheduleNextDecision()
    }, 4000 * (0.5 + Math.random()))
  }

  private makeDecision(): void {
    if (this.isExternalWalkPending) return
    if (
      this.currentActivity === 'playing' || this.currentActivity === 'chatting' ||
      this.currentActivity === 'greeting' || this.currentActivity === 'visiting' ||
      this.currentActivity === 'returning'
    ) return
    if (this.activityEndsAt > 0 && Date.now() < this.activityEndsAt) return
    const x = this.physicsSystem.physicsToScreen(this.body.position.x, this.body.position.y).x
    if (this.walkTargetX !== null && this.standing?.needsSpace(x)) return
    void this.executeAction(this.chooseAction())
  }

  private chooseAction(): BehaviorAction {
    const rand = Math.random()
    if (!this.physicsSystem.isOnGround(this.body)) return { type: 'continue' }
    if (rand < 0.40) return { type: 'explore', targetX: 50 + Math.random() * (window.innerWidth - 100) }
    if (rand < 0.65) return { type: 'idle', duration: 2000 + Math.random() * 3000 }
    if (rand < 0.80) return { type: 'rest' }
    if (rand < 0.92) return { type: 'read' }
    if (rand < 0.97) return { type: 'jump' }
    return { type: 'roll' }
  }

  private async executeAction(action: BehaviorAction): Promise<void> {
    switch (action.type) {
      case 'explore':
        // 长距离用跑，短距离走路
        {
          const screenPos = this.physicsSystem.physicsToScreen(this.body.position.x, this.body.position.y)
          const distance = Math.abs(action.targetX - screenPos.x)
          this.walkToFreeSpace(action.targetX, distance > 700)
        }
        break
      case 'idle':
        this.stopMoving()
        this.setState('Idle')
        await this.setActivity('idle', 'neutral', action.duration)
        break
      case 'rest':
        this.stopMoving()
        this.setState('Idle')
        await this.setActivity('resting', 'sleepy', 8000 + Math.random() * 4000)
        break
      case 'read':
        this.stopMoving()
        this.setState('Idle')
        await this.setActivity('reading', 'focused', 10000 + Math.random() * 5000)
        break
      case 'jump':
        // 没有 Jump 动作族就不跳：否则只能播 Idle，出现「待机平移」
        if (!this.hasAction('Jump')) {
          this.stopMoving()
          this.setState('Idle')
          await this.setActivity('idle', 'neutral', 1500)
          break
        }
        this.doJump()
        await this.setActivity('jumping', 'happy', 800)
        break
      case 'roll':
        // 没有 Roll 动作族就不滚，理由同上
        if (!this.hasAction('Roll')) {
          this.stopMoving()
          this.setState('Idle')
          await this.setActivity('idle', 'neutral', 1500)
          break
        }
        this.doRoll()
        await this.setActivity('rolling', 'happy', 1000)
        break
      case 'continue':
        break
    }
  }

  private walkTo(targetX: number, run = false): void {
    this.walkTargetX = targetX
    this.runMode = run
    this.walkSpeedFactor = 0.85 + Math.random() * 0.15
    Matter.Sleeping.set(this.body, false)
    this.setState(run ? 'Run' : 'Walk')
  }

  private walkToFreeSpace(x: number, run = false): boolean {
    const target = this.standing ? this.standing.reserve(x) : x
    if (target === undefined) return false
    this.walkTo(target, run)
    if (this.currentActivity !== 'walking') void this.setActivity('walking', 'neutral')
    return true
  }

  private doJump(): void {
    if (!this.physicsSystem.isOnGround(this.body)) return
    Matter.Sleeping.set(this.body, false)
    // 垂直起跳：空中不应带水平位移，否则动作不匹配时会像「待机平移」
    Matter.Body.setVelocity(this.body, { x: 0, y: -22 })
    this.setState('Jump')
  }

  private doRoll(): void {
    if (!this.physicsSystem.isOnGround(this.body)) return
    Matter.Sleeping.set(this.body, false)
    Matter.Body.setVelocity(this.body, { x: (Math.random() < 0.5 ? -1 : 1) * 14, y: -8 })
    this.setState('Roll')
  }

  private stopMoving(): void {
    this.standing?.clear()
    this.walkTargetX = null
    Matter.Body.setVelocity(this.body, { x: 0, y: this.body.velocity.y })
  }

  private updatePhysics(): void {
    const x = this.physicsSystem.physicsToScreen(this.body.position.x, this.body.position.y).x
    if (!this.isExternalWalkPending && this.walkTargetX === null &&
        this.standing?.needsSpace(x) && this.physicsSystem.isOnGround(this.body)) {
      this.walkToFreeSpace(x)
    }
    if (
      this.currentActivity === 'resting' || this.currentActivity === 'reading' ||
      this.currentActivity === 'playing' || this.currentActivity === 'chatting' ||
      this.currentActivity === 'greeting'
    ) {
      this.stopMoving()
      return
    }

    if (!this.physicsSystem.isOnGround(this.body)) {
      this.clampVelocity()
      const vx = this.body.velocity.x
      if (Math.abs(vx) > 1) this.setFacing(vx > 0 ? 1 : -1)
      return
    }

    if (this.walkTargetX !== null && (this.currentState === 'Walk' || this.currentState === 'Run')) {
      const screenPos = this.physicsSystem.physicsToScreen(this.body.position.x, this.body.position.y)
      const dx = this.walkTargetX - screenPos.x
      if (Math.abs(dx) < 12) {
        if (!this.isExternalWalkPending && this.standing?.needsSpace(screenPos.x) &&
            this.walkToFreeSpace(this.walkTargetX)) return
        this.standing?.clear()
        this.stopMoving()
        this.setState('Idle')
        this.isExternalWalkPending = false
        const callback = this.onArrivedCallback
        this.onArrivedCallback = null
        void this.setActivity('idle', 'neutral').then(() => callback?.())
      } else {
        const dir = dx > 0 ? 1 : -1
        this.setFacing(dir)
        Matter.Sleeping.set(this.body, false)
        const speed = this.currentState === 'Run'
          ? this.runBaseSpeed
          : this.walkBaseSpeed * this.walkSpeedFactor
        Matter.Body.setVelocity(this.body, {
          x: dir * speed,
          y: this.body.velocity.y,
        })
      }
    } else if (
      this.walkTargetX === null &&
      this.currentState !== 'Jump' && this.currentState !== 'Roll'
    ) {
      // 地面上没有移动目标就不允许水平惯性残留：
      // 翻滚/跳跃残余速度与斜坡重力分力都会让角色「滑行」，看起来就是待机平移。
      if (this.body.velocity.x !== 0) {
        Matter.Body.setVelocity(this.body, { x: 0, y: this.body.velocity.y })
      }
    }
    this.clampVelocity()
  }

  private clampVelocity(): void {
    const x = Math.max(-this.maxSpeedX, Math.min(this.maxSpeedX, this.body.velocity.x))
    const y = Math.max(-30, Math.min(30, this.body.velocity.y))
    if (x !== this.body.velocity.x || y !== this.body.velocity.y) {
      Matter.Body.setVelocity(this.body, { x, y })
    }
  }

  private updateStateMachine(): void {
    const onGround = this.physicsSystem.isOnGround(this.body)
    const moving = Math.abs(this.body.velocity.x) > 0.5

    if (!onGround) {
      if (this.currentState !== 'Jump' && this.currentState !== 'Fly' && this.currentState !== 'Roll') {
        this.setState('Fly')
      }
      return
    }

    if (this.currentState === 'Jump' || this.currentState === 'Roll') {
      const action = this.currentState
      const installed = this.target.availableActions.some(candidate => candidate.toLowerCase() === action.toLowerCase())
      // 有对应一次性动作就让它播完；当前内容没有 Jump/Roll 时，落地立即恢复步态，避免 Idle 滑行
      if (installed) return
      this.setState(moving ? this.locomotionState() : 'Idle')
      return
    }

    // Fly 落地后立刻按真实速度恢复步态
    if (this.currentState === 'Fly') {
      this.setState(moving ? this.locomotionState() : 'Idle')
      return
    }

    // 关键修复：只要实际在平移，就必须处于 Walk/Run；停下就回 Idle。
    // 之前只在 Fly 落地时切换，跳跃/翻滚后的残余速度会导致「只平移不播步态」。
    if (moving) {
      const desired = this.locomotionState()
      if (this.currentState !== desired) this.setState(desired)
    } else if (this.currentState === 'Walk' || this.currentState === 'Run') {
      this.setState('Idle')
    }
  }

  private locomotionState(): AvatarState {
    return this.runMode ? 'Run' : 'Walk'
  }

  private setState(state: AvatarState): void {
    if (this.currentState === state) return
    // 内容没有对应动作族时不进入该状态：Jump/Fly/Roll 缺失时只能退回 Idle 播放，
    // 配上物理位移就是「待机平移」。改为就地按真实速度落到可用步态。
    if ((state === 'Jump' || state === 'Fly' || state === 'Roll') && !this.hasAction(state)) {
      const moving = Math.abs(this.body.velocity.x) > 0.5
      state = moving ? this.locomotionState() : 'Idle'
      if (this.currentState === state) return
    }
    this.currentState = state
    switch (state) {
      case 'Idle':
        this.setPlaybackSpeed(1)
        this.playIdle()
        this.randomizeIdleDirection()
        break
      case 'Walk': this.playLocomotion(false); break
      case 'Run': this.playLocomotion(true); break
      case 'Jump':
        this.setPlaybackSpeed(1)
        this.playAnimation('Jump', false)
        this.scheduleTransition(800, () => {
          if (this.currentState !== 'Jump') return
          this.setState(this.physicsSystem.isOnGround(this.body) ? 'Idle' : 'Fly')
        })
        break
      case 'Fly':
        this.setPlaybackSpeed(1)
        this.playAnimation('Fly', true)
        break
      case 'Roll':
        this.setPlaybackSpeed(1)
        this.playAnimation('Roll', false)
        this.scheduleTransition(1000, () => {
          if (this.currentState !== 'Roll') return
          this.setState('Idle')
        })
        break
    }
  }

  private scheduleTransition(delay: number, callback: () => void): void {
    const timer = setTimeout(() => {
      this.transitionTimers.delete(timer)
      if (!this.isRunning) return
      callback()
    }, delay)
    this.transitionTimers.add(timer)
  }

  /** 只播放安装内容真实拥有的动作；没有该动作就什么都不播（绝不回退 Idle 冒充）。 */
  private playAnimation(name: string, loop: boolean): void {
    const actions = this.target.availableActions
    const resolved = actions.find(action => action === name)
      ?? actions.find(action => action.toLowerCase().includes(name.toLowerCase()))
    if (!resolved) return
    void this.target.setAction(resolved, loop).catch(error => {
      console.warn('[AvatarBehaviorController] installed action failed:', error)
    })
  }

  /**
   * 待机组：Idle + 已安装的通用待机变体（IdleVariation* / IdleVar*）随机循环。
   * 状态/健康类的 Idle*（IdleHunger、IdleLow* 等）不在候选内。
   */
  private playIdle(): void {
    const candidates = this.target.availableActions.filter(action =>
      /^idle(?:variation\d+|var[a-z]+)?$/i.test(action),
    )
    if (candidates.length === 0) {
      this.playAnimation('Idle', true)
      return
    }
    const pool = candidates.length > 1
      ? candidates.filter(action => action !== this.lastIdleAction)
      : candidates
    const action = pool[Math.floor(Math.random() * pool.length)]
    this.lastIdleAction = action
    void this.target.setAction(action, true).catch(error => {
      console.warn('[AvatarBehaviorController] idle action failed, fallback to Idle:', error)
      this.playAnimation('Idle', true)
    })
  }

  private hasAction(name: string): boolean {
    return this.target.availableActions.some(action =>
      action.toLowerCase() === name.toLowerCase()
      || action.toLowerCase().includes(name.toLowerCase()),
    )
  }

  private setPlaybackSpeed(speed: number): void {
    try {
      this.target.setPlaybackSpeed(speed)
    } catch {
      /* 播放速率只是表现增强，失败不影响动作 */
    }
  }

  /** 走路/跑：优先 Run 动作族；没有 Run 资源时用加速的 Walk 兜底 */
  private playLocomotion(run: boolean): void {
    const hasRun = this.target.availableActions.some(action => action.toLowerCase() === 'run')
    if (run && hasRun) {
      this.setPlaybackSpeed(1)
      this.requestAction('Run')
    } else {
      this.setPlaybackSpeed(run ? this.runFallbackPlayback : 1)
      this.requestAction('Walk')
    }
  }

  /** 请求循环动作；失败时延迟重试，避免一次重建竞态后一直「平移无动作」 */
  private requestAction(name: string): void {
    const actions = this.target.availableActions
    const resolved = actions.find(action => action === name)
      ?? actions.find(action => action.toLowerCase().includes(name.toLowerCase()))
    if (!resolved) return
    void this.target.setAction(resolved, true).catch(error => {
      console.warn('[AvatarBehaviorController] installed action failed:', error)
      if (this.retryPending || !this.isRunning) return
      if (this.currentState !== 'Walk' && this.currentState !== 'Run') return
      this.retryPending = true
      this.scheduleTransition(800, () => {
        this.retryPending = false
        if (!this.isRunning) return
        if (this.currentState === 'Walk' || this.currentState === 'Run') {
          this.playLocomotion(this.currentState === 'Run')
        }
      })
    })
  }

  /** 待机随机四方向：F/B 只改显示朝向，L/R 同步世界朝向供起步沿用。 */
  private randomizeIdleDirection(): void {
    const directions = ['F', 'B', 'L', 'R'] as const
    const direction = directions[Math.floor(Math.random() * directions.length)]
    if (direction === 'L' || direction === 'R') {
      this.facing = direction === 'R' ? 1 : -1
      this.directionDirty = false
    } else {
      this.directionDirty = true
    }
    this.target.setDirection(direction)
  }

  private setFacing(direction: 1 | -1): void {
    if (this.facing === direction && !this.directionDirty) return
    this.facing = direction
    this.directionDirty = false
    this.target.setDirection(direction === 1 ? 'R' : 'L')
  }

  destroy(): void {
    this.standing?.destroy()
    this.stop()
    this.bubble.destroy()
    this.nameTag?.destroy()
    this.nameTag = null
  }
}
