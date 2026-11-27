import type { AffineMatrix, AuthoredView, Direction, NumericTrack } from './types';

export const IDENTITY: AffineMatrix = [1, 0, 0, 0, 1, 0];

export function applyMat(m: AffineMatrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];
}

export function matMul(m: AffineMatrix, n: AffineMatrix): AffineMatrix {
  return [
    m[0] * n[0] + m[1] * n[3],
    m[0] * n[1] + m[1] * n[4],
    m[0] * n[2] + m[1] * n[5] + m[2],
    m[3] * n[0] + m[4] * n[3],
    m[3] * n[1] + m[4] * n[4],
    m[3] * n[2] + m[4] * n[5] + m[5],
  ];
}

export function matInv(m: AffineMatrix): AffineMatrix {
  const determinant = m[0] * m[4] - m[1] * m[3];
  if (determinant === 0) return IDENTITY;
  return [
    m[4] / determinant,
    -m[1] / determinant,
    (m[1] * m[5] - m[2] * m[4]) / determinant,
    -m[3] / determinant,
    m[0] / determinant,
    (m[2] * m[3] - m[0] * m[5]) / determinant,
  ];
}

export function matT(x: number, y: number): AffineMatrix {
  return [1, 0, x, 0, 1, y];
}

function interpolateMatrix(a: AffineMatrix, b: AffineMatrix, k: number): AffineMatrix {
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
    a[3] + (b[3] - a[3]) * k,
    a[4] + (b[4] - a[4]) * k,
    a[5] + (b[5] - a[5]) * k,
  ];
}

export function lerpMatrices(a: readonly AffineMatrix[], b: readonly AffineMatrix[], k: number): AffineMatrix[] {
  if (a.length !== b.length) throw new Error('Cannot interpolate matrices with different lengths');
  return a.map((matrix, index) => interpolateMatrix(matrix, b[index], k));
}

/** L/R share the authored SideView; this is not a user-facing orientation mapping. */
export function authoredView(direction: Direction): AuthoredView {
  return direction === 'L' || direction === 'R' ? 'S' : direction;
}

export interface TrackSample {
  index: number;
  next: number;
  fraction: number;
}

/** Cyclic sampling identical to the external bake: floor(u), linear interpolation, wraparound. */
export function sampleTrack<T>(track: readonly T[], time: number, duration: number): TrackSample {
  const count = track.length;
  if (count === 0) throw new Error('Cannot sample an empty track');
  if (count === 1 || duration <= 0) return { index: 0, next: 0, fraction: 0 };
  const wrapped = ((time % duration) + duration) % duration;
  const u = wrapped / duration * count;
  const index = Math.floor(u);
  return { index: index % count, next: (index + 1) % count, fraction: u - index };
}

export function sampleNumeric(track: NumericTrack | undefined, time: number, duration: number): number | null {
  if (!track) return null;
  if (!Array.isArray(track)) {
    if ('c' in track) return track.c;
    if (track.f.length === 0) throw new Error('Cannot sample an empty numeric track');
    const sample = sampleTrack(track.f, time, duration);
    return track.f[sample.index] + (track.f[sample.next] - track.f[sample.index]) * sample.fraction;
  }
  if (track.length === 0) throw new Error('Cannot sample an empty numeric track');
  const sample = sampleTrack(track, time, duration);
  return track[sample.index] + (track[sample.next] - track[sample.index]) * sample.fraction;
}

export function sampleMatrix(track: AffineMatrix[] | { c: AffineMatrix } | undefined, time: number, duration: number): AffineMatrix | null {
  if (!track) return null;
  if (!Array.isArray(track)) return track.c;
  const sample = sampleTrack(track, time, duration);
  return interpolateMatrix(track[sample.index], track[sample.next], sample.fraction);
}
