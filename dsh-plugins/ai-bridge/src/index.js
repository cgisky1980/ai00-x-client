/**
 * @ai00-x/dsh-ai-bridge — Ai00-X AI 桥接插件
 *
 * 把 dsh 的 LLM 调用转发给 Ai00-X 桌面客户端的本地 AI 网关：
 *   POST http://127.0.0.1:2100/ai00-internal/llm/v1/chat/completions
 *
 * 网关侧分流（SmartRouter + 本地 RWKV + AI00-API）：
 *   - ai00-auto  → 智能路由（RWKV classify R0-R3 → 本地/远程）；
 *                  编排 worker 内部 id，不再进弹层（去 auto，分流语义保留）
 *   - rwkv-local → 强制本地 RWKV
 *   - ai00-api   → 强制 AI00-API primary 模型
 *   - ai00s:<子模型> → AI00-API 里的具体模型（配置里出现过的会通告给引擎）
 *
 * 本插件只做协议翻译：GenerateOptions ↔ OpenAI chat completions，
 * StreamChunk ↔ OpenAI SSE chunks。业务智能全部在宿主（Rust）侧。
 */

const name = "ai00-x-ai-bridge";
const inject = ["llm"];

/** provider 路由名（dsh 模型选择器里显示为 ai00-x/<model>）。 */
const PROVIDER = "ai00-x";

/** 默认网关地址（Ai00-X 桌面客户端内嵌 Salvo，仅本机监听）。 */
const DEFAULT_BASE_URL = "http://127.0.0.1:2100";
/** 内部 token 环境变量名（与客户端 AI00_S_INTERNAL_TOKEN 约定一致）。 */
const TOKEN_ENV = "AI00_S_INTERNAL_TOKEN";

/** 弹层通告目录（dsh 选模型弹层可见；contextWindow 供引擎压缩预算计算）。
 * ai00-auto 已从弹层移除（去 auto）：主会话钉远端，auto 只作编排 worker 的
 * 内部路由 id——仍可解析（见 INTERNAL_MODELS），网关分流语义保留。 */
const MODELS = [
  { id: "rwkv-local", name: "Ai00-X Local RWKV", contextWindow: 65536 },
  { id: "ai00-api", name: "AI00-API", contextWindow: 128000 },
];

/** 旧入口 id：只做兼容映射，不再通告（存量会话/配置里可能还留着）。 */
const LEGACY_REMOTE = "ai00-salvo";

/** 网关目录下发的 contextWindow 备忘（id → 容量）：resolveModel 必须与
 *  listModels 通告的值一致，否则引擎会按 32k 保守值判定「窗口变小」并拒绝切换。 */
const ADVERTISED_CONTEXT = new Map();

/** 内部保留 id：不在弹层通告，但 resolveModel 需要容量映射
 * （research_worker 经 agentOptions 钉 ai00-auto 走 SmartRouter）。 */
const INTERNAL_MODELS = [
  { id: "ai00-auto", name: "Ai00-X Auto (smart routing)", contextWindow: 128000 },
];

// ---------------------------------------------------------------------------
// GenerateOptions → OpenAI chat completions body
// ---------------------------------------------------------------------------

/** harness Message[]（含 system 独立槽）→ OpenAI messages。 */
function toOpenAiMessages(options) {
  const messages = [];
  if (options.system) {
    messages.push({ role: "system", content: options.system });
  }
  for (const message of options.messages) {
    const texts = [];
    const toolCalls = [];
    const toolResults = [];
    for (const block of message.content ?? []) {
      if (block.type === "text") {
        texts.push(block.text);
      } else if (block.type === "reasoning") {
        // RWKV/网关不回放 reasoning，跳过
      } else if (block.type === "tool-call") {
        toolCalls.push({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: block.arguments },
        });
      } else if (block.type === "tool-result") {
        const content = (block.content ?? [])
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        toolResults.push({
          role: "tool",
          tool_call_id: block.toolCallId,
          content: content || "(no output)",
          isError: block.isError,
        });
      }
    }
    if (message.role === "assistant") {
      messages.push({
        role: "assistant",
        content: texts.join("") || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else {
      // user：text + 展开的 tool results（网关侧按顺序处理）
      if (texts.length > 0 || toolResults.length === 0) {
        messages.push({ role: "user", content: texts.join("") });
      }
      messages.push(...toolResults);
    }
  }
  return messages;
}

/** harness ToolSchema[] → OpenAI function tools。 */
function toOpenAiTools(tools) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? { type: "object", properties: {} },
    },
  }));
}

