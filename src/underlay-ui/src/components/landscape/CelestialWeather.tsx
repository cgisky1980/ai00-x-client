import { useEffect, useState } from 'react';
import { Check, Cloud, CloudFog, CloudLightning, CloudMoon, CloudRain, CloudSnow, CloudSun, Droplets, MapPin, Moon, Settings, Sun, Thermometer, Wind, X } from 'lucide-react';
import { Button, Input } from '@ai00-x/design-system/react';
import { storage } from '../../lib/storage';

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

function weatherGlyph(code: string | undefined, isDay: boolean) {
    switch (Number(code)) {
        case 113: return isDay ? Sun : Moon;
        case 116: return isDay ? CloudSun : CloudMoon;
        case 119: case 122: return Cloud;
        case 143: case 248: case 260: return CloudFog;
        case 200: case 386: case 389: case 392: case 395: return CloudLightning;
        case 179: case 182: case 185: case 227: case 230: case 281: case 284:
        case 317: case 320: case 323: case 326: case 329: case 332: case 335:
        case 338: case 350: case 362: case 365: case 368: case 371: case 374:
        case 377: return CloudSnow;
        default: return Number(code) >= 176 ? CloudRain : Cloud;
    }
}

const cityKey = 'ai00.underlay.weather-city';
const localeKey = 'ai00-x-locale';
const labels = {
    en: { title: 'Local weather', feels: 'Feels like', humidity: 'Humidity', wind: 'Wind',
        unavailable: 'Weather unavailable', loading: 'Loading local weather…', city: 'Weather city',
        placeholder: 'City name (blank for IP lookup)', cancel: 'Cancel', save: 'Save',
        saveFailed: 'Could not save. Try again.', settings: 'Set city' },
    zh: { title: '当地天气', feels: '体感', humidity: '湿度', wind: '风速',
        unavailable: '暂时无法获取天气', loading: '正在获取当地天气…', city: '天气城市',
        placeholder: '城市名称，留空按 IP 定位', cancel: '取消', save: '保存',
        saveFailed: '保存失败，请重试', settings: '设置城市' },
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
        cachedWeather = { key, reading, expires: Date.now() + 30 * 60_000 };
        return reading;
    }).finally(() => { pendingWeather.delete(key); });
    pendingWeather.set(key, request);
    return request;
}

export function CelestialWeather({ editing, onEditingChange, isDay }: {
    editing: boolean;
    onEditingChange: (editing: boolean) => void;
    isDay: boolean;
}) {
    const [selectedCity, setSelectedCity] = useState<string>();
    const [draft, setDraft] = useState('');
    const [saving, setSaving] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [reading, setReading] = useState<WeatherReading>();
    const [failed, setFailed] = useState(false);
    const [locale, setLocale] = useState<string>();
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
        return () => { active = false; };
    }, []);

    useEffect(() => {
        if (selectedCity === undefined || locale === undefined) return;
        let active = true;
        setReading(undefined);
        setFailed(false);
        getWeather(selectedCity, lang).then(
            result => { if (active) setReading(result); },
            () => { if (active) setFailed(true); },
        );
        return () => { active = false; };
    }, [selectedCity, locale, lang]);

    const save = async () => {
        const city = draft.trim();
        setSaving(true);
        setSaveFailed(false);
        try {
            await storage.set(cityKey, city);
            setSelectedCity(city);
            onEditingChange(false);
        } catch {
            setSaveFailed(true);
        } finally {
            setSaving(false);
        }
    };

    const current = reading?.current_condition?.[0];
    const city = reading?.nearest_area?.[0]?.areaName?.[0]?.value;
    const Glyph = weatherGlyph(current?.weatherCode, isDay);

    return (
        <div className="garden-weather" role="region" aria-label={t.title}>
            {current ? (
                <>
                    <div className="garden-weather-location"><MapPin />{city || t.title}</div>
                    <div className="garden-weather-current" data-night={!isDay}>
                        <span className="garden-weather-glyph" role="img"
                            data-weather={Glyph === CloudLightning ? 'storm' : Glyph === CloudSnow ? 'snow' : Glyph === CloudRain ? 'rain' : 'calm'}
                            aria-label={(!english && current['lang_zh-cn']?.[0]?.value) || current.weatherDesc?.[0]?.value || t.title}>
                            <Glyph strokeWidth={1.35} aria-hidden="true" />
                            <i aria-hidden="true" />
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
            ) : (
                <Button type="button" size="icon" variant="ghost" className="garden-weather-settings"
                    aria-label={t.settings} title={t.settings} disabled={selectedCity === undefined} onClick={() => {
                    setDraft(selectedCity ?? '');
                    setSaveFailed(false);
                    onEditingChange(true);
                }}><Settings /></Button>
            )}
        </div>
    );
}
