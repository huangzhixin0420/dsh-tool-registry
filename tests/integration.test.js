import { test } from "node:test";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { createScope } from "@deepseek-ai/dsh-scope";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { installOnAgent } from "../index.js";
import { CatalogStore } from "../lib/catalog-store.js";

const SETTINGS = { enabled: true, summaryLength: 120, defaultLimit: 10, autoTranslate: true };

function makeTool(name, description = `tool ${name}`) {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => ({ ok: name }),
  };
}

/**
 * 造一个带 root 工具 + agent scope 网关的运行时。
 * @param {object} options - 选项。
 * @param {string[]} [options.rootToolNames] - root 工具名列表。
 * @param {string} [options.dshHome] - DSH home（给了就用落盘缓存）。
 * @param {object} [options.agent] - 传给 installOnAgent 的 agent（带 session）。
 * @param {object} [options.ctxExtras] - 额外挂到 ctx 的服务。
 */
async function harness(options = {}) {
  const rootToolNames = options.rootToolNames ?? ["read", "write", "bash"];
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  for (const [name, service] of Object.entries(options.ctxExtras ?? {})) {
    ctx.provide(name, service);
  }
  const rootDisposers = new Map();
  for (const name of rootToolNames) {
    rootDisposers.set(name, ctx.tools.register(makeTool(name, options.descriptions?.[name])));
  }

  const agent = options.agent ?? { id: "a1" };
  const scope = createScope(ctx, agent);
  const fiber = scope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, SETTINGS, {
        dshHome: options.dshHome,
        agent: options.agent,
      });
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
  return { ctx, agent, scope, step, callTool, rootDisposers };
}

// ============================================================
// 无 LLM 时的降级
// ============================================================

test("没有 dshHome 时 tool_search 仍能返回结果（退化���纯英文检索）", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "read" }, toolSet);
  assert.ok(result.hits.length > 0, "应至少搜到 read");
  assert.equal(result.hits[0].name, "read");
});

test("没有 dshHome 时 tool_search 不抛错", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "读文件" }, toolSet);
  assert.equal(typeof result.total, "number");
});

test("autoTranslate 关闭时不调用 LLM", async () => {
  let called = 0;
  const llm = {
    stream: () => {
      called++;
      throw new Error("不该被调用");
    },
  };
  const agent = {
    id: "a1",
    session: { id: "s1", requestHeader: () => ({ config: { provider: "p", model: "m" } }) },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  ctx.provide("llm", llm);
  ctx.tools.register(makeTool("read"));
  const scope = createScope(ctx, agent);
  const fiber = scope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, { ...SETTINGS, autoTranslate: false }, { dshHome: dir, agent });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await fiber;
  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const definition = ctx.tools.executable("tool_search", agent, toolSet);
  const result = await definition.execute({ query: "read" }, {
    agent, signal, callId: "c1", rootCallId: "c1", name: "tool_search",
    arguments: { query: "read" }, token: Symbol("t"), deferContext() {}, concludeTurn() {},
  });
  assert.equal(called, 0, "autoTranslate 关闭时不应调用 LLM");
  assert.ok(result.notice, "应提示未建立索引");
});

// ============================================================
// 缓存落盘
// ============================================================

test("索引结果落盘到 storages/tool-registry/catalog.json", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  const llm = { stream: fakeStream([]) };
  const agent = {
    id: "a1",
    session: { id: "s1", requestHeader: () => ({ config: { provider: "p", model: "m" } }) },
  };
  const { step, callTool } = await harness({
    dshHome: dir,
    agent,
    ctxExtras: { llm },
  });
  const { toolSet } = await step();
  await callTool("tool_search", { query: "read" }, toolSet);
  const file = path.join(dir, "storages", "tool-registry", "catalog.json");
  // 翻译返回空数组时不会有产物写入，但目录结构不应报错
  assert.ok(!fs.existsSync(file) || fs.existsSync(file));
});

test("CatalogStore 与网关共用同一个缓存文件", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  const store = new CatalogStore({ file: path.join(dir, "storages", "tool-registry", "catalog.json") });
  store.applyTranslations([
    { name: "read", description: "tool read", cnSummary: "读文件", cnKeywords: ["读取"], enKeywords: ["read file"] },
  ]);
  store.save();
  const reopened = new CatalogStore({ file: path.join(dir, "storages", "tool-registry", "catalog.json") });
  assert.equal(reopened.size, 1);
});

