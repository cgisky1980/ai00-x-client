// SfxSection — 「乐」窗口音效分区（原 SfxPopup，去弹层壳：无 portal/拖拽/缩放/header）。
// 音频引擎为远程模式（useAudioRemote）：SSOT 在 overlay，动作经命令桥驱动。
import React from 'react'
import { Play, Pause } from 'lucide-react'
import { useAudioPlayback } from '../vrm/hooks/useAudioPlayback'
import { useI18n } from '../../infrastructure/i18n'
import type { SoundEntry } from '../vrm/lib/audioPlaybackApi'
import { SoundCategoryIcon, SoundIcon } from './SoundIcon'
import { useHorizontalScroll } from '../island/hooks/useHorizontalScroll'
import './SfxSection.scss'

export const SfxSection: React.FC = () => {
  const audio = useAudioPlayback()
  const tabs = useHorizontalScroll()
  const { t } = useI18n('vrm')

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
      {/* ===== Category tabs ===== */}
      <div className="sfx-popup__categories" ref={tabs.ref} onMouseDown={tabs.onMouseDown}
        onMouseMove={tabs.onMouseMove} onMouseUp={tabs.onMouseUp} onMouseLeave={tabs.onMouseLeave} onWheel={tabs.onWheel}>
        {visibleCategories.map((cat) => (
          <button
            key={cat.id}
            className={`sfx-popup__category-tab${activeCategory?.id === cat.id ? ' is-active' : ''}`}
            aria-pressed={activeCategory?.id === cat.id}
            onClick={(e) => { e.stopPropagation(); if (!e.detail || !tabs.didDrag.current) audio.setActiveCategory(cat.id) }}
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

    </div>
  )
}
