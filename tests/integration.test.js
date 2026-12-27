import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { createScope } from "@deepseek-ai/dsh-scope";

import { installOnAgent, readConfig } from "../index.js";
import { DEFAULT_LIMIT, MAX_LIMIT, oneLineSummary } from "../lib/tool-catalog.js";

/** 本插件的标准测试设置：直接安装网关时不传协调器，保持纯本地路径。 */
const SETTINGS = { enabled: true };

function makeTool(name, description = `tool ${name}`, parameters = { type: "object", properties: {} }) {
  return {
    name,
    description,
    parameters,
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => ({ ok: name }),
  };
}

/**
 * 造一个带 root 工具 + agent scope 网关的运行时。
 * @param {object} options - 选项。
 * @param {string[]} [options.rootToolNames] - root 工具名列表。
 * @param {Record<string, string>} [options.descriptions] - 工具名 → 描述。
 * @param {Record<string, object>} [options.parameters] - 工具名 → 参数 JSON Schema。
 * @param {object} [options.llm] - 挂到 ctx 的 llm 服务（用于断言零 LLM 调用）。
 */
async function harness(options = {}) {
  const rootToolNames = options.rootToolNames ?? ["read", "write", "bash"];
  const ctx = new Context();
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  let llmCalls = 0;
  ctx.provide("llm", options.llm ?? {
    stream: () => {
      llmCalls++;
      throw new Error("零 LLM 目录：不得调用 llm.stream");
    },
  });
  for (const name of rootToolNames) {
    ctx.tools.register(makeTool(name, options.descriptions?.[name], options.parameters?.[name]));
  }

  const agent = { id: "a1" };
  const scope = createScope(ctx, agent);
  const fiber = scope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, SETTINGS, { agent });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await fiber;

  const signal = new AbortController().signal;
  const step = async () => {
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
    const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });
    return { toolSet, assembly };
  };
  const callTool = async (name, args, toolSet) => {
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
  return { ctx, agent, scope, step, callTool, llmCalls: () => llmCalls };
}

/** 在 Agent own scope 注册工具，返回注销函数。 */
async function registerOwnTool(agentCtx, name, description) {
  let release;
  const fiber = agentCtx.plugin({
    name: `own-${name}`,
    inject: ["tools"],
    apply(ownCtx) {
      release = ownCtx.tools.register(makeTool(name, description));
    },
  });
  await fiber;
  return () => release();
}

test("catalog 不受 restriction/when 影响，且目录条目来自近者覆盖后的注册全集", async () => {
  const { ctx, agent, step, callTool, scope } = await harness({
    rootToolNames: ["read"],
    descriptions: { read: "inherited read" },
  });
  const releaseOwn = await registerOwnTool(scope.ctx, "read", "own read");
  const { toolSet } = await step();

  const catalog = new Map(ctx.tools.catalog(agent).map((definition) => [definition.name, definition]));
  assert.deepEqual([...catalog.keys()].sort(), ["read", "tool_activate", "tool_search"].sort());
  assert.equal(catalog.get("read")?.description, "own read", "同名 catalog 必须选 own 定义");
  const searched = await callTool("tool_search", { query: "own read" }, toolSet);
  assert.deepEqual(searched.hits.map((hit) => hit.name), ["read"]);
  assert.match(searched.hits[0].description, /own read/);
  assert.equal(ctx.tools.view(agent).visible.has("read"), false, "own 未激活仍由 view 掩蔽");
  releaseOwn();
});

// ============================================================
// readConfig：两个布尔配置字段
// ============================================================

test("readConfig 保留 enabled 与默认 autoMetadata", () => {
  assert.deepEqual(readConfig({ enabled: true }), { enabled: true, autoMetadata: true });
  assert.deepEqual(readConfig(undefined), { enabled: false, autoMetadata: true });
  assert.deepEqual(readConfig(null), { enabled: false, autoMetadata: true });
  assert.deepEqual(readConfig({ enabled: { get: () => true } }), { enabled: true, autoMetadata: true });
});

