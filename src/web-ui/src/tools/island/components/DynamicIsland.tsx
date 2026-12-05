import React, { useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { emit } from '@tauri-apps/api/event'
import { useIslandStore } from '../store/islandStore'
import { useAudioPlaybackStore } from '../../vrm/store/audioPlaybackStore'
import { MusicActivity } from './activities/MusicActivity'
import { NetworkRadio, RadioIslandRow, useRadioState } from '../../music-window/NetworkRadio'
import { useI18n } from '@/infrastructure/i18n'
import { ToolsActivity } from './activities/ToolsActivity'
import { AudioLines, Radio, LayoutGrid, Volume2, VolumeX } from 'lucide-react'
import { useHorizontalScroll } from '../hooks/useHorizontalScroll'
import { SoundIcon, soundIdFromPath } from '../../music-window/SoundIcon'
import { SfxSection } from '../../music-window/SfxSection'
import { WindowAPI } from '@/infrastructure/windows/WindowAPI'
import { refreshRegions } from '../../../infrastructure/overlay'
import { IslandEyes } from './activities/IslandEyes'
import { IslandChat } from './IslandChat'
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

  // Sync island expanded state with audioPlaybackStore for polling
  useEffect(() => {
    setOverlayExpanded(state !== 'compact')
  }, [state, setOverlayExpanded])

  // Refresh no-penetrate regions after the 0.45s CSS transition completes.
  useEffect(() => {
    const timer = setTimeout(() => refreshRegions(), 500)
    return () => clearTimeout(timer)
  }, [state])

  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    if (expansionTimerRef.current) clearTimeout(expansionTimerRef.current)
  }, [])

  const onMouseEnter = () => {
    if (expansionTimerRef.current) clearTimeout(expansionTimerRef.current)
    if (state === 'compact') hoverTimerRef.current = setTimeout(() => setState('expanded'), 300)
  }

  const onMouseLeave = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    if (state === 'expanded') expansionTimerRef.current = setTimeout(() => setState('compact'), 300)
  }

  const openMusicWindow = useCallback(() => {
    WindowAPI.open('music')
      .then(() => new Promise((resolve) => setTimeout(resolve, 800)))
      .then(() => emit('music://navigate', { section: 'online' })).catch((e) =>
      console.error('[DynamicIsland] open music window failed:', e),
    )
  }, [])
  const [panel, setPanel] = React.useState<'sounds' | 'radio' | 'tools' | 'chat' | null>(null)
  const soundsOpen = panel === 'sounds'
  function openPanel(next: NonNullable<typeof panel>) {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    setState('expanded')
    setSoundsTouched(true)
    setPanel(next)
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
        data-level={state === 'compact' ? 1 : panel ? 3 : 2}
        data-panel={panel}
        onKeyDown={e => { if (e.key === 'Escape') { if (panel) setPanel(null); else setState('compact') } }}
      >
        {/* Single-page three-row layout: music / sfx / tools dock all
            rendered at once in the expanded panel. The Tools row hosts
            the plugin extension slot #ai00-island-slot, which stays in
            the DOM permanently — the plugin runtime discovers it once
            at startup and must not lose it. */}
        <div className="dynamic-island__content">
          <div className="dynamic-island__rows">
            <div className="island-level-head">
              <button type="button" className="island-eyes-action" aria-label={panel ? '返回功能组' : '开启 AI 对话'}
                onFocus={() => { if (state === 'compact') setState('expanded') }}
                onClick={() => panel ? setPanel(null) : openPanel('chat')}><IslandEyes playing={isPlaying} /></button>
              {panel && <strong>{{radio:'音乐电台', sounds:'环境音效', tools:'工具', chat:'AI 对话'}[panel]}</strong>}
            </div>
            {state === 'expanded' && !panel && <nav className="island-groups" aria-label="功能组">
              <button onClick={() => openPanel('radio')}><Radio />音乐电台</button>
              <button onClick={() => openPanel('sounds')}><AudioLines />环境音效</button>
              <button onClick={() => openPanel('tools')}><LayoutGrid />工具</button>
            </nav>}
            {panel === 'radio' && <div className="dynamic-island__row dynamic-island__row--music">
              {hasOtherBgm && radio.status === 'idle' ? <MusicActivity onOpenWindow={openMusicWindow} /> : <RadioIslandRow />}
            </div>}
            {state === 'expanded' && panel === 'radio' && <section id="island-radio-cards" className="island-sound-panel" aria-label={t('networkRadio.title')} onClick={event => event.stopPropagation()}>
              <NetworkRadio island />
            </section>}
            <div hidden={!soundsOpen} className="dynamic-island__row dynamic-island__row--sfx">
              {state === 'expanded' && <div className="dynamic-island__shortcuts" onClick={(event) => event.stopPropagation()}>
                <AudioLines size={20} aria-hidden="true" />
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
            <IslandChat visible={panel === 'chat'} />
            <div hidden={panel !== 'tools'} className="dynamic-island__row dynamic-island__row--tools">
              <ToolsActivity />
            </div>
          </div>
        </div>
      </div>
    </>,
    document.body
  )
}
