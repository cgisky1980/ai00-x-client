const SECONDS_PER_ARC = 12 * 60 * 60;

// Cloud sprites include transparent padding above their visible crowns.
export const CLOUD_BAND_TOP_FROM_BOTTOM = 470;

export function celestialPosition(now: Date) {
    const localSeconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    const isDay = now.getHours() >= 6 && now.getHours() < 18;
    const secondsSinceRise = (localSeconds + 6 * 3600) % SECONDS_PER_ARC;
    const progress = secondsSinceRise / (SECONDS_PER_ARC - 1);

    return {
        isDay,
        x: 25 + 50 * progress,
        elevation: progress === 1 ? 0 : Math.sin(Math.PI * progress),
    };
}
