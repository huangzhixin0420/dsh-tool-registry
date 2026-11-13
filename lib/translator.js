/**
 * 工具目录翻译：调用**会话当前使用的模型**把工具描述译成中英双关键词。
 *
 * 为什么需要翻译（实测）：DSH 内置工具的 description 是规范英文，模型却用
 * 中文检索。纯算法跨不过中英鸿沟——「读文件」与 `Read a UTF-8 text file`
 * 没有共同字形。实测零命中率 14/18。
 *
 * 为什么不写死同义词表：那是人工维护，且要随工具增减同步。让模型产出
 * 关键词后，人工维护量降为零——新增工具只需重译新增的那几个。
 *
 * 调用路径（照 `@deepseek-ai/dsh-experimental-auto-review` 的先例）：
 * `ctx.llm.stream({provider, model, system, messages, ...})` + `BlockAssembler`
 * 读流。provider/model 取自当前会话的 request header（`session.requestHeader()`），
 * 即「会话当前使用的模型」。
 *
 * 降级：翻译失败不阻塞检索——退回「只用英文原描述检索」，并在
 * `tool_search` 的返回里如实告知未索引的工具数。
 *
 * @module dsh-tool-registry/translator
 */

import { BlockAssembler } from "@deepseek-ai/dsh-llm";

/** 一次批量翻译最多送多少个工具。 */
export const MAX_BATCH = 30;

/** 翻译用的 system prompt。 */
export const TRANSLATE_SYSTEM = [
  "You build search indexes for tool catalogs.",
  "For each tool you receive, output one JSON object per tool with exactly these fields:",
  '"name" (string, copy the tool name verbatim),',
  '"cnSummary" (string, one short Chinese sentence describing what the tool does and when to use it),',
  '"cnKeywords" (string array, 5 to 10 Chinese search keywords a user might type to find this tool),',
  '"enKeywords" (string array, 5 to 10 English search phrases a user might type to find this tool).',
  "",
  "Keywords must cover the DIFFERENT WAYS A USER WOULD ASK FOR THE TOOL, not just one phrasing.",
  "A file-listing tool needs keywords like 列出文件 / 查找文件 / 文件列表 / find files / list files,",
  "not merely 文件搜索. Include the action verb users would type (列出/创建/搜索/读取/发送), not only the noun.",
  "Do not repeat the tool name verbatim as the only keyword; the name is indexed separately.",
  "Answer with a single JSON array and nothing else.",
].join(" ");

/**
 * 取会话当前的 provider / model。
 * @param {object} agent - Agent 实例。
 * @returns {{provider: string, model: string} | undefined} 当前路由；取不到时 undefined。
 */
export function currentRoute(agent) {
  const header = agent?.session?.requestHeader?.();
  const config = header?.config;
  if (config?.provider === undefined || config?.model === undefined) return undefined;
  return { provider: String(config.provider), model: String(config.model) };
}

/**
 * 构造翻译请求的用户消息。
 * @param {Array<{name: string, description: string}>} tools - 待翻译工具。
 * @returns {string} 消息正文。
 */
export function buildPrompt(tools) {
  const lines = tools.map((tool) => `- name: ${tool.name}\n  description: ${tool.description ?? ""}`);
  return [
    `Translate/search-index these ${tools.length} tools.`,
    "Return a JSON array with one object per tool, in the same order.",
    "",
    ...lines,
  ].join("\n");
}

/**
 * 解析模型返回的 JSON 数组。
 * @param {string} text - 模型输出。
 * @returns {Array<object>} 解析结果；解析失败时返回空数组。
 */
export function parseTranslation(text) {
  const trimmed = String(text ?? "").trim();
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
  if (start === -1 || end === -1 || end <= start) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((item) => item && typeof item.name === "string")
    .map((item) => ({
      name: item.name,
      cnSummary: typeof item.cnSummary === "string" ? item.cnSummary : "",
      cnKeywords: Array.isArray(item.cnKeywords) ? item.cnKeywords.filter((k) => typeof k === "string") : [],
      enKeywords: Array.isArray(item.enKeywords) ? item.enKeywords.filter((k) => typeof k === "string") : [],
    }));
}

/**
 * 读取流里的文本内容。
 *
 * `ctx.llm.stream()` 产出的是 `StreamChunk`：`block-start` / `text-delta` /
 * `block-end` / `finish` 等。文本要等 `block-end` 时从 `block.text` 取
 * （见 `dsh-llm/lib/types/types.d.ts:458-480`）。
 * @param {AsyncIterable<object>} stream - LLM 流。
 * @returns {Promise<string>} 文本。
 */
export async function readText(stream) {
  const assembler = new BlockAssembler();
  let failure;
  for await (const chunk of stream) {
    assembler.push(chunk);
    if (chunk.type === "finish") {
      const reason = chunk.reason;
      if (reason?.kind === "error" || reason?.kind === "aborted") {
        failure = new Error(`tool-registry: 翻译请求以 ${reason.kind} 结束：${reason.failure?.message ?? "未知原因"}`);
      }
      break;
    }
  }
  if (failure) throw failure;
  const blocks = assembler.blocks();
  const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
  return text;
}

/**
 * 批量翻译工具目录。
 * @param {object} options - 选项。
 * @param {object} options.ctx - 插件上下文（需 `ctx.llm`）。
 * @param {object} options.agent - Agent 实例（用于取当前模型与会话 id）。
 * @param {Array<{name: string, description: string}>} options.tools - 待翻译工具。
 * @param {AbortSignal} [options.signal] - 取消信号。
 * @returns {Promise<Array<object>>} 翻译产物；失败时抛出。
 */
export async function translateTools({ ctx, agent, tools, signal }) {
  const route = currentRoute(agent);
  if (route === undefined) {
    throw new Error("tool-registry: 取不到会话当前的模型路由");
  }
  const llm = ctx.get("llm");
  if (llm === undefined) {
    throw new Error("tool-registry: ctx.llm 不可用");
  }
  const options = {
    provider: route.provider,
    model: route.model,
    system: TRANSLATE_SYSTEM,
    // content 必须是**内容块数组**，不能是裸字符串：pi-ai 适配器在
    // assertSupportedHistory() 里对 content 调 `.some()`，传字符串会抛
    // `content.some is not a function`。官方先例见
    // dsh-experimental-auto-review/lib/index.js 的 reviewMessages()。
    messages: [{ role: "user", content: [{ type: "text", text: buildPrompt(tools) }] }],
    temperature: 0,
    ...(agent?.session?.id === undefined ? {} : { sessionId: agent.session.id }),
    ...(signal === undefined ? {} : { signal }),
  };
  const text = await readText(llm.stream(options));
  return parseTranslation(text);
}

/**
 * 把待翻译工具切成不超过 `MAX_BATCH` 的批次。
 * @param {Array<object>} tools - 工具列表。
 * @returns {Array<Array<object>>} 批次列表。
 */
export function chunkTools(tools) {
  const batches = [];
  for (let i = 0; i < tools.length; i += MAX_BATCH) {
    batches.push(tools.slice(i, i + MAX_BATCH));
  }
  return batches;
}
