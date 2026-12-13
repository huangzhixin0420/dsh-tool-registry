/**
 * 向量检索走真实 `tool_search` 的端到端契约（进程内，全部 fake）。
 *
 * 覆盖：
 * - 未启用/未配置：目录工具零向量请求，命中与排序与旧版本逐字相同；
 * - 开启后：后台增量 embedding → 后续查询由向量补足关键词零命中、并确定性重排；
 * - 查询为空（浏览目录）：零向量请求；
 * - 向量服务失败：结果与关键词基线逐字相同、日志可观测、公开结构不变；
 * - 激活标记、分页字段不受向量影响。
 *
 * 不联网、不调真实模型：fake embedding 客户端 + 临时目录 VectorStore。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { createScope } from "@deepseek-ai/dsh-scope";

import { installOnAgent, readVectorConfig } from "../index.js";
import { EmbeddingError } from "../lib/embeddings.js";
import { VectorStore, vectorDocument } from "../lib/vector-index.js";
import { VectorSearchCoordinator } from "../lib/vector-search.js";

const SETTINGS = { enabled: true };

function makeTool(name, description) {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => ({ ok: name }),
  };
}

/** 归一化二维向量。 */
function unit(values) {
  const norm = Math.hypot(...values);
  return values.map((value) => value / norm);
}

/**
 * 记录调用的 fake 向量客户端：`vectorOf(text)` 决定语义，所有请求都被记下来。
 * @param {(text: string) => number[]} vectorOf 文本 → 向量（未归一）。
 * @param {{fail?: boolean}} [options] 失败开关。
 */
function makeVectorClient(vectorOf, options = {}) {
  const calls = [];
  const state = { fail: options.fail === true };
  return {
    calls,
    state,
    model: "fake-embed",
    get configured() { return true; },
    async embed(texts) {
      calls.push([...texts]);
      if (state.fail) throw new EmbeddingError("fake embedding 失败");
      return texts.map((text) => unit(vectorOf(String(text))));
    },
  };
}

/** 临时目录里的向量 store + 协调器。 */
function makeCoordinator(client, logger) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-vector-integration-"));
  const store = new VectorStore({ file: path.join(dir, "tool-vectors.json"), model: "fake-embed" });
  const coordinator = new VectorSearchCoordinator({ store, client, logger });
  return { dir, store, coordinator, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function logger() {
  const warnings = [];
  return { warnings, warn: (line) => warnings.push(String(line)) };
}

/**
 * 真实 DSH Scope 上的网关运行时（与 integration.test.js 同型）。
 * 传入 `logs` 时挂一个导出器捕获插件日志（网关用 ctx.logger）。
 */
async function harness({ tools = [], vectorCoordinator, logs, onCatalog } = {}) {
  const ctx = new Context();
  if (Array.isArray(logs) && typeof ctx.logger?.exporter === "function") {
    ctx.logger.exporter({
      colors: 0,
      export: (message) => logs.push(`${message.type}: ${message.args.map(String).join(" ")}`),
    });
  }
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  for (const [name, description] of tools) ctx.tools.register(makeTool(name, description));

  const agent = { id: "vector-agent" };
  const scope = createScope(ctx, agent);
  const fiber = scope.ctx.plugin({
    name: "vector-gateway",
    inject: ["tools", "systemPrompt"],
    apply(agentCtx) {
      const dispose = installOnAgent(agentCtx, SETTINGS, {
        agent,
        ...(vectorCoordinator === undefined ? {} : {
          vectorCoordinator,
          // 旧测试显式关闭安装时主动索引，保留“首次搜索才建索引”的基线；0.7.0
          // 主动索引由下面的独立用例和线上 apply 的 onCatalog 覆盖。
          onCatalog: onCatalog ?? (() => {}),
        }),
        ...(onCatalog === undefined ? {} : { onCatalog }),
      });
      agentCtx.effect(() => dispose, "vector: 清理网关");
    },
  });
  await fiber;

  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });
  const callTool = async (name, args) => {
    const definition = ctx.tools.executable(name, agent, toolSet);
    if (definition === undefined) return undefined;
    return definition.execute(args ?? {}, {
      agent,
      signal,
      callId: "c1",
      rootCallId: "c1",
      name,
      arguments: args ?? {},
      token: Symbol("token"),
      deferContext() {},
      concludeTurn() {},
    });
  };
  return { ctx, agent, toolSet, callTool, fiber };
}

