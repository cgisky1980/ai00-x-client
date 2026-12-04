import { useEffect, useRef } from 'react'
import { useAudioPlaybackStore } from '../store/audioPlaybackStore'

export function useAudioPlayback() {
  const store = useAudioPlaybackStore()
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const prevBgmState = useRef<string | null>(null)
  const prevBgmProgress = useRef(0) // track progress when BGM was last Playing

  // Auto-initialize on first use
  useEffect(() => {
    if (!store.mixerInitialized && !store.initializing) {
      store.initialize()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Poll channel state:
  // - When overlay is expanded (UI needs live data)
  // - When radio is active (need to detect track end)
  // - When playlist is playing (need to detect track end)
  const needsPolling = store.overlayExpanded || store.playlistPlaying

  useEffect(() => {
    if (needsPolling) {
      store.refreshChannels()
      pollRef.current = setInterval(() => {
        store.refreshChannels()
      }, 1000)
    } else {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsPolling])

  // Detect BGM channel state changes for playlist auto-next and radio
  const bgmChannelAny = store.channels.find(c => c.kind === 'Bgm')
  const bgmState = bgmChannelAny?.state ?? null
  const bgmPosition = bgmChannelAny?.position_secs ?? 0
  const bgmDuration = bgmChannelAny?.duration_secs ?? 0

  // Track progress on every render (not just when bgmState changes)
  if (bgmState === 'Playing' && bgmDuration > 0) {
    prevBgmProgress.current = bgmPosition / bgmDuration
  }

  useEffect(() => {
    const prev = prevBgmState.current

    // BGM stopped — only trigger auto-next if it finished naturally (played to near the end).
    const bgmStopped = (prev === 'Playing' && bgmState === 'Stopped') ||
                       (prev === 'Playing' && bgmState === null)
    const naturalEnd = prevBgmProgress.current > 0.9

    if (bgmStopped && naturalEnd) {
      if (store.playlistPlaying && store.playlist.length > 0) {
        store.playNextInPlaylist()
      }
    }

    // Reset progress tracking when BGM starts playing (new song)
    if (bgmState === 'Playing' && prev !== 'Playing') {
      prevBgmProgress.current = 0
    }

    prevBgmState.current = bgmState
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bgmState])

  // Computed values
  const sfxChannels = store.channels
    .filter(c => c.kind === 'Sfx' && c.state !== 'Stopped')
    .map(ch => {
      if (!ch.source_path) return ch
      const normalizedPath = ch.source_path.replace(/\\/g, '/')
      for (const cat of store.categories) {
        for (const sound of cat.sounds) {
          if (normalizedPath.endsWith(sound.file_path.replace(/\\/g, '/'))) {
            return { ...ch, name: sound.name }
          }
        }
      }
      return ch
    })
  const hasActiveChannels = store.channels.some(c => c.state === 'Playing')

  return {
    ...store,
    bgmChannel: store.channels.find(c => c.kind === 'Bgm' && c.state === 'Playing')
      ?? store.channels.find(c => c.kind === 'Bgm' && c.state === 'Paused')
      ?? null,
    sfxChannels,
    previewChannel: store.channels.find(c => c.kind === 'Preview' && c.state !== 'Stopped') ?? null,
    hasActiveChannels,
  }
}