// 旧配置（0.1.x 的 autoTranslate / summaryLength / defaultLimit）不会让插件崩掉，
// 但输出里绝不展示、绝不使用旧字段——readConfig 返回两个当前配置字段。
test("旧 YAML 残留字段被忽略：不崩、不展示、不使用", () => {
  // 直接读 volatile 引用形态（cordis 传给 apply 的真实形态）。
  const legacy = {
    enabled: { get: () => true },
    autoTranslate: { get: () => true },
    summaryLength: 80,
    defaultLimit: 5,
  };
  const unpacked = readConfig(legacy);
  assert.deepEqual(unpacked, { enabled: true, autoMetadata: true }, "输出必须只含当前两个字段");
  // enabled=false 时旧字段同样不改变结果：插件仍按「停用」处理。
  assert.deepEqual(readConfig({ enabled: false, autoTranslate: true, summaryLength: 1, defaultLimit: 50 }), { enabled: false, autoMetadata: true });
  // 非布尔/缺省 enabled 也回落 false，旧字段救不了它。
  assert.deepEqual(readConfig({ autoTranslate: true }), { enabled: false, autoMetadata: true });
});

// ============================================================
// 分页参数
// ============================================================

test("空查询默认返回前 8 条（offset=0, limit=8）", async () => {
  const names = Array.from({ length: 45 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
  const { step, callTool } = await harness({ rootToolNames: names });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "" }, toolSet);
  assert.equal(result.offset, 0, "默认 offset 必须是 0");
  assert.equal(result.hits.length, 8, "默认 limit 必须是 8");
  assert.equal(result.total, 45);
  assert.equal(result.nextOffset, 8, "还有下一页时 nextOffset 必须是下一页起点");
});

