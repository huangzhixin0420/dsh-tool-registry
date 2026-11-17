/**
 * 后台中文检索元数据生成：严格解析 + DSH 当前会话模型的流式调用。
 *
 * 复用旧 `183e682:lib/translator.js` 的调用先例（`session.requestHeader().config`
 * 路由、内容块数组、`temperature: 0`、`ctx.llm.stream()` + `BlockAssembler`），
 * 但有三处关键差异：
 *
 * - 只产出 `cnSummary` / `cnKeywords`，不产出英文关键词；签名由调用方传入并
 *   逐项绑定，模型必须原样回传，错误签名整批丢弃。
 * - `parseMetadata(text, expected)` 是「整批全有或全无」：额外/未知工具、重复
 *   名称、缺字段、非法关键词等任何一处不合格都返回空数组，不允许部分写入缓存。
 *   代码块外只允许空白；不在代码块里时前后缀文字一律拒绝。
 * - `readText()` 对无 finish / error / aborted / max-tokens 结束的流抛错；传入
 *   `signal` 时即使模型的 async iterable 永不 yield，取消也能让调用方 Promise
 *   立刻 reject（协调器卸载不等待永不完成的流）。
 *
 * 本模块不含缓存、队列或搜索接入；每批最多 30 个工具由协调器切分。
 *
 * @module dsh-tool-registry/metadata-generator
 */

import { BlockAssembler } from "@deepseek-ai/dsh-llm";

/** 模型提示词契约；改动时须递增 `METADATA_PROMPT_VERSION` 使旧签名失效。 */
export const METADATA_SYSTEM = [
  "You build Chinese search indexes for tool catalogs.",
  "For every tool in the user message, output one JSON object with exactly these fields:",
  '"name" (string, copy the tool name verbatim),',
  '"signature" (string, copy the 64-character lowercase hex signature from the user message verbatim),',
  '"cnSummary" (string, one short Chinese sentence describing what the tool does and when to use it),',
  '"cnKeywords" (string array, 5 to 10 short Chinese search phrases a user might type).',
  "",
  "Keywords must cover the DIFFERENT WAYS A USER WOULD ASK FOR THE TOOL,",
  "including the action verb (发布/读取/搜索/创建) and the noun.",
  "Do not output English keywords, tool calls, or any text outside the JSON array.",
  "Output ONLY the JSON array: no markdown, no code fence, no prose before or after it.",
  "Return exactly one object per tool, in the same order as the user message.",
].join(" ");

const SIGNATURE_RE = /^[0-9a-f]{64}$/;
const MAX_NAME_LENGTH = 200;
const MAX_SUMMARY_LENGTH = 500;
const MAX_KEYWORD_LENGTH = 40;
const MAX_KEYWORDS = 32;

/** `String()` 的安全版本：外部数据可能带抛错的 toString / Symbol。 */
function safeText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "";
  }
}

/** 与 MetadataStore 一致的字段校验；模型输出不得绕过缓存的合法性约束。 */
function isValidName(name, expectedName) {
  return typeof name === "string"
    && name === expectedName
    && name.length > 0
    && name.length <= MAX_NAME_LENGTH
    && !name.includes("\0");
}

function isValidSignature(signature, expectedSignature) {
  return typeof signature === "string"
    && signature === expectedSignature
    && SIGNATURE_RE.test(signature);
}

function isValidSummary(summary) {
  return typeof summary === "string"
    && summary.trim().length > 0
    && summary.length <= MAX_SUMMARY_LENGTH
    && !summary.includes("\0");
}

function isValidKeywords(keywords) {
  return Array.isArray(keywords)
    && keywords.length > 0
    && keywords.length <= MAX_KEYWORDS
    && keywords.every((keyword) => typeof keyword === "string"
      && keyword.trim().length > 0
      && keyword.length <= MAX_KEYWORD_LENGTH
      && !keyword.includes("\0"));
}

/**
 * 从模型输出中提取**唯一**的 JSON 数组文本。
 *
 * 允许：裸 JSON 数组（前后空白），或恰好一个 ``` / ```json 代码块（前后空白）。
 * 拒绝：代码块外的解释文字、多个数组、非数组 JSON、无闭合代码块。
 */
function extractArrayText(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/iu.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (fenced && /```/u.test(candidate)) return null;
  if (fenced === null && /```/u.test(candidate)) return null;
  if (!candidate.startsWith("[") || !candidate.endsWith("]")) return null;

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed;
}