// ---------------------------------------------------------------------------
// OpenAI SSE → StreamChunk
// ---------------------------------------------------------------------------

/** 逐块解析 SSE 文本流（async generator，产出 data JSON 对象）。
 *
 * 读取失败（连接被重置 / 响应体解码失败，典型信息 `error decoding response body`）
 * 不再向外抛：翻译成一个 SSE error 事件，交给 `translateStream` 的统一传输错误
 * 回灌——错误文案进助手历史、finish 以 error 收尾。外层直接 reject 的话，引擎
 * 只拿到一句无上下文的解码错误（turn 直接判死），模型既看不到原因也无法自纠。
 */
async function* parseSse(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      if (signal?.aborted) throw new Error("aborted");
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of raw.split("\n")) {
          if (line.startsWith("data:")) {
            const data = line.slice(5).trim();
            if (data === "[DONE]") return;
            try {
              yield JSON.parse(data);
            } catch {
              // 忽略残缺行
            }
          }
        }
      }
    }
  } catch (error) {
    // 用户主动取消不当作传输错误（引擎按 signal 处理取消语义）。
    if (signal?.aborted) return;
    yield {
      error: {
        message: `gateway stream interrupted: ${error?.message ?? error}`,
        code: "AI00X_STREAM",
      },
    };
  } finally {
    reader.releaseLock();
  }
}

/**
 * 翻译网关 SSE 流为 harness StreamChunk 序列。
 * 时序遵循 dsh-llm BlockAssembler 协议：
 *   block-start → *-delta… → block-end（终块后统一发）→ usage → finish
 */
