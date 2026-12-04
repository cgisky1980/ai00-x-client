//! Replay paired requests through the desktop inference pool. Run once per bucket setting.
use ai00_x_desktop_lib::rwkv_llm::{InferenceEvent, init_engine_internal, pool_infer};
use rwkv_rsv::tokenizer::Tokenizer;
use std::error::Error;

struct Trace;
impl log::Log for Trace {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, r: &log::Record) {
        let line = r.args().to_string();
        if line.contains("prefill_") || line.contains("[VRAM]") {
            println!("{line}");
        }
    }
    fn flush(&self) {}
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    log::set_logger(&Trace).unwrap();
    log::set_max_level(log::LevelFilter::Info);
    let vocab = std::env::var("VOCAB_JSON")?;
    let tokenizer = Tokenizer::new(&std::fs::read_to_string(&vocab)?)?;
    let material = std::fs::read_to_string(std::env::var("PREFILL_MATERIAL")?)?;
    init_engine_internal(None, Some(std::env::var("MODEL_PATH")?), Some(vocab)).await?;
    let rounds: usize = std::env::var("PREFILL_ROUNDS")
        .unwrap_or_else(|_| "6".into())
        .parse()?;
    for rep in 0..=rounds {
        for (case, lengths) in [
            ("tail", [897, 865]),
            ("edge", [898, 865]),
            ("full", [1537, 1537]),
            ("park", [1701, 897]),
        ] {
            let mut prompts = Vec::new();
            for (slot, target) in lengths.into_iter().enumerate() {
                let prefix = if slot == 0 {
                    "User: 请总结材料。"
                } else {
                    "User: 从材料中提取三个要点。"
                };
                let mut prompt = prefix.to_string();
                let suffix = "\n\nAssistant: ";
                let mut count = tokenizer
                    .encode(format!("{prompt}{suffix}").as_bytes())?
                    .len();
                for line in material.lines().filter(|s| !s.is_empty()).cycle().take(500) {
                    let candidate = format!("{prompt}{line}{suffix}");
                    let next = tokenizer.encode(candidate.as_bytes())?.len();
                    if next >= target {
                        break;
                    }
                    prompt.push_str(line);
                    count = next;
                }
                // Each separated ASCII word grows the RWKV prompt by one token.
                while count < target {
                    prompt.push_str(" x");
                    count = tokenizer
                        .encode(format!("{prompt}{suffix}").as_bytes())?
                        .len();
                }
                prompt.push_str(suffix);
                prompts.push(prompt);
            }
            println!("start rep={rep} case={case}");
            let mut streams = Vec::new();
            for prompt in prompts {
                let rx = pool_infer(
                    prompt,
                    1,
                    1.0,
                    1,
                    0.0,
                    0.0,
                    1.0,
                    None,
                    None,
                    true,
                    false,
                    String::new(),
                )
                .await?;
                streams.push(rx);
            }
            for mut rx in streams {
                // Await both completions before starting the next group.
                loop {
                    match tokio::time::timeout(std::time::Duration::from_secs(120), rx.recv())
                        .await?
                    {
                        Some(InferenceEvent::Done {
                            input_tokens,
                            output_tokens,
                            ..
                        }) => {
                            println!(
                                "replay rep={rep} case={case} input={input_tokens} generated={output_tokens}"
                            );
                            break;
                        }
                        Some(InferenceEvent::Token(_)) => (),
                        Some(InferenceEvent::Error(e)) => return Err(e.into()),
                        _ => return Err("request closed before completion".into()),
                    }
                }
            }
        }
    }
    Ok(())
}
