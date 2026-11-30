import { useCallback, useEffect, useRef, useState } from 'react';
import { canonicalJson, validateAvatarSelection } from 'aa-avatar-contracts';
import type { AvatarSelection } from 'aa-avatar-contracts';
import type { Direction, InstalledAvatarSource, InstalledAvatarSession, LookInput } from 'aa-avatar-runtime';import { openHostedAvatar } from './catalog';
import './styles.css';

/** Colors and slots are applied through setLook; a different pack graph rebuilds the Pixi session. */
function avatarSessionKey(selection: AvatarSelection | null, includeAction = true): string {
  if (!selection) return '';
  return canonicalJson({
    format: selection.format,
    version: selection.version,
    root: selection.root,
    ...(includeAction ? { action: selection.action ?? null } : {}),
    graphRevision: selection.graphRevision,
  });
}

export interface AvatarPreviewProps {
  source: InstalledAvatarSource;
  selection: AvatarSelection | null;
  direction: Direction;
  ready: boolean;
  width?: number;
  height?: number;
  scale?: number;
  /** Scene zoom inside the canvas; larger values crop the authored camera framing. */
  zoom?: number;
  /** Preview-only quality controls; deterministic snapshots keep their own renderer options. */
  antialias?: boolean;
  textureScaleMode?: 'linear' | 'nearest';
  /** Switch actions on the existing session (no canvas/dataset rebuild). */
  switchActionInPlace?: boolean;
  /** Runtime action family name used with switchActionInPlace. */
  actionName?: string;
  /** Phase to preview when switchActionInPlace is set. */
  actionPhase?: 'Start' | 'Loop' | 'End';
  /** Increment to replay the same action/phase. */
  playToken?: number;
  onError?: (error: unknown) => void;
}

