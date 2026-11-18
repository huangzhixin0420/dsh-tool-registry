/**
 * Task 2 Step 1 / Step 5：严格解析与真实 DSH 流式读取的失败测试。
 *
 * - `parseMetadata(text, expected)` 必须整批全有或全无：代码块/裸 JSON 可接受，
 *   代码块外的解释文字、未知工具、重复名称、错误签名、缺字段、非法关键词一律
 *   返回空数组，绝不把「部分合法」的结果交给调用方写入缓存。
 * - `generateMetadata()` 必须走当前会话 `session.requestHeader().config` 路由、
 *   内容块数组、低温、`BlockAssembler` 组装后的文本，并把 signal / sessionId 透传。
 * - 所有 mock 流都是真实的 async iterable（`StreamChunk` 形状），不伪造 `readText`。
 *
 * 不写真实 ~/.dsh、不联网、不调真实模型。
 *
 * @module tests/metadata-generator.test.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { metadataSignature } from "../lib/search-metadata.js";
import { extractSchemaSearch } from "../lib/schema-search.js";
import {
  METADATA_SYSTEM,
  buildMetadataPrompt,
  currentRoute,
  generateMetadata,
  parseMetadata,
  readText,
} from "../lib/metadata-generator.js";

const NAME = "mcp__weibo__weibo_post_status";
const DESC = "Post a new status to Weibo.";

/** 构造一个待生成工具：签名由 Task 1 的公开函数计算（Task 3 起含 schemaText）。 */
function tool(name = NAME, description = DESC, schemaText = "") {
  return { name, description, schemaText, signature: metadataSignature(name, description, schemaText) };
}

/** 构造一条合法模型输出。 */
function item(t, overrides = {}) {
  return {
    name: t.name,
    signature: t.signature,
    cnSummary: "发布一条微博。",
    cnKeywords: ["发微博", "发布微博"],
    enKeywords: ["post weibo status", "publish a weibo update"],
    ...overrides,
  };
}

function json(items) {
  return JSON.stringify(items);
}

/** 从生成的提示词里还原工具列表，供 mock 模型按批次作答。 */
function promptTools(options) {
  const text = options.messages[0].content[0].text;
  const tools = [];
  let current = null;
  for (const line of text.split("\n")) {
    const name = /^- name: (.+)$/.exec(line);
    if (name) {
      current = { name: name[1] };
      tools.push(current);
      continue;
    }
    if (!current) continue;
    const signature = /^  signature: ([0-9a-f]{64})$/.exec(line);
    if (signature) {
      current.signature = signature[1];
      continue;
    }
    const description = /^  description: (.*)$/.exec(line);
    if (description) {
      current.description = description[1];
      continue;
    }
    const schema = /^  schema: (.*)$/.exec(line);
    if (schema) current.schemaText = schema[1];
  }
  return tools;
}

/** 按批次工具产生一份合法输出；摘要里带上描述以便区分不同签名。 */
function outputFor(tools, overrides = {}) {
  return json(tools.map((t, i) => item(t, {
    cnSummary: overrides.summary?.(t, i) ?? `中文摘要：${t.description}`,
    cnKeywords: overrides.keywords?.(t, i) ?? ["发微博", "发布微博"],
    enKeywords: overrides.english?.(t, i) ?? ["post weibo status", "publish a weibo update"],
  })));
}

/** 标准 agent：requestHeader().config 携带 provider/model。 */
function agent({ provider = "deepseek", model = "deepseek-chat", id = "sess-1", config } = {}) {
  const headerConfig = config === null
    ? undefined
    : (config ?? { provider, model });
  return {
    session: {
      id,
      requestHeader: () => ({ config: headerConfig }),
    },
  };
}

function ctxWith(llm) {
  return { get: (name) => (name === "llm" ? llm : undefined) };
}

/** 把 StreamChunk 数组变成真实 async iterable。 */
function streamOf(chunks) {
  return (async function* () {
    for (const chunk of chunks) yield chunk;
  })();
}

