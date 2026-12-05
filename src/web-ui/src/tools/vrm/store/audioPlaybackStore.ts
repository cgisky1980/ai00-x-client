import { create } from 'zustand'
import { audioPlaybackApi, type ChannelInfo, type SoundCategory } from '../lib/audioPlaybackApi'


// === Playlist Types ===
export interface PlaylistItem {
  id: string
  name: string
  filePath: string
  source: 'library' | 'generated'
  prompt?: string
}

export type PlayMode = 'list' | 'radio'

// === Radio Presets ===
export interface RadioPreset {
  id: string
  name: string
  nameEn: string
  prompt: string
  bpmRange: [number, number] // [min, max] BPM range for the genre
  icon: string
  color: string
}

export const RADIO_PRESETS: RadioPreset[] = [
  {
    id: 'random',
    name: '风格随机',
    nameEn: 'Random',
    prompt: '',
    bpmRange: [0, 0],
    icon: '🎲',
    color: 'var(--color-accent-400)',
  },
  {
    id: 'lofi',
    name: 'Lo-Fi 节拍',
    nameEn: 'Lo-Fi Beats',
    prompt: 'Format: Band | Genre: Hip Hop | Subgenre: Lo-Fi | Instruments: Drum Machine, Synthesizer, Vinyl crackle, Warm Bass | Moods: Chill, Mellow, Nostalgic, Relaxing | BPM: {BPM}',
    bpmRange: [70, 90],
    icon: '🎧',
    color: 'var(--color-accent-300)',
  },
  {
    id: 'rock',
    name: '摇滚',
    nameEn: 'Rock',
    prompt: 'Format: Band | Genre: Rock | Subgenre: Alternative Rock | Instruments: Electric Guitar, Bass Guitar, Drum Kit, Distorted Riffs | Moods: Energetic, Powerful, Rebellious, Raw | BPM: {BPM}',
    bpmRange: [110, 140],
    icon: '🎸',
    color: 'var(--color-accent-600)',
  },
  {
    id: 'eightbit',
    name: '8Bit',
    nameEn: '8Bit',
    prompt: 'Format: Band | Genre: Electronic | Subgenre: Chiptune 8-Bit | Instruments: Game Boy Sound Chip, NES Pulse Wave, Square Wave Bass, Noise Drum | Moods: Nostalgic, Playful, Retro, Bouncy | BPM: {BPM}',
    bpmRange: [120, 150],
    icon: '👾',
    color: 'var(--color-accent-400)',
  },
  {
    id: 'anime',
    name: '二次元',
    nameEn: 'Anime',
    prompt: 'Format: Band | Genre: Pop | Subgenre: J-Pop Anime | Instruments: Synthesizer, Electric Guitar, Piano, Strings | Moods: Passionate, Dramatic, Emotional, Uplifting | BPM: {BPM}',
    bpmRange: [120, 160],
    icon: '🌸',
    color: 'var(--color-accent-300)',
  },
  {
    id: 'electronic',
    name: '电子音乐',
    nameEn: 'Electronic',
    prompt: 'Format: Band | Genre: Electronic | Subgenre: Synthwave | Instruments: Synthesizer Arp, Deep Bass, Drum Machine, Synth Pads | Moods: Futuristic, Pulsing, Driving, Energetic | BPM: {BPM}',
    bpmRange: [115, 130],
    icon: '⚡',
    color: 'var(--color-accent-500)',
  },
  {
    id: 'cinematic',
    name: '电影配乐',
    nameEn: 'Cinematic',
    prompt: 'Format: Orchestra | Genre: Cinematic | Subgenre: Film Score | Instruments: Sweeping Strings, Brass Section, Timpani, Piano | Moods: Epic, Dramatic, Inspiring, Powerful | BPM: {BPM}',
    bpmRange: [80, 120],
    icon: '🎬',
    color: 'var(--color-accent-600)',
  },
  {
    id: 'jazz',
    name: '爵士乐',
    nameEn: 'Jazz',
    prompt: 'Format: Band | Genre: Jazz | Subgenre: Smooth Jazz | Instruments: Saxophone, Piano, Upright Bass, Brush Drums | Moods: Warm, Cozy, Soulful, Late Night | BPM: {BPM}',
    bpmRange: [80, 140],
    icon: '🎷',
    color: 'var(--color-accent-400)',
  },
  {
    id: 'ambient',
    name: '氛围音乐',
    nameEn: 'Ambient',
    prompt: 'Format: Band | Genre: Electronic | Subgenre: Ambient | Instruments: Synthesizer Pads, Ethereal Drones, Reverb Tails, Soft Percussion | Moods: Atmospheric, Spacious, Peaceful, Floating | BPM: {BPM}',
    bpmRange: [60, 90],
    icon: '🌌',
    color: 'var(--color-accent-300)',
  },
  {
    id: 'classical',
    name: '古典音乐',
    nameEn: 'Classical',
    prompt: 'Format: Solo | Genre: Classical | Subgenre: Contemporary Classical | Instruments: Piano, Strings, Harp | Moods: Elegant, Refined, Sentimental, Timeless | BPM: {BPM}',
    bpmRange: [60, 120],
    icon: '🎻',
    color: 'var(--color-accent-500)',
  },
  {
    id: 'meditation',
    name: '冥想音乐',
    nameEn: 'Meditation',
    prompt: 'Format: Solo | Genre: Ambient | Subgenre: Meditation | Instruments: Singing Bowls, Deep Drone, Soft Chimes, Flute | Moods: Spiritual, Calming, Mindful, Tranquil | BPM: {BPM}',
    bpmRange: [50, 70],
    icon: '🧘',
    color: 'var(--color-accent-300)',
  },
  {
    id: 'rnb',
    name: 'R&B 灵魂',
    nameEn: 'R&B / Soul',
    prompt: 'Format: Band | Genre: R&B | Subgenre: Neo-Soul | Instruments: Warm Keys, Bass Guitar, Soft Drums, Horn Stabs | Moods: Smooth, Sensual, Groovy, Soulful | BPM: {BPM}',
    bpmRange: [60, 100],
    icon: '🎤',
    color: 'var(--color-accent-500)',
  },
  {
    id: 'country',
    name: '乡村',
    nameEn: 'Country',
    prompt: 'Format: Band | Genre: Country | Subgenre: Contemporary Country | Instruments: Acoustic Guitar, Fiddle, Steel Guitar, Banjo | Moods: Warm, Storytelling, Down-to-Earth, Heartfelt | BPM: {BPM}',
    bpmRange: [80, 120],
    icon: '🤠',
    color: 'var(--color-accent-600)',
  },
  {
    id: 'folk',
    name: '民谣',
    nameEn: 'Folk',
    prompt: 'Format: Solo | Genre: Folk | Subgenre: Indie Folk | Instruments: Acoustic Guitar, Harmonica, Mandolin, Light Percussion | Moods: Intimate, Storytelling, Wistful, Gentle | BPM: {BPM}',
    bpmRange: [85, 120],
    icon: '🏕️',
    color: 'var(--color-accent-400)',
  },
]

