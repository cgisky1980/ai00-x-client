const MINUTES_PER_DAY = 24 * 60;
const SYNODIC_MONTH_DAYS = 29.53059;
const FULL_MOON_EPOCH = Date.UTC(2000, 0, 21, 4, 40);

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
    const localMinutes = now.getHours() * 60 + now.getMinutes();
    const daysSinceFullMoon = (now.getTime() - FULL_MOON_EPOCH) / 86_400_000;
    // A full moon rises around sunset. Subsequent rises shift later by about 50 minutes per day.
    const moonDelay = (daysSinceFullMoon % SYNODIC_MONTH_DAYS) * MINUTES_PER_DAY / SYNODIC_MONTH_DAYS;

    return {
        sun: positionOnArc(localMinutes - 6 * 60),
        moon: positionOnArc(localMinutes - 18 * 60 - moonDelay),
    };
}
