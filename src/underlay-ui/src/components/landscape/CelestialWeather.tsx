import { useEffect, useState } from 'react';
import { Droplets, MapPin, Wind } from 'lucide-react';
import { Button, Input } from '@ai00-x/design-system/react';
import { storage } from '../../lib/storage';

interface WeatherReading {
    current_condition?: {
        temp_C: string;
        FeelsLikeC: string;
        humidity: string;
        windspeedKmph: string;
        weatherDesc?: { value: string }[];
        'lang_zh-cn'?: { value: string }[];
    }[];
    nearest_area?: { areaName?: { value: string }[] }[];
}

const cityKey = 'ai00.underlay.weather-city';
let cachedWeather: { city: string; reading: WeatherReading; expires: number } | undefined;
const pendingWeather = new Map<string, Promise<WeatherReading>>();

function getWeather(city: string) {
    if (cachedWeather?.city === city && cachedWeather.expires > Date.now()) {
        return Promise.resolve(cachedWeather.reading);
    }
    const pending = pendingWeather.get(city);
    if (pending) return pending;
    const request = fetch(`https://wttr.in/${encodeURIComponent(city)}?format=j1&lang=zh-cn`, {
        signal: AbortSignal.timeout(8000),
    }).then(async response => {
        if (!response.ok) throw new Error('Weather request failed');
        const reading: WeatherReading = await response.json();
        if (!Number.isFinite(Number(reading.current_condition?.[0]?.temp_C))) {
            throw new Error('Weather reading missing');
        }
        cachedWeather = { city, reading, expires: Date.now() + 30 * 60_000 };
        return reading;
    }).finally(() => { pendingWeather.delete(city); });
    pendingWeather.set(city, request);
    return request;
}

export function CelestialWeather({ editing, onEditingChange }: {
    editing: boolean;
    onEditingChange: (editing: boolean) => void;
}) {
    const [selectedCity, setSelectedCity] = useState<string>();
    const [draft, setDraft] = useState('');
    const [saving, setSaving] = useState(false);
    const [saveFailed, setSaveFailed] = useState(false);
    const [reading, setReading] = useState<WeatherReading>();
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let active = true;
        storage.get(cityKey).then(value => {
            if (active) setSelectedCity(value ?? '');
        }).catch(() => { if (active) setSelectedCity(''); });
        return () => { active = false; };
    }, []);

    useEffect(() => {
        if (selectedCity === undefined) return;
        let active = true;
        setReading(undefined);
        setFailed(false);
        getWeather(selectedCity).then(
            result => { if (active) setReading(result); },
            () => { if (active) setFailed(true); },
        );
        return () => { active = false; };
    }, [selectedCity]);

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

    return (
        <div className="garden-weather" role="region" aria-label="当地天气">
            {current ? (
                <>
                    <div className="garden-weather-location"><MapPin />{city || '当地天气'}</div>
                    <div className="garden-weather-current">
                        <strong>{current.temp_C}°C</strong>
                        <div>
                            <div>{current['lang_zh-cn']?.[0]?.value || current.weatherDesc?.[0]?.value}</div>
                            <small>体感 {current.FeelsLikeC}°C</small>
                        </div>
                    </div>
                    <div className="garden-weather-details">
                        <span><Droplets /> 湿度 {current.humidity}%</span>
                        <span><Wind /> 风速 {current.windspeedKmph} km/h</span>
                    </div>
                </>
            ) : (
                <span role="status">{failed ? '暂时无法获取天气' : '正在获取当地天气…'}</span>
            )}
            {editing ? (
                <form className="garden-weather-city" onSubmit={event => {
                    event.preventDefault();
                    if (!saving) void save();
                }}>
                    <Input autoFocus aria-label="天气城市" placeholder="城市名称，留空按 IP 定位"
                        maxLength={100} value={draft} onChange={event => setDraft(event.target.value)} />
                    <div className="garden-weather-details">
                        <Button type="button" variant="ghost" disabled={saving}
                            onClick={() => onEditingChange(false)}>取消</Button>
                        <Button type="button" disabled={saving} onClick={() => void save()}>保存</Button>
                    </div>
                    {saveFailed && <span role="alert">保存失败，请重试</span>}
                </form>
            ) : (
                <Button type="button" variant="ghost" disabled={selectedCity === undefined} onClick={() => {
                    setDraft(selectedCity ?? '');
                    setSaveFailed(false);
                    onEditingChange(true);
                }}>设置城市</Button>
            )}
        </div>
    );
}
