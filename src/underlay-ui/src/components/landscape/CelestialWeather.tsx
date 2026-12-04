import { useEffect, useState } from 'react';
import { Check, Droplets, MapPin, Settings, Thermometer, Wind, X } from 'lucide-react';
import { Button, Input } from '@ai00-x/design-system/react';
import { storage } from '../../lib/storage';
import type { SkyWeather } from './SkySystem';

interface WeatherReading {
    current_condition?: {
        temp_C: string;
        weatherCode?: string;
        FeelsLikeC: string;
        humidity: string;
        windspeedKmph: string;
        weatherDesc?: { value: string }[];
        'lang_zh-cn'?: { value: string }[];
    }[];
    nearest_area?: { areaName?: { value: string }[] }[];
}

function weatherKind(code: string | undefined) {
    switch (Number(code)) {
        case 113: return 'clear';
        case 116: return 'partly';
        case 119: case 122: return 'cloud';
        case 143: case 248: case 260: return 'fog';
        case 200: case 386: case 389: case 392: case 395: return 'storm';
        case 179: case 182: case 185: case 227: case 230: case 281: case 284:
        case 317: case 320: case 323: case 326: case 329: case 332: case 335:
        case 338: case 350: case 362: case 365: case 368: case 371: case 374:
        case 377: return 'snow';
        default: return Number(code) >= 176 ? 'rain' : 'cloud';
    }
}

const cityKey = 'ai00.underlay.weather-city';
const syncKey = 'ai00.underlay.weather-sync';
const refreshMs = 30 * 60_000;
const localeKey = 'ai00-x-locale';
const labels = {
    en: { title: 'Local weather', feels: 'Feels like', humidity: 'Humidity', wind: 'Wind',
        unavailable: 'Weather unavailable', loading: 'Loading local weather…', city: 'Weather city',
        placeholder: 'City name (blank for IP lookup)', cancel: 'Cancel', save: 'Save',
        saveFailed: 'Could not save. Try again.', settings: 'Set city', sync: 'Sync to desktop' },
    zh: { title: '当地天气', feels: '体感', humidity: '湿度', wind: '风速',
        unavailable: '暂时无法获取天气', loading: '正在获取当地天气…', city: '天气城市',
        placeholder: '城市名称，留空按 IP 定位', cancel: '取消', save: '保存',
        saveFailed: '保存失败，请重试', settings: '设置城市', sync: '同步到桌面' },
};
let cachedWeather: { key: string; reading: WeatherReading; expires: number } | undefined;
const pendingWeather = new Map<string, Promise<WeatherReading>>();

function getWeather(city: string, lang: string) {
    const key = `${encodeURIComponent(city)}?format=j1&lang=${lang}`;
    if (cachedWeather?.key === key && cachedWeather.expires > Date.now()) {
        return Promise.resolve(cachedWeather.reading);
    }
    const pending = pendingWeather.get(key);
    if (pending) return pending;
    const request = fetch(`https://wttr.in/${key}`, {
        signal: AbortSignal.timeout(8000),
    }).then(async response => {
        if (!response.ok) throw new Error('Weather request failed');
        const reading: WeatherReading = await response.json();
        if (!Number.isFinite(Number(reading.current_condition?.[0]?.temp_C))) {
            throw new Error('Weather reading missing');
        }
        cachedWeather = { key, reading, expires: Date.now() + refreshMs };
        return reading;
    }).finally(() => { pendingWeather.delete(key); });
    pendingWeather.set(key, request);
    return request;
}

