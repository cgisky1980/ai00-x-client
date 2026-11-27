import { useCallback, useEffect, useRef, useState } from 'react';
import { canonicalJson, validateAvatarSelection } from 'aa-avatar-contracts';
import type { AvatarSelection } from 'aa-avatar-contracts';
import type { Direction, InstalledAvatarSource, InstalledAvatarSession, LookInput } from 'aa-avatar-runtime';
import { openHostedAvatar } from './catalog';
import './styles.css';

/** Colors change the look; only a different pack graph requires a new Pixi session. */
function avatarSessionKey(selection: AvatarSelection | null): string {
  if (!selection) return '';
  return canonicalJson({
    format: selection.format,
    version: selection.version,
    root: selection.root,
    slots: selection.slots,
    action: selection.action ?? null,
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
  /** Preview-only quality controls; deterministic snapshots keep their own renderer options. */
  antialias?: boolean;
  textureScaleMode?: 'linear' | 'nearest';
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
  antialias,
  textureScaleMode,
  onError,
}: AvatarPreviewProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<InstalledAvatarSession | undefined>(undefined);
  const directionRef = useRef(direction);
  directionRef.current = direction;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const selectionJson = selection ? canonicalJson(selection) : '';
  const selectionJsonRef = useRef(selectionJson);
  selectionJsonRef.current = selectionJson;
  const latestLooksRef = useRef(new WeakMap<InstalledAvatarSession, LookInput>());
  const lookQueuesRef = useRef(new WeakMap<InstalledAvatarSession, Promise<void>>());
  const sessionKey = avatarSessionKey(selection);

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
        await session.renderer.setLook(latest, 'Idle', 'Loop');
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
      const canvas = session.renderer.canvas;
      if (!canvas) {
        session.destroy();
        throw new Error('Avatar renderer did not create a canvas');
      }
      canvas.setAttribute('aria-hidden', 'true');
      mount.replaceChildren(canvas);
      setStatus('ready');
      const tick = (now: number) => {
        if (cancelled) return;
        const delta = Math.min(Math.max(now - previous, 0), 64);
        previous = now;
        session.renderer.update(delta);
        session.renderer.render();
        frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
      const latest = validateAvatarSelection(JSON.parse(selectionJsonRef.current) as unknown);
      if (latest.ok) {
        void applyLook(session, {
          direction: directionRef.current,
          slots: session.look.slots,
          colors: latest.value.colors,
          ...(latest.value.secondaryColors === undefined ? {} : { secondaryColors: latest.value.secondaryColors }),
          selection: latest.value,
        });
      }
    }).catch(error => {
      if (cancelled || controller.signal.aborted) return;
      setStatus('error');
      onErrorRef.current?.(error);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      controller.abort(new Error('Avatar preview unmounted'));
      destroy?.();
      if (sessionRef.current?.destroy === destroy) sessionRef.current = undefined;
      mount.replaceChildren();
    };
  }, [source, sessionKey, ready, width, height, scale, antialias, textureScaleMode, applyLook]);

  useEffect(() => {
    const session = sessionRef.current;
    if (!session || !selectionJson) return;
    const parsed = validateAvatarSelection(JSON.parse(selectionJson) as unknown);
    if (!parsed.ok) {
      setStatus('error');
      onErrorRef.current?.(new Error('Invalid avatar preview selection'));
      return;
    }
    const nextLook: LookInput = {
      direction: directionRef.current,
      slots: session.look.slots,
      colors: parsed.value.colors,
      ...(parsed.value.secondaryColors === undefined ? {} : { secondaryColors: parsed.value.secondaryColors }),
      selection: parsed.value,
    };
    if (canonicalJson(session.look) === canonicalJson(nextLook)) return;
    void applyLook(session, nextLook);
  }, [selectionJson, direction, applyLook]);

  return <div ref={mountRef} className="aa-avatar-host__preview" data-status={status} aria-busy={status === 'loading'} />;
}