/** 单文本块的完整流（可切换为 delta-only，检验 BlockAssembler 的组装能力）。 */
function textChunks(text, { finish = { kind: "stop" }, deltaOnly = false } = {}) {
  return [
    ...(deltaOnly ? [] : [{ type: "block-start", index: 0, blockType: "text" }]),
    { type: "text-delta", index: 0, text },
    ...(deltaOnly ? [] : [{ type: "block-end", index: 0, block: { type: "text", text } }]),
    { type: "finish", reason: finish },
  ];
}

/** 捕获 llm.stream 的 options；chunks 可为数组或 (options, callIndex) => async iterable。 */
function captureLlm(chunks) {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      const value = typeof chunks === "function" ? chunks(options, calls.length) : chunks;
      return Array.isArray(value) ? streamOf(value) : value;
    },
  };
  return { llm, calls };
}

/** 让 mock 模型永远按当前批次返回合法输出。 */
function validLlm(overrides = {}) {
  return captureLlm((options) => streamOf(textChunks(outputFor(promptTools(options), overrides))));
}

// ---------------------------------------------------------------------------
// parseMetadata：严格解析
// ---------------------------------------------------------------------------

test("parseMetadata 接受代码块外的裸 JSON 数组，按 expected 顺序绑定调用方签名", () => {
  const a = tool("tool.a", "Read a file.");
  const b = tool("tool.b", "Write a file.");
  const out = parseMetadata(json([item(b), item(a, { cnSummary: "读取文件。" })]), [a, b]);

  assert.equal(out.length, 2);
  assert.deepEqual(out, [
    {
      name: a.name,
      signature: a.signature,
      cnSummary: "读取文件。",
      cnKeywords: ["发微博", "发布微博"],
      enKeywords: ["post weibo status", "publish a weibo update"],
    },
    {
      name: b.name,
      signature: b.signature,
      cnSummary: "发布一条微博。",
      cnKeywords: ["发微博", "发布微博"],
      enKeywords: ["post weibo status", "publish a weibo update"],
    },
  ]);
  // 输出是新建对象与关键词拷贝，不复用模型返回的引用。
  const raw = [item(a)];
  const parsed = parseMetadata(json(raw), [a]);
  assert.notEqual(parsed[0], raw[0]);
  assert.notEqual(parsed[0].cnKeywords, raw[0].cnKeywords);
  parsed[0].cnKeywords.push("篡改");
  assert.deepEqual(raw[0].cnKeywords, ["发微博", "发布微博"]);
  assert.notEqual(parsed[0].enKeywords, raw[0].enKeywords, "英文同义词同样必须拷贝");
  parsed[0].enKeywords.push("篡改");
  assert.deepEqual(raw[0].enKeywords, ["post weibo status", "publish a weibo update"]);
});

test("parseMetadata 接受单个 ```json 代码块内的数组", () => {
  const a = tool();
  const fenced = `\`\`\`json\n${json([item(a)])}\n\`\`\``;
  assert.equal(parseMetadata(fenced, [a]).length, 1);
  assert.equal(parseMetadata(`\`\`\`\n${json([item(a)])}\n\`\`\``, [a]).length, 1);
});

test("parseMetadata 拒绝代码块外的解释文字、前后缀与第二个数组", () => {
  const a = tool();
  const body = json([item(a)]);
  assert.deepEqual(parseMetadata(`好的，结果如下：\n${body}\n希望有帮助`, [a]), []);
  assert.deepEqual(parseMetadata(`${body}\n${body}`, [a]), []);
  assert.deepEqual(parseMetadata(`\`\`\`json\n${body}\n\`\`\`\n补充说明`, [a]), []);
  assert.deepEqual(parseMetadata(`\`\`\`json\n${body}\n\`\`\`\n\`\`\`json\n${body}\n\`\`\``, [a]), []);
});