test("limit 非整数时退回默认 8", async () => {
  const names = Array.from({ length: 45 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
  const { step, callTool } = await harness({ rootToolNames: names });
  const { toolSet } = await step();
  // schema 层要求有限的 number：NaN/null/字符串都会被 DSH 校验拒绝；
  // 本测试验证的是「是有限 number 但不是整数」（1.5）的宽容回退。
  const result = await callTool("tool_search", { query: "", limit: 1.5 }, toolSet);
  assert.equal(result.hits.length, 8, "limit=1.5 必须退回默认 8");
});

test("limit 夹紧到 1–20", async () => {
  const names = Array.from({ length: 60 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
  const { step, callTool } = await harness({ rootToolNames: names });
  const { toolSet } = await step();
  const zero = await callTool("tool_search", { query: "", limit: 0 }, toolSet);
  assert.equal(zero.hits.length, 1, "limit=0 必须夹到 1");
  const huge = await callTool("tool_search", { query: "", limit: 999 }, toolSet);
  assert.equal(huge.hits.length, 20, "limit=999 必须夹到 20");
  assert.equal(huge.nextOffset, 20, "60 条第 2 页还有 40 条");
  assert.equal(MAX_LIMIT, 20);
  assert.equal(DEFAULT_LIMIT, 8);
});

test("offset 非负整数，负数退回 0", async () => {
  const names = Array.from({ length: 40 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
  const { step, callTool } = await harness({ rootToolNames: names });
  const { toolSet } = await step();
  // 默认页 8 条：offset=32 是最后一页（32–39 共 8 条），nextOffset 必须为 null。
  const page2 = await callTool("tool_search", { query: "", offset: 32 }, toolSet);
  assert.equal(page2.offset, 32);
  assert.equal(page2.hits.length, 8);
  // 简报契约：nextOffset 显式为「下一页偏移或 null」，末页必须是键存在且值为 null。
  assert.equal("nextOffset" in page2, true, "末页也必须显式携带 nextOffset 键");
  assert.equal(page2.nextOffset, null, "末页 nextOffset 必须显式为 null");
  const negative = await callTool("tool_search", { query: "", offset: -5 }, toolSet);
  assert.equal(negative.offset, 0, "负 offset 必须退回 0");
  const fractional = await callTool("tool_search", { query: "", offset: 2.5 }, toolSet);
  assert.equal(fractional.offset, 0, "非整数 offset 必须退回 0");
});

test("默认页 8 条：非空查询命中溢出时 nextOffset=8 且渲染提示 refine（0.10.0）", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `file_tool_${String(i).padStart(2, "0")}`);
  const { ctx, agent, step, callTool } = await harness({ rootToolNames: names });
  const { toolSet } = await step();
  // ① 默认不带 limit：只返回 8 条（不再顶到旧的 30 条）。
  const result = await callTool("tool_search", { query: "file" }, toolSet);
  assert.equal(result.total, 12, "前置：12 条全部命中");
  assert.equal(result.hits.length, 8, "默认不带 limit 时返回条数必须 = DEFAULT_LIMIT(8)");
  assert.equal(result.hits.length, DEFAULT_LIMIT, "默认页大小必须等于 DEFAULT_LIMIT");
  // ③ 命中数 > 页大小：nextOffset 必须是 8（下一页起点 = 默认页大小）。
  assert.equal(result.nextOffset, 8, "命中 12 > 8 时 nextOffset 必须等于 8");
  // ④ 被截断的查询：footer 保留「N of M」结构，并追加 refine 建议。
  const definition = ctx.tools.view(agent).visible.get("tool_search");
  const text = definition.output.render({ query: "file" }, result).map((b) => b.text ?? "").join("\n");
  assert.match(text, /8 of 12/, "footer 必须保留「N of M」可解析结构");
  assert.match(text, /truncated: refine the query/i, "截断时必须提示优先细化查询");
  assert.match(text, /offset/, "确实需要更宽视图时仍应说明可用 offset 翻页");
  // 空查询（浏览目录）保持原有文案：不出现 refine 建议。
  const browse = await callTool("tool_search", { query: "" }, toolSet);
  const browseText = definition.output.render({ query: "" }, browse).map((b) => b.text ?? "").join("\n");
  assert.match(browseText, /8 of 12/, "浏览目录的 footer 结构不变");
  assert.doesNotMatch(browseText, /refine/i, "空查询浏览不得出现 refine 建议");
});

test("limit=999 被夹到 20 且 nextOffset 为 20（0.10.0 上限收紧）", async () => {
  const names = Array.from({ length: 60 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
  const { step, callTool } = await harness({ rootToolNames: names });
  const { toolSet } = await step();
  const huge = await callTool("tool_search", { query: "", limit: 999 }, toolSet);
  assert.equal(huge.hits.length, MAX_LIMIT, "limit=999 必须夹到 MAX_LIMIT(20)");
  assert.equal(huge.hits.length, 20, "上限必须收到 20 条");
  assert.equal(huge.nextOffset, 20, "60 条按 20 条分页，下一页从 20 开始");
});

test("末页之后 nextOffset 显式为 null 且返回空 hits", async () => {
  const { step, callTool } = await harness({ rootToolNames: ["read"] });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "", offset: 5 }, toolSet);
  assert.deepEqual(result.hits, []);
  assert.equal(result.total, 1);
  assert.equal(result.offset, 5);
  assert.equal("nextOffset" in result, true, "nextOffset 键必须存在（不得键缺省）");
  assert.equal(result.nextOffset, null, "nextOffset 必须显式为 null");
});

// ============================================================
// 稳定排序与本地匹配
// ============================================================

test("空查询按名称稳定排序分页", async () => {
  const { step, callTool } = await harness({ rootToolNames: ["zeta", "alpha", "mike"] });
  const { toolSet } = await step();
  const page1 = await callTool("tool_search", { query: "" }, toolSet);
  assert.deepEqual(page1.hits.map((hit) => hit.name), ["alpha", "mike", "zeta"]);
  const again = await callTool("tool_search", { query: "" }, toolSet);
  assert.deepEqual(again.hits.map((hit) => hit.name), ["alpha", "mike", "zeta"], "重复查询顺序必须一致");
});

test("非空查询按名称/英文描述本地匹配（不区分大小写）", async () => {
  const { step, callTool } = await harness({
    rootToolNames: ["read", "grep", "mcp__weibo__weibo_post_status"],
    descriptions: {
      read: "Read a UTF-8 text file and return its contents.",
      grep: "Search file contents with a regular expression.",
      mcp__weibo__weibo_post_status: "Post a new status to Weibo.",
    },
  });
  const { toolSet } = await step();
  const byName = await callTool("tool_search", { query: "grep" }, toolSet);
  assert.deepEqual(byName.hits.map((hit) => hit.name), ["grep"]);

  const byDesc = await callTool("tool_search", { query: "REGULAR EXPRESSION" }, toolSet);
  assert.deepEqual(byDesc.hits.map((hit) => hit.name), ["grep"], "描述匹配不区分大小写");

  const bySubName = await callTool("tool_search", { query: "weibo_post" }, toolSet);
  assert.deepEqual(bySubName.hits.map((hit) => hit.name), ["mcp__weibo__weibo_post_status"], "名称子串可命中");

  const multi = await callTool("tool_search", { query: "file" }, toolSet);
  assert.deepEqual(multi.hits.map((hit) => hit.name), ["grep", "read"], "多命中按名称稳定排序（grep < read）");
});

test("非空查询按描述单个词命中", async () => {
  const { step, callTool } = await harness({
    rootToolNames: ["read", "bash"],
    descriptions: {
      read: "Read a UTF-8 text file and return its contents.",
      bash: "Run a shell command.",
    },
  });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "shell" }, toolSet);
  assert.deepEqual(result.hits.map((hit) => hit.name), ["bash"]);
});

// ============================================================
// 输出形状
// ============================================================

test("hit 只含 name,description,activated 且描述单行最多 160 字符", async () => {
  const longDesc = "x".repeat(500) + "\nsecond line\n" + "y".repeat(200);
  const { step, callTool } = await harness({
    rootToolNames: ["long"],
    descriptions: { long: longDesc },
  });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "" }, toolSet);
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0];
  assert.deepEqual(Object.keys(hit).sort(), ["activated", "description", "name"], "hit 只能有 name/description/activated");
  assert.equal(hit.name, "long");
  assert.equal(hit.activated, false);
  assert.ok(!hit.description.includes("\n"), "描述必须归一为单行");
  assert.ok(hit.description.length <= 160, `描述最长 160，实际 ${hit.description.length}`);
});

