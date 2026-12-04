import { useEffect, useState, useCallback } from "react";
import { Sprout } from "lucide-react";
import "./GardenWidgets.css";
import {
  usageStatsApi,
  formatDuration,
  todayDateStr,
  type TopAppItem,
  type DaySummary,
} from "@underlay/lib/api/usageStatsApi";

export function ClockWidget() {
  const [daySummary, setDaySummary] = useState<DaySummary | null>(null);
  const [topApps, setTopApps] = useState<TopAppItem[]>([]);
  const [hourlyActivity, setHourlyActivity] = useState<number[]>(() => new Array(24).fill(0));

  // ============ 自动拉取今日专注数据 ============
  const refresh = useCallback(async () => {
    try {
      const today = todayDateStr();
      const [summary, apps, timeline] = await Promise.all([
        usageStatsApi.daySummary().catch(() => null),
        usageStatsApi.topApps(today, today, 5).catch(() => []),
        usageStatsApi.timeline(today).catch(() => [] as never[]),
      ]);
      setDaySummary(summary);
      setTopApps(apps);
      // 按小时聚合 active 时长（排除 AFK）
      const hourly = new Array(24).fill(0);
      for (const item of timeline) {
        if (!item.is_afk) {
          hourly[item.hour] += item.duration_secs;
        }
      }
      setHourlyActivity(hourly);
    } catch {
      // 静默失败，widget 不崩溃
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 60000); // 每 60 秒刷新
    return () => clearInterval(timer);
  }, [refresh]);

  const zh = document.documentElement.lang.startsWith("zh");
  const total = daySummary?.total_active_secs ?? 0;
  const longest = daySummary?.longest_segment_secs ?? 0;

  return (
    <section className="garden-widget garden-widget--focus">
      <header><Sprout aria-hidden="true" />{zh ? "今日专注" : "Today’s focus"}</header>
      <div className="garden-widget-focus-summary">
        <strong>{formatDuration(total)}</strong>
        <span>{zh ? "最长连续" : "Longest stretch"} <b>{formatDuration(longest)}</b></span>
      </div>
      <div className="garden-widget-apps">
        {total > 0 && topApps.slice(0, 3).map(app => (
          <span key={app.process_name} title={app.display_name || app.process_name}>
            {app.icon ? <img src={app.icon} alt="" /> : <i aria-hidden="true" />}
            {Math.round(100 * app.total_secs / total)}%
          </span>
        ))}
      </div>
      <footer className="garden-widget-hours" aria-label={zh ? "今日每小时活跃时长" : "Activity by hour"}>
        {hourlyActivity.map((seconds, hour) => (
          <span key={hour} title={`${String(hour).padStart(2, "0")}:00 · ${formatDuration(seconds)}`}>
            <i style={{ height: `${Math.min(100, 100 * seconds / 3600)}%` }} />
          </span>
        ))}
      </footer>
    </section>
  );
}