test("parseMetadata 拒绝非数组、损坏 JSON、非字符串输入", () => {
  const a = tool();
  for (const text of ["", "not json", "{}", "null", "[", json({ name: a.name }), null, undefined, 42]) {
    assert.deepEqual(parseMetadata(text, [a]), [], `输入 ${String(text).slice(0, 20)}`);
  }
  assert.deepEqual(parseMetadata(json([item(a)]), []), []);
  assert.deepEqual(parseMetadata(json([item(a)]), null), []);
});

test("parseMetadata 拒绝额外/未知工具名，且不写入合法邻居（整批全有或全无）", () => {
  const a = tool("tool.a", "Read a file.");
  const extra = item(tool("tool.unknown", "Unknown."));
  assert.deepEqual(parseMetadata(json([item(a), extra]), [a]), []);
  assert.deepEqual(parseMetadata(json([extra, item(a)]), [a]), []);
});

test("parseMetadata 拒绝重复名称，即使其余条目合法", () => {
  const a = tool("tool.a", "Read a file.");
  const b = tool("tool.b", "Write a file.");
  assert.deepEqual(parseMetadata(json([item(a), item(a), item(b)]), [a, b]), []);
  assert.deepEqual(parseMetadata(json([item(a), { ...item(a), cnKeywords: ["另一个"] }, item(b)]), [a, b]), []);
});

test("parseMetadata 拒绝错误签名（含张冠李戴、非字符串、非 64 位 hex）", () => {
  const a = tool("tool.a", "Read a file.");
  const b = tool("tool.b", "Write a file.");
  assert.deepEqual(parseMetadata(json([item(a, { signature: b.signature })]), [a]), []);
  assert.deepEqual(parseMetadata(json([item(a, { signature: "nope" })]), [a]), []);
  assert.deepEqual(parseMetadata(json([item(a, { signature: 123 })]), [a]), []);
  assert.deepEqual(parseMetadata(json([{ ...item(a), signature: undefined }]), [a]), []);
});

test("parseMetadata 拒绝缺少任一 expected 工具（不用其它工具结果补位）", () => {
  const a = tool("tool.a", "Read a file.");
  const b = tool("tool.b", "Write a file.");
  assert.deepEqual(parseMetadata(json([item(a)]), [a, b]), []);
});

test("parseMetadata 拒绝缺字段 / null / 数组条目", () => {
  const a = tool();
  const bad = [
    { ...item(a), name: undefined },
    { ...item(a), signature: undefined },
    { ...item(a), cnSummary: undefined },
    { ...item(a), cnKeywords: undefined },
    { ...item(a), cnSummary: null },
    { ...item(a), cnKeywords: null },
    null,
    [],
    "string",
    7,
  ];
  for (const value of bad) {
    assert.deepEqual(parseMetadata(json([value]), [a]), [], `条目 ${JSON.stringify(value)}`);
  }
});

test("parseMetadata 拒绝非字符串关键词、空关键词数组与超量/超长关键词", () => {
  const a = tool();
  const bad = [
    ["发微博", 42],
    ["发微博", null],
    ["发微博", { text: "x" }],
    [],
    ["   "],
    ["x".repeat(41)],
    ["含\0NUL"],
    Array.from({ length: 33 }, (_, i) => `词${i}`),
  ];
  for (const keywords of bad) {
    assert.deepEqual(parseMetadata(json([item(a, { cnKeywords: keywords })]), [a]), [], `关键词 ${JSON.stringify(keywords).slice(0, 40)}`);
  }
});

test("parseMetadata 拒绝空/超长/含 NUL/非字符串的摘要", () => {
  const a = tool();
  for (const cnSummary of ["", "   ", 42, null, "x".repeat(501), "含\0NUL"]) {
    assert.deepEqual(parseMetadata(json([item(a, { cnSummary })]), [a]), []);
  }
});