interface AudioPlaybackState {
  // Init state
  mixerInitialized: boolean
  libraryInitialized: boolean
  initializing: boolean

  // Channel state
  channels: ChannelInfo[]
  masterVolume: number
  sfxVolume: number
  previousSfxVolume: number

  // Sound library
  categories: SoundCategory[]
  soundsDir: string

  // UI state
  overlayExpanded: boolean
  playMode: PlayMode
  activeCategory: string
  previewFilePath: string | null
  generating: boolean

  // Playlist state
  playlist: PlaylistItem[]
  currentPlaylistIndex: number
  playlistPlaying: boolean

  // Radio state
  radioActive: boolean
  radioStyle: string | null
  radioGenerating: boolean

  // Actions
  initialize: () => Promise<void>
  refreshChannels: () => Promise<void>
  refreshLibrary: () => Promise<void>
  playBgm: (path: string, volume?: number, fadeIn?: number, loopEnabled?: boolean) => Promise<void>
  playSfx: (path: string, volume?: number) => Promise<void>
  playPreview: (path: string, volume?: number) => Promise<void>
  stopChannel: (id: number, fadeOut?: number) => Promise<void>
  stopAllSfx: () => Promise<void>
  stopPreview: () => Promise<void>
  setChannelVolume: (id: number, volume: number) => Promise<void>
  setMasterVolume: (volume: number) => Promise<void>
  setSfxVolume: (volume: number) => Promise<void>
  toggleSfxMute: () => void
  pauseChannel: (id: number) => Promise<void>
  resumeChannel: (id: number) => Promise<void>