const names = (result) => result.hits.map((hit) => hit.name);

// ============================================================
// 关闭 / 未配置：零请求、行为与旧版逐字相同
// ============================================================

test("未注入协调器（开关关闭）：tool_search 零向量请求，结果与纯关键词一致", async () => {
  const tools = [
    ["read", "Read a UTF-8 text file and return its contents."],
    ["grep", "Search file contents with a regular expression."],
    ["mcp__weibo__weibo_post_status", "Post a new status to Weibo."],
  ];
  const runtime = await harness({ tools });
  const result = await runtime.callTool("tool_search", { query: "read file" });
  assert.deepEqual(names(result), ["read", "grep"]);
  assert.deepEqual(Object.keys(result).sort(), ["hits", "nextOffset", "offset", "total"]);
  assert.deepEqual(Object.keys(result.hits[0]).sort(), ["activated", "description", "name"]);
});

test("协调器已注入但端点未配置：零请求、保留关键词结果、告警一次", async () => {
  const log = logger();
  const client = {
    model: "fake-embed",
    configured: false,
    calls: [],
    async embed() {
      this.calls.push("called");
      throw new Error("不应被调用");
    },
  };
  const runtime = await harness({
    tools: [["read", "Read a UTF-8 text file."]],
    vectorCoordinator: new VectorSearchCoordinator({
      store: new VectorStore({ file: path.join(os.tmpdir(), `tr-unconfigured-${process.pid}.json`), model: "fake-embed" }),
      client,
      logger: log,
    }),
    logger: log,
  });
  const result = await runtime.callTool("tool_search", { query: "read" });
  assert.deepEqual(names(result), ["read"]);
  assert.equal(client.calls.length, 0, "未配置不得产生任何请求");
  assert.ok(log.warnings.some((line) => line.includes("未配置")), "降级必须可观测");
});

// ============================================================
// 开启：慢启动 + 向量补足零命中
// ============================================================

test("开启后：首次搜索触发后台索引（不阻塞），后续查询由向量补足关键词零命中", async () => {
  const log = logger();
  const vectorOf = (text) => {
    const lower = text.toLowerCase();
    if (lower.includes("weibo") || lower.includes("微博")) return [1, 0];
    if (lower.includes("read")) return [0, 1];
    return [Math.SQRT1_2, Math.SQRT1_2];
  };
  const client = makeVectorClient(vectorOf);
  const { coordinator, cleanup } = makeCoordinator(client, log);
  const tools = [
    ["read", "Read a UTF-8 text file and return its contents."],
    ["mcp__weibo__weibo_post_status", "Post a new status to Weibo."],
  ];
  const runtime = await harness({ tools, vectorCoordinator: coordinator });

  // 关键词基线：中文「发微博」不应命中任何工具。
  const baseline = await runtime.callTool("tool_search", { query: "发微博" });
  assert.deepEqual(names(baseline), [], "关键词路径对「发微博」零命中（该工具没有静态词条）");

  // 首次搜索已同步排入索引批次并立即返回（不等待）。
  assert.equal(client.calls.length, 1, "首次搜索只发起索引批次");
  await coordinator.idle();
  assert.equal(coordinator.indexStatus().indexed, 2, "两个工具都完成 embedding");

  // 后续同一查询：向量补足零命中。
  const filled = await runtime.callTool("tool_search", { query: "发微博" });
  assert.deepEqual(names(filled), ["mcp__weibo__weibo_post_status"], "向量结果必须补足关键词零命中");
  assert.equal(filled.total, 1);
  assert.deepEqual(Object.keys(filled.hits[0]).sort(), ["activated", "description", "name"]);

  // 不相关查询仍然只命中相关工具（阈值过滤生效）。
  const unrelated = await runtime.callTool("tool_search", { query: "read" });
  assert.deepEqual(names(unrelated), ["read"]);
  cleanup();
  await runtime.fiber.dispose();
});

