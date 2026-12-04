import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Flower2, Leaf, Snowflake, Sun } from 'lucide-react';
import { Button } from '@ai00-x/design-system/react';
import { storage } from '../lib/storage';
import { seasons, type Season } from './landscape/seasons';

const icons = { spring: Flower2, summer: Sun, autumn: Leaf, winter: Snowflake };
const labels = {
    zh: { spring: '春日', summer: '盛夏', autumn: '金秋', winter: '冬雪', change: '切换到' },
    en: { spring: 'Spring', summer: 'Summer', autumn: 'Autumn', winter: 'Winter', change: 'Switch to ' },
};

export function SeasonButton({ season, onChange }: { season: Season; onChange: (next: Season) => void }) {
    const [english, setEnglish] = useState(document.documentElement.lang.startsWith('en'));
    const busy = useRef(false);
    useEffect(() => {
        let mounted = true;
        const apply = (value: string | null) => {
            if (mounted && value) setEnglish(value.startsWith('en'));
        };
        void storage.get('ai00-x-locale').then(apply).catch(() => {});
        const unlisten = storage.onChanged(e => { if (e.key === 'ai00-x-locale') apply(e.value); });
        return () => { mounted = false; void unlisten.then(fn => fn()).catch(() => {}); };
    }, []);
    const next = seasons[(seasons.indexOf(season) + 1) % seasons.length];
    const t = labels[english ? 'en' : 'zh'];
    const Icon = icons[season];
    async function advance() {
        if (busy.current) return;
        busy.current = true;
        try {
            const environment = await storage.getJson<Record<string, unknown>>('ai00.environment');
            await storage.setJson('ai00.environment', { ...environment, season: next });
            onChange(next);
        } catch (error) {
            console.warn('[underlay] Could not save season', error);
            onChange(next);
        } finally {
            busy.current = false;
        }
    }
    return (
        <Button className="garden-season-button" data-season={season} onClick={advance}
            aria-label={t[season] + ' · ' + t.change + t[next]} title={t.change + t[next]}>
            <Icon aria-hidden="true" strokeWidth={1.5} />
            <span>{t[season]}</span>
            <ArrowRight aria-hidden="true" strokeWidth={1.5} />
        </Button>
    );
}