test("tool_search 排除目录工具自身", async () => {
  const { step, callTool } = await harness({ rootToolNames: ["read"] });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "" }, toolSet);
  const names = result.hits.map((hit) => hit.name);
  assert.ok(!names.includes("tool_search"));
  assert.ok(!names.includes("tool_activate"));
});

test("输出不含 indexed、truncated 或 notice", async () => {
  const { step, callTool } = await harness({ rootToolNames: ["read"] });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "read" }, toolSet);
  assert.equal("indexed" in result, false, "indexed 必须删除");
  assert.equal("truncated" in result, false, "truncated 必须删除");
  assert.equal("notice" in result, false, "notice 必须删除");
  assert.equal("reindex" in (await import("../index.js")), false);
});

// ============================================================
// 纯本地：零 LLM、冷目录、动态新增
// ============================================================

test("冷目录、中文查询、动态新增全程零 LLM 调用", async () => {
  const { ctx, step, callTool, llmCalls } = await harness({
    rootToolNames: ["read"],
    descriptions: { read: "Read a UTF-8 text file and return its contents." },
  });
  const { toolSet } = await step();
  // 冷目录中文查询：零 LLM（本地英文描述匹配不上就空，但绝不能去调模型）。
  await callTool("tool_search", { query: "读文件" }, toolSet);
  assert.equal(llmCalls(), 0, "冷目录中文查询不得调用 LLM");

  // 动态新增工具后再检索：仍然零 LLM。
  ctx.tools.register(makeTool("probe", "Probe a remote endpoint over http"));
  await callTool("tool_search", { query: "probe" }, toolSet);
  assert.equal(llmCalls(), 0, "动态新增后检索不得调用 LLM");

  // 空查询浏览也一样。
  await callTool("tool_search", { query: "" }, toolSet);
  assert.equal(llmCalls(), 0, "空查询浏览不得调用 LLM");
});

test("动态新增工具立即出现在目录里", async () => {
  const { ctx, step, callTool } = await harness({ rootToolNames: ["read"] });
  const { toolSet } = await step();
  const before = await callTool("tool_search", { query: "" }, toolSet);
  assert.deepEqual(before.hits.map((hit) => hit.name), ["read"]);
  ctx.tools.register(makeTool("grep", "Search file contents."));
  const after = await callTool("tool_search", { query: "" }, toolSet);
  assert.deepEqual(after.hits.map((hit) => hit.name), ["grep", "read"], "新增工具按名称排序插入目录");
});

test("dshHome 存在时不读写缓存文件（冷目录零 LLM）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  const { step, callTool } = await harnessWithHome(dir);
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "读文件" }, toolSet);
  assert.equal(typeof result.total, "number");
  assert.ok(!fs.existsSync(path.join(dir, "storages", "tool-registry", "catalog.json")), "不得再写 catalog.json 缓存");
});

/** 带 dshHome 的 harness：安装选项多传 dshHome（网关已不再消费它，验证不被破坏）。 */
async function harnessWithHome(dshHome) {
  const ctx = new Context();
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  ctx.tools.register(makeTool("read", "Read a UTF-8 text file and return its contents."));
  const agent = { id: "a1" };
  const scope = createScope(ctx, agent);
  const fiber = scope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, SETTINGS, { dshHome, agent });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await fiber;
  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const callTool = async (name, args) => {
    const definition = ctx.tools.executable(name, agent, toolSet);
    if (definition === undefined) return undefined;
    return definition.execute(args ?? {}, {
      agent, signal, callId: "c1", rootCallId: "c1", name,
      arguments: args ?? {}, token: Symbol("token"), deferContext() {}, concludeTurn() {},
    });
  };
  return { ctx, agent, step: async () => ({ toolSet }), callTool };
}