test("开启后：向量结果确定性重排关键词命中，且不丢任何关键词命中", async () => {
  const log = logger();
  // read 与查询低相似、grep 与查询高相似：关键词排 read 在前，融合后 grep 反超。
  const vectorOf = (text) => {
    const lower = text.toLowerCase();
    if (lower === "read file") return [1, 0];
    if (lower.startsWith("read")) return [0.6, 0.8];
    if (lower.startsWith("grep")) return [1, 0];
    return [0.5, 0.5];
  };
  const client = makeVectorClient(vectorOf);
  const { coordinator, cleanup } = makeCoordinator(client, log);
  const tools = [
    ["read", "Read a UTF-8 text file and return its contents."],
    ["grep", "Search file contents with a regular expression."],
  ];
  const runtime = await harness({ tools, vectorCoordinator: coordinator });

  const first = await runtime.callTool("tool_search", { query: "read file" });
  assert.deepEqual(names(first), ["read", "grep"], "关键词命中按本地相关性排序（read 名称命中优先）");
  await coordinator.idle();
  const fused = await runtime.callTool("tool_search", { query: "read file" });
  assert.deepEqual(names(fused), ["grep", "read"], "grep 的高相似度必须把它排到最前");
  assert.equal(fused.total, 2, "向量不得删除任何关键词命中");

  // 确定性：同查询重复执行结果一致。
  const again = await runtime.callTool("tool_search", { query: "read file" });
  assert.deepEqual(names(again), names(fused));
  cleanup();
  await runtime.fiber.dispose();
});

test("开启后：空查询浏览目录仍然零向量请求", async () => {
  const log = logger();
  const client = makeVectorClient(() => [1, 0]);
  const { coordinator, cleanup } = makeCoordinator(client, log);
  const runtime = await harness({
    tools: [["read", "Read a UTF-8 text file."], ["grep", "Search file contents."]],
    vectorCoordinator: coordinator,
    logger: log,
  });
  const browsed = await runtime.callTool("tool_search", { query: "" });
  assert.deepEqual(names(browsed), ["grep", "read"]);
  assert.equal(client.calls.length, 0, "浏览目录不得触发向量请求");
  const spaced = await runtime.callTool("tool_search", { query: "   " });
  assert.equal(client.calls.length, 0);
  assert.equal(spaced.total, 2);
  cleanup();
  await runtime.fiber.dispose();
});

// ============================================================
// 失败降级：与关键词基线逐字相同
// ============================================================

test("向量服务失败：tool_search 不失败，结果与关键词基线逐字相同且结构不变", async () => {
  const tools = [
    ["read", "Read a UTF-8 text file and return its contents."],
    ["grep", "Search file contents with a regular expression."],
    ["mcp__weibo__weibo_post_status", "Post a new status to Weibo."],
  ];
  const plain = await harness({ tools });
  const baseline = await plain.callTool("tool_search", { query: "file read", limit: 2 });

  const log = logger();
  const client = makeVectorClient((text) => (text.toLowerCase().includes("weibo") ? [1, 0] : [0, 1]));
  const { coordinator, cleanup } = makeCoordinator(client, log);
  const runtime = await harness({ tools, vectorCoordinator: coordinator });

  // 先用成功客户端建好索引。
  await runtime.callTool("tool_search", { query: "file read" });
  await coordinator.idle();
  assert.equal(coordinator.indexStatus().indexed, 3);

  // 服务开始失败：查询 embedding 失败 → 降级。
  client.state.fail = true;
  const degraded = await runtime.callTool("tool_search", { query: "file read", limit: 2 });
  assert.deepEqual(degraded, baseline, "降级结果必须与纯关键词基线逐字相同");
  assert.ok(log.warnings.some((line) => line.includes("降级")), "失败必须可观测");

  // 同一查询再次失败后熔断：不再重复请求。
  const before = client.calls.length;
  const second = await runtime.callTool("tool_search", { query: "file read", limit: 2 });
  assert.deepEqual(second, baseline);
  const third = await runtime.callTool("tool_search", { query: "file read", limit: 2 });
  assert.deepEqual(third, baseline);
  assert.equal(client.calls.length, before + 1, "第二次失败后熔断，第三次必须零请求");
  cleanup();
  await runtime.fiber.dispose();
});