/**
 * 严格解析模型返回的元数据。
 *
 * `expected` 是本批次待生成工具 `[{name, signature, description}]`。模型返回的
 * 条目集合必须与 expected 的 `name + signature` 一一对应（顺序任意、不可重复、
 * 不可多不可少）；任何条目字段不合法时返回 `[]`，绝不部分写入。
 *
 * @param {string} text 模型输出文本。
 * @param {Array<{name: string, signature: string, description?: string}>} expected 本批工具。
 * @returns {Array<{name: string, signature: string, cnSummary: string, cnKeywords: string[]}>}
 */
export function parseMetadata(text, expected) {
  if (typeof text !== "string" || !Array.isArray(expected) || expected.length === 0) return [];
  const parsed = extractArrayText(text);
  if (parsed === null || parsed.length !== expected.length) return [];

  const expectedByKey = new Map();
  for (const tool of expected) {
    if (!tool || typeof tool.name !== "string" || typeof tool.signature !== "string") return [];
    const key = `${tool.name}\0${tool.signature}`;
    if (expectedByKey.has(key)) return [];
    expectedByKey.set(key, tool);
  }

  const results = new Map();
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const key = `${safeText(raw.name)}\0${safeText(raw.signature)}`;
    const tool = expectedByKey.get(key);
    if (!tool || results.has(key)) return [];
    if (!isValidName(raw.name, tool.name) || !isValidSignature(raw.signature, tool.signature)) return [];
    if (!isValidSummary(raw.cnSummary) || !isValidKeywords(raw.cnKeywords)) return [];
    results.set(key, {
      name: tool.name,
      signature: tool.signature,
      cnSummary: raw.cnSummary,
      cnKeywords: [...raw.cnKeywords],
    });
  }
  if (results.size !== expectedByKey.size) return [];
  // 按 expected 顺序输出，便于批次结果与队列一一对应。
  return expected.map((tool) => results.get(`${tool.name}\0${tool.signature}`));
}

/**
 * 取会话当前的 provider / model（沿用旧 translator 的 `requestHeader().config`）。
 * @param {object} agent Agent 实例。
 * @returns {{provider: string, model: string} | undefined}
 */
export function currentRoute(agent) {
  let header;
  try {
    header = agent?.session?.requestHeader?.();
  } catch {
    return undefined;
  }
  const config = header?.config;
  if (config?.provider === undefined || config?.provider === null
    || config?.model === undefined || config?.model === null) return undefined;
  let provider;
  let model;
  try {
    provider = String(config.provider);
    model = String(config.model);
  } catch {
    return undefined;
  }
  if (provider.length === 0 || model.length === 0) return undefined;
  return { provider, model };
}

/**
 * 构造模型请求的用户消息；只含工具名、签名和描述，不含参数 schema 或会话内容。
 * @param {Array<{name: string, signature: string, description?: string}>} tools
 * @returns {string}
 */
export function buildMetadataPrompt(tools) {
  const lines = tools.map((tool) => [
    `- name: ${safeText(tool?.name)}`,
    `  signature: ${safeText(tool?.signature)}`,
    `  description: ${safeText(tool?.description).replace(/\s+/gu, " ").trim()}`,
  ].join("\n"));
  return [
    `Generate Chinese search metadata for these ${tools.length} tools.`,
    "Return a JSON array with exactly one object per tool, in the same order.",
    "",
    ...lines,
  ].join("\n");
}

/** 取得 llm 服务；兼容 `ctx.get("llm")` 与直接挂在 `ctx.llm`。 */
function resolveLlm(ctx) {
  try {
    const fromGet = ctx?.get?.("llm");
    if (fromGet && typeof fromGet.stream === "function") return fromGet;
  } catch {
    // 某些 harness 的 get() 对未注入服务会抛错，按缺失处理。
  }
  const direct = ctx?.llm;
  if (direct && typeof direct.stream === "function") return direct;
  throw new Error("dsh-tool-registry: ctx.llm 不可用");
}

/**
 * 读取 LLM 流里的文本内容（真实 `StreamChunk` + `BlockAssembler`）。
 *
 * 与旧 translator 相比额外要求终端 `finish.kind === "stop"`，并支持 AbortSignal
 * 在流永不 yield 时立即放弃等待——卸载路径不能挂在一个永不完成的模型 Promise 上。
 *
 * @param {AsyncIterable<object>} stream LLM 流。
 * @param {AbortSignal} [signal] 取消信号。
 * @returns {Promise<string>}
 */