async function* translateStream(sseObjects, model, options) {
  const order = [];
  let textBlock = null;
  let reasoningBlock = null;
  // 并行 tool_calls：按 OpenAI 流式 index 分块（一条助手消息可含多个并行
  // 调用——编排「同一条回复并发派发子代理」依赖此；单块合并会把 name 拼成
  // "research_workercode_worker"、arguments 拼成非法 JSON，2026-09-11 实录）。
  // key = call.index；index 缺失的端点按首个 id / 顺序兜底单块。
  const toolBlocks = new Map();
  let flatSeq = 0;
  let pendingUsage = null;
  let pendingFinish = null;
  let eventCount = 0;

  for await (const event of sseObjects) {
    if (process.env.AI00X_BRIDGE_DEBUG) {
      eventCount += 1;
      if (
        eventCount <= 5 ||
        event.error ||
        event.usage ||
        event.finish_reason ||
        typeof event.content === "string" ||
        event.choices
      ) {
        process.stderr.write(
          `[ai00x-bridge] event#${eventCount}: ${JSON.stringify(event).slice(0, 300)}\n`
        );
      }
    }
    if (event.error) {
      // 上游错误形状不统一：可能是对象 `{message,code}`（网关本地失败 / OpenAI 风格），
      // 也可能是裸字符串（远端代理透传，如
      // `{"error":"error sending request for url (https://...)"}`）。
      // 只读 `error.message` 会把字符串型错误退化成无信息的 "gateway error"，
      // 用户与模型都无法据此自纠——这里统一取可读文案。
      const failure =
        typeof event.error === "string"
          ? { message: event.error, code: "AI00X_GATEWAY" }
          : {
              message:
                event.error.message ??
                event.error.code ??
                JSON.stringify(event.error).slice(0, 300),
              code: event.error.code ?? "AI00X_GATEWAY",
            };
      // 错误码沿用事件自带 code（AI00X_STREAM / AI00X_GATEWAY 等），
      // 便于会话日志按来源定位是「网关主动报错」还是「读流中断」；
      // 块序号接在已产出的块之后，避免与已有 block 撞号。
      // 工具调用格式错误不是网络抖动，提示词必须分开写——否则模型会原样
      // 重发同样的坏 JSON，白烧一轮。
      const hint =
        failure.code === "AI00X_TOOL_PARSE"
          ? "这是本地模型输出的工具调用 JSON 不规范（不是网络问题）：请把任务拆小，一次只调一个工具，参数只填必要的简单值后重试；连续两次仍失败就把任务降级为文本交付并说明原因。"
          : undefined;
      yield* yieldTransportError(failure.code ?? "AI00X_GATEWAY", failure, hint, order.length);
      return;
    }
    const choice = event.choices?.[0];
    const delta = choice?.delta;
    // AI00-API 自有格式兼容：顶层 text / reasoning / tool_call 字段（无 choices 包装）
    const flatContent =
      typeof event.text === "string"
        ? event.text
        : typeof event.content === "string"
          ? event.content
          : undefined;
    const flatReasoning = typeof event.reasoning === "string" ? event.reasoning : undefined;
    const flatToolCall = event.tool_call ?? null;
    if (flatReasoning) {
      if (!reasoningBlock) {
        reasoningBlock = { index: order.length, text: "" };
        order.push("reasoning");
        yield { type: "block-start", index: reasoningBlock.index, blockType: "reasoning" };
      }
      reasoningBlock.text += flatReasoning;
      yield {
        type: "reasoning-delta",
        index: reasoningBlock.index,
        text: flatReasoning,
      };
    }
    if (delta?.content || flatContent) {
      const content = delta?.content ?? flatContent;
      if (!textBlock) {
        textBlock = { index: order.length, text: "" };
        order.push("text");
        yield { type: "block-start", index: textBlock.index, blockType: "text" };
      }
      textBlock.text += content;
      yield { type: "text-delta", index: textBlock.index, text: content };
    }
    for (const call of delta?.tool_calls ?? []) {
      // OpenAI 流式：并行调用按 call.index 分流；缺失时按 id，再兜底 0
      const key =
        typeof call.index === "number"
          ? call.index
          : typeof call.id === "string"
            ? `id:${call.id}`
            : 0;
      let tb = toolBlocks.get(key);
      if (!tb) {
        tb = {
          index: order.length,
          id: call.id ?? `call_ai00x_${toolBlocks.size}`,
          name: "",
          arguments: "",
        };
        toolBlocks.set(key, tb);
        order.push(tb.index);
        yield { type: "block-start", index: tb.index, blockType: "tool-call" };
      }
      if (call.id !== undefined) tb.id = call.id;
      if (call.function?.name) {
        tb.name += call.function.name;
        yield {
          type: "tool-call-delta",
          index: tb.index,
          id: tb.id,
          name: tb.name,
          argumentsDelta: "",
        };
      }
      if (call.function?.arguments) {
        const fragment = call.function.arguments;
        tb.arguments += fragment;
        yield {
          type: "tool-call-delta",
          index: tb.index,
          id: tb.id,
          argumentsDelta: fragment,
        };
      }
    }
    // AI00-API 自有格式：tool_call（单数，一次性完整对象）——每个对象独立成块
    if (flatToolCall) {
      const tb = {
        index: order.length,
        id: flatToolCall.id ?? `call_ai00x_flat_${flatSeq++}`,
        name: flatToolCall.name ?? "",
        arguments: flatToolCall.arguments ?? "{}",
      };
      toolBlocks.set(`flat:${tb.index}`, tb);
      order.push(tb.index);
      yield { type: "block-start", index: tb.index, blockType: "tool-call" };
      yield {
        type: "tool-call-delta",
        index: tb.index,
        id: tb.id,
        name: tb.name,
        argumentsDelta: tb.arguments,
      };
    }
    if (event.usage) {
      // R2-8：缓存用量透传（原先只取 prompt/completion，上游的缓存命中数被丢掉）。
      // 各家命名不一，按 OpenAI → DeepSeek → Anthropic 兼容名依次兜底；
      // 供应商未上报时**不带该字段**（引擎侧据此区分「未上报」与「命中 0」）。
      const cached =
        event.usage.prompt_tokens_details?.cached_tokens ??
        event.usage.cached_tokens ??
        event.usage.prompt_cache_hit_tokens ??
        event.usage.cache_read_input_tokens;
      pendingUsage = {
        inputTokens: event.usage.prompt_tokens ?? 0,
        outputTokens: event.usage.completion_tokens ?? 0,
        ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
      };
    }
    const finishReason = choice?.finish_reason ?? event.finish_reason;
    if (finishReason) {
      pendingFinish =
        finishReason === "tool_calls"
          ? { kind: "tool-calls" }
          : finishReason === "length" || finishReason === "max_tokens"
            ? { kind: "max-tokens" }
            : { kind: "stop" };
    }
  }

  // 终块
  if (reasoningBlock) {
    yield {
      type: "block-end",
      index: reasoningBlock.index,
      block: { type: "reasoning", text: reasoningBlock.text },
    };
  }
  if (textBlock) {
    yield {
      type: "block-end",
      index: textBlock.index,
      block: { type: "text", text: textBlock.text },
    };
  }
  // 并行调用逐块收尾（Map 保序 = 首次出现顺序）
  for (const tb of toolBlocks.values()) {
    yield {
      type: "block-end",
      index: tb.index,
      block: {
        type: "tool-call",
        id: tb.id,
        name: tb.name,
        arguments: tb.arguments || "{}",
      },
    };
  }
  if (pendingUsage) {
    yield { type: "usage", usage: pendingUsage };
  }
  const reason = pendingFinish ?? { kind: "stop" };
  if (reason.kind === "stop" && order.length === 0) {
    // 空回合还没吐出任何块：调用方可以安全地整请求重发（见 stream() 的 retryEmpty）。
    if (options?.retryEmpty) throw new EmptyStreamError();
    yield* yieldTransportError(
      "AI00X_EMPTY",
      { message: "gateway returned no content", code: "AI00X_EMPTY" },
      "网关本轮没有返回任何内容（上游可能被截断或异常）。这是服务端抖动，与任务本身无关：请直接就刚才的请求重试一次，不要修改计划或向用户提问。"
    );
    return;
  }
  yield { type: "finish", reason };
}

