// SfxSection — 「乐」窗口音效分区（原 SfxPopup，去弹层壳：无 portal/拖拽/缩放/header）。
// 音频引擎为远程模式（useAudioRemote）：SSOT 在 overlay，动作经命令桥驱动。
import React from 'react'
import { Volume2, VolumeX, Play, Pause, X } from 'lucide-react'
import { useAudioPlayback } from '../vrm/hooks/useAudioPlayback'
import { useI18n } from '../../infrastructure/i18n'
import type { SoundEntry } from '../vrm/lib/audioPlaybackApi'
import { SoundCategoryIcon, SoundIcon } from './SoundIcon'
import './SfxSection.scss'

export const SfxSection: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const audio = useAudioPlayback()
  const { t } = useI18n('vrm')
  const { sfxVolume, setSfxVolume, toggleSfxMute } = audio

  const visibleCategories = audio.categories
    .map(category => ({ ...category, sounds: category.sounds.filter(sound => sound.source === 'Builtin') }))
    .filter(category => category.sounds.length > 0)
  const activeCategory = visibleCategories.find(category => category.id === audio.activeCategory) ?? visibleCategories[0]
  const activeSounds = activeCategory?.sounds ?? []

  const isSoundActive = (sound: SoundEntry): boolean => {
    return audio.sfxChannels.some(ch => {
      if (!ch.source_path) return false
      return ch.source_path.replace(/\\/g, '/').endsWith(sound.file_path.replace(/\\/g, '/'))
    })
  }

  const handleSoundClick = (sound: SoundEntry) => {
    audio.toggleLibrarySound(sound.id)
  }


  return (
    <div className="sfx-popup">
      <header className="island-sound-panel__header"><h2>{t('networkRadio.effects')}</h2><button type="button" onClick={onClose} aria-label={t('common.close', { defaultValue: '关闭' })}><X size={18} /></button></header>
      {/* ===== Category tabs ===== */}
      <div className="sfx-popup__categories">
        {visibleCategories.map((cat) => (
          <button
            key={cat.id}
            className={`sfx-popup__category-tab${activeCategory?.id === cat.id ? ' is-active' : ''}`}
            onClick={(e) => { e.stopPropagation(); audio.setActiveCategory(cat.id) }}
          >
            <SoundCategoryIcon category={cat.id} />
            <span>{cat.name}</span>
          </button>
        ))}
      </div>

      {/* ===== Sound grid (4 columns) ===== */}
      <div className="sfx-popup__grid">
        {activeSounds.length === 0 ? (
          <div className="sfx-popup__empty">
            {t('audio.list.noSounds', { defaultValue: '暂无音效' })}
          </div>
        ) : (
          activeSounds.map((sound) => {
            const active = isSoundActive(sound)
            return (
              <div key={sound.id} className="sfx-popup__sound-row">
              <button
                key={sound.id}
                type="button"
                aria-pressed={active}
                className={`sfx-popup__card${active ? ' is-active' : ''}`}
                onClick={(e) => { e.stopPropagation(); handleSoundClick(sound) }}
                title={active ? t('audio.list.stop', { defaultValue: '停止' }) : t('audio.list.play', { defaultValue: '播放' })}
              >
                <SoundIcon soundId={sound.id} />
                <span className="sfx-popup__card-name">{sound.name}</span>
                {active && (
                  <span className="sfx-popup__card-indicator" />
                )}
                {active ? (
                  <span className="sfx-popup__card-pause">
                    <Pause size={12} />
                  </span>
                ) : (
                  <span className="sfx-popup__card-play">
                    <Play size={12} />
                  </span>
                )}
              </button>
              {active && audio.sfxChannels.filter((channel) => channel.source_path?.replace(/\\/g, '/').endsWith(sound.file_path.replace(/\\/g, '/'))).map((channel) => (
                <input key={channel.id} type="range" min={0} max={1} step={0.01} value={channel.volume}
                  aria-label={`${sound.name} · ${t('audio.list.volume')}`}
                  onChange={(event) => audio.setChannelVolume(channel.id, event.currentTarget.valueAsNumber)} />
              ))}
              </div>
            )
          })
        )}
      </div>

      {/* ===== Footer: active chips + volume ===== */}
      <div className="sfx-popup__footer">
        {audio.sfxChannels.length > 0 ? (
          <>
            <div className="sfx-popup__active-header">
              <span>
                {t('audio.list.activeSfx', { defaultValue: '正在播放' })} ({audio.sfxChannels.length})
              </span>
              {audio.sfxChannels.length > 1 && <button
                className="sfx-popup__stop-all"
                onClick={(e) => { e.stopPropagation(); audio.stopAllSfx() }}
              >
                {t('audio.list.stopAll', { defaultValue: '全部停止' })}
              </button>}
            </div>
          </>
        ) : null}
        <div className="sfx-popup__volume-row">
          <button
            className="sfx-popup__volume-toggle"
            onClick={(e) => { e.stopPropagation(); toggleSfxMute() }}
            title={sfxVolume > 0 ? t('audio.nowPlaying.mute') : t('audio.nowPlaying.unmute')}
          >
            {sfxVolume > 0 ? <Volume2 size={14} /> : <VolumeX size={14} />}
          </button>
          <input
            type="range"
            className="sfx-popup__volume-slider"
            aria-label={t('networkRadio.effects') + ' · ' + t('audio.list.volume')}
            min={0}
            max={1}
            step={0.01}
            value={sfxVolume}
            onChange={(e) => { e.stopPropagation(); setSfxVolume(parseFloat(e.target.value)) }}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      </div>
    </div>
  )
}
