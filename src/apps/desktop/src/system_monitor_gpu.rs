use std::{collections::HashMap, mem::size_of};
use windows::{
    core::{w, PCWSTR},
    Win32::System::Performance::*,
};

pub(super) struct Sampler {
    query: PDH_HQUERY,
    counter: PDH_HCOUNTER,
}

// PDH handles are process-wide. The monitor moves its exclusive sampler
// between blocking workers and never polls or closes it concurrently.
unsafe impl Send for Sampler {}

impl Sampler {
    pub(super) fn new() -> Option<Self> {
        let mut sampler = Self {
            query: PDH_HQUERY::default(),
            counter: PDH_HCOUNTER::default(),
        };
        unsafe {
            if PdhOpenQueryW(PCWSTR::null(), 0, &mut sampler.query) != 0
                || PdhAddEnglishCounterW(
                    sampler.query,
                    w!(r"\GPU Engine(*)\Utilization Percentage"),
                    0,
                    &mut sampler.counter,
                ) != 0
            {
                return None;
            }
            // Rate counters need two observations before they can report a value.
            PdhCollectQueryData(sampler.query);
        }
        Some(sampler)
    }

    pub(super) fn sample(&mut self) -> Option<f32> {
        unsafe {
            if PdhCollectQueryData(self.query) != 0 {
                return None;
            }
            let mut bytes = 0;
            let mut count = 0;
            if PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                None,
            ) != PDH_MORE_DATA
            {
                return None;
            }
            let mut buffer = vec![
                PDH_FMT_COUNTERVALUE_ITEM_W::default();
                (bytes as usize)
                    .div_ceil(size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>())
            ];
            if PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                Some(buffer.as_mut_ptr()),
            ) != 0
            {
                return None;
            }

            let mut engines = HashMap::<String, f64>::new();
            for item in buffer.iter().take(count as usize) {
                if item.FmtValue.CStatus > 1 || item.szName.is_null() {
                    continue;
                }
                let Ok(name) = item.szName.to_string() else {
                    continue;
                };
                let Some((_, engine)) = name.split_once("_luid_") else {
                    continue;
                };
                let engine = engine.split('#').next().unwrap_or(engine);
                let usage = item.FmtValue.Anonymous.doubleValue;
                if usage.is_finite() && usage >= 0.0 {
                    *engines.entry(engine.to_owned()).or_default() += usage;
                }
            }
            // Sum processes on the same engine, then report the busiest engine
            // across adapters, like the Windows Task Manager summary.
            engines
                .into_values()
                .reduce(f64::max)
                .map(|usage| usage.min(100.0) as f32)
        }
    }
}

impl Drop for Sampler {
    fn drop(&mut self) {
        if !self.query.0.is_null() {
            unsafe { PdhCloseQuery(self.query) };
        }
    }
}