  // Sound library actions (toggle logic)
  toggleLibrarySound: (id: string, volume?: number) => Promise<void>
  playLibrarySoundAsBgm: (id: string, volume?: number) => Promise<void>
  saveToLibrary: (sourcePath: string, category: string, name: string, prompt: string) => Promise<void>
  deleteFromLibrary: (id: string) => Promise<void>

  // UI actions
  toggleOverlay: () => void
  setOverlayExpanded: (expanded: boolean) => void
  setPlayMode: (mode: PlayMode) => void
  setActiveCategory: (category: string) => void
  setPreviewFilePath: (path: string | null) => void
  setGenerating: (generating: boolean) => void

  // Playlist actions
  addToPlaylist: (item: PlaylistItem) => void
  removeFromPlaylist: (index: number) => void
  clearPlaylist: () => void
  playPlaylistItem: (index: number) => Promise<void>
  playNextInPlaylist: () => Promise<void>
  playPrevInPlaylist: () => Promise<void>
  setPlaylistPlaying: (playing: boolean) => void

  // Radio actions
  stopRadio: () => void
  skipToNext: () => Promise<void>
}

export const useAudioPlaybackStore = create<AudioPlaybackState>((set, get) => ({
  mixerInitialized: false,
  libraryInitialized: false,
  initializing: false,
  channels: [],
  masterVolume: 1.0,
  sfxVolume: 1,
  previousSfxVolume: 1,
  categories: [],
  soundsDir: '',
  overlayExpanded: false,
  playMode: 'radio',
  activeCategory: '',
  previewFilePath: null,
  generating: false,
  playlist: [],
  currentPlaylistIndex: -1,
  playlistPlaying: false,
  radioActive: false,
  radioStyle: null,
  radioGenerating: false,

  initialize: async () => {
    const state = get()
    if (state.initializing) return
    set({ initializing: true })

    try {
      if (!state.libraryInitialized) {
        console.log('[AudioPlayback] Initializing SoundLibrary...')
        const soundsDir = await audioPlaybackApi.initSoundLibrary(null)
        console.log('[AudioPlayback] SoundLibrary initialized, dir:', soundsDir)
        set({ libraryInitialized: true, soundsDir })
      }

      await get().refreshLibrary()

      if (!state.mixerInitialized) {
        console.log('[AudioPlayback] Initializing AudioMixer...')
        await audioPlaybackApi.initAudioMixer()
        console.log('[AudioPlayback] AudioMixer initialized OK')
        set({ mixerInitialized: true })
      }

      await get().refreshChannels()

      // Fetch master volume once during init; subsequent updates are local
      // (see setMasterVolume).
      try {
        const masterVolume = await audioPlaybackApi.audioGetMasterVolume()
        set({ masterVolume })
      } catch (e) {
        console.warn('[AudioPlayback] Failed to fetch master volume:', e)
      }

      console.log('[AudioPlayback] Init complete, categories:', get().categories.length, 'channels:', get().channels.length)
    } catch (e) {
      console.error('[AudioPlayback] Failed to initialize:', e)
    } finally {
      set({ initializing: false })
    }
  },

  refreshChannels: async () => {
    try {
      // Only refresh channels; master volume is fetched once in initialize()
      // and updated locally in setMasterVolume().
      const channels = await audioPlaybackApi.audioListChannels()
      set({ channels })
    } catch (e) {
      console.error('[AudioPlayback] Failed to refresh channels:', e)
    }
  },

  refreshLibrary: async () => {
    try {
      const categories = await audioPlaybackApi.soundLibraryList()
      set({ categories })
      if (!get().activeCategory && categories.length > 0) {
        set({ activeCategory: categories[0].id })
      }
    } catch (e) {
      console.error('[AudioPlayback] Failed to refresh library:', e)
    }
  },

  playBgm: async (path, volume = 0.8, fadeIn = 0.5, loopEnabled = true) => {
    try {
      await audioPlaybackApi.audioPlayBgm(path, volume, fadeIn, loopEnabled)
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to play BGM:', e)
    }
  },

  playSfx: async (path, volume = 0.8) => {
    try {
      await audioPlaybackApi.audioPlaySfx(path, volume)
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to play SFX:', e)
    }
  },

  playPreview: async (path, volume = 0.5) => {
    try {
      await audioPlaybackApi.audioPlayPreview(path, volume)
      set({ previewFilePath: path })
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to play preview:', e)
    }
  },

  stopChannel: async (id, fadeOut = 0.3) => {
    try {
      await audioPlaybackApi.audioStopChannel(id, fadeOut)
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to stop channel:', e)
    }
  },

  stopAllSfx: async () => {
    try {
      await audioPlaybackApi.audioStopAllSfx()
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to stop all SFX:', e)
    }
  },

  stopPreview: async () => {
    try {
      await audioPlaybackApi.audioStopPreview()
      set({ previewFilePath: null })
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to stop preview:', e)
    }
  },

  setChannelVolume: async (id, volume) => {
    try {
      await audioPlaybackApi.audioSetChannelVolume(id, volume)
      set((s) => ({
        channels: s.channels.map((c) => c.id === id ? { ...c, volume } : c),
      }))
    } catch (e) {
      console.error('[AudioPlayback] Failed to set channel volume:', e)
    }
  },

  setSfxVolume: async (volume) => {
    try {
      const sfxVolume = await audioPlaybackApi.audioSetSfxVolume(volume)
      set((state) => ({
        sfxVolume,
        previousSfxVolume: sfxVolume > 0 ? sfxVolume : state.previousSfxVolume,
      }))
    } catch (e) {
      console.error('[AudioPlayback] Failed to set SFX volume:', e)
    }
  },

  toggleSfxMute: () => {
    const { sfxVolume, previousSfxVolume, setSfxVolume } = get()
    void setSfxVolume(sfxVolume > 0 ? 0 : previousSfxVolume)
  },

  setMasterVolume: async (volume) => {
    try {
      await audioPlaybackApi.audioSetMasterVolume(volume)
      set({ masterVolume: volume })
    } catch (e) {
      console.error('[AudioPlayback] Failed to set master volume:', e)
    }
  },

  pauseChannel: async (id) => {
    try {
      await audioPlaybackApi.audioPauseChannel(id)
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to pause channel:', e)
    }
  },

  resumeChannel: async (id) => {
    try {
      await audioPlaybackApi.audioResumeChannel(id)
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to resume channel:', e)
    }
  },

  // Toggle library sound: click to add (play as SFX), click again to remove (stop SFX)
  toggleLibrarySound: async (id, volume = 0.8) => {
    try {
      const categories = get().categories
      let filePath: string | null = null
      for (const cat of categories) {
        const sound = cat.sounds.find(s => s.id === id)
        if (sound) {
          filePath = sound.file_path
          break
        }
      }
      if (filePath) {
        const normalized = filePath.replace(/\\/g, '/')
        const existingCh = get().channels.find(ch => {
          if (!ch.source_path || ch.kind !== 'Sfx') return false
          return ch.source_path.replace(/\\/g, '/').endsWith(normalized)
        })
        if (existingCh) {
          // Already playing -> stop it
          console.log('[AudioPlayback] Toggling off SFX:', existingCh.id)
          await audioPlaybackApi.audioStopChannel(existingCh.id, 0)
          await get().refreshChannels()
          return
        }
      }
      // Not playing -> start it
      console.log('[AudioPlayback] Toggling on SFX:', id)
      const result = await audioPlaybackApi.soundLibraryPlay(id, volume)
      console.log('[AudioPlayback] sound_library_play result:', result)
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to toggle library sound:', e)
    }
  },

  playLibrarySoundAsBgm: async (id, volume = 0.6) => {
    try {
      const categories = get().categories
      let filePath: string | null = null
      for (const cat of categories) {
        const sound = cat.sounds.find(s => s.id === id)
        if (sound) {
          filePath = sound.file_path
          break
        }
      }
      if (!filePath) throw new Error('Sound not found: ' + id)
      const soundsDir = get().soundsDir
      const fullPath = soundsDir ? `${soundsDir}/${filePath}` : filePath
      await audioPlaybackApi.audioPlayBgm(fullPath, volume, 0.5)
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to play library sound as BGM:', e)
    }
  },

  saveToLibrary: async (sourcePath, category, name, prompt) => {
    try {
      await audioPlaybackApi.soundLibrarySave(sourcePath, category, name, prompt)
      await get().refreshLibrary()
    } catch (e) {
      console.error('[AudioPlayback] Failed to save to library:', e)
    }
  },

  deleteFromLibrary: async (id) => {
    try {
      const categories = get().categories
      let filePath: string | null = null
      for (const cat of categories) {
        const sound = cat.sounds.find(s => s.id === id)
        if (sound) {
          filePath = sound.file_path
          break
        }
      }
      if (filePath) {
        const normalized = filePath.replace(/\\/g, '/')
        const playingChannels = get().channels.filter(ch => {
          if (!ch.source_path) return false
          return ch.source_path.replace(/\\/g, '/').endsWith(normalized)
        })
        for (const ch of playingChannels) {
          await audioPlaybackApi.audioStopChannel(ch.id, 0)
        }
      }
      await audioPlaybackApi.soundLibraryDelete(id)
      await get().refreshLibrary()
      await get().refreshChannels()
    } catch (e) {
      console.error('[AudioPlayback] Failed to delete from library:', e)
    }
  },

  toggleOverlay: () => set((s) => ({ overlayExpanded: !s.overlayExpanded })),
  setOverlayExpanded: (expanded) => set({ overlayExpanded: expanded }),
  setPlayMode: (mode) => set({ playMode: mode }),
  setActiveCategory: (category) => set({ activeCategory: category }),
  setPreviewFilePath: (path) => set({ previewFilePath: path }),
  setGenerating: (generating) => set({ generating }),

  // Playlist actions
  addToPlaylist: (item) => set((s) => {
    // Avoid duplicates by filePath
    if (s.playlist.some(p => p.filePath === item.filePath)) return s
    return { playlist: [...s.playlist, item] }
  }),

  removeFromPlaylist: (index) => set((s) => {
    const newPlaylist = s.playlist.filter((_, i) => i !== index)
    let newIndex = s.currentPlaylistIndex
    if (index < s.currentPlaylistIndex) {
      newIndex = s.currentPlaylistIndex - 1
    } else if (index === s.currentPlaylistIndex) {
      newIndex = -1
    }
    return { playlist: newPlaylist, currentPlaylistIndex: newIndex }
  }),

  clearPlaylist: () => set({ playlist: [], currentPlaylistIndex: -1, playlistPlaying: false }),

  playPlaylistItem: async (index) => {
    const item = get().playlist[index]
    if (!item) return
    set({ currentPlaylistIndex: index, playlistPlaying: true })
    await get().playBgm(item.filePath, 0.8, 0.5)
  },

  playNextInPlaylist: async () => {
    const { playlist, currentPlaylistIndex } = get()
    if (playlist.length === 0) return
    const nextIndex = (currentPlaylistIndex + 1) % playlist.length
    await get().playPlaylistItem(nextIndex)
  },

  playPrevInPlaylist: async () => {
    const { playlist, currentPlaylistIndex } = get()
    if (playlist.length === 0) return
    const prevIndex = currentPlaylistIndex <= 0 ? playlist.length - 1 : currentPlaylistIndex - 1
    await get().playPlaylistItem(prevIndex)
  },

  setPlaylistPlaying: (playing) => set({ playlistPlaying: playing }),

  stopRadio: () => {},

  skipToNext: async () => {
    const state = get()
    if (state.playlistPlaying && state.playlist.length > 0) {
      await state.playNextInPlaylist()
    }
  },
}))
