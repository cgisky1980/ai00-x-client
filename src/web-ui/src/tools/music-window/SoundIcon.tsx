import { AudioLines } from 'lucide-react'

// Keys match the final segment of the desktop sound library's builtin IDs.
const soundPaths: Readonly<Partial<Record<string, string>>> = {
  // Nature
  river: 'M7 3c7 3 7 5 2 8s-4 6 4 10M15 3c7 4 6 8 0 11-3 2-1 4 4 7',
  waves: 'M2 13c5 0 5-7 11-7 3 0 5 2 5 4-4-1-5 4-1 5h5M2 19c3 0 3-2 6-2s3 2 6 2 3-2 6-2h2',
  campfire: 'M8 16c-4-3 0-7 2-9 0 3 2 3 2 3 2-3 2-5 1-7 6 5 8 10 3 13M5 18l14 4M19 18 5 22',
  wind: 'M3 9h10a2.5 2.5 0 1 0-2.5-2.5M2 13h17a2.5 2.5 0 1 0-2.5-2.5M5 17h8a2 2 0 1 1-2 2',
  'howling-wind': 'M3 6h12c5 0 7 5 3 8-2 1-5 0-5-2s2-2 3-1M2 10h7M3 15h6l4 4h7',
  'wind-in-trees': 'M7 3 3 10h2l-3 6h10l-3-6h2L7 3v0M7 16v5M13 8h6a2 2 0 1 0-2-2M13 12h8M15 16h4a2 2 0 1 1-2 2',
  waterfall: 'M2 5h12v11M6 5v4H2m8-1v7m8-10v10M3 20q3-3 6 0 3-3 6 0 3-3 6 0',
  'walk-in-snow': 'M8 3v10M3 8h10M4 4l8 8m0-8-8 8M14 16c-1-2 1-4 3-6s5 0 4 2-4 5-6 5l-1-1Zm-2 2 2 2-2 2-2-2Z',
  'walk-on-leaves': 'M4 20 17 7M6 18C0 8 11 4 21 3c-1 11-6 20-15 15Zm5-5v-4m0 4h5',
  'walk-on-gravel': 'M3 9 6 5l5 1 1 4-4 2-5-1Zm12-3 3-2 3 3-2 3-4-1Zm-4 11 4-3 5 1 1 4-5 2-5-2ZM4 16l3 2-2 3-3-2Z',
  droplets: 'M10 3C8 7 4 10 4 14a6 6 0 0 0 12 0c0-4-4-7-6-11Zm-3 11a3 3 0 0 0 3 3m9-11-2 4a2 2 0 0 0 4 0Z',
  jungle: 'M12 21c0-8 2-13 5-17M14 11C9 6 5 8 3 12c4-1 7 1 9 4m4-10C13 2 9 2 6 4c4 0 6 2 8 5m2-2c3-3 6-1 6 2-3-1-5 0-7 2',
  // Rain
  'light-rain': 'M6 14a4 4 0 1 1 0-8 6 6 0 0 1 11 2 3 3 0 1 1 1 6H6Zm3 3-1 2m7-2-1 2',
  'heavy-rain': 'M6 12a4 4 0 1 1 0-8 6 6 0 0 1 11 2 3 3 0 1 1 1 6H6Zm0 3-3 5m8-5-3 5m8-5-3 5m8-5-3 5',
  thunder: 'M7 14H6a4 4 0 1 1 0-8 6 6 0 0 1 11 2 3 3 0 1 1 1 6h-1m-4-4-4 7h4l-2 5 6-8h-5Z',
  'rain-on-window': 'M4 3h16v18H4ZM12 3v18M4 12h16M9 6 7 9m10 6-2 3',
  'rain-on-car-roof': 'M5 12l3-5h8l3 5m-14 0-2 2v5h18v-5l-2-2Zm1 4h2m8 0h2M6 3 5 5m7-2-1 2m7-2-1 2',
  'rain-on-umbrella': 'M3 12a9 9 0 0 1 18 0H3Zm9 0v6a2 2 0 0 0 4 0M5 3 4 5m8-3-1 2m9-1-1 2',
  'rain-on-tent': 'm2 20 10-13 10 13H2Zm6 0 4-8 4 8M6 3 4 6m9-4-2 3m9-1-2 3',
  'rain-on-leaves': 'M3 21 15 11M6 18C3 10 10 8 19 8c-2 8-6 13-13 10ZM6 3 4 6m9-3-2 3m9-3-2 3',
  // Animals
  birds: 'M4 17h7c5 0 7-3 7-7l3-2-3-1c-2-4-6-3-7 0l-2 4-6 1 3 3Zm5-6 4 2-4 2m4 2v4',
  seagulls: 'M2 10c5-2 8 1 10 4 2-3 5-6 10-4M5 6c3-1 5 1 7 3 2-2 4-4 7-3M6 19q3-2 6 0 3-2 6 0',
  crickets: 'M3 18h5l4-5m-7 1 3-5 8 4m-8-4 2 7h6l4-5-4-2-3 2m5-1 1-5m1 6 2-4',
  wolf: 'm4 21 3-8-1-5 4 2 4-4 1-3 2 3 4 1-2 4-4 2-1 8m2-12h.01',
  owl: 'M5 5 9 7h6l4-2v9a7 7 0 0 1-14 0Zm5 10 2 2 2-2M11 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm6 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  frog: 'M5 13a3 3 0 1 1 5-4h4a3 3 0 1 1 5 4c4 4 0 7-7 7s-11-3-7-7Zm3 2q4 3 8 0M7 10h.01M17 10h.01',
  'dog-barking': 'm7 6-4 3 1 6 3-2m5-7h3l3 4 3 1v3h-5l-2 4H7V6l4 1m3 3h.01m6-4 2-2',
  'horse-gallop': 'm4 19 3-9 6-4 1-3 2 3 4 5-2 3-5-2-2 4 2 4H4m12-11h.01M2 9h3M2 13h2',
  'cat-purring': 'M5 12V5l4 3h6l4-3v7a7 7 0 0 1-14 0Zm4 2h.01m6 0h.01m-4 2 1 1 1-1M2 14h4m12 0h4M3 18l3-1m12 0 3 1',
  crows: 'M4 18c2-4 4-6 7-8 0-4 4-6 7-3l4 2-4 1c-1 5-4 7-8 7l-2 3-5 1Zm10-9h.01m-4 8 2 4',
  whale: 'M3 11c2 3 4 4 8 4 5 0 7-2 8-4l2 2c-2 6-12 8-17 3l-2-4Zm10 4v-4m0 0c-1-2-2-3-4-3m4 3c1-2 2-3 4-3m-4-3V3',
  beehive: 'm12 3 5 3v5l-5 3-5-3V6Zm-5 8-5 3v5l5 3 5-3v-5m5-3 5 3v5l-5 3-5-3',
  woodpecker: 'M17 3v18m3-16v4m0 4v6M5 19l4-7a4 4 0 0 1 5-5l3 2-4 2c1 4-2 6-5 6Zm7-10h.01',
  chickens: 'M4 13c2 1 4 1 6-1 1-1 0-4 3-5l-1-3 3 1 2-2 1 4 4 2-4 1c0 6-3 8-8 8-4 0-6-2-6-5Zm7 5-1 3m5-4v4',
  cows: 'M7 8C3 9 2 6 3 4l4 2h10l4-2c1 2 0 5-4 4l1 6c4 5-1 7-6 7s-10-2-6-7Zm2 3h.01m6 0h.01M9 17h.01m6 0h.01',
  sheep: 'M6 16a3 3 0 0 1-2-5 3 3 0 0 1 4-4 3 3 0 0 1 5-2 3 3 0 0 1 5 3l3 2v5l-4 2H6Zm2 1v4m7-4v4m4-9h.01',
  // Urban
  highway: 'M7 3 3 21M17 3l4 18M12 3v4m0 3v4m0 3v4M5 10h14',
  road: 'M4 21c16-9 17-12 6-18m3 18c12-8 12-13 3-18m-2 5 2 3m-1 3-3 3',
  'ambulance-siren': 'M2 8h12v10H2Zm12 3h4l4 4v3h-8M8 10v6m-3-3h6M6 18v3m12-3v3M8 5V3m-4 3L2 4m10 2 2-2',
  'busy-street': 'M3 20V4h5v16m8 0V7h5v13M5 8h1m-1 4h1m12-1h1m-1 4h1M10 20l1-3h2l1 3m-2-6v-2',
  crowd: 'M9 9a3 3 0 1 1 6 0 3 3 0 0 1-6 0Zm-3 11v-2a6 6 0 0 1 12 0v2M6 7a2.5 2.5 0 0 0 0 5m12-5a2.5 2.5 0 0 1 0 5M2 18v-1a4 4 0 0 1 3-4m17 5v-1a4 4 0 0 0-3-4',
  traffic: 'M3 13l2-4h7l2 4v5H3Zm2 5v2m7-2v2M3 13h11m-8 2h.01m5 0h.01m3-11h5l2 4v5h-4m-2-5h6',
  fireworks: 'M12 4v3m0 7v3M5 10h3m8 0h3M7 5l2 2m6 6 2 2m0-10-2 2m-6 6-2 2m-3 2-2 4m16-2 3 2m0-17h.01',
  // Places
  cafe: 'M4 8h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5Zm12 1h2a3 3 0 1 1 0 6h-2M3 21h17M8 5V3m4 2V3',
  airport: 'M3 21h18M9 21v-9M15 21v-9M8 12 5 6h14l-3 6ZM12 6V3M10 9l1 3m3-3-1 3',
  church: 'M12 2v6m-3-4h6M4 21v-8l8-6 8 6v8ZM10 21v-4a2 2 0 0 1 4 0v4m-2-10h.01',
  temple: 'm3 10 9-6 9 6Zm2 4h14M7 14v5m5-5v5m5-5v5M4 20h16M2 22h20',
  'construction-site': 'M5 21V4m-3 4h20l-5-4H5l5 4v13M5 11l5 4-5 4m13-11v6a2 2 0 1 1-4 0M2 21h11',
  underwater: 'M2 6q3-3 6 0 4-3 8 0 3-3 6 0M19 15c-4-6-9-6-13-1l-4-3v8l4-3c4 5 9 5 13-1Zm-4 0h.01m5-5h.01m1 3h.01',
  'crowded-bar': 'M3 5h11l-5.5 8L3 5Zm5.5 8v7M5 20h7m5-11h4l-1 11h-4l-1-8m1 2h4M7 8h4',
  'night-village': 'M14 3a5 5 0 0 0 7 6 5 5 0 0 1-7-6ZM2 15l5-4 5 4m-8-1v7h6v-7m3 3 4-4 5 4m-7-1v5h5v-5M7 18v3',
  'subway-station': 'M3 21V11a9 9 0 0 1 18 0v10M7 16V9q5-3 10 0v7Zm0-4h10M9 16l-2 5m8-5 2 5m-8-2h6',
  office: 'M5 20V3h14v17M3 21h18M9 7h1m4 0h1m-6 4h1m4 0h1m-6 4h1m4 0h1m-4 6v-3h2v3',
  supermarket: 'M2 4h3l3 12h11l3-9H6m5 0 1 6m4-6-1 6M10 20h.01m8 0h.01',
  carousel: 'M3 10 12 4l9 6ZM12 2v2m0 6v11M5 21h14M6 10v4l3 2-3 2H4m14-8v4l-3 2 3 2h2',
  laboratory: 'M9 3h6m-5 0v7l-6 8a2 2 0 0 0 2 3h12a2 2 0 0 0 2-3l-6-8V3M7 15h10m-8 3h.01m5 0h.01',
  'laundry-room': 'M4 11h16l-2 10H6Zm2 0c0-4 3-7 6-7s6 3 6 7M9 14v4m3-4v4m3-4v4',
  restaurant: 'M4 3v6a3 3 0 0 0 6 0V3M7 3v18m13 0V3c-4 2-6 6-6 10h6',
  library: 'M3 4h4v16H3Zm7 0h4v16h-4Zm6 2 4-1 3 14-4 1ZM3 8h4m3 8h4',
  // Transport
  train: 'M5 16V6q0-3 7-3t7 3v10q0 2-7 2t-7-2Zm0-5h14M8 15h.01m8 0h.01M8 18l-3 4m11-4 3 4M7 20h10',
  'inside-a-train': 'M3 21V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v15M3 8h5v6H3m18-6h-5v6h5M6 21l2-5h3m7 5-2-5h-3',
  airplane: 'M12 2c1 0 2 2 2 4v3l7 5v2l-7-2v4l3 2v2l-5-2-5 2v-2l3-2v-4l-7 2v-2l7-5V6c0-2 1-4 2-4Z',
  submarine: 'M3 13a4 4 0 0 1 4-4h9a5 5 0 0 1 0 10H7a4 4 0 0 1-4-4Zm7-4V5h5m-8 9h.01m4 0h.01m4 0h.01M3 14H1',
  sailboat: 'M3 16h18l-4 5H7Zm9-13v11H4Zm3 3 5 8h-5',
  'rowing-boat': 'M2 15h20l-4 4H6Zm5-4 11 10m-3-3 2-2 4 3-2 3ZM3 9l3 2m5-2 1-3 3 1 1 4',
  // Things
  keyboard: 'M3 6h18v12H3Zm3 4h.01m3 0h.01m3 0h.01m3 0h.01m3 0h.01M6 14h.01m3 1h6m3-1h.01',
  typewriter: 'M6 4h12v7H6Zm-3 7h18l1 7v2H2v-2Zm4-4h6m-6 7h.01m3 0h.01m4 0h.01m3 0h.01M8 17h8',
  paper: 'M5 3h10l4 4v14H5Zm10 0v5h4M8 12h8m-8 4h8',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9-5v5l3 2',
  'wind-chimes': 'M12 2v3M5 7l7-2 7 2ZM7 7v9m5-9v12m5-12v8m-8 3 1 2m5-2 1 2m-4-1v3',
  'singing-bowl': 'M3 12h18c-1 5-4 8-9 8s-8-3-9-8Zm5 9h8m-3-12 6-5m-8 4 1-3M7 8 6 6',
  'ceiling-fan': 'M12 2v4m-2 0h4v4h-4Zm0 2L3 6l-1 3 8 2m4-3 7-2 1 3-8 2m-2 0v8m-3-2h.01m6 0h.01',
  dryer: 'M4 3h16v18H4Zm0 5h16M7 5h.01m3 0h.01m6 10a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-6 1c1-1-1-2 0-3m3 3c1-1-1-2 0-3',
  'slide-projector': 'M3 9h14v9H3Zm14 2h4v5h-4M6 18v3m8-3v3m-7-8h5m-3-4V4h6v5m4-2 2-2',
  'boiling-water': 'M6 12h12l-1 8H7Zm2 0L5 8H3l3 7m12-1h2a2 2 0 0 0 0-4h-2M9 9c-3-2 2-4 0-6m5 6c-3-2 2-4 0-6',
  bubbles: 'M13 15a5 5 0 1 1-10 0 5 5 0 0 1 10 0Zm7-8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm1 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM6 14l1-1m8-7 1-1',
  'tuning-radio': 'M3 8h18v12H3Zm3 0 12-5M6 12h8m-8 4h8m4-4h.01m0 4h.01M10 11v2',
  'morse-code': 'M4 8h.01m4 0h4m4 0h.01m4 0h.01M4 12h4m4 0h.01m4 0h4M4 16h.01m4 0h.01m4 0h4m4 0h.01',
  'washing-machine': 'M4 3h16v18H4Zm0 5h16M7 5h.01m3 0h.01m6 10a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-8 0q2-2 4 0t4 0',
  'vinyl-effect': 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-7 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-8 0a6 6 0 0 1 6-6m6 6a6 6 0 0 1-6 6',
  'windshield-wipers': 'M3 18 5 7h14l2 11ZM7 18l5-7m-2 1 4-2m0 8 3-5m-2 1 4-2M7 4 6 5m7-2-1 2m6-1-1 1',
  // Noise
  'white-noise': 'M3 12h2l2-7 2 14 2-12 2 11 2-13 2 14 2-7h2',
  'pink-noise': 'M3 12h2l2-6 3 12 3-10 3 8 2-6 2 4h1',
  'brown-noise': 'M3 12c3 0 3-7 7-7s3 14 7 14c2 0 2-7 4-7',
}