/** 网关 200 但整轮没有任何内容：空响应可安全重发（尚未产出任何块）。 */
class EmptyStreamError extends Error {
  constructor() {
    super("gateway returned no content");
    this.name = "EmptyStreamError";
  }
}

// ---------------------------------------------------------------------------
// 传输层错误回灌（R2-7）
// ---------------------------------------------------------------------------

/**
 * 网关返回这些状态码时自动重试（抖动不该变成「这一轮失败，等人点继续执行」）。
 *
 * 只覆盖**还没开始出流**的响应：上游 429/5xx 与网关 502 包装（实测
 * `502 {"error":{"code":429,...}}`）。流中途断掉不在此列——重发会重复输出。
 */
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);

/** 自动重试的退避（毫秒）。数组长度 = 自动重试次数，之后才把错误回灌给模型。 */
const RETRY_DELAYS_MS = [800, 2000];

/** 单次退避上限：Retry-After 再大也不让人干等（上游 429 常见 1s）。 */
const RETRY_MAX_DELAY_MS = 5000;

function sleepMs(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/** 本次重试要等多久：Retry-After 头 → 上游文案里的 "retry after N seconds" → 固定退避。 */
export function retryDelayFor(response, attempt, upstreamMessage) {
  const header = response?.headers?.get?.("retry-after");
  const headerSeconds = Number.parseInt(header ?? "", 10);
  if (Number.isFinite(headerSeconds) && headerSeconds > 0) {
    return Math.min(headerSeconds * 1000, RETRY_MAX_DELAY_MS);
  }
  // 网关不会透传 Retry-After 头，只把上游原文塞进 message（实测 "retry after 1 seconds"）。
  const hinted = /retry after\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|seconds?|s\b)?/i.exec(upstreamMessage ?? "");
  if (hinted) {
    const value = Number.parseFloat(hinted[1]);
    const unit = (hinted[2] ?? "seconds").toLowerCase();
    const ms = unit.startsWith("ms") || unit.startsWith("millisecond") ? value : value * 1000;
    return Math.min(Math.max(Math.round(ms), 200), RETRY_MAX_DELAY_MS);
  }
  return RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
}

/**
 * 从网关错误响应里取出上游的 `{code, message}`。
 *
 * 网关会把上游错误序列化进 `error.message`（可能连续嵌套两层字符串），
 * 直接展示整段 JSON 时，人只看到「HTTP 502」——真正该做的动作（充值、
 * 换模型、重试）藏在里面。这里逐层解包，取最内层的 code/message。
 */
export function parseUpstreamFailure(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  let node = parsed;
  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof node === "string") {
      const raw = node;
      try {
        node = JSON.parse(raw);
      } catch {
        return { message: raw };
      }
      continue;
    }
    if (!node || typeof node !== "object") return null;
    if (node.error != null && node.message == null) {
      node = node.error;
      continue;
    }
    const code = node.code != null ? String(node.code) : undefined;
    const message = typeof node.message === "string" ? node.message.trim() : undefined;
    // 有些上游把整个错误 JSON 塞进 message 字符串：继续往里解一层。
    if (message?.startsWith("{")) {
      try {
        node = JSON.parse(message);
        continue;
      } catch {
        // 不是 JSON → 当普通文案用
      }
    }
    if (code || message) return { code, message };
    return null;
  }
  return null;
}