export function readText(stream, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort = null;
    // 同步阶段就取得唯一迭代器：调用方可能在 readText() 返回后立刻 abort
    // （如 resolveEntries() 后立即 dispose()）。若把 acquire() 放进微任务，
    // abort 回调会先执行且 iterator 仍为 null，随后延迟创建的迭代器无人关闭。
    let iterator = null;
    try {
      iterator = stream?.[Symbol.asyncIterator]?.() ?? null;
    } catch (error) {
      reject(error);
      return;
    }
    if (!iterator) {
      reject(new Error("dsh-tool-registry: LLM 流不可迭代"));
      return;
    }

    const finish = (error, text) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch { /* 忽略 */ }
      }
      if (error) reject(error);
      else resolve(text);
    };

    /** 尽力关闭同一个迭代器；所有异常内部消化。 */
    const closeIterator = () => {
      try {
        const pending = iterator?.return?.();
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch { /* 忽略 */ }
    };

    const abortError = () => new Error("dsh-tool-registry: 元数据生成已取消");
    if (signal?.aborted) {
      closeIterator();
      finish(abortError());
      return;
    }

    const consume = async () => {
      // 显式 next() 循环：for await 会自行再取一次迭代器，对每次返回新对象的
      // AsyncIterable 包装流，abort 关掉的就不是正在消费的那个。
      const assembler = new BlockAssembler();
      let terminal = null;
      while (true) {
        if (settled) return "";
        const step = await iterator.next();
        if (settled) return "";
        if (step.done) break;
        const chunk = step.value;
        if (!chunk || typeof chunk !== "object") throw new Error("dsh-tool-registry: 非法流块");
        assembler.push(chunk);
        if (chunk.type === "finish") {
          terminal = chunk.reason;
          break;
        }
      }
      if (settled) return "";
      if (!terminal || typeof terminal !== "object" || typeof terminal.kind !== "string") {
        throw new Error("dsh-tool-registry: 模型流没有合法终止状态");
      }
      if (terminal.kind !== "stop") {
        const detail = terminal.failure?.message ?? terminal.kind;
        throw new Error(`dsh-tool-registry: 元数据生成以 ${terminal.kind} 结束：${detail}`);
      }
      return assembler.blocks()
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("");
    };

    if (signal) {
      onAbort = () => {
        finish(abortError());
        // iterator 已在同步阶段创建，这里关掉的必然是消费循环用的同一个对象。
        closeIterator();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }

    // 消费循环延迟一个微任务：调用方可能在 readText() 返回后同步 abort
    // （如 resolveEntries() 后立即 dispose()）。abort 先 settle，微任务里的
    // consume() 看到 settled 就直接退出，绝不启动 next()。
    Promise.resolve()
      .then(consume)
      .then((text) => finish(null, text ?? ""), (error) => finish(error));
  });
}

/**
 * 批量生成中文检索元数据。
 *
 * @param {object} options
 * @param {object} options.ctx 插件上下文（`ctx.get("llm")` 或 `ctx.llm`）。
 * @param {object} options.agent Agent 实例（当前模型路由与 session id）。
 * @param {Array<{name: string, signature: string, description?: string}>} options.tools 本批工具。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<Array<{name, signature, cnSummary, cnKeywords}>>}
 * @throws 路由/服务缺失、流失败、模型输出非法时抛错；调用方负责完整捕获。
 */
export async function generateMetadata({ ctx, agent, tools, signal } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  if (signal?.aborted) throw new Error("dsh-tool-registry: 元数据生成已取消");

  const route = currentRoute(agent);
  if (route === undefined) {
    throw new Error("dsh-tool-registry: 取不到会话当前的模型路由 provider/model");
  }
  const llm = resolveLlm(ctx);

  const options = {
    provider: route.provider,
    model: route.model,
    system: METADATA_SYSTEM,
    // pi-ai 适配器对 content 调 .some()：必须是内容块数组，不能是裸字符串。
    messages: [{ role: "user", content: [{ type: "text", text: buildMetadataPrompt(tools) }] }],
    temperature: 0,
    ...(agent?.session?.id === undefined ? {} : { sessionId: agent.session.id }),
    ...(signal === undefined ? {} : { signal }),
  };
  let stream;
  try {
    stream = llm.stream(options);
  } catch (error) {
    throw new Error(`dsh-tool-registry: 启动模型流失败：${error?.message ?? String(error)}`);
  }
  const text = await readText(stream, signal);
  const parsed = parseMetadata(text, tools);
  if (parsed.length !== tools.length) {
    throw new Error("dsh-tool-registry: 模型输出不完整或非法，整批丢弃");
  }
  return parsed;
}