// ============================================================
// 无命中提示空查询浏览
// ============================================================

test("无命中时提示用空查询浏览目录", async () => {
  const { ctx, agent, step, callTool } = await harness({ rootToolNames: ["read"] });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "zzz_no_such_tool" }, toolSet);
  assert.equal(result.hits.length, 0);
  assert.equal(result.total, 0);
  assert.equal("nextOffset" in result, true, "nextOffset 键必须存在（不得键缺省）");
  assert.equal(result.nextOffset, null, "无命中也必须显式返回 nextOffset=null");
  // 渲染层必须提示空查询浏览：从注册的 definition 拿 output.render。
  const definition = ctx.tools.view(agent).visible.get("tool_search");
  const blocks = definition.output.render({}, result);
  const text = blocks.map((block) => block.text ?? "").join("");
  assert.match(text, /empty query/i, "渲染文本必须提示用空查询浏览");
});

test("空查询分页越界与非空查询无命中的提示必须区分", async () => {
  const { ctx, agent, step, callTool } = await harness({ rootToolNames: ["read"] });
  const { toolSet } = await step();
  const definition = () => ctx.tools.view(agent).visible.get("tool_search");

  // 空查询 + 越界 offset：目录非空（total=1），提示应指向回到第一页，
  // 不能与「无匹配」的提示混同——这不是匹配问题，是翻页越界。
  const over = await callTool("tool_search", { query: "", offset: 99 }, toolSet);
  assert.deepEqual(over.hits, []);
  assert.equal(over.total, 1, "目录本身非空：total 必须还是 1");
  const overText = definition().output.render({}, over).map((b) => b.text ?? "").join("");
  assert.doesNotMatch(overText, /no matching tools/i, "越界提示不得说「无匹配」");
  assert.match(overText, /offset/i, "越界提示必须指向 offset 问题");

  // 非空查询无命中：提示用空查询浏览目录（匹配问题）。
  const noMatch = await callTool("tool_search", { query: "zzz_no_such_tool" }, toolSet);
  const noMatchText = definition().output.render({}, noMatch).map((b) => b.text ?? "").join("");
  assert.match(noMatchText, /no matching tools/i, "无匹配提示保持原语义");
});

// ============================================================
// 激活状态
// ============================================================

test("结果含 activated 标记（已激活的工具）", async () => {
  const { step, callTool } = await harness({ rootToolNames: ["read", "write"] });
  const first = await step();
  await callTool("tool_activate", { names: ["read"] }, first.toolSet);
  const second = await step();
  const result = await callTool("tool_search", { query: "" }, second.toolSet);
  const byName = Object.fromEntries(result.hits.map((h) => [h.name, h.activated]));
  assert.equal(byName.read, true);
  assert.equal(byName.write, false);
});

// ============================================================
// Task 4：真实 tool_search 接入参数 schema（无协调器 = autoMetadata=false 路径）
// ============================================================

/**
 * 能力只写在参数 schema 里：描述刻意不含任何格式词，`format` 的 enum 值
 * `pdf`/`csv` 是唯一能指认能力的字段（design「数据与接口」的生产形状）。
 */
const OFFICE_CONVERT_PARAMETERS = {
  type: "object",
  properties: {
    // title 与属性名同名是真实 MCP/第三方 schema 的常见写法：它不得让
    // `format` / `path` 这些通用参数名重新变成可独立召回的能力词。
    path: { type: "string", title: "Path", description: "Source document path." },
    format: { type: "string", title: "Format", enum: ["pdf", "csv", "docx"] },
  },
};

/** read + office_convert 的最小真实目录；不传协调器，等价 `autoMetadata=false`。 */
function harnessWithSchemaTool() {
  return harness({
    rootToolNames: ["read", "office_convert"],
    descriptions: {
      read: "Read a UTF-8 text file and return line-numbered output.",
      office_convert: "Convert office documents between types.",
    },
    parameters: { office_convert: OFFICE_CONVERT_PARAMETERS },
  });
}