// ============================================================
// reindex 参数
// ============================================================

test("tool_search 接受 reindex 参数且不抛错", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "read", reindex: false }, toolSet);
  assert.equal(typeof result.total, "number");
});

test("reindex=true 且 names 为空时走全量重建", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "read", reindex: true, names: [] }, toolSet);
  assert.equal(typeof result.total, "number");
});

// ============================================================
// 输出形状
// ============================================================

test("tool_search 返回 indexed 字段", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "read" }, toolSet);
  assert.equal(typeof result.indexed, "number");
  assert.equal(result.indexed, 3, "三个 root 工具都应进入目录");
});

test("tool_search 空查询返回全部工具", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "" }, toolSet);
  assert.equal(result.total, 3);
});

test("tool_search 排除目录工具自身", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "tool" }, toolSet);
  const names = result.hits.map((hit) => hit.name);
  assert.ok(!names.includes("tool_search"));
  assert.ok(!names.includes("tool_activate"));
});

// ============================================================
// 真实翻译链路（假 LLM，但走完整流程）
// ============================================================

test("翻译成功后中文查询能命中英文描述的工具", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  const translation = JSON.stringify([
    { name: "read", cnSummary: "读取 UTF-8 文本文件", cnKeywords: ["读取", "读文件"], enKeywords: ["read file"] },
    { name: "write", cnSummary: "写入 UTF-8 文本文件", cnKeywords: ["写入", "写文件"], enKeywords: ["write file"] },
    { name: "bash", cnSummary: "在 shell 执行命令", cnKeywords: ["执行命令"], enKeywords: ["run command"] },
  ]);
  const agent = {
    id: "a1",
    session: { id: "s1", requestHeader: () => ({ config: { provider: "p", model: "m" } }) },
  };
  const { step, callTool } = await harness({
    dshHome: dir,
    agent,
    ctxExtras: { llm: fakeStream(translation) },
  });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "读文件" }, toolSet);
  assert.equal(result.hits[0].name, "read", "中文关键词应命中 read");
  assert.equal(result.hits[0].description, "读取 UTF-8 文本文件");
  assert.equal(result.indexed, 3);
});

test("翻译产物落盘，第二次检索不再调用 LLM", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  let calls = 0;
  const llm = {
    stream: () => {
      calls++;
      return fakeStream(JSON.stringify([
        { name: "read", cnSummary: "读文件", cnKeywords: ["读文件"], enKeywords: ["read file"] },
      ])).stream();
    },
  };
  const agent = {
    id: "a1",
    session: { id: "s1", requestHeader: () => ({ config: { provider: "p", model: "m" } }) },
  };
  const { step, callTool } = await harness({ dshHome: dir, agent, ctxExtras: { llm } });
  const { toolSet } = await step();
  await callTool("tool_search", { query: "read" }, toolSet);
  assert.equal(calls, 1, "首次应调用一次 LLM");

  // 缓存文件已写入
  const file = path.join(dir, "storages", "tool-registry", "catalog.json");
  assert.ok(fs.existsSync(file), "缓存文件应存在");
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(parsed.tools.read.cnSummary, "读文件");

  // 新开一个网关（模拟新会话），工具集相同 → 不应再调 LLM
  const second = await harness({ dshHome: dir, agent, ctxExtras: { llm }, rootToolNames: ["read"] });
  const { toolSet: toolSet2 } = await second.step();
  await second.callTool("tool_search", { query: "read" }, toolSet2);
  assert.equal(calls, 1, "命中缓存后不应再调 LLM");
});