/** One cancellable Pixi session per immutable pack graph; the host owns the only animation clock. */
export function AvatarPreview({
  source,
  selection,
  direction,
  ready,
  width = 64,
  height = 64,
  scale = 2,
  zoom,
  antialias,
  textureScaleMode,
  switchActionInPlace = false,
  actionName,
  actionPhase = 'Loop',
  playToken = 0,
  onError,
}: AvatarPreviewProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<InstalledAvatarSession | undefined>(undefined);
  const directionRef = useRef(direction);
  directionRef.current = direction;
  const actionRef = useRef({ name: actionName, phase: actionPhase });
  actionRef.current = { name: actionName, phase: actionPhase };
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [sessionReady, setSessionReady] = useState(false);
  const selectionJson = selection ? canonicalJson(selection) : '';
  const selectionJsonRef = useRef(selectionJson);
  selectionJsonRef.current = selectionJson;
  const latestLooksRef = useRef(new WeakMap<InstalledAvatarSession, LookInput>());
  const lookQueuesRef = useRef(new WeakMap<InstalledAvatarSession, Promise<void>>());
  const selectionQueuesRef = useRef(new WeakMap<InstalledAvatarSession, Promise<void>>());
  const sessionKey = avatarSessionKey(selection, !switchActionInPlace);

  const applySelection = useCallback((session: InstalledAvatarSession, next: AvatarSelection, direction: Direction) => {
    const previous = selectionQueuesRef.current.get(session) ?? Promise.resolve();
    // Slot changes reassemble the dataset on the same Pixi app; serialize them
    // so a fast click sequence never interleaves two dataset swaps.
    const task = previous.catch(() => undefined).then(async () => {
      if (sessionRef.current !== session || session.renderer.isDestroyed) return;
      await session.applySelection(next, direction);
    }).catch((error: unknown) => {
      if (sessionRef.current !== session || session.renderer.isDestroyed) return;
      setStatus('error');
      onErrorRef.current?.(error);
    });
    selectionQueuesRef.current.set(session, task);
  }, []);

  const applyLook = useCallback((session: InstalledAvatarSession, nextLook: LookInput) => {
    latestLooksRef.current.set(session, nextLook);
    const previous = lookQueuesRef.current.get(session) ?? Promise.resolve();
    // Serialize updates per session. A direction change queued during a color
    // rebuild must use the newest colors rather than the previous frame's look.
    const task = previous.catch(() => undefined).then(async () => {
      if (session.renderer.isDestroyed || sessionRef.current !== session) return;
      const latest = latestLooksRef.current.get(session);
      if (!latest || canonicalJson(session.look) === canonicalJson(latest)) return;
      try {
        // setLook keeps the last committed frame visible until the requested
        // view/color textures are ready, and reuses this session's texture cache.
        await session.renderer.setLook(latest, actionRef.current.name ?? 'Idle', actionRef.current.phase ?? 'Loop');
        if (sessionRef.current === session && !session.renderer.isDestroyed) {
          session.look = latest;
        }
      } catch (error) {
        if (sessionRef.current !== session || session.renderer.isDestroyed) return;
        setStatus('error');
        onErrorRef.current?.(error);
      }
    });
    lookQueuesRef.current.set(session, task);
    void task.finally(() => {
      if (lookQueuesRef.current.get(session) === task) lookQueuesRef.current.delete(session);
    });
  }, []);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount || !ready || !sessionKey) {
      mount?.replaceChildren();
      setStatus('idle');
      return;
    }
    const parsed = validateAvatarSelection(JSON.parse(selectionJson) as unknown);
    if (!parsed.ok) {
      setStatus('error');
      onErrorRef.current?.(new Error('Invalid avatar preview selection'));
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    let frame = 0;
    let destroy: (() => void) | undefined;
    let previous = performance.now();
    setStatus('loading');
    mount.replaceChildren();

    void openHostedAvatar(source, parsed.value, {
      direction: directionRef.current,
      width,
      height,
      scale,
      zoom,
      antialias,
      textureScaleMode,
      signal: controller.signal,
    }).then(session => {
      if (cancelled || controller.signal.aborted) {
        session.destroy();
        return;
      }
      destroy = session.destroy;
      sessionRef.current = session;
      setSessionReady(true);
      const canvas = session.renderer.canvas;
      if (!canvas) {
        session.destroy();
        throw new Error('Avatar renderer did not create a canvas');
      }
      canvas.setAttribute('aria-hidden', 'true');
      mount.replaceChildren(canvas);
      setStatus('ready');
      let frameErrorReported = false;
      const tick = (now: number) => {
        if (cancelled) return;
        const delta = Math.min(Math.max(now - previous, 0), 64);
        previous = now;
        try {
          session.renderer.update(delta);
          session.renderer.render();
        } catch (error) {
          // One bad frame must never kill the host clock; otherwise a part swap
          // that briefly hits an incomplete pose freezes the avatar forever.
          if (!frameErrorReported) {
            frameErrorReported = true;
            onErrorRef.current?.(error);
          }
        }
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
      const latest = validateAvatarSelection(JSON.parse(selectionJsonRef.current) as unknown);
      if (latest.ok) {
        if (canonicalJson(session.selection.slots) !== canonicalJson(latest.value.slots)) {
          applySelection(session, latest.value, directionRef.current);
        } else {
          void applyLook(session, session.resolveLook(latest.value, directionRef.current));
        }
      }
    }).catch(error => {
      if (cancelled || controller.signal.aborted) return;
      setStatus('error');
      onErrorRef.current?.(error);
    });

    return () => {
      cancelled = true;
      setSessionReady(false);
      cancelAnimationFrame(frame);
      controller.abort(new Error('Avatar preview unmounted'));
      destroy?.();
      if (sessionRef.current?.destroy === destroy) sessionRef.current = undefined;
      mount.replaceChildren();
    };
  }, [source, sessionKey, ready, width, height, scale, zoom, antialias, textureScaleMode, applyLook, applySelection]);

  useEffect(() => {
    const session = sessionRef.current;
    if (!session || !selectionJson) return;
    const parsed = validateAvatarSelection(JSON.parse(selectionJson) as unknown);
    if (!parsed.ok) {
      setStatus('error');
      onErrorRef.current?.(new Error('Invalid avatar preview selection'));
      return;
    }
    if (canonicalJson(session.selection.slots) !== canonicalJson(parsed.value.slots)) {
      applySelection(session, parsed.value, directionRef.current);
      return;
    }
    const nextLook = session.resolveLook(parsed.value, directionRef.current);
    if (canonicalJson(session.look) === canonicalJson(nextLook)) return;
    void applyLook(session, nextLook);
  }, [selectionJson, direction, applyLook, applySelection]);

  useEffect(() => {
    if (!switchActionInPlace || !actionName) return;
    const session = sessionRef.current;
    if (!session || session.renderer.isDestroyed) return;
    const parsed = selectionJson ? validateAvatarSelection(JSON.parse(selectionJson) as unknown) : undefined;
    // Commit look + action together: setAction() reuses the previous request, so
    // a direction change racing it would otherwise fall back to Idle.
    const look = parsed?.ok ? session.resolveLook(parsed.value, direction) : session.look;
    void session.renderer.setLook(look, actionName, actionPhase).then(() => {
      if (sessionRef.current === session && !session.renderer.isDestroyed) session.look = look;
    }).catch((error: unknown) => {
      if (sessionRef.current !== session || session.renderer.isDestroyed) return;
      setStatus('error');
      onErrorRef.current?.(error);
    });
  }, [switchActionInPlace, actionName, actionPhase, playToken, sessionReady, direction, selectionJson]);

  return <div ref={mountRef} className="aa-avatar-host__preview" data-status={status} aria-busy={status === 'loading'} />;
}