test("schema 独有能力在无协调器路径可被中英文查询命中", async () => {
  const { step, callTool, llmCalls } = await harnessWithSchemaTool();
  const { toolSet } = await step();
  for (const query of ["pdf", "PDF", "csv", "把报告转成pdf", "把表格转成csv"]) {
    const result = await callTool("tool_search", { query }, toolSet);
    assert.ok(
      result.hits.some((hit) => hit.name === "office_convert"),
      `「${query}」必须命中 office_convert，实际=${JSON.stringify(result.hits.map((hit) => hit.name))}`,
    );
  }
  assert.equal(llmCalls(), 0, "schema 本地检索不得调用 LLM");
});

test("schema 命中不改变 hits 形状与描述", async () => {
  const { step, callTool } = await harnessWithSchemaTool();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "pdf" }, toolSet);
  for (const hit of result.hits) {
    assert.deepEqual(Object.keys(hit).sort(), ["activated", "description", "name"]);
  }
  const hit = result.hits.find((item) => item.name === "office_convert");
  assert.ok(hit, "前置：pdf 命中 office_convert");
  assert.equal(hit.description, "Convert office documents between types.", "描述不得拼进 schema 能力词");
  assert.equal(hit.activated, false);
  assert.deepEqual(Object.keys(result).sort(), ["hits", "nextOffset", "offset", "total"]);
});

test("schema 命中后激活与执行链路照旧", async () => {
  const { step, callTool } = await harnessWithSchemaTool();
  const first = await step();
  const found = await callTool("tool_search", { query: "pdf" }, first.toolSet);
  assert.deepEqual(found.hits.map((hit) => hit.name), ["office_convert"]);
  const activated = await callTool("tool_activate", { names: ["office_convert"] }, first.toolSet);
  assert.deepEqual(activated, { activated: ["office_convert"], unknown: [] });
  const second = await step();
  const executed = await callTool("office_convert", { path: "a.docx", format: "pdf" }, second.toolSet);
  assert.deepEqual(executed, { ok: "office_convert" }, "schema 召回的工具必须真正可执行");
});

test("通用参数名不刷目录：format / path 不得独立召回", async () => {
  const { step, callTool } = await harnessWithSchemaTool();
  const { toolSet } = await step();
  for (const query of ["format", "path"]) {
    const result = await callTool("tool_search", { query }, toolSet);
    assert.deepEqual(
      result.hits.map((hit) => hit.name),
      [],
      `泛词「${query}」不得靠 schema 独立召回，实际=${JSON.stringify(result.hits.map((hit) => hit.name))}`,
    );
  }
});

// ============================================================
// 中文检索端到端：tool_search → tool_activate → 实际执行
// ============================================================

/**
 * 用真实目录快照（36 条内置工具）注册 root 工具，覆盖「中文 query 经检索命中后
 * 能激活并真正执行」的完整链路。这是 2026-11-14 hotfix 的核心回归：
 * 此前 matchEntries 只做英文子串匹配，中文 query 一律 0 命中，链路第一步就断。
 */
async function harnessWithRealCatalog() {
  const fixture = JSON.parse(
    fs.readFileSync(new URL("./fixtures/catalog-toolset.json", import.meta.url), "utf8"),
  );
  const ctx = new Context();
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  let llmCalls = 0;
  ctx.provide("llm", {
    stream: () => {
      llmCalls++;
      throw new Error("零 LLM 目录：不得调用 llm.stream");
    },
  });
  const executed = [];
  for (const entry of fixture.entries) {
    ctx.tools.register({
      name: entry.name,
      description: entry.description,
      parameters: { type: "object", properties: {} },
      output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
      execute: async () => {
        executed.push(entry.name);
        return { tool: entry.name };
      },
    });
  }
  const agent = { id: "a1" };
  const scope = createScope(ctx, agent);
  const fiber = scope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, SETTINGS, { agent });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await fiber;
  const signal = new AbortController().signal;
  const step = async () => {
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
    await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });
    return { toolSet };
  };
  const callTool = async (name, args, toolSet) => {
    const definition = ctx.tools.executable(name, agent, toolSet);
    if (definition === undefined) return undefined;
    return definition.execute(args ?? {}, {
      agent, signal, callId: "c1", rootCallId: "c1", name,
      arguments: args ?? {}, token: Symbol("token"), deferContext() {}, concludeTurn() {},
    });
  };
  return { ctx, agent, step, callTool, executed, llmCalls: () => llmCalls };
}