/**
 * 先发一个文本块把错误写进助手消息，再以 error 收尾。
 *
 * 背景（12FA Factor 9「压缩错误回灌」缺口）：此前 bridge 只发
 * finish{kind:'error'}，错误本身不进会话上下文——模型下一轮看不到发生过
 * 什么，无法自纠，只能等看门狗 5 分钟静默兜底。这里把错误作为助手消息正文
 * 落进历史，模型收到下一步提示时即可自行重试。
 *
 * 语义不变：finish 仍以 kind:'error' 收尾（失败判定、UI 表现、看门狗链路
 * 都不受影响），只是额外多了一段可被模型读到的正文。
 */
function* yieldTransportError(code, failure, hint, index = 0) {
  const text = [
    `【上游传输错误 · ${code}】${failure.message}`,
    hint ??
      "这是网络/服务端的临时抖动，与任务本身无关：请直接就刚才的请求重试一次——不要修改计划、不要向用户提问、不要放弃当前步骤。若连续两次仍失败，再向用户说明情况并停下。",
  ].join("\n");
  yield { type: "block-start", index, blockType: "text" };
  yield { type: "text-delta", index, text };
  yield { type: "block-end", index, block: { type: "text", text } };
  yield { type: "finish", reason: { kind: "error", failure } };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

class Ai00XAdapter {
  constructor(options) {
    this.options = options;
  }

  providerInfo(provider) {
    return { id: provider, name: "Ai00-X" };
  }

  providerRetryPolicy() {
    // 默认重试策略（undefined = 使用 dsh 默认值）
    return undefined;
  }

  /**
   * 引擎 adapter 契约：本路由自有的图片计价。
   *
   * 必须显式实现——引擎在切换模型做上下文压缩时会直接调用
   * `adapter.imageRequestPricing(...)`，缺方法会抛
   * `is not a function` 并让整个回合失败（MODEL_SWITCH_COMPACTION_FAILED）。
   * 返回 undefined = 不声明自有计价，交给引擎中性估算。
   */
  imageRequestPricing(_provider, _model) {
    return undefined;
  }

  /** 引擎 adapter 契约：请求图片投影（默认保留归一化尺寸与字节数）。 */
  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes };
  }

  async listModels() {
    const base = MODELS.map((model) => ({
      provider: PROVIDER,
      id: model.id,
      name: model.name,
      inputModalities: ["text"],
      contextWindow: model.contextWindow,
    }));
    // 合并网关下发的具体模型目录（ai00s:/gguf-local:/自定义 id——讨论
    // 通道同源），dsh 模型选择器可见可选；拉不到时静态目录兜底。
    // 内部保留 id（ai00-auto 等）一律过滤——不进弹层
    try {
      const res = await fetch(`${this.options.baseURL}/ai00-internal/llm/v1/models`);
      if (res.ok) {
        const data = await res.json();
        const knownIds = new Set([...MODELS, ...INTERNAL_MODELS].map((m) => m.id));
        const extra = (data.data ?? [])
          .filter((m) => m.id && !knownIds.has(m.id))
          .map((m) => {
            if (m.contextWindow) ADVERTISED_CONTEXT.set(m.id, m.contextWindow);
            else ADVERTISED_CONTEXT.delete(m.id);
            return {
              provider: PROVIDER,
              id: m.id,
              name: m.name || m.id,
              inputModalities: ["text"],
              ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
            };
          });
        return [...base, ...extra];
      }
    } catch {
      // 网关目录不可达 → 静态兜底
    }
    return base;
  }

  async resolveModel(provider, model) {
    // 未知引用（ai00s:<子模型>/gguf-local:<路径>/自定义 id）原样透传——
    // 网关按 client_factory 同源解析；此前未知 id 静默回落 ai00-auto，
    // 导致执行会话总是走智能路由（与讨论选型不一致）
    const normalized = model === LEGACY_REMOTE ? "ai00-api" : model;
    const known = [...MODELS, ...INTERNAL_MODELS].find((m) => m.id === normalized);
    const id = known ? known.id : normalized;
    const name = known ? known.name : String(normalized ?? "");
    // contextWindow = 引擎压缩预算的容量来源（缺失则压缩对该路由不生效）。
    const isLocal = id.startsWith("local-model:") || id.startsWith("gguf-local:");
    if (isLocal && !ADVERTISED_CONTEXT.has(id)) await this.listModels();
    const fallbackContext = isLocal
      ? undefined
      : id.startsWith("ai00s:") ? 128000 : 32768;
    const contextWindow = known?.contextWindow ?? ADVERTISED_CONTEXT.get(id) ?? fallbackContext;
    return {
      provider,
      id,
      name,
      inputModalities: ["text"],
      ...(contextWindow ? { context: { contextWindow } } : {}),
    };
  }

  async prepareCall(provider, model) {
    const resolved = await this.resolveModel(provider, model);
    return {
      model: resolved,
      stream: (options) => this.stream(options),
    };
  }

  async *stream(options) {
    const { baseURL, token } = this.options;
    const body = {
      model: options.model,
      messages: toOpenAiMessages(options),
      stream: true,
      ...(toOpenAiTools(options.tools)
        ? { tools: toOpenAiTools(options.tools) }
        : {}),
      ...(options.temperature !== undefined
        ? { temperature: options.temperature }
        : {}),
      ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(options.stop && options.stop.length > 0 ? { stop: options.stop } : {}),
    };

    let response;
    let attempt = 0;
    for (;;) {
      try {
        response = await fetch(`${baseURL}/ai00-internal/llm/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-ai00-internal-token": token,
            ...(options.sessionId
              ? { "x-ai00-session-id": String(options.sessionId) }
              : {}),
          },
          body: JSON.stringify(body),
          signal: options.signal,
        });
      } catch (error) {
        yield* yieldTransportError(
          "AI00X_UNREACHABLE",
          {
            message: `Ai00-X gateway unreachable (${baseURL}): ${error.message}. Is the Ai00-X desktop client running?`,
            code: "AI00X_UNREACHABLE",
          },
          "本地 AI 网关（Ai00-X 客户端内嵌服务）暂时连不上。若你正在桌面客户端里运行，这通常是瞬时的：请直接就刚才的请求重试一次；若连续两次仍失败，再向用户说明并停下。"
        );
        return;
      }

      if (response.ok) {
        try {
          yield* translateStream(parseSse(response.body, options.signal), options.model, {
            retryEmpty: attempt < RETRY_DELAYS_MS.length && !options.signal?.aborted,
          });
          return;
        } catch (error) {
          // 200 但整轮空内容：还没产出任何块，退避后整请求重发。
          if (error instanceof EmptyStreamError && !options.signal?.aborted) {
            await sleepMs(RETRY_DELAYS_MS[attempt], options.signal);
            if (options.signal?.aborted) return;
            attempt += 1;
            continue;
          }
          throw error;
        }
      }

      const text = await response.text().catch(() => "");
      // 网关常把上游错误再包一层（实测 `502 {"error":{"message":"{\"code\":402,...}"}}`）：
      // 直接把上游 message 当失败文案，动作才看得懂（充值 / 换模型 / 等）。
      const upstream = parseUpstreamFailure(text);
      // 余额/权限类上游错误重试没有意义：重发只会继续被拒。
      const upstreamBlocked =
        upstream?.code === "401" || upstream?.code === "402" || upstream?.code === "403";
      // 429 / 5xx 尚未出流，重发不会重复输出：自动退避重试，别把一次抖动
      // 变成「这一轮失败 → 通知 → 人点继续执行」。
      if (
        !upstreamBlocked &&
        RETRYABLE_HTTP_STATUS.has(response.status) &&
        attempt < RETRY_DELAYS_MS.length &&
        !options.signal?.aborted
      ) {
        await sleepMs(retryDelayFor(response, attempt, upstream?.message), options.signal);
        if (options.signal?.aborted) return;
        attempt += 1;
        continue;
      }

      yield* yieldTransportError(
        upstream?.code ? `AI00X_UPSTREAM_${upstream.code}` : "AI00X_HTTP",
        {
          message: `Ai00-X gateway HTTP ${response.status}: ${upstream?.message ?? text.slice(0, 500)}`,
          code: upstream?.code ? `AI00X_UPSTREAM_${upstream.code}` : "AI00X_HTTP",
          status: response.status,
        },
      );
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Cordis 插件入口
// ---------------------------------------------------------------------------

function apply(ctx, config) {
  const baseURL = config?.baseURL ?? DEFAULT_BASE_URL;
  const token = process.env[TOKEN_ENV] ?? "";
  if (!token) {
    ctx.logger.warn(
      `${name}: ${TOKEN_ENV} not set; gateway auth will fail unless the host uses its default token`
    );
  }

  const adapter = new Ai00XAdapter({ baseURL, token });
  ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.logger.info(`${name}: registered provider "${PROVIDER}" -> ${baseURL}`);
}

export { name, inject, apply };