// ============================================================
// 增量索引经过真实 tool_search
// ============================================================

test("目录新增工具时只 embedding 新工具（增量维护）", async () => {
  const log = logger();
  const client = makeVectorClient(() => [1, 0]);
  const { coordinator, cleanup } = makeCoordinator(client, log);
  const runtime = await harness({
    tools: [["read", "Read a UTF-8 text file."]],
    vectorCoordinator: coordinator,
    logger: log,
  });
  await runtime.callTool("tool_search", { query: "read" });
  await coordinator.idle();
  assert.deepEqual(client.calls, [[vectorDocument({ name: "read", description: "Read a UTF-8 text file." })]], "首次只算目录里已有的工具");

  // 目录里新增一个工具（root 注册，实时目录即时反映）。
  runtime.ctx.tools.register(makeTool("grep", "Search file contents with a regular expression."));
  await runtime.callTool("tool_search", { query: "read" });
  await coordinator.idle();
  assert.deepEqual(client.calls[1], [vectorDocument({ name: "grep", description: "Search file contents with a regular expression." })], "只补新增工具");
  assert.deepEqual(client.calls[2], ["read"], "第二次搜索的查询向量（同一查询串后续会命中缓存）");
  assert.equal(client.calls.length, 3);
  // 第三次搜索：目录与查询都没变 → 既不重复索引，也不重复查询向量。
  await runtime.callTool("tool_search", { query: "read" });
  await coordinator.idle();
  assert.equal(client.calls.length, 3, "索引与查询缓存都必须复用");
  cleanup();
  await runtime.fiber.dispose();
});

// ============================================================
// 配置解析与开关分离
// ============================================================

test("readVectorConfig 默认关闭：开启开关前不存在任何向量运行时的前置条件", () => {
  const defaults = readVectorConfig({});
  assert.equal(defaults.vectorSearch, false);
  assert.equal(defaults.baseURL, "http://127.0.0.1:18888/v1");
  assert.equal(defaults.model, "bge-small-zh-v1.5");
  assert.equal(defaults.preset, "local-bge-small-zh");
  const enabled = readVectorConfig({ vectorSearch: true, vectorBaseURL: "https://api.test/v1" });
  assert.equal(enabled.vectorSearch, true);
  assert.equal(enabled.baseURL, "https://api.test/v1");
  assert.equal(enabled.model, "bge-small-zh-v1.5");
});

test("0.7.0 安装/热重载后主动 retain 当前目录，不等待下一次 tool_search", async () => {
  const tools = [
    ["read", "Read a UTF-8 text file and return its contents."],
    ["pdf", "Render PDF pages as images."],
  ];
  const retained = [];
  const coordinator = {
    retain(entries) { retained.push(entries); },
    async search() { return { status: "index-empty", candidates: [] }; },
  };
  const runtime = await harness({ tools, vectorCoordinator: coordinator, onCatalog: (entries) => retained.push(entries) });
  try {
    assert.equal(retained.length, 1);
    assert.deepEqual(retained[0].map((entry) => entry.name), ["pdf", "read"]);
    assert.equal(retained[0][0].description.length > 0, true);
  } finally {
    await runtime.fiber.dispose();
  }
});