test("中文 query 经 tool_search 命中 → tool_activate → 下一步实际执行（read）", async () => {
  const { agent, ctx, step, callTool, executed, llmCalls } = await harnessWithRealCatalog();
  const first = await step();

  // 1) 中文检索必须命中，且 read 在命中里。
  const search = await callTool("tool_search", { query: "读取文本文件" }, first.toolSet);
  const hitNames = search.hits.map((hit) => hit.name);
  assert.ok(hitNames.includes("read"), `中文检索必须命中 read，实际 ${JSON.stringify(hitNames)}`);
  assert.equal(hitNames[0], "read", "「读取文本文件」的首个命中必须是 read");

  // 2) 命中前 read 不可调用（未激活被 restrict 掩蔽）。
  assert.equal(ctx.tools.executable("read", agent, first.toolSet), undefined, "未激活时 read 必须不可调用");

  // 3) 激活。
  const activated = await callTool("tool_activate", { names: ["read"] }, first.toolSet);
  assert.deepEqual(activated.activated, ["read"]);
  assert.deepEqual(activated.unknown, []);

  // 4) 下一步 read 可见且可实际执行。
  const second = await step();
  assert.ok(ctx.tools.view(agent).visible.has("read"), "激活后 read 必须进入可见集");
  const result = await callTool("read", { file_path: "/tmp/x" }, second.toolSet);
  assert.deepEqual(result, { tool: "read" }, "read 必须真正执行到工具实现");
  assert.deepEqual(executed, ["read"]);

  // 5) 全程零 LLM。
  assert.equal(llmCalls(), 0, "中文检索到执行全链路不得调用 LLM");
});

test("中文 query 命中的候选可激活执行（bash，单候选召回）", async () => {
  const { step, callTool, executed } = await harnessWithRealCatalog();
  const first = await step();
  const search = await callTool("tool_search", { query: "运行终端命令" }, first.toolSet);
  assert.deepEqual(search.hits.map((hit) => hit.name), ["bash"], "「运行终端命令」应只召回 bash");

  await callTool("tool_activate", { names: ["bash"] }, first.toolSet);
  const second = await step();
  const result = await callTool("bash", { command: "true" }, second.toolSet);
  assert.deepEqual(result, { tool: "bash" });
  assert.deepEqual(executed, ["bash"]);
});

test("基准里的 paraphrase 查询也能走完检索 → 激活 → 执行链路", async () => {
  const { step, callTool, executed } = await harnessWithRealCatalog();
  const first = await step();
  // 来自 catalog-queries.json 的 paraphrase 组（自然口语，不是关键词）。
  const search = await callTool("tool_search", { query: "在代码里找一下这个函数在哪用到" }, first.toolSet);
  assert.ok(search.hits.some((hit) => hit.name === "grep"), "paraphrase 必须命中 grep");

  await callTool("tool_activate", { names: ["grep"] }, first.toolSet);
  const second = await step();
  const result = await callTool("grep", { pattern: "x" }, second.toolSet);
  assert.deepEqual(result, { tool: "grep" });
  assert.deepEqual(executed, ["grep"]);
});

test("holdout 查询（未进词表设计）也能走完检索 → 激活 → 执行链路", async () => {
  // 独立 holdout 的说法，验证泛化而非自证：审查者点名的「让他停下来别做了」。
  const { step, callTool, executed } = await harnessWithRealCatalog();
  const first = await step();
  const search = await callTool("tool_search", { query: "让他停下来别做了" }, first.toolSet);
  assert.ok(search.hits.some((hit) => hit.name === "interrupt_agent"), "holdout 说法必须命中 interrupt_agent");

  await callTool("tool_activate", { names: ["interrupt_agent"] }, first.toolSet);
  const second = await step();
  const result = await callTool("interrupt_agent", { agent_id: "a2" }, second.toolSet);
  assert.deepEqual(result, { tool: "interrupt_agent" });
  assert.deepEqual(executed, ["interrupt_agent"]);
});

