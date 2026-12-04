import { useEffect, useState, useCallback } from "react";
import { AppWindow, Sprout } from "lucide-react";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "@ai00-x/design-system/react";
import { useGardenWidgetLanguage } from "./useGardenWidgetLanguage";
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

  const zh = useGardenWidgetLanguage();
  const total = daySummary?.total_active_secs ?? 0;
  const longest = daySummary?.longest_segment_secs ?? 0;

  return (
    <section className="garden-widget garden-widget--focus">
      <header><Sprout aria-hidden="true" />{zh ? "今日专注" : "Today’s focus"}</header>
      <div className="garden-widget-focus-summary">
        <strong>{formatDuration(total)}</strong>
        <div className="garden-widget-focus-longest">
          <span>{zh ? "最长" : "Longest"}</span>
          <b>{daySummary ? formatDuration(longest) : "—"}</b>
        </div>
      </div>
      {total > 0 && topApps.length > 0 && (
        <TooltipProvider delayDuration={200}>
          <ul className="garden-widget-apps" aria-label={zh ? "应用占比" : "App share"}>
            {topApps.slice(0, 5).map((app, index) => {
              const name = app.display_name || app.process_name;
              const share = Math.round(100 * app.total_secs / total);

              return (
                <li key={index}>
                  <TooltipRoot>
                    <TooltipTrigger asChild>
                      <span className="garden-widget-app-icon" tabIndex={0} role="img" aria-label={name}>
                        {app.icon ? <img src={app.icon} alt="" /> : <AppWindow aria-hidden="true" />}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent className="garden-widget-app-tooltip" side="top">
                      <div className="garden-widget-app-tooltip-name">{name}</div>
                      <div className="garden-widget-app-tooltip-stats">
                        <span>{formatDuration(app.total_secs)}</span>
                        <span>{share}%</span>
                      </div>
                    </TooltipContent>
                  </TooltipRoot>
                </li>
              );
            })}
          </ul>
        </TooltipProvider>
      )}
      <footer className="garden-widget-focus-section">
        <div className="garden-widget-focus-label">{zh ? "每小时活跃" : "Activity by hour"}</div>
        <div className="garden-widget-hours">
        {hourlyActivity.map((seconds, hour) => (
          <span key={hour} title={`${String(hour).padStart(2, "0")}:00 · ${formatDuration(seconds)}`}>
            <i style={{ height: `${Math.min(100, 100 * seconds / 3600)}%` }} />
          </span>
        ))}
        </div>
        <div className="garden-widget-hour-labels" aria-hidden="true">
          <span>00:00</span><span>12:00</span><span>24:00</span>
        </div>
      </footer>
    </section>
  );
}
