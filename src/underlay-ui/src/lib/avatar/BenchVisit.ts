import type { BenchSeat } from '../../components/landscape/ParkBench';
import type { AvatarRenderTarget } from './InstalledAvatarView';

const TRANSITION_MS = 1000;
const ACTIVITIES = ['SitIdle', 'SitListening', 'SitScenicGaze'];

export class BenchVisit {
  phase: 'walking' | 'sitting' | 'seated' | 'standing' = 'walking';
  private elapsed = 0;
  private seatedFor = 0;
  private closed = false;
  private entry: { x: number; feetY: number } | null = null;

  constructor(
    readonly seat: BenchSeat,
    private readonly target: AvatarRenderTarget,
    private readonly onFinish: () => void,
  ) {}

  arrive(x: number, feetY: number): void {
    if (this.phase !== 'walking' || this.closed) return;
    const seat = this.seat.layout();
    this.entry = { x: x - seat.x, feetY: feetY - seat.lawnY };
    this.phase = 'sitting';
    this.target.setPlaybackSpeed(1);
    this.target.setDirection('F');
    this.play('SitMoveInACW');
  }

  position(deltaMS: number, standingFeetY: number): { x: number; y: number } {
    const { x, lawnY, seatY } = this.seat.layout();
    this.elapsed += deltaMS;
    const progress = Math.max(0, Math.min(1, this.elapsed / TRANSITION_MS));
    const seated = this.phase === 'seated' ? 1 : this.phase === 'standing' ? 1 - progress : progress;
    const startY = this.phase === 'sitting' ? lawnY + (this.entry?.feetY ?? 0) : standingFeetY;
    const feetY = startY + (seatY + 22 - startY) * seated;
    const center = this.phase === 'sitting' ? x + (this.entry?.x ?? 0) * (1 - progress) : x;
    if (this.phase === 'sitting' && this.elapsed >= TRANSITION_MS) {
      this.phase = 'seated';
      this.seatedFor = 10_000 + Math.random() * 10_000;
      const pool = ACTIVITIES.filter(action => this.target.availableActions.includes(action));
      this.play(pool[Math.floor(Math.random() * pool.length)] ?? 'SitIdle');
    } else if (this.phase === 'seated' && this.elapsed >= this.seatedFor) {
      this.phase = 'standing';
      this.play('SitMoveOutACW');
    } else if (this.phase === 'standing' && this.elapsed >= TRANSITION_MS) {
      this.finish();
    }
    return { x: center, y: feetY };
  }

  release(): void {
    this.closed = true;
    this.seat.release();
  }

  private play(action: string): void {
    this.elapsed = -Infinity;
    void this.target.setAction(action).then(() => {
      if (!this.closed) this.elapsed = 0;
    }).catch(error => {
      console.warn('[underlay] Bench animation failed', error);
      this.finish();
    });
  }

  private finish(): void {
    if (this.closed) return;
    this.release();
    this.onFinish();
  }
}
