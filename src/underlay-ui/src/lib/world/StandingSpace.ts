interface Span { left: number; right: number }

const SCREEN_MARGIN = 48;
const PERSON_GAP = 100;
const ARRIVAL_MARGIN = 13;

export interface StandingSpot {
    needsSpace(x: number): boolean;
    reserve(x: number): number | undefined;
    clear(): void;
    destroy(): void;
}

/** Standing destinations shared by the host and visitors. Seated poses have their own slots. */
export class StandingSpace {
    private readonly people = new Set<{ current: () => number; target?: number }>();

    constructor(private readonly bench: () => Span) {}

    track(current: () => number): StandingSpot {
        const person: { current: () => number; target?: number } = { current };
        this.people.add(person);
        const obstacles = (includeTargets: boolean) => {
            const spans = [this.bench()];
            for (const other of this.people) {
                if (other === person) continue;
                const x = other.current();
                spans.push({ left: x - PERSON_GAP, right: x + PERSON_GAP });
                if (includeTargets && other.target !== undefined) {
                    spans.push({ left: other.target - PERSON_GAP, right: other.target + PERSON_GAP });
                }
            }
            return spans;
        };
        const inside = (x: number, span: Span) => x > span.left && x < span.right;
        return {
            needsSpace: x => obstacles(false).some(span => inside(x, span)),
            reserve: requested => {
                const margin = Math.min(SCREEN_MARGIN, window.innerWidth / 2);
                const max = window.innerWidth - margin;
                const spans = obstacles(true).map(({ left, right }) => ({
                    left: left - ARRIVAL_MARGIN, right: right + ARRIVAL_MARGIN,
                }));
                const candidates = [Math.max(margin, Math.min(requested, max)), margin, max];
                for (const span of spans) candidates.push(span.left, span.right);
                let best: number | undefined;
                for (const x of candidates) {
                    if (x < margin || x > max || spans.some(span => inside(x, span))) continue;
                    if (best === undefined || Math.abs(x - requested) < Math.abs(best - requested)) best = x;
                }
                person.target = best;
                return best;
            },
            clear: () => { person.target = undefined; },
            destroy: () => { this.people.delete(person); },
        };
    }
}
