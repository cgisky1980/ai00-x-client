import { useEffect, useState } from 'react';
import { Droplets, MapPin, Wind } from 'lucide-react';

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

let cachedWeather: { reading: WeatherReading; expires: number } | undefined;
let pendingWeather: Promise<WeatherReading> | undefined;

function getWeather() {
    if (cachedWeather && cachedWeather.expires > Date.now()) {
        return Promise.resolve(cachedWeather.reading);
    }
    pendingWeather ??= fetch('https://wttr.in/?format=j1&lang=zh-cn', {
        signal: AbortSignal.timeout(8000),
    }).then(async response => {
        if (!response.ok) throw new Error('Weather request failed');
        const reading: WeatherReading = await response.json();
        if (!Number.isFinite(Number(reading.current_condition?.[0]?.temp_C))) {
            throw new Error('Weather reading missing');
        }
        cachedWeather = { reading, expires: Date.now() + 30 * 60_000 };
        return reading;
    }).finally(() => { pendingWeather = undefined; });
    return pendingWeather;
}

export function CelestialWeather() {
    const [reading, setReading] = useState<WeatherReading>();
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let active = true;
        getWeather().then(
            result => { if (active) setReading(result); },
            () => { if (active) setFailed(true); },
        );
        return () => { active = false; };
    }, []);

    const current = reading?.current_condition?.[0];
    const city = reading?.nearest_area?.[0]?.areaName?.[0]?.value;

    return (
        <div className="garden-weather" role="tooltip">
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
        </div>
    );
}
