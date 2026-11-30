import { FACE_EVENTS } from './faceEvents';
import type { AuthoredView } from './types';

/** Active expression sprites for the two face parts the runtime can swap. */
export interface FaceExpression {
  eyes?: string;
  mouth?: string;
}

interface FaceStyle {
  eyes?: string;
  mouth?: string;
}

/**
 * Map from the original AnimEvent_ChangeFaceExpression data strings to the
 * packaged Expression styles. FaceBlink is confirmed by the Idle clips and the
 * Eyes_Closed style; the remaining names are semantic matches against the 25
 * installed styles. The authoritative AnimEvent_FaceParameters asset is absent
 * from this build (Human/Passerby Events Data are empty), so keep this table
 * conservative: unknown names intentionally leave the face unchanged.
 */
export const FACE_STYLES: Readonly<Record<string, FaceStyle>> = {
  // Blink uses the dedicated Eyes-slot closed styles: their sprite pivots are
  // authored for the same socket as the open eye (Expression|Eyes_Closed sits
  // further back and reads as a misplaced closed line).
  FaceBlink: { eyes: 'Closed1' },
  FaceClosedEyes: { eyes: 'Closed2' },
  RobotFaceBlink: { eyes: 'Closed1' },
  FaceJoy: { eyes: 'Eyes_Smile', mouth: 'Mouth_Smile' },
  FaceSmile: { eyes: 'Eyes_Smile', mouth: 'Mouth_Smile' },
  FaceSmile2: { eyes: 'Eyes_Smile', mouth: 'Mouth_Smile' },
  FaceDirtySmile: { eyes: 'Eyes_Smile', mouth: 'Mouth_Smile' },
  FaceLaugh: { eyes: 'Eyes_Laugh', mouth: 'Mouth_Laugh' },
  FaceAngry: { eyes: 'Eyes_Angry', mouth: 'Mouth_Angry' },
  FaceAngry2: { eyes: 'Eyes_Angry', mouth: 'Mouth_Angry' },
  FaceCrying: { eyes: 'Eyes_Cry', mouth: 'Mouth_Cry' },
  FaceSad: { eyes: 'Eyes_Cry', mouth: 'Mouth_Cry' },
  FaceSad2: { eyes: 'Eyes_Cry', mouth: 'Mouth_Cry' },
  FaceHurt: { eyes: 'Eyes_Cry', mouth: 'Mouth_Cry' },
  FaceWink: { eyes: 'Eyes_Wink', mouth: 'Mouth_Wink' },
  FaceYawn: { eyes: 'Eyes_Sleepy', mouth: 'Mouth_Yawn' },
  FaceSleepy: { eyes: 'Eyes_Sleepy', mouth: 'Mouth_Closed' },
  FaceSleeping: { eyes: 'Eyes_Sleepy', mouth: 'Mouth_Closed' },
  FaceHeavy: { eyes: 'Eyes_Sleepy', mouth: 'Mouth_Closed' },
  FaceFullDisgust: { eyes: 'Eyes_Disgust_Wide', mouth: 'Mouth_Disgust' },
  FaceDisgust: { eyes: 'Eyes_Disgust_Wide', mouth: 'Mouth_Disgust' },
  FaceEvil: { eyes: 'Eyes_Evil', mouth: 'Mouth_Evil' },
  FaceShame: { eyes: 'Eyes_Ashamed', mouth: 'Mouth_Ashamed' },
  FaceAwkward: { eyes: 'Eyes_Ashamed', mouth: 'Mouth_Ashamed' },
  FaceSmelly: { mouth: 'Mouth_Revulsion' },
  FaceFoam: { mouth: 'Mouth_Revulsion' },
  FaceSick: { eyes: 'Eyes_Sick' },
  FaceKiss: { mouth: 'Mouth_Closed' },
  FaceSurprised: { mouth: 'Mouth_Surprised' },
  FaceSurpised: { mouth: 'Mouth_Surprised' },
  FaceSuprised: { mouth: 'Mouth_Surprised' },
  FaceScream: { mouth: 'Mouth_Surprised' },
  FaceKO: { mouth: 'Mouth_Surprised' },
};

const BLINK_FACES = new Set(['FaceBlink', 'FaceClosedEyes', 'RobotFaceBlink']);

/** The asset data does not expose _autoResetAfter; blinks are one short hold. */
export const BLINK_SECONDS = 0.1;

/** Installed Idle clip name for a view; the idle dataset itself has no clip name. */
export function idleClipName(view: AuthoredView): string {
  return `anim_Idle-${view === 'F' ? 'Front' : view === 'S' ? 'Side' : 'Back'}`;
}

/**
 * Replay the authored face timeline at `time`. A blink auto-resets after
 * BLINK_SECONDS; every other expression persists until a reset or replacement
 * event. Rebuilding from the start each call makes clip loops self-correcting.
 */
export function faceExpressionAt(view: AuthoredView, clipName: string | null, time: number): FaceExpression | null {
  const name = clipName ?? idleClipName(view);
  const events = FACE_EVENTS[name];
  if (!events?.length) return null;
  let eyes: string | undefined;
  let mouth: string | undefined;
  let eyesUntil = -Infinity;
  for (const [at, kind, value] of events) {
    if (at > time + 1e-6) break;
    if (kind === 'expression') {
      const style = FACE_STYLES[value];
      if (!style) continue;
      if (style.eyes) {
        eyes = style.eyes;
        eyesUntil = BLINK_FACES.has(value) ? at + BLINK_SECONDS : Infinity;
      }
      if (style.mouth) mouth = style.mouth;
    } else if (kind === 'reset-face') {
      eyes = undefined;
      mouth = undefined;
      eyesUntil = -Infinity;
    } else if (kind === 'reset-eyes') {
      eyes = undefined;
      eyesUntil = -Infinity;
    } else if (kind === 'reset-mouth') {
      mouth = undefined;
    }
  }
  if (eyes && time > eyesUntil + 1e-6) eyes = undefined;
  if (!eyes && !mouth) return null;
  return { ...(eyes ? { eyes } : {}), ...(mouth ? { mouth } : {}) };
}
