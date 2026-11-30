import { sha256Hex } from 'aa-avatar-contracts';
import type { DeformTrack, DeformTracksDocument, Vertex } from './types';

/** Exported deform offsets are stored as int16 in 1/10000 local units. */
export const DEFORM_SCALE = 10_000;

function offsetsAt(track: DeformTrack, time: number, duration: number, loop: boolean): Float32Array {
  const out = new Float32Array(track.v * 2);
  const keys = track.k;
  if (keys.length === 0) return out;
  const span = duration > 0 ? duration : keys[keys.length - 1].t;
  const write = (a: number[], b: number[], mix: number): void => {
    for (let index = 0; index < out.length; index++) {
      const from = a[index] ?? 0;
      const to = b[index] ?? 0;
      out[index] = (from + (to - from) * mix) / DEFORM_SCALE;
    }
  };
  if (keys.length === 1) {
    write(keys[0].o, keys[0].o, 0);
    return out;
  }
  const first = keys[0];
  const last = keys[keys.length - 1];
  let t = time;
  if (loop) {
    t = span > 0 ? ((time % span) + span) % span : 0;
    if (t < first.t) {
      const previous = last.t - span;
      write(last.o, first.o, (t - previous) / (first.t - previous));
      return out;
    }
    if (t >= last.t) {
      write(last.o, first.o, (t - last.t) / (first.t + span - last.t));
      return out;
    }
  } else if (t <= first.t) {
    if (t === first.t) write(first.o, first.o, 0);
    return out;
  } else if (t >= last.t) {
    write(last.o, last.o, 0);
    return out;
  }
  for (let index = 0; index < keys.length - 1; index++) {
    const a = keys[index];
    const b = keys[index + 1];
    if (t >= a.t && t <= b.t) {
      write(a.o, b.o, b.t === a.t ? 0 : (t - a.t) / (b.t - a.t));
      return out;
    }
  }
  return out;
}

/** Samples every mesh track at `time`; a missing key means zero offset for that vertex. */
export function sampleDeformTracks(
  doc: DeformTracksDocument | undefined,
  time: number,
  duration: number,
  loop: boolean,
): Map<string, Float32Array> {
  const result = new Map<string, Float32Array>();
  if (!doc) return result;
  for (const track of doc.tracks) result.set(track.mesh, offsetsAt(track, time, duration, loop));
  return result;
}

/** Stable topology signature for retargeting across outfit styles. */
export function meshSignature(verts: readonly Vertex[], tris: readonly number[]): string {
  const vertices = verts.map(vertex =>
    vertex.map((component, index) => (index < 8 ? Math.round(component * DEFORM_SCALE) : Math.round(component))).join(','),
  );
  return `sha256:${sha256Hex(`${vertices.join(';')}|${tris.join(',')}`)}`;
}