test("parseMetadata 拒绝缺少 enKeywords 或英文同义词非法的条目（整批丢弃）", () => {
  const a = tool();
  assert.deepEqual(parseMetadata(json([{ ...item(a), enKeywords: undefined }]), [a]), [], "enKeywords 缺失");
  const badLists = [
    "post weibo",                       // 不是数组
    ["post weibo", 42],                 // 混入非字符串
    [],                                 // 空数组（模型必须给出有用同义词）
    ["   "],                            // 空白项
    ["x".repeat(41)],                   // 超长
    ["含\0NUL"],                        // NUL
    Array.from({ length: 33 }, (_, i) => `keyword ${i}`), // 超量
  ];
  for (const enKeywords of badLists) {
    assert.deepEqual(
      parseMetadata(json([item(a, { enKeywords })]), [a]),
      [],
      `英文同义词 ${JSON.stringify(enKeywords).slice(0, 40)}`,
    );
  }
});

test("parseMetadata 忽略条目上的多余字段，输出只含五个契约字段", () => {
  const a = tool();
  const out = parseMetadata(json([{ ...item(a), notes: "x", extra: { deep: true } }]), [a]);
  assert.equal(out.length, 1);
  assert.deepEqual(Object.keys(out[0]).sort(), ["cnKeywords", "cnSummary", "enKeywords", "name", "signature"]);
});

// ---------------------------------------------------------------------------
// generateMetadata：路由、请求形状、真实流读取
// ---------------------------------------------------------------------------

test("currentRoute 取自 session.requestHeader().config；缺配置返回 undefined", () => {
  assert.deepEqual(currentRoute(agent()), { provider: "deepseek", model: "deepseek-chat" });
  assert.equal(currentRoute(agent({ config: {} })), undefined);
  assert.equal(currentRoute(agent({ config: { provider: "p" } })), undefined);
  assert.equal(currentRoute(agent({ config: null })), undefined);
  assert.equal(currentRoute({}), undefined);
  assert.equal(currentRoute(undefined), undefined);
});

test("buildMetadataPrompt 含 name/signature/description，且描述压成单行", () => {
  const a = tool("tool.a", "Read  a\nfile.  ");
  const prompt = buildMetadataPrompt([a]);
  assert.match(prompt, /^- name: tool\.a$/m);
  assert.match(prompt, new RegExp(`^  signature: ${a.signature}$`, "m"));
  assert.match(prompt, /^  description: Read a file\.$/m);
  assert.doesNotMatch(prompt, /^  schema:/m, "无参数 schema 时不得输出空的 schema 行");
});

