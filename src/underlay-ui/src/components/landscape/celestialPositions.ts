const MINUTES_PER_DAY = 24 * 60;

// Cloud sprites include transparent padding above their visible crowns.
export const CLOUD_BAND_TOP_FROM_BOTTOM = 470;

function positionOnArc(minutesSinceRise: number) {
    const progress = ((minutesSinceRise % MINUTES_PER_DAY + MINUTES_PER_DAY) % MINUTES_PER_DAY)
        / (MINUTES_PER_DAY / 2);
    if (progress >= 1) return null;

    return {
        x: 8 + 84 * progress,
        elevation: Math.sin(Math.PI * progress),
        opacity: Math.min(1, 24 * progress, 24 * (1 - progress)),
    };
}

export function celestialPositions(now: Date) {
    const localMinutes = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;

    return {
        sun: positionOnArc(localMinutes - 6 * 60),
        moon: positionOnArc(localMinutes - 18 * 60),
    };
}
