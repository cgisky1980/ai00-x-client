import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Activity, ArrowDown, ArrowUp } from "lucide-react";
import { useGardenWidgetLanguage } from "./useGardenWidgetLanguage";
import "./GardenWidgets.css";

interface SystemStats {
  cpuUsage: number;
  memUsage: number;
  memTotal: number;
  gpuUsage: number | null;
  gpuMemUsage: number | null;
  gpuMemTotal: number | null;
  netUp: number;
  netDown: number;
}

function formatBytes(bytes: number, decimals = 2) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

export function SystemMonitorWidget() {
  const [stats, setStats] = useState<SystemStats | null>(null);
  const zh = useGardenWidgetLanguage();

  useEffect(() => {
    const unlisten = listen<SystemStats>("system-stats", ({ payload }) => setStats(payload));
    return () => { void unlisten.then(stop => stop()).catch(() => {}); };
  }, []);

  const metrics = [
    { label: "CPU", value: stats?.cpuUsage, max: 100 },
    { label: "GPU", value: stats?.gpuUsage, max: 100 },
    { label: "RAM", value: stats?.memUsage, max: stats?.memTotal, capacity: true },
    { label: "VRAM", value: stats?.gpuMemUsage, max: stats?.gpuMemTotal, capacity: true },
  ];

  return (
    <section className="garden-widget garden-widget--monitor">
      <header><Activity aria-hidden="true" />{zh ? "系统监控" : "System monitor"}</header>
      <div className="garden-widget-metrics">
        {metrics.map(({ label, value, max, capacity }) => {
          const display = value == null ? "—" : capacity ? formatBytes(value, 1) : `${value.toFixed(1)}%`;
          return (
            <div className="garden-widget-metric" key={label}>
              <div><span>{label}</span><strong>{display}</strong></div>
              {value != null
                ? <meter aria-label={label} min={0} max={100} value={max ? Math.min(100, 100 * value / max) : 0} />
                : <div className="garden-widget-empty-meter" aria-hidden="true" />}
              {capacity && max ? <small>{zh ? "总计" : "Total"} {formatBytes(max, 1)}</small> : null}
            </div>
          );
        })}
      </div>
      <footer className="garden-widget-network">
        <span title={zh ? "上传" : "Upload"}><ArrowUp aria-hidden="true" />{stats ? `${formatBytes(stats.netUp, 1)}/s` : "—"}</span>
        <span title={zh ? "下载" : "Download"}><ArrowDown aria-hidden="true" />{stats ? `${formatBytes(stats.netDown, 1)}/s` : "—"}</span>
      </footer>
    </section>
  );
}