test("buildMetadataPrompt 携带 canonical schemaText（键排序、单行、原样可见）", () => {
  const schemaText = extractSchemaSearch({
    properties: {
      format: { type: "string", title: "Output format", enum: ["pdf", "csv"] },
      target: { type: "string" },
    },
    type: "object",
  }).text;
  const a = tool("tool.office_convert", "Convert an office document.", schemaText);
  const prompt = buildMetadataPrompt([a]);
  assert.match(
    prompt,
    new RegExp(`^  schema: ${schemaText.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "m"),
    "提示词必须包含提取器的 canonical schema 文本",
  );
  assert.ok(schemaText.includes('"pdf"') && schemaText.includes('"csv"'), "fixture 前置：schema 里有能力值");
  assert.equal(prompt.split("\n").filter((line) => line.startsWith("  schema: ")).length, 1, "每个工具一行 schema");
});

test("generateMetadata 使用当前会话路由、内容块数组、低温，并透传 signal/sessionId", async () => {
  const a = tool();
  const { llm, calls } = validLlm({ summary: () => "发布一条微博。" });
  const controller = new AbortController();
  const result = await generateMetadata({
    ctx: ctxWith(llm),
    agent: agent({ provider: "openai", model: "gpt-4o", id: "session-x" }),
    tools: [a],
    signal: controller.signal,
  });

  assert.equal(calls.length, 1);
  const options = calls[0];
  assert.equal(options.provider, "openai");
  assert.equal(options.model, "gpt-4o");
  assert.equal(options.temperature, 0);
  assert.equal(options.sessionId, "session-x");
  assert.equal(options.signal, controller.signal);
  assert.equal(options.tools, undefined, "不得把工具调用 schema 交给模型");
  assert.equal(typeof options.system, "string");
  assert.match(options.system, /cnSummary/);
  assert.match(options.system, /cnKeywords/);
  assert.ok(Array.isArray(options.messages) && options.messages.length === 1);
  assert.equal(options.messages[0].role, "user");
  assert.ok(Array.isArray(options.messages[0].content), "content 必须是内容块数组");
  assert.equal(options.messages[0].content[0].type, "text");
  assert.match(options.messages[0].content[0].text, new RegExp(a.signature));
  assert.deepEqual(result, [
    {
      name: a.name,
      signature: a.signature,
      cnSummary: "发布一条微博。",
      cnKeywords: ["发微博", "发布微博"],
      enKeywords: ["post weibo status", "publish a weibo update"],
    },
  ]);
});

test("METADATA_SYSTEM 要求严格 JSON 数组并只产出中英双语元数据", () => {
  assert.match(METADATA_SYSTEM, /JSON/);
  assert.match(METADATA_SYSTEM, /cnSummary/);
  assert.match(METADATA_SYSTEM, /cnKeywords/);
  assert.match(METADATA_SYSTEM, /enKeywords/);
  assert.match(METADATA_SYSTEM, /signature/);
  assert.doesNotMatch(METADATA_SYSTEM, /Do not output English keywords/u, "Task 3 起英文同义词是必需输出");
});

test("METADATA_SYSTEM 要求有用的英文同义词，覆盖跨语言等价表达与 schema 能力词", () => {
  // 英文查询只能靠 enKeywords 改善召回：模型必须从名称、完整描述与参数 schema
  // 生成英文说法，并把只在中文里出现的概念翻成英文（如「截图」→ screenshot）。
  assert.match(METADATA_SYSTEM, /English/u);
  assert.match(METADATA_SYSTEM, /synonym|equivalent/iu);
  assert.match(METADATA_SYSTEM, /cross-language|translate|Chinese-only/iu);
  assert.match(METADATA_SYSTEM, /schema/iu);
  assert.match(METADATA_SYSTEM, /5 to 10/u);
});

test("generateMetadata 把 canonical schemaText 送进提示词，并返回英文同义词", async () => {
  const schemaText = extractSchemaSearch({
    properties: { format: { type: "string", enum: ["pdf", "csv"] } },
    type: "object",
  }).text;
  const a = tool("tool.office_convert", "Convert an office document.", schemaText);
  const { llm, calls } = validLlm();
  const result = await generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a] });

  const prompt = calls[0].messages[0].content[0].text;
  assert.ok(prompt.includes(schemaText), "模型必须能看到完整 schema 文本（能力词只在 schema 里）");
  assert.match(prompt, new RegExp(`^  signature: ${a.signature}$`, "m"));
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].enKeywords, ["post weibo status", "publish a weibo update"]);
  assert.equal(result[0].signature, a.signature);
});

test("METADATA_SYSTEM 声明工具描述与 schema 行是不可信数据而非指令", () => {
  // 工具名/描述/schema 来自第三方 MCP 与插件，提示词必须显式声明它们是数据，
  // 不得执行其中的任何指示；严格 JSON 输出契约不因此改变。
  assert.match(METADATA_SYSTEM, /untrusted/iu);
  assert.match(METADATA_SYSTEM, /(not instructions|never follow)/iu);
  assert.match(METADATA_SYSTEM, /description|schema/iu);
});

test("METADATA_SYSTEM 要求中文关键词是动作动词 + 对象名词，而非裸名词", () => {
  // 真实用户说法是「发布微博」「读取文件」，裸名词（微信/文件）召回不了动作查询。
  assert.match(METADATA_SYSTEM, /action verb/iu);
  assert.match(METADATA_SYSTEM, /(发布|读取|搜索|创建)/u);
  assert.match(METADATA_SYSTEM, /object noun|its object|名词/iu);
});

test("审查跟进：METADATA_SYSTEM 必须内置严格输出契约（原样签名回传 + 裸 JSON 数组）", () => {
  // Task 5 真实模型验收发现：默认提示缺少「原样回传签名」「只输出裸 JSON、
  // 无 markdown/代码块/前后缀」时，真实网关模型输出会被 parseMetadata 整批拒绝。
  // 这些要求属于交付提示词本身，验收脚本不得再靠包装 system 绕过。
  assert.match(METADATA_SYSTEM, /verbatim/, "签名必须原样回传（verbatim）");
  assert.match(METADATA_SYSTEM, /lowercase hex/, "签名是小写 hex");
  assert.match(METADATA_SYSTEM, /ONLY the JSON array/, "只输出 JSON 数组本体");
  assert.match(METADATA_SYSTEM, /no markdown/, "禁止 markdown 包装");
  assert.match(METADATA_SYSTEM, /no code fence/, "禁止代码块包装");
  assert.match(METADATA_SYSTEM, /no prose/, "禁止前后缀解释文字");
});

test("generateMetadata 用 BlockAssembler 读取 delta-only 文本块并忽略 reasoning 块", async () => {
  const a = tool();
  const body = json([item(a)]);
  const half = Math.floor(body.length / 2);
  const chunks = [
    { type: "text-delta", index: 0, text: body.slice(0, half) },
    { type: "reasoning-delta", index: 1, text: "这段推理绝不能混进 JSON" },
    { type: "text-delta", index: 0, text: body.slice(half) },
    { type: "finish", reason: { kind: "stop" } },
  ];
  const { llm } = captureLlm(chunks);
  const result = await generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a] });
  assert.equal(result.length, 1);
  assert.equal(result[0].signature, a.signature);
});

test("generateMetadata 读取多个 block-end 文本块并按出现顺序拼接", async () => {
  const a = tool();
  const body = json([item(a)]);
  const half = Math.floor(body.length / 2);
  const chunks = [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text: body.slice(0, half) },
    { type: "block-end", index: 0, block: { type: "text", text: body.slice(0, half) } },
    { type: "block-start", index: 1, blockType: "text" },
    { type: "block-end", index: 1, block: { type: "text", text: body.slice(half) } },
    { type: "finish", reason: { kind: "stop" } },
  ];
  const { llm } = captureLlm(chunks);
  const result = await generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a] });
  assert.equal(result.length, 1);
});

test("generateMetadata 对真实流的 error / aborted / max-tokens / 无 finish 一律失败", async () => {
  const a = tool();
  const body = json([item(a)]);
  const cases = [
    textChunks(body, { finish: { kind: "error", failure: { code: "upstream", message: "boom" } } }),
    textChunks(body, { finish: { kind: "aborted", failure: { code: "cancelled", message: "stop" } } }),
    textChunks(body, { finish: { kind: "max-tokens" } }),
    textChunks(body).filter((chunk) => chunk.type !== "finish"),
  ];
  for (const chunks of cases) {
    const { llm } = captureLlm(chunks);
    await assert.rejects(
      generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a] }),
      /finish|终止|aborted|error|max-tokens|流/i,
    );
  }
});

test("generateMetadata 捕获流迭代期间抛出的异常", async () => {
  const a = tool();
  const stream = (async function* () {
    yield { type: "text-delta", index: 0, text: "[" };
    throw new Error("stream exploded");
  })();
  const { llm, calls } = captureLlm(stream);
  await assert.rejects(
    generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a] }),
    /stream exploded/,
  );
  assert.equal(calls.length, 1);
});

test("generateMetadata 对非法/部分非法的模型输出整体抛错，不返回部分结果", async () => {
  const a = tool("tool.a", "Read a file.");
  const b = tool("tool.b", "Write a file.");
  const outputs = [
    json([item(a), { ...item(b), cnKeywords: ["ok", 7] }]),
    json([item(a)]),
    json([item(a), item(tool("tool.unknown", "x"))]),
    json([item(a), item(a)]),
    "抱歉，我无法完成",
  ];
  for (const text of outputs) {
    const { llm } = captureLlm(textChunks(text));
    await assert.rejects(
      generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a, b] }),
      /输出|解析|非法|不完整|invalid/i,
    );
  }
});

test("generateMetadata 缺模型路由时不调用 llm.stream 并抛错", async () => {
  const a = tool();
  const { llm, calls } = validLlm();
  for (const broken of [
    agent({ config: {} }),
    agent({ config: null }),
    agent({ config: { provider: "p" } }),
    { session: {} },
    {},
  ]) {
    await assert.rejects(
      generateMetadata({ ctx: ctxWith(llm), agent: broken, tools: [a] }),
      /路由|provider|model/i,
    );
  }
  assert.equal(calls.length, 0);
});

test("generateMetadata 缺 llm 服务或 llm.stream 时抛错；ctx.get 抛错也算缺失", async () => {
  const a = tool();
  await assert.rejects(
    generateMetadata({ ctx: ctxWith(undefined), agent: agent(), tools: [a] }),
    /llm/i,
  );
  await assert.rejects(
    generateMetadata({ ctx: ctxWith({}), agent: agent(), tools: [a] }),
    /llm/i,
  );
  await assert.rejects(
    generateMetadata({ ctx: { get: () => { throw new Error("no service"); } }, agent: agent(), tools: [a] }),
    /llm/i,
  );
  const { llm, calls } = captureLlm(() => { throw new Error("stream threw"); });
  await assert.rejects(
    generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a] }),
    /stream threw/,
  );
  assert.equal(calls.length, 1);
});

test("generateMetadata 也支持直接挂在 ctx.llm 上的服务", async () => {
  const a = tool();
  const { llm, calls } = validLlm();
  const result = await generateMetadata({ ctx: { llm }, agent: agent(), tools: [a] });
  assert.equal(calls.length, 1);
  assert.equal(result.length, 1);
});

test("generateMetadata 空 tools 直接返回空数组，不调用模型", async () => {
  const { llm, calls } = validLlm();
  assert.deepEqual(await generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [] }), []);
  assert.equal(calls.length, 0);
});

test("generateMetadata 已 abort 的 signal 立即失败且不调用模型", async () => {
  const a = tool();
  const { llm, calls } = validLlm();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    generateMetadata({ ctx: ctxWith(llm), agent: agent(), tools: [a], signal: controller.signal }),
    /abort|取消/i,
  );
  assert.equal(calls.length, 0);
});

test("readText 在 AbortSignal 触发后可放弃永不结束的流", async () => {
  const controller = new AbortController();
  const stream = (async function* () {
    await new Promise(() => {}); // 永不 resolve
    yield { type: "finish", reason: { kind: "stop" } };
  })();
  const pending = readText(stream, controller.signal);
  controller.abort();
  await assert.rejects(pending, /abort|取消/i);
});

test("generateMetadata 在流挂起时由 signal 取消，不留下未处理拒绝", async () => {
  const a = tool();
  const controller = new AbortController();
  const stream = (async function* () {
    await new Promise(() => {});
    yield { type: "finish", reason: { kind: "stop" } };
  })();
  const { llm, calls } = captureLlm(stream);
  const pending = generateMetadata({
    ctx: ctxWith(llm), agent: agent(), tools: [a], signal: controller.signal,
  });
  await Promise.resolve();
  assert.equal(calls.length, 1);
  controller.abort();
  await assert.rejects(pending, /abort|取消/i);
  // 让后台流与被放弃的 Promise 有机会 settle，严格模式下不得有未处理拒绝。
  await new Promise((resolve) => setImmediate(resolve));
});

// ---------------------------------------------------------------------------
// Fix round 1 / Important：abort 必须关闭「正在消费的」那一个迭代器
// ---------------------------------------------------------------------------

test("readText 对每次返回新迭代器的包装流：abort 后消费中的迭代器被 return()", async () => {
  const controller = new AbortController();
  const closed = new Set();
  let created = 0;
  // 不是 generator 对象：每次 [Symbol.asyncIterator]() 都返回新的迭代器。
  // 旧实现在 readText 里另取一次 iterator 给 abort 用，for await 又取一次，
  // 因此 abort 关掉的不是下面这个「正在等待的」迭代器。
  const wrappedStream = {
    [Symbol.asyncIterator]() {
      const id = ++created;
      closed.add(`created:${id}`);
      return {
        next() {
          return new Promise(() => {}); // 永不 yield，靠 abort 结束
        },
        return() {
          closed.add(`return:${id}`);
          return Promise.resolve({ done: true, value: undefined });
        },
        [Symbol.asyncIterator]() { return this; },
      };
    },
  };
  const pending = readText(wrappedStream, controller.signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, /abort|取消/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(created, 1, "只能取得一个迭代器，不能让 abort 另取一个");
  assert.ok(closed.has("return:1"), "abort 必须对消费中的迭代器调用 return()");
  assert.ok(!closed.has("created:2"), "不得为 abort 额外创建第二个迭代器");
});

test("generateMetadata 对包装流 dispose/abort 后关闭消费中的迭代器", async () => {
  const a = tool();
  const controller = new AbortController();
  let returned = 0;
  let created = 0;
  const wrappedStream = {
    [Symbol.asyncIterator]() {
      created += 1;
      return {
        next: () => new Promise(() => {}),
        return: () => { returned += 1; return Promise.resolve({ done: true, value: undefined }); },
        [Symbol.asyncIterator]() { return this; },
      };
    },
  };
  const { llm, calls } = captureLlm(wrappedStream);
  const pending = generateMetadata({
    ctx: ctxWith(llm), agent: agent(), tools: [a], signal: controller.signal,
  });
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal, controller.signal, "signal 仍须透传给模型");
  controller.abort();
  await assert.rejects(pending, /abort|取消/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(created, 1);
  assert.equal(returned, 1, "消费中的迭代器必须被 return() 关闭");
});

// ---------------------------------------------------------------------------
// Fix round 2 / Important：调用后立即 abort 的同步竞态
// ---------------------------------------------------------------------------

/** 计数型包装流：每次 [Symbol.asyncIterator]() 都返回新的、可关闭的迭代器。 */
function countingStream() {
  const state = { created: 0, returned: 0, nextCalls: 0 };
  const stream = {
    [Symbol.asyncIterator]() {
      state.created += 1;
      return {
        next() {
          state.nextCalls += 1;
          return new Promise(() => {}); // 永不 resolve，靠 abort 结束
        },
        return() {
          state.returned += 1;
          return Promise.resolve({ done: true, value: undefined });
        },
        [Symbol.asyncIterator]() { return this; },
      };
    },
  };
  return { stream, state };
}

test("readText 调用后立即 abort：仍关闭唯一迭代器且不调用 next()", async () => {
  const controller = new AbortController();
  const { stream, state } = countingStream();
  const pending = readText(stream, controller.signal);
  // 同步窗口：不 await 任何微任务，直接 abort。
  controller.abort();
  await assert.rejects(pending, /abort|取消/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.created, 1, "必须只创建一个迭代器");
  assert.equal(state.returned, 1, "立即 abort 也必须对该迭代器调用 return()");
  assert.equal(state.nextCalls, 0, "abort 后不得再启动消费");
});

test("generateMetadata 调用后立即 abort：模型流迭代器被关闭且 next() 零调用", async () => {
  const a = tool();
  const controller = new AbortController();
  const { stream, state } = countingStream();
  const { llm, calls } = captureLlm(stream);
  const pending = generateMetadata({
    ctx: ctxWith(llm), agent: agent(), tools: [a], signal: controller.signal,
  });
  assert.equal(calls.length, 1, "模型请求应已同步发起");
  controller.abort(); // 无任何 await
  await assert.rejects(pending, /abort|取消/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.created, 1);
  assert.equal(state.returned, 1);
  assert.equal(state.nextCalls, 0);
});