test("中文检索命中不改 description、不加字段、仍可翻页", async () => {
  const { step, callTool } = await harnessWithRealCatalog();
  const { toolSet } = await step();
  const full = await callTool("tool_search", { query: "搜索文件内容" }, toolSet);
  assert.ok(full.hits.length > 1, "该查询应命中多个候选工具");
  const first = full.hits[0];
  assert.deepEqual(Object.keys(first).sort(), ["activated", "description", "name"], "hit 只含三个字段");
  const snapshot = JSON.parse(
    fs.readFileSync(new URL("./fixtures/catalog-toolset.json", import.meta.url), "utf8"),
  ).entries.find((entry) => entry.name === first.name).description;
  assert.equal(
    first.description,
    oneLineSummary(snapshot),
    "命中描述必须是该工具的真实英文描述（单行化并截断到 160），不得被词表替换",
  );

  // 分页：limit=1 时 nextOffset 指向第 2 条，第二页从第 2 条开始。
  const page1 = await callTool("tool_search", { query: "搜索文件内容", limit: 1 }, toolSet);
  assert.equal(page1.hits.length, 1);
  assert.equal(page1.total, full.hits.length);
  assert.equal(page1.nextOffset, 1);
  const page2 = await callTool("tool_search", { query: "搜索文件内容", limit: 1, offset: 1 }, toolSet);
  assert.equal(page2.hits[0].name, full.hits[1].name, "第二页必须接续同一命中序列");
});

test("动态工具（MCP/第三方）仍按实时名称与描述匹配，不被中文词表影响", async () => {
  const { ctx, step, callTool } = await harnessWithRealCatalog();
  const { toolSet } = await step();
  ctx.tools.register(makeTool("mcp__vendor__doc_reader", "Read a document from the vendor store."));
  const after = await step();

  // 中文词表不得把动态工具拉进命中（它不在静态表里）。
  const cn = await callTool("tool_search", { query: "读取文本文件" }, after.toolSet);
  assert.deepEqual(cn.hits.map((hit) => hit.name), ["read"], "中文命中只应有内置 read");

  // 动态工具自己的英文名称/描述仍然可检索。
  const en = await callTool("tool_search", { query: "vendor" }, after.toolSet);
  assert.deepEqual(en.hits.map((hit) => hit.name), ["mcp__vendor__doc_reader"]);
});

// ============================================================
// 依赖清理
// ============================================================

test("package.json 声明 Task 4 直接依赖的两个 DSH peer（上界覆盖 0.3.x 与 0.4.x）", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const peers = manifest.peerDependencies ?? {};
  // 上界放宽到 <0.5.0：0.2.2-rc.5、0.3.x 与 0.4.x（含 0.4.0-rc.1.unified.1）都满足，且不覆盖 0.2.1-rc.*。
  assert.equal(peers["@deepseek-ai/dsh-llm"], ">=0.2.2-rc.1 <0.5.0");
  assert.equal(peers["@deepseek-ai/dsh-home-paths"], ">=0.2.2-rc.1 <0.5.0");
  assert.equal(peers["@deepseek-ai/dsh-tools"], ">=0.2.2-rc.3.unified.1 <0.5.0");
  // 0.3.0 移除了 executor 概念，插件不再依赖 dsh-tool-executor-native。
  assert.equal("@deepseek-ai/dsh-tool-executor-native" in peers, false,
    "0.3.0 不再依赖 dsh-tool-executor-native");
});

test("审查跟进：package.json 的 dsh.client 声明设置页的客户端模块装载依赖", () => {
  // 3918 隔离 DOM 验证发现：缺 dsh.client.inject 时浏览器 runner 不保证先装载
  // @deepseek-ai/dsh-client-ui-settings（提供 configForms 客户端 Service），
  // client.js apply 在 ctx.configForms.get 处抛 TypeError，plugins.item 从未注册。
  // 与官方设置插件（settings-shell/agent-loop）契约一致：platform=web + inject 含该包。
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const client = manifest.dsh?.client;
  assert.equal(client?.platform, "web");
  assert.ok(Array.isArray(client?.inject), "dsh.client.inject 必须是字符串数组");
  assert.ok(
    client.inject.includes("@deepseek-ai/dsh-client-ui-settings"),
    "dsh.client.inject 必须包含 @deepseek-ai/dsh-client-ui-settings（configForms 服务提供方）",
  );
  // 0.6.0 纯本地页面：只依赖主设置宿主；不再读写凭据，因此 api-remotes
  // 不是装载依赖。声明必须精确，多一个少一个都会让 runner 装载顺序出错。
  assert.deepEqual(client.inject, ["@deepseek-ai/dsh-client-ui-settings"]);
  assert.equal(
    client.inject.includes("@deepseek-ai/dsh-client-ui-plugin-manager"),
    false,
    "迁移到主设置后不应再预载 plugin-manager",
  );
});
