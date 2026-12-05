import { useEffect, useState, type FormEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { create } from 'zustand'
import { Heart, Pause, Play, Radio, RotateCw } from 'lucide-react'
import { useI18n } from '@/infrastructure/i18n'
import './NetworkRadio.scss'

interface Station {
  id: string
  name: string
  url: string
  genre: string
  country: string
}

interface RadioState {
  station: Station | null
  status: 'idle' | 'connecting' | 'live' | 'paused' | 'error'
  volume: number
}

const featured: Station[] = [
  { id: 'e35e3676-58e2-48ba-94bf-e32cc024b7cb', name: 'Nightwave Plaza', url: 'https://radio.plaza.one/ogg', genre: 'Lo-Fi · City Pop', country: '' },
  { id: 'ef52b56c-6830-4346-b4d3-e42e5ae5d928', name: 'laut.fm / lofi', url: 'https://stream.laut.fm/lofi', genre: 'Lo-Fi · Hip Hop', country: 'Germany' },
  { id: 'groove-salad', name: 'Groove Salad', url: 'https://ice2.somafm.com/groovesalad-128-mp3', genre: 'Ambient · Downtempo', country: 'United States' },
  { id: 'sonic-universe', name: 'Sonic Universe', url: 'https://ice2.somafm.com/sonicuniverse-128-mp3', genre: 'Jazz · Experimental', country: 'United States' },
]

const useRadio = create<RadioState>(() => ({ station: null, status: 'idle', volume: 1 }))
let initialized = false

export function useRadioState() {
  useEffect(() => {
    if (initialized) return
    initialized = true
    let received = false
    void listen<RadioState>('radio://state', ({ payload }) => {
      received = true
      useRadio.setState(payload)
    }).then(async () => {
      const state = await invoke<RadioState>('radio_state')
      if (!received) useRadio.setState(state)
    }).catch(console.error)
  }, [])
  return useRadio()
}

export function toggleStation(station: Station) {
  const current = useRadio.getState()
  const active = current.status === 'live' || current.status === 'connecting'
  const request = active && current.station?.id === station.id
    ? invoke('radio_pause')
    : invoke('radio_play', { station })
  void request.catch((error) => {
    console.error(error)
    useRadio.setState({ station, status: 'error' })
  })
}

export function RadioIslandRow({ onOpen }: { onOpen: () => void }) {
  const { t } = useI18n('vrm')
  const { station, status } = useRadioState()
  const selected = station ?? featured[0]
  const active = status === 'live' || status === 'connecting'
  const label = t(`networkRadio.${status}`, { defaultValue: status })
  return (
    <div className="island-radio" onClick={(event) => event.stopPropagation()}>
      <button type="button" className="island-radio__station" onClick={onOpen}>
        <span className="island-radio__art"><Radio size={22} /></span>
        <span className="island-radio__copy" aria-live="polite">
          <small>{label}</small>
          <strong title={selected.name}>{selected.name}</strong>
        </span>
      </button>
      <button type="button" className="island-radio__play" aria-label={t(active ? 'networkRadio.pause' : status === 'error' ? 'networkRadio.retry' : 'networkRadio.play')} onClick={() => toggleStation(selected)}>
        {active ? <Pause size={18} /> : status === 'error' ? <RotateCw size={18} /> : <Play size={18} />}
      </button>
    </div>
  )
}

export function NetworkRadio() {
  const { t } = useI18n('vrm')
  const { station, status, volume } = useRadioState()
  const [directory, setDirectory] = useState<Station[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [saved, setSaved] = useState<Station[]>(() => {
    try { return JSON.parse(localStorage.getItem('ai00-x:radio-stations') ?? '[]') as Station[] }
    catch { return [] }
  })

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setLoading(true)
    setFailed(false)
    try {
      setDirectory(await invoke<Station[]>('radio_directory', {
        name: data.get('name'), country: data.get('country'), genre: data.get('genre'),
      }))
    } catch {
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }

  function favorite(item: Station) {
    const next = saved.some((entry) => entry.id === item.id)
      ? saved.filter((entry) => entry.id !== item.id)
      : [...saved, item]
    setSaved(next)
    localStorage.setItem('ai00-x:radio-stations', JSON.stringify(next))
  }

  function list(items: Station[]) {
    return items.map((item) => {
      const current = item.id === station?.id
      const active = current && (status === 'live' || status === 'connecting')
      const liked = saved.some((entry) => entry.id === item.id)
      return <div className="network-radio__row" key={item.id}>
        <Radio size={16} />
        <div className="network-radio__label">
          <strong>{item.name}</strong>
          <small>{[item.genre, item.country, current && t(`networkRadio.${status}`)].filter(Boolean).join(' · ')}</small>
        </div>
        <button type="button" aria-pressed={liked} aria-label={t('networkRadio.save')} onClick={() => favorite(item)}>
          <Heart size={16} fill={liked ? 'currentColor' : 'none'} />
        </button>
        <button type="button" onClick={() => toggleStation(item)}>{t(active ? 'networkRadio.pause' : current && status === 'error' ? 'networkRadio.retry' : 'networkRadio.play')}</button>
      </div>
    })
  }

  return <section className="network-radio">
    <h2>{t('networkRadio.title')}</h2>
    {station && <label className="network-radio__search">
      {station.name} · {t(`networkRadio.${status}`)}
      <input type="range" min="0" max="1" step="0.01" value={volume}
        aria-label={t('networkRadio.volume')}
        onChange={(event) => {
          const volume = event.currentTarget.valueAsNumber
          useRadio.setState({ volume })
          void invoke('radio_volume', { volume }).catch(console.error)
        }} />
    </label>}
    <h3>{t('networkRadio.featured')}</h3>
    {list(featured)}
    {saved.length > 0 && <><h3>{t('networkRadio.saved')}</h3>{list(saved)}</>}
    <h3>{t('networkRadio.directory')}</h3>
    <form className="network-radio__search" onSubmit={(event) => void search(event)}>
      {['name', 'country', 'genre'].map((field) => <input key={field} name={field} aria-label={t(`networkRadio.${field}`)} placeholder={t(`networkRadio.${field}`)} />)}
      <button type="submit" disabled={loading}>{t('networkRadio.search')}</button>
    </form>
    {loading && <p role="status">{t('networkRadio.connecting')}</p>}
    {failed && <p role="alert">{t('networkRadio.directoryError')}</p>}
    {directory?.length === 0 && !loading && !failed && <p>{t('networkRadio.empty')}</p>}
    {directory && list(directory)}
  </section>
}
