//! System monitor: periodically collects CPU, memory, network stats and emits
//! "system-stats" event to the frontend.

use serde::Serialize;
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, Networks, RefreshKind, System};
use tauri::{AppHandle, Emitter};
use tokio::time::{interval, Duration};

#[cfg(target_os = "windows")]
#[path = "system_monitor_gpu.rs"]
mod windows_gpu;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SystemStats {
    pub cpu_usage: f32,
    pub mem_usage: u64,
    pub mem_total: u64,
    pub gpu_usage: Option<f32>,
    pub gpu_mem_usage: Option<u64>,
    pub gpu_mem_total: Option<u64>,
    pub net_up: u64,
    pub net_down: u64,
}

struct NetSnapshot {
    total_received: u64,
    total_transmitted: u64,
}

fn snapshot_networks(networks: &Networks) -> NetSnapshot {
    let mut total_received = 0u64;
    let mut total_transmitted = 0u64;
    for (_, net) in networks.iter() {
        total_received += net.received();
        total_transmitted += net.transmitted();
    }
    NetSnapshot {
        total_received,
        total_transmitted,
    }
}

pub fn spawn_system_monitor(app: AppHandle) {
    tokio::spawn(async move {
        let mut sys = System::new_with_specifics(
            RefreshKind::nothing()
                .with_cpu(CpuRefreshKind::nothing().with_cpu_usage())
                .with_memory(MemoryRefreshKind::nothing().with_ram()),
        );
        let mut networks = Networks::new_with_refreshed_list();

        // Initial wait + first refresh so CPU usage has a baseline.
        tokio::time::sleep(Duration::from_millis(500)).await;
        sys.refresh_cpu_usage();
        sys.refresh_memory();
        networks.refresh(true);

        let mut prev_net = snapshot_networks(&networks);
        let mut tick = interval(Duration::from_secs(2));
        #[cfg(target_os = "windows")]
        let mut gpu_sampler = windows_gpu::Sampler::new();
        tick.tick().await; // consume first immediate tick

        loop {
            tick.tick().await;

            sys.refresh_cpu_usage();
            sys.refresh_memory();
            networks.refresh(false);

            let cpu_usage = sys.global_cpu_usage();
            let mem_usage = sys.used_memory();
            let mem_total = sys.total_memory();

            let cur_net = snapshot_networks(&networks);
            // bytes per second over the ~2s interval
            let elapsed_secs = 2f64;
            let net_down = ((cur_net
                .total_received
                .saturating_sub(prev_net.total_received)) as f64
                / elapsed_secs) as u64;
            let net_up = ((cur_net
                .total_transmitted
                .saturating_sub(prev_net.total_transmitted)) as f64
                / elapsed_secs) as u64;
            prev_net = cur_net;

            // GPU stats: DXGI/NVML/sysfs/Metal (vendor-agnostic); the
            // nvidia-smi subprocess fallback can block, so run off-thread.
            let gpu_hint = None;
            let gpu_mem =
                tokio::task::spawn_blocking(move || crate::vram_monitor::query_vram(gpu_hint))
                    .await
                    .ok()
                    .flatten();
            #[cfg(target_os = "windows")]
            let gpu_util = {
                let (sampler, usage) = tokio::task::spawn_blocking(move || {
                    let mut sampler = gpu_sampler.or_else(windows_gpu::Sampler::new);
                    let usage = sampler.as_mut().and_then(windows_gpu::Sampler::sample);
                    (sampler, usage)
                })
                .await
                .unwrap_or_default();
                gpu_sampler = sampler;
                usage
            };
            #[cfg(not(target_os = "windows"))]
            let gpu_util = tokio::task::spawn_blocking(move || {
                crate::vram_monitor::query_gpu_utilization(gpu_hint)
            })
            .await
            .ok()
            .flatten();

            let stats = SystemStats {
                cpu_usage,
                mem_usage,
                mem_total,
                gpu_usage: gpu_util,
                gpu_mem_usage: gpu_mem.map(|m| m.used_bytes),
                gpu_mem_total: gpu_mem.map(|m| m.total_bytes),
                net_up,
                net_down,
            };

            // Feed the VRAM tier state machine (High/Normal/Low adaptation).
            if let Some(m) = gpu_mem {
                crate::vram_manager::update_vram_state(m.free_bytes, m.total_bytes);
            }

            if let Err(e) = app.emit("system-stats", &stats) {
                log::warn!("Failed to emit system-stats: {}", e);
            }
        }
    });
}
