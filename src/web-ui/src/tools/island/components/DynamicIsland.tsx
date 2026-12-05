import React, { useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { emit } from '@tauri-apps/api/event'
import { useIslandStore } from '../store/islandStore'
import { useAudioPlaybackStore } from '../../vrm/store/audioPlaybackStore'
import { MusicActivity } from './activities/MusicActivity'
import { RadioIslandCards, RadioIslandRow, useRadioState } from '../../music-window/NetworkRadio'
import { useI18n } from '@/infrastructure/i18n'
import { ToolsActivity } from './activities/ToolsActivity'
import { AudioLines, Volume2, VolumeX } from 'lucide-react'
import { useHorizontalScroll } from '../hooks/useHorizontalScroll'
import { SoundIcon, soundIdFromPath } from '../../music-window/SoundIcon'
import { SfxSection } from '../../music-window/SfxSection'
import { WindowAPI } from '@/infrastructure/windows/WindowAPI'
import { refreshRegions } from '../../../infrastructure/overlay'
import './DynamicIsland.scss'

export const DynamicIsland: React.FC = () => {
  const { t } = useI18n('vrm')
  const radio = useRadioState()
  const hasOtherBgm = useAudioPlaybackStore((s) => s.channels.some((channel) => channel.kind === 'Bgm' && channel.state !== 'Stopped' && channel.duration_secs > 0))
  const channels = useAudioPlaybackStore((s) => s.channels)
  const scroll = useHorizontalScroll()
  const sfxVolume = useAudioPlaybackStore((s) => s.sfxVolume)
  const setSfxVolume = useAudioPlaybackStore((s) => s.setSfxVolume)
  const toggleSfxMute = useAudioPlaybackStore((s) => s.toggleSfxMute)
  const stopSound = useAudioPlaybackStore((s) => s.stopChannel)
  const playingSounds = channels.filter((channel) => channel.kind === 'Sfx' && channel.state === 'Playing')
  const state = useIslandStore((s) => s.state)
  const setState = useIslandStore((s) => s.setState)
  const setOverlayExpanded = useAudioPlaybackStore(
    (s) => s.setOverlayExpanded
  )
  const isPlaying = useAudioPlaybackStore((s) =>
    s.channels.some((c) => c.state === 'Playing')
  )

  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const expansionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pointerInsideRef = useRef(false)
  const hoverExpandedRef = useRef(false)
  const hoverLockedRef = useRef(false)

  // Sync island expanded state with audioPlaybackStore for polling
  useEffect(() => {
    setOverlayExpanded(state !== 'compact')
  }, [state, setOverlayExpanded])

  // Refresh no-penetrate regions after the 0.45s CSS transition completes.
  useEffect(() => {
    const timer = setTimeout(() => refreshRegions(), 500)
    return () => clearTimeout(timer)
  }, [state])

  const collapseIfUnlocked = useCallback(() => {
    if (hoverExpandedRef.current && !hoverLockedRef.current && !pointerInsideRef.current) {
      hoverExpandedRef.current = false
      setState('compact')
    }
  }, [setState])

  useEffect(() => {
    if (state !== 'expanded') return

    expansionTimerRef.current = setTimeout(() => {
      expansionTimerRef.current = null
      collapseIfUnlocked()
    }, 1000)
    return () => {
      if (expansionTimerRef.current !== null) clearTimeout(expansionTimerRef.current)
      expansionTimerRef.current = null
    }
  }, [state, collapseIfUnlocked])

  // Hover to expand (compact -> expanded after 300ms)
  const onMouseEnter = useCallback(() => {
    pointerInsideRef.current = true
    if (state !== 'compact') return
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null
      hoverExpandedRef.current = true
      hoverLockedRef.current = false
      setState('expanded')
    }, 300)
  }, [state, setState])

  const onMouseLeave = useCallback(() => {
    pointerInsideRef.current = false
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    if (state === 'expanded' && expansionTimerRef.current === null) {
      collapseIfUnlocked()
    }
  }, [state, collapseIfUnlocked])

  // Click handler with hover-lock logic + collapse behavior
  // - compact → click → expanded
  // - expanded (hover, not locked) → click → lock (so user can interact
  //   with controls without the island collapsing on mouseleave)
  // - expanded (locked or click-expanded) → click → compact
  // Opening popups is handled by each row's own expand button
  // (Maximize2 icon) rather than by clicking the island body itself,
  // so the island can be collapsed by clicking anywhere on it.
  const onClick = useCallback(() => {
    if (state === 'compact') {
      if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
      hoverExpandedRef.current = false
      hoverLockedRef.current = false
      setState('expanded')
    } else if (state === 'expanded') {
      // If hover-expanded and not yet locked, first click just locks (don't collapse)
      if (hoverExpandedRef.current && !hoverLockedRef.current) {
        hoverLockedRef.current = true
        return
      }
      // Locked (or click-expanded) — collapse back to compact
      setState('compact')
      hoverExpandedRef.current = false
      hoverLockedRef.current = false
    }
  }, [state, setState])

  // Per-row window openers（音乐独立窗口：弹层已退役，按钮直接开「乐」窗）。
  // SFX 入口开窗后广播分区导航，音乐窗 listen `music://navigate` 定位音效分区。
  //
  // 点击音乐/音效块开窗时块内做了 stopPropagation（避免误折叠岛），
  // 但这也跳过了 onClick 的 hover-lock 逻辑，导致岛停留在「点击展开」态、
  // 鼠标移开不折叠。开窗时主动切回「hover 展开未锁」态，使 mouseleave 能缩回。
  const openWindowAndReleaseLock = useCallback(() => {
    if (state === 'expanded') {
      hoverExpandedRef.current = true
      hoverLockedRef.current = false
    }
  }, [state])

  const openMusicWindow = useCallback(() => {
    openWindowAndReleaseLock()
    WindowAPI.open('music')
      .then(() => new Promise((resolve) => setTimeout(resolve, 800)))
      .then(() => emit('music://navigate', { section: 'online' })).catch((e) =>
      console.error('[DynamicIsland] open music window failed:', e),
    )
  }, [openWindowAndReleaseLock])
  const [panel, setPanel] = React.useState<'sounds' | 'radio' | null>(null)
  const soundsOpen = panel === 'sounds'
  function togglePanel(next: 'sounds' | 'radio') {
    hoverLockedRef.current = true
    setSoundsTouched(true)
    setPanel(current => current === next ? null : next)
  }
  const [soundsTouched, setSoundsTouched] = React.useState(false)
  useEffect(() => {
    if (state !== 'expanded') { setPanel(null); setSoundsTouched(false) }
    const timer = setTimeout(refreshRegions, 500)
    return () => clearTimeout(timer)
  }, [state, panel])

  const stateClass = `dynamic-island--${state}`
  const playingClass = isPlaying ? ' dynamic-island--playing' : ''

  return createPortal(
    <>
      <div
        className={`dynamic-island no-penetrate ${stateClass}${playingClass}`}
        data-sounds-open={state === 'expanded' && panel !== null}
        data-sounds-touched={soundsTouched}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onClick={onClick}
      >
        {/* Single-page three-row layout: music / sfx / tools dock all
            rendered at once in the expanded panel. The Tools row hosts
            the plugin extension slot #ai00-island-slot, which stays in
            the DOM permanently — the plugin runtime discovers it once
            at startup and must not lose it. */}
        <div className="dynamic-island__content">
          <div className="dynamic-island__rows">
            <div className="dynamic-island__row dynamic-island__row--music">
              {state === 'compact' || (hasOtherBgm && radio.status === 'idle') ? <MusicActivity onOpenWindow={openMusicWindow} /> : <RadioIslandRow expanded={panel === 'radio'} onOpen={() => togglePanel('radio')} />}
            </div>
            <div className="dynamic-island__row dynamic-island__row--sfx">
              {state === 'expanded' && <div className="dynamic-island__shortcuts" onClick={(event) => event.stopPropagation()}>
                <button type="button" className="dynamic-island__sounds-button"
                  aria-expanded={soundsOpen} aria-controls="island-sound-cards" aria-label={t('networkRadio.effects')}
                  onClick={() => togglePanel('sounds')}>
                  <AudioLines size={20} aria-hidden="true" />
                </button>
                <div className="dynamic-island__playing-sounds" ref={scroll.ref} onMouseDown={scroll.onMouseDown}
                  onMouseMove={scroll.onMouseMove} onMouseUp={scroll.onMouseUp} onMouseLeave={scroll.onMouseLeave}
                  onWheel={scroll.onWheel}>{playingSounds.length === 0 && <small className="dynamic-island__sounds-empty">{t('networkRadio.noAmbient')}</small>}{playingSounds.map((channel) => (
                  <button key={channel.id} type="button" title={t('audio.list.stop') + ' · ' + soundIdFromPath(channel.source_path)} aria-label={t('audio.list.stop') + ' · ' + soundIdFromPath(channel.source_path)}
                    onClick={(event) => { if (!event.detail || !scroll.didDrag.current) void stopSound(channel.id) }}>
                    <SoundIcon soundId={soundIdFromPath(channel.source_path)} size={20} />
                  </button>
                ))}</div>
                <div className="dynamic-island__sound-level">
                  <button type="button" onClick={toggleSfxMute} aria-pressed={sfxVolume === 0} aria-label={t(sfxVolume > 0 ? 'audio.nowPlaying.mute' : 'audio.nowPlaying.unmute')}>
                    {sfxVolume > 0 ? <Volume2 size={16} /> : <VolumeX size={16} />}
                  </button>
                  <input type="range" min={0} max={1} step={0.01} value={sfxVolume}
                    aria-label={t('networkRadio.effects') + ' · ' + t('audio.list.volume')}
                    onChange={(event) => void setSfxVolume(event.currentTarget.valueAsNumber)} />
                </div>

              </div>}
            </div>
            {state === 'expanded' && soundsOpen && <section id="island-sound-cards" className="island-sound-panel" aria-label={t('networkRadio.effects')} onClick={(event) => event.stopPropagation()}>
              <SfxSection />
            </section>}
            {state === 'expanded' && panel === 'radio' && <section id="island-radio-cards" className="island-sound-panel" aria-label={t('networkRadio.title')} onClick={event => event.stopPropagation()}>
              <RadioIslandCards />
            </section>}
            <div className="dynamic-island__row dynamic-island__row--tools">
              <ToolsActivity />
            </div>
          </div>
        </div>
      </div>
    </>,
    document.body
  )
}