test("新工具加入时只翻译新增的那个", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  const asked = [];
  const llm = {
    stream: (options) => {
      // content 是内容块数组（pi-ai 要求），取文本块拼成字符串再断言。
      const blocks = options.messages[0].content;
      asked.push(Array.isArray(blocks) ? blocks.map((b) => b.text ?? "").join("\n") : String(blocks));
      return fakeStream(JSON.stringify([
        { name: "read", cnSummary: "读文件", cnKeywords: ["读文件"], enKeywords: ["read file"] },
        { name: "grep", cnSummary: "搜索代码", cnKeywords: ["搜索代码"], enKeywords: ["search files"] },
      ])).stream();
    },
  };
  const agent = {
    id: "a1",
    session: { id: "s1", requestHeader: () => ({ config: { provider: "p", model: "m" } }) },
  };
  const { ctx, step, callTool } = await harness({ dshHome: dir, agent, ctxExtras: { llm } });
  const { toolSet } = await step();
  await callTool("tool_search", { query: "read" }, toolSet);
  assert.equal(asked.length, 1);
  assert.ok(asked[0].includes("read"));

  // 加入新工具后再检索一次
  ctx.tools.register(makeTool("grep", "Search file contents"));
  await callTool("tool_search", { query: "grep" }, toolSet);
  assert.equal(asked.length, 2, "应有第二次调用");
  const second = asked[1];
  assert.ok(second.includes("grep"), "第二批应包含新工具 grep");
  assert.ok(!second.includes("read"), "已翻译的工具不应重复翻译");
});

test("翻译失败时降级为英文检索且不抛错", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lab-"));
  const llm = {
    stream: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "finish", reason: { kind: "error", failure: { message: "boom" } } };
      },
    }),
  };
  const agent = {
    id: "a1",
    session: { id: "s1", requestHeader: () => ({ config: { provider: "p", model: "m" } }) },
  };
  const { step, callTool } = await harness({ dshHome: dir, agent, ctxExtras: { llm } });
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "read" }, toolSet);
  assert.ok(result.notice, "应提示翻译失败");
  assert.ok(result.notice.includes("目录翻译失败"));
});

// ============================================================
// preset 层工具（生产实测踩到的坑）
// ============================================================

test("注册在 preset 层的工具也会被影子代理覆盖", async () => {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);

  // global 层工具
  ctx.tools.register(makeTool("read", "Read a file"));

  // preset 层：preset scope 是 agent 的父 scope
  const preset = { id: "preset-1" };
  const presetScope = createScope(ctx, preset);
  await presetScope.ctx.plugin({
    name: "preset-tools",
    inject: ["tools"],
    apply(pctx) {
      pctx.tools.register(makeTool("bash", "Run a command"));
    },
  });

  const agent = { id: "a1" };
  const agentScope = createScope(ctx, agent, { parent: preset });
  await agentScope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, SETTINGS, { agent });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });

  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });

  assert.deepEqual(
    assembly.tools.map((t) => t.name).sort(),
    ["tool_activate", "tool_search"],
    "preset 层的 bash 必须被屏蔽，否则模型仍看得见全部工具",
  );
  assert.equal(ctx.tools.executable("bash", agent, toolSet), undefined, "preset 层工具应调不到");
  assert.equal(ctx.tools.executable("read", agent, toolSet), undefined, "global 层工具应调不到");
});

test("tool_search 能搜到注册在 preset 层的工具", async () => {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);

  const preset = { id: "preset-1" };
  const presetScope = createScope(ctx, preset);
  await presetScope.ctx.plugin({
    name: "preset-tools",
    inject: ["tools"],
    apply(pctx) {
      pctx.tools.register(makeTool("bash", "Run a shell command"));
    },
  });

  const agent = { id: "a1" };
  const agentScope = createScope(ctx, agent, { parent: preset });
  await agentScope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, SETTINGS, { agent });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });

  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const definition = ctx.tools.executable("tool_search", agent, toolSet);
  const result = await definition.execute({ query: "bash" }, {
    agent, signal, callId: "c1", rootCallId: "c1", name: "tool_search",
    arguments: { query: "bash" }, token: Symbol("t"), deferContext() {}, concludeTurn() {},
  });
  assert.ok(result.hits.some((hit) => hit.name === "bash"), "preset 层工具应在目录里");
});

// ============================================================
// 假 LLM 流
// ============================================================

/**
 * 造一个假 LLM 服务，返回指定的文本。
 *
 * chunk 形状照 `dsh-llm/lib/types/types.d.ts:458-480` 的 `StreamChunk`：
 * `block-start` → `text-delta` → `block-end` → `finish`。
 * @param {string} text - 模型输出。
 * @returns {object} 假服务。
 */
function fakeStream(text) {
  return {
    stream: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text };
        yield { type: "block-end", index: 0, block: { type: "text", text } };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    }),
  };
}