const categoryPaths: Readonly<Partial<Record<string, string>>> = {
  nature: 'M4 21 17 8M7 18C2 9 11 4 21 3c0 10-5 17-14 15Zm5-5V9m0 4h5',
  rain: 'M6 13a4 4 0 1 1 0-8 6 6 0 0 1 11 2 3 3 0 1 1 1 6H6Zm1 3-2 4m8-4-2 4m8-4-2 4',
  animals: 'M6 13a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm4-6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm4 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM7 19c0-2 3-6 5-6s5 4 5 6c0 3-4 1-5 1s-5 2-5-1Z',
  urban: 'M2 21h20M4 21V9h6v12m0-8h3m0 8V3h7v18M7 13v1m0 3v1m9-11h1m-1 4h1m-1 4h1',
  places: 'M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Zm-5 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  transport: 'M5 6q0-3 7-3t7 3v9a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3Zm0 5h14m-10 4h.01m6 0h.01M8 18l-3 4m11-4 3 4M7 20h10',
  things: 'M4 9l8-5 8 5v9l-8 4-8-4Zm0 0 8 4 8-4m-8 4v9m-4-15 8 4',
  noise: 'M3 11v2m4-6v10m5-14v18m5-13v8m4-5v2',
}

function SoundGlyph({ path, size }: { path: string | undefined; size: number }) {
  if (typeof path !== 'string') {
    return <AudioLines size={size} strokeWidth={1.5} aria-hidden="true" />
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={path} />
    </svg>
  )
}

export function soundIdFromPath(path: string | null): string {
  return path?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') ?? ''
}

export function SoundIcon({ soundId, size = 24 }: { soundId: string; size?: number }) {
  return <SoundGlyph path={soundPaths[soundId.slice(soundId.lastIndexOf('/') + 1)]} size={size} />
}

export function SoundCategoryIcon({ category }: { category: string }) {
  return <SoundGlyph path={categoryPaths[category]} size={16} />
}
