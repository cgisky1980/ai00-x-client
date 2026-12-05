import React from 'react'
import { Volume2, VolumeX, Trash2, Waves } from 'lucide-react'
import { useAudioPlayback } from '../../../vrm/hooks/useAudioPlayback'
import { useAudioPlaybackStore } from '../../../vrm/store/audioPlaybackStore'
import { SoundIcon, soundIdFromPath } from '../../../music-window/SoundIcon'
import { useI18n } from '../../../../infrastructure/i18n'
import { useHorizontalScroll } from '../../hooks/useHorizontalScroll'
import './SfxActivity.scss'

/**
 * SfxActivity — 灵动岛第 2 行：环境音效货架（单行）。
 *
 * [音效入口] [活动音效图标及音量] [音效静音]
 * 无播放时显示空态（行高占位不变，保持固定 3 行）。
 *
 * 与 MusicActivity（BGM 源）独立运行：
 *   - 使用 AudioMixer 的 Sfx 通道（与 Bgm 通道天然隔离）
 *   - 多个 SFX 可同时播放（雨声+篝火+鸟鸣叠加）
 *   - BGM 切换不影响 SFX 播放
 */
interface SfxActivityProps {
  onOpenWindow: () => void
}

export const SfxActivity: React.FC<SfxActivityProps> = ({ onOpenWindow }) => {
  const audio = useAudioPlayback()
  const { t } = useI18n('vrm')
  const sfxVolume = useAudioPlaybackStore((s) => s.sfxVolume)
  const toggleSfxMute = useAudioPlaybackStore((s) => s.toggleSfxMute)
  const scroll = useHorizontalScroll()
  const openLabel = t('audio.island.expand', { defaultValue: '打开音效窗口' })
  const muteLabel = t(sfxVolume > 0 ? 'audio.nowPlaying.mute' : 'audio.nowPlaying.unmute')

  const activeChannels = audio.sfxChannels

  return (
    <div
      className="sfx-activity"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="sfx-activity__row-btn"
        onClick={onOpenWindow}
        aria-label={openLabel}
        title={openLabel}
      >
        <Waves size={16} />
      </button>
      {activeChannels.length > 0 && (
        <div
          className="sfx-activity__chips"
          ref={scroll.ref}
          onMouseDown={scroll.onMouseDown}
          onMouseMove={scroll.onMouseMove}
          onMouseUp={scroll.onMouseUp}
          onMouseLeave={scroll.onMouseLeave}
          onWheel={scroll.onWheel}
        >
          {activeChannels.map((ch) => (
            <div className="sfx-activity__chip" key={ch.id}>
              <span role="img" aria-label={ch.name} title={ch.name}>
                <SoundIcon soundId={soundIdFromPath(ch.source_path)} size={16} />
              </span>
              <input
                type="range"
                className="sfx-activity__chip-volume"
                min={0}
                max={1}
                step={0.01}
                value={ch.volume}
                onChange={(e) => { e.stopPropagation(); void audio.setChannelVolume(ch.id, parseFloat(e.target.value)) }}
                onClick={(e) => e.stopPropagation()}
                aria-label={`${ch.name} · ${t('audio.list.volume')}`}
              />
              <button
                type="button"
                className="sfx-activity__chip-remove"
                aria-label={`${ch.name} · ${t('audio.list.stop')}`}
                onClick={(e) => { e.stopPropagation(); void audio.stopChannel(ch.id) }}
                title={t('audio.list.stop', { defaultValue: '停止' })}
              >
                <Trash2 size={10} />
              </button>
            </div>
          ))}
        </div>
      )}
      {/* Row tail: volume toggle（点击不开窗） */}
      <button
        type="button"
        className="sfx-activity__row-btn sfx-activity__mute"
        onClick={toggleSfxMute}
        aria-label={muteLabel}
        title={muteLabel}
      >
        {sfxVolume > 0 ? <Volume2 size={16} /> : <VolumeX size={16} />}
      </button>
    </div>
  )
}