export function CelestialWeather({ visible, editing, onEditingChange, isDay, onWeatherChange }: {
    visible: boolean;
    editing: boolean;
    onEditingChange: (editing: boolean) => void;
    isDay: boolean;
    onWeatherChange: (weather?: SkyWeather) => void;
}) {
    const [selectedCity, setSelectedCity] = useState<string>();
    const [draft, setDraft] = useState('');
    const [saving, setSaving] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [reading, setReading] = useState<WeatherReading>();
    const [failed, setFailed] = useState(false);
    const [locale, setLocale] = useState<string>();
    const [sync, setSync] = useState<boolean>();
    const [savingSync, setSavingSync] = useState(false);
    const [syncFailed, setSyncFailed] = useState(false);
    const shouldFetch = visible || sync === true;
    const english = (locale ?? document.documentElement.lang).startsWith('en');
    const lang = english ? 'en' : 'zh-cn';
    const t = labels[english ? 'en' : 'zh'];

    useEffect(() => {
        let active = true;
        let changed = false;
        const unlisten = storage.onChanged(event => {
            if (active && event.key === localeKey) {
                changed = true;
                setLocale(event.value ?? document.documentElement.lang);
            }
        });
        const apply = (value: string | null) => {
            if (active && !changed) setLocale(value ?? document.documentElement.lang);
        };
        void storage.get(localeKey).then(apply, () => apply(null));
        return () => {
            active = false;
            void unlisten.then(stop => stop()).catch(() => {});
        };
    }, []);

    useEffect(() => {
        let active = true;
        storage.get(cityKey).then(value => {
            if (active) setSelectedCity(value ?? '');
        }).catch(() => { if (active) setSelectedCity(''); });
        const applySync = (value: string | null) => {
            if (active) setSync(value === 'true');
        };
        void storage.get(syncKey).then(applySync, () => applySync(null));
        return () => { active = false; };
    }, []);

    useEffect(() => {
        if (!shouldFetch || selectedCity === undefined || locale === undefined) return;
        let active = true;
        let timer: number | undefined;
        const refresh = async () => {
            try {
                const result = await getWeather(selectedCity, lang);
                if (active) {
                    setReading(result);
                    setFailed(false);
                }
            } catch {
                if (active) setFailed(true);
            } finally {
                if (active && sync) timer = window.setTimeout(refresh, refreshMs);
            }
        };
        void refresh();
        return () => {
            active = false;
            window.clearTimeout(timer);
        };
    }, [selectedCity, locale, lang, shouldFetch, sync]);

    const save = async () => {
        const city = draft.trim();
        setSaving(true);
        setSaveFailed(false);
        try {
            await storage.set(cityKey, city);
            if (city !== selectedCity) {
                setReading(undefined);
                setFailed(false);
                setSelectedCity(city);
            }
            onEditingChange(false);
        } catch {
            setSaveFailed(true);
        } finally {
            setSaving(false);
        }
    };

    const current = reading?.current_condition?.[0];
    const city = reading?.nearest_area?.[0]?.areaName?.[0]?.value;
    const kind = weatherKind(current?.weatherCode);
    const skyWeather: SkyWeather | undefined = sync && current
        ? ({ clear: 'sunny', partly: 'sunny', cloud: 'cloudy', fog: 'cloudy',
            storm: 'rainy', rain: 'rainy', snow: 'snowy' } as const)[kind]
        : undefined;

    useEffect(() => {
        onWeatherChange(skyWeather);
    }, [onWeatherChange, skyWeather]);

    const changeSync = async (checked: boolean) => {
        setSavingSync(true);
        setSyncFailed(false);
        try {
            await storage.set(syncKey, String(checked));
            setSync(checked);
        } catch {
            setSyncFailed(true);
        } finally {
            setSavingSync(false);
        }
    };

    if (!visible) return null;

    return (
        <div className="garden-weather" role="region" aria-label={t.title}>
            {current ? (
                <>
                    <div className="garden-weather-location"><MapPin />{city || t.title}</div>
                    <div className="garden-weather-current" data-night={!isDay}>
                        <span className="garden-weather-glyph" role="img"
                            aria-label={(!english && current['lang_zh-cn']?.[0]?.value) || current.weatherDesc?.[0]?.value || t.title}>
                            <svg viewBox="0 0 96 96" aria-hidden="true">
                                {(kind === 'clear' || kind === 'partly') && (
                                    <g className="garden-weather-orb" transform={kind === 'partly' ? 'translate(13 -12)' : undefined}>
                                        {isDay ? <>
                                            <circle cx="48" cy="43" r="26" opacity=".16" />
                                            <circle cx="48" cy="43" r="16" />
                                            <path className="garden-weather-rays" d="M48 13v7m0 46v7M18 43h7m46 0h7M27 22l5 5m32 32 5 5m0-42-5 5M32 59l-5 5" />
                                        </> : <>
                                            <path d="M56 22a22 22 0 1 0 13 32A22 22 0 0 1 56 22Z" />
                                            <path className="garden-weather-stars" d="M69 18v10m-5-5h10m5 11v6m-3-3h6" />
                                        </>}
                                    </g>
                                )}
                                {kind !== 'clear' && (
                                    <g className="garden-weather-cloud">
                                        <path d="M26 59a12 12 0 0 1-1-24 19 19 0 0 1 36 1 12 12 0 1 1 9 23Z" />
                                        <path d="M24 52h43a12 12 0 0 0 12-9 12 12 0 0 1-9 16H26a12 12 0 0 1-11-8Z" opacity=".22" />
                                    </g>
                                )}
                                {kind === 'rain' && <g className="garden-weather-fall" strokeWidth="3">
                                    <path d="m33 65-4 8" /><path d="m49 65-4 8" /><path d="m65 65-4 8" />
                                </g>}
                                {kind === 'snow' && <g className="garden-weather-fall garden-weather-flakes">
                                    <circle cx="31" cy="67" r="2.5" /><circle cx="48" cy="66" r="2.5" /><circle cx="65" cy="68" r="2.5" />
                                </g>}
                                {kind === 'fog' && <path className="garden-weather-mist" d="M24 68h44m-35 9h38" />}
                                {kind === 'storm' && <path className="garden-weather-bolt" d="m49 57-13 17h10l-4 13 17-19H48l7-11Z" />}
                            </svg>
                        </span>
                        <div>
                            <strong>{current.temp_C}°<span>C</span></strong>
                            <small className="garden-weather-location" title={t.feels}>
                                <Thermometer aria-label={t.feels} />{current.FeelsLikeC}°C
                            </small>
                        </div>
                    </div>
                    <div className="garden-weather-details">
                        <span title={t.humidity}><Droplets aria-label={t.humidity} /> {current.humidity}%</span>
                        <span title={t.wind}><Wind aria-label={t.wind} /> {current.windspeedKmph} km/h</span>
                    </div>
                </>
            ) : (
                <span role="status">{failed ? t.unavailable : t.loading}</span>
            )}
            {editing ? (
                <form className="garden-weather-city" onSubmit={event => {
                    event.preventDefault();
                    if (!saving) void save();
                }}>
                    <Input autoFocus aria-label={t.city} placeholder={t.placeholder}
                        maxLength={100} value={draft} onChange={event => setDraft(event.target.value)} />
                    <div className="garden-weather-details">
                        <Button type="button" size="icon" variant="ghost" disabled={saving}
                            aria-label={t.cancel} title={t.cancel} onClick={() => onEditingChange(false)}><X /></Button>
                        <Button type="button" size="icon" disabled={saving} aria-label={t.save}
                            title={t.save} onClick={() => void save()}><Check /></Button>
                    </div>
                    {saveFailed && <span role="alert">{t.saveFailed}</span>}
                </form>
            ) : null}
            <div className="garden-weather-footer">
                <label className="garden-weather-sync">
                    <input type="checkbox" checked={sync === true} disabled={sync === undefined || savingSync}
                        onChange={event => void changeSync(event.target.checked)} />
                    {t.sync}
                </label>
                {!editing && <Button type="button" size="icon" variant="ghost"
                    aria-label={t.settings} title={t.settings} disabled={selectedCity === undefined} onClick={() => {
                    setDraft(selectedCity ?? '');
                    setSaveFailed(false);
                    onEditingChange(true);
                }}><Settings /></Button>}
            </div>
            {syncFailed && <span role="alert">{t.saveFailed}</span>}
        </div>
    );
}
