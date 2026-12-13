/**
 * 向量检索的 root 生命周期：开关关闭零访问、开启构造一次并共享、卸载 dispose。
 *
 * 用 Node ESM module mock 把 `lib/vector-index.js` / `lib/embeddings.js` /
 * `lib/vector-search.js` 与 `@deepseek-ai/dsh-home-paths` 换成可观测桩，
 * 再用真实的 Cordis / DSH 服务驱动 `apply()`：断言的是插件真实接线，
 * 不是桩自身。子脚本用 `--experimental-test-module-mocks` 运行，
 * `DSH_HOME` 指向临时目录（不碰真实 `~/.dsh`），不联网、不调真实模型。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

const REPO_ROOT = path.dirname(fileURLToPath(new URL("../index.js", import.meta.url)));
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tr-vector-lifecycle-"));

/**
 * 运行一个使用 Node ESM module mock 的子测试脚本。
 * @param {string} script 子脚本源码。
 * @returns {{status: number|null, stdout: string, stderr: string}} 退出结果。
 */
function runMockScript(script) {
  const file = path.join(REPO_ROOT, "tests", `.vector-lifecycle-${randomUUID()}.mjs`);
  fs.writeFileSync(file, script);
  try {
    const result = spawnSync(process.execPath, ["--experimental-test-module-mocks", path.basename(file)], {
      cwd: path.join(REPO_ROOT, "tests"),
      env: { ...process.env, DSH_HOME: TMP_HOME },
      encoding: "utf8",
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** 子脚本公共桩：向量三件套与 home 路径全部记录访问；构造抛错版本用于「零访问」断言。 */
const VECTOR_STUBS = `
export const traps = [];
export const events = [];
class TrapVectorStore { constructor(options) { traps.push(["store", options?.file, options?.model]); throw new Error("向量关闭时不得构造 VectorStore"); } }
class TrapEmbeddingClient { constructor(options) { traps.push(["client", options?.baseURL, options?.model]); throw new Error("向量关闭时不得构造 EmbeddingClient"); } }
class TrapVectorSearchCoordinator { constructor(options) { traps.push(["coordinator"]); throw new Error("向量关闭时不得构造协调器"); } }
function trapHomePath(...segments) { traps.push(["dshHomePath", segments.join("/")]); throw new Error("向量关闭时不得访问 home 路径"); }
export { TrapVectorStore, TrapEmbeddingClient, TrapVectorSearchCoordinator, trapHomePath };

export class FakeVectorStore {
  constructor(options) { this.options = options; events.push(["store", options.file, options.model]); }
  load() { events.push(["load"]); return this; }
  get() { return undefined; }
  has() { return false; }
  put() { return true; }
  save() { return Promise.resolve(); }
  size() { return 0; }
  get dimension() { return 0; }
}
export class FakeEmbeddingClient {
  constructor(options) { this.options = options; events.push(["client", options.baseURL, options.model, options.apiKeyEnv, options.timeoutMs, Boolean(options.credentials)]); }
  get configured() { return true; }
  get model() { return this.options?.model ?? ""; }
  async embed() { events.push(["embed"]); throw new Error("测试桩不得被真实调用"); }
}
export const coordinators = [];
export const searches = [];
export class FakeVectorSearchCoordinator {
  constructor(options) { this.options = options; this.disposed = false; coordinators.push(this); events.push(["coordinator"]); }
  async search(entries, query) { searches.push({ coordinator: this, query: String(query ?? "") }); return { status: "index-empty", candidates: [] }; }
  retain() {}
  dispose() { this.disposed = true; events.push(["dispose"]); }
  async idle() {}
  indexStatus() { return {}; }
}
export function fuseVectorCandidates(hits) { return hits; }
export function rankVectorCandidates() { return []; }
export const VECTOR_MIN_SIMILARITY = 0.3;
export const VECTOR_TOP_K = 20;
export const FUSION_RRF_K = 20;
export const INDEX_BATCH_SIZE = 32;
export const MAX_CONSECUTIVE_FAILURES = 2;
export const CIRCUIT_COOLDOWN_MS = 60000;
export const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 60000;
export const VECTOR_CACHE_VERSION = 1;
export const VECTOR_PRUNE_AFTER_MS = 2592000000;
export const MAX_VECTOR_DIMENSION = 8192;
export function vectorSignature() { return "sig"; }
export function vectorDocument() { return "doc"; }
export const disabledVectorConfig = {};
`;

/** 写一份临时桩模块，返回其 file:// URL（可直接嵌入子脚本源码）。 */
function writeStubModule(source) {
  const file = path.join(TMP_HOME, `vector-stubs-${randomUUID()}.mjs`);
  fs.writeFileSync(file, source);
  return JSON.stringify(pathToFileURL(file).href);
}

/** 子脚本公共引导：根路径、spec()、真实服务运行时。 */
function bootstrap(stubsUrl, warningsHelper) {
  return `
import { test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { createScope } from "@deepseek-ai/dsh-scope";
import * as stubs from ${stubsUrl};
const root = process.cwd().replace(/\\/tests$/, "");
const spec = (p) => root + p;
const homeFile = (segments) => {
  if (segments[segments.length - 1] === "tool-vectors.json") return process.env.DSH_HOME + "/storages/tool-registry/tool-vectors.json";
  return process.env.DSH_HOME + "/storages/tool-registry/search-metadata.json";
};
${warningsHelper}
const provideWebServices = (ctx) => {
  ctx.provide("webServer", { register: () => () => {} });
  ctx.provide("connection", { requestRejection: () => undefined });
};
`;
}

/** 断言辅助：把 gateway 的 ctx.logger warn 折成字符串。 */
const WARNINGS_HELPER = `
const warningsOf = (logs) => logs
  .filter((message) => message.type === "warn")
  .map((message) => message.args.map((arg) => {
    if (typeof arg === "string") return arg;
    try { return JSON.stringify(arg); } catch { return String(arg); }
  }).join(" "));
`;

test("vectorSearch=false：向量 store/client/协调器/home 路径零访问，搜索仍可用", () => {
  const stubsUrl = writeStubModule(VECTOR_STUBS);
  const result = runMockScript(`
${bootstrap(stubsUrl, WARNINGS_HELPER)}
test("zero vector access", async (t) => {
  t.mock.module(spec("/lib/vector-index.js"), {
    namedExports: {
      VectorStore: stubs.TrapVectorStore, vectorSignature: stubs.vectorSignature, vectorDocument: stubs.vectorDocument,
      VECTOR_CACHE_VERSION: stubs.VECTOR_CACHE_VERSION, VECTOR_PRUNE_AFTER_MS: stubs.VECTOR_PRUNE_AFTER_MS, MAX_VECTOR_DIMENSION: stubs.MAX_VECTOR_DIMENSION,
    },
  });
  t.mock.module(spec("/lib/embeddings.js"), {
    defaultExport: {},
    namedExports: { EmbeddingClient: stubs.TrapEmbeddingClient, EmbeddingError: stubs.EmbeddingError ?? class extends Error {} },
  });
  t.mock.module(spec("/lib/vector-search.js"), {
    namedExports: {
      VectorSearchCoordinator: stubs.TrapVectorSearchCoordinator, fuseVectorCandidates: stubs.fuseVectorCandidates,
      rankVectorCandidates: stubs.rankVectorCandidates, VECTOR_MIN_SIMILARITY: stubs.VECTOR_MIN_SIMILARITY,
      VECTOR_TOP_K: stubs.VECTOR_TOP_K, FUSION_RRF_K: stubs.FUSION_RRF_K, INDEX_BATCH_SIZE: stubs.INDEX_BATCH_SIZE,
      MAX_CONSECUTIVE_FAILURES: stubs.MAX_CONSECUTIVE_FAILURES, CIRCUIT_COOLDOWN_MS: stubs.CIRCUIT_COOLDOWN_MS,
      RETRY_BASE_MS: stubs.RETRY_BASE_MS, RETRY_MAX_MS: stubs.RETRY_MAX_MS,
    },
  });
  t.mock.module("@deepseek-ai/dsh-home-paths", {
    defaultExport: {},
    namedExports: { dshHomePath: stubs.trapHomePath, resolveDshHome: () => process.env.DSH_HOME },
  });
  const { apply, name, inject } = await import(spec("/index.js") + "?vector-off=1");
  const ctx = new Context();
  provideWebServices(ctx);
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  await ctx.plugin(AgentRegistry);
  const logs = [];
  ctx.logger.exporter({ colors: 0, export: (message) => logs.push(message) });
  ctx.tools.register({ name: "read", description: "Read a file.", parameters: { type: "object", properties: {} }, output: { schema: { type: "object" }, render: () => [] }, execute: async () => ({}) });
  const agent = { id: "vector-off", session: { id: "vector-off" }, status: "idle" };
  const scope = createScope(ctx, agent);
  agent.ctx = scope.ctx;
  const detach = ctx.agents.enter(agent, undefined);
  const fiber = await ctx.plugin({ name, inject, apply }, { enabled: true, autoMetadata: false });
  await ctx.agents.announce(agent, "startup");
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal });
  const search = ctx.tools.executable("tool_search", agent, toolSet);
  const result = await search.execute({ query: "read" }, {
    agent, signal: new AbortController().signal, callId: "off", rootCallId: "off",
    name: "tool_search", arguments: { query: "read" }, token: Symbol("token"), deferContext() {}, concludeTurn() {},
  });
  assert.deepEqual(result.hits.map((hit) => hit.name), ["read"]);
  assert.deepEqual(stubs.traps, [], "开关关闭时向量 store/client/协调器/home 路径任一访问都不允许");
  await fiber.dispose();
  detach();
  await ctx.fiber.dispose();
  assert.deepEqual(stubs.traps, [], "卸载也不得触碰向量链路");
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});

test("vectorSearch=true 但缺 baseURL/model：不构造任何向量组件，明确告警并保持关键词检索", () => {
  const stubsUrl = writeStubModule(VECTOR_STUBS);
  const result = runMockScript(`
${bootstrap(stubsUrl, WARNINGS_HELPER)}
test("unconfigured vector", async (t) => {
  t.mock.module(spec("/lib/vector-index.js"), {
    namedExports: {
      VectorStore: stubs.TrapVectorStore, vectorSignature: stubs.vectorSignature, vectorDocument: stubs.vectorDocument,
      VECTOR_CACHE_VERSION: stubs.VECTOR_CACHE_VERSION, VECTOR_PRUNE_AFTER_MS: stubs.VECTOR_PRUNE_AFTER_MS, MAX_VECTOR_DIMENSION: stubs.MAX_VECTOR_DIMENSION,
    },
  });
  t.mock.module(spec("/lib/embeddings.js"), {
    defaultExport: {},
    namedExports: { EmbeddingClient: stubs.TrapEmbeddingClient, EmbeddingError: stubs.EmbeddingError ?? class extends Error {} },
  });
  t.mock.module(spec("/lib/vector-search.js"), {
    namedExports: {
      VectorSearchCoordinator: stubs.TrapVectorSearchCoordinator, fuseVectorCandidates: stubs.fuseVectorCandidates,
      rankVectorCandidates: stubs.rankVectorCandidates, VECTOR_MIN_SIMILARITY: stubs.VECTOR_MIN_SIMILARITY,
      VECTOR_TOP_K: stubs.VECTOR_TOP_K, FUSION_RRF_K: stubs.FUSION_RRF_K, INDEX_BATCH_SIZE: stubs.INDEX_BATCH_SIZE,
      MAX_CONSECUTIVE_FAILURES: stubs.MAX_CONSECUTIVE_FAILURES, CIRCUIT_COOLDOWN_MS: stubs.CIRCUIT_COOLDOWN_MS,
      RETRY_BASE_MS: stubs.RETRY_BASE_MS, RETRY_MAX_MS: stubs.RETRY_MAX_MS,
    },
  });
  t.mock.module("@deepseek-ai/dsh-home-paths", {
    defaultExport: {},
    namedExports: { dshHomePath: stubs.trapHomePath, resolveDshHome: () => process.env.DSH_HOME },
  });
  const { apply, name, inject } = await import(spec("/index.js") + "?vector-unconfigured=1");
  const ctx = new Context();
  provideWebServices(ctx);
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  await ctx.plugin(AgentRegistry);
  const logs = [];
  ctx.logger.exporter({ colors: 0, export: (message) => logs.push(message) });
  ctx.tools.register({ name: "read", description: "Read a file.", parameters: { type: "object", properties: {} }, output: { schema: { type: "object" }, render: () => [] }, execute: async () => ({}) });
  const fiber = await ctx.plugin({ name, inject, apply }, { enabled: true, autoMetadata: false, vectorSearch: true, vectorBaseURL: "", vectorModel: "" });
  assert.deepEqual(stubs.traps, [], "未配置端点时不得构造向量组件或访问 home 路径");
  assert.ok(warningsOf(logs).some((line) => line.includes("已开启向量检索但未配置")), "必须留下明确告警");
  await fiber.dispose();
  await ctx.fiber.dispose();
  assert.deepEqual(stubs.traps, []);
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});

test("vectorSearch=true：构造一次 store/client/协调器并共享给多个 Agent，卸载 dispose", () => {
  const stubsUrl = writeStubModule(VECTOR_STUBS);
  const result = runMockScript(`
${bootstrap(stubsUrl, WARNINGS_HELPER)}
test("vector runtime lifecycle", async (t) => {
  const homeSegments = [];
  t.mock.module(spec("/lib/vector-index.js"), {
    namedExports: {
      VectorStore: stubs.FakeVectorStore, vectorSignature: stubs.vectorSignature, vectorDocument: stubs.vectorDocument,
      VECTOR_CACHE_VERSION: stubs.VECTOR_CACHE_VERSION, VECTOR_PRUNE_AFTER_MS: stubs.VECTOR_PRUNE_AFTER_MS, MAX_VECTOR_DIMENSION: stubs.MAX_VECTOR_DIMENSION,
    },
  });
  t.mock.module(spec("/lib/embeddings.js"), {
    defaultExport: {},
    namedExports: { EmbeddingClient: stubs.FakeEmbeddingClient, EmbeddingError: stubs.EmbeddingError ?? class extends Error {} },
  });
  t.mock.module(spec("/lib/vector-search.js"), {
    namedExports: {
      VectorSearchCoordinator: stubs.FakeVectorSearchCoordinator, fuseVectorCandidates: stubs.fuseVectorCandidates,
      rankVectorCandidates: stubs.rankVectorCandidates, VECTOR_MIN_SIMILARITY: stubs.VECTOR_MIN_SIMILARITY,
      VECTOR_TOP_K: stubs.VECTOR_TOP_K, FUSION_RRF_K: stubs.FUSION_RRF_K, INDEX_BATCH_SIZE: stubs.INDEX_BATCH_SIZE,
      MAX_CONSECUTIVE_FAILURES: stubs.MAX_CONSECUTIVE_FAILURES, CIRCUIT_COOLDOWN_MS: stubs.CIRCUIT_COOLDOWN_MS,
      RETRY_BASE_MS: stubs.RETRY_BASE_MS, RETRY_MAX_MS: stubs.RETRY_MAX_MS,
    },
  });
  t.mock.module("@deepseek-ai/dsh-home-paths", {
    defaultExport: {},
    namedExports: { dshHomePath: (...segments) => { homeSegments.push(segments); return homeFile(segments); }, resolveDshHome: () => process.env.DSH_HOME },
  });
  const { apply, name, inject } = await import(spec("/index.js") + "?vector-on=1");
  const ctx = new Context();
  provideWebServices(ctx);
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  await ctx.plugin(AgentRegistry);
  ctx.tools.register({ name: "read", description: "Read a file.", parameters: { type: "object", properties: {} }, output: { schema: { type: "object" }, render: () => [] }, execute: async () => ({}) });
  const agents = ["on-1", "on-2"].map((id) => {
    const agent = { id, session: { id }, status: "idle" };
    const scope = createScope(ctx, agent);
    agent.ctx = scope.ctx;
    return agent;
  });
  const detachers = agents.map((agent) => ctx.agents.enter(agent, undefined));
  const fiber = await ctx.plugin({ name, inject, apply }, {
    enabled: true, autoMetadata: false, vectorSearch: true,
    vectorBaseURL: "https://api.test/v1", vectorModel: "bge-m3",
    vectorApiKeyEnv: "EMBED_KEY", vectorTimeoutMs: 7000,
  });
  for (const agent of agents) await ctx.agents.announce(agent, "startup");

  assert.deepEqual(homeSegments, [["storages", "tool-registry", "tool-vectors.json"]], "只解析一次向量缓存路径");
  assert.equal(stubs.events.filter((entry) => entry[0] === "store").length, 1, "store 只构造一次");
  const storeEvent = stubs.events.find((entry) => entry[0] === "store");
  assert.equal(storeEvent[1], homeFile(["storages", "tool-registry", "tool-vectors.json"]));
  assert.equal(storeEvent[2], "bge-m3", "store 按模型隔离缓存");
  assert.equal(stubs.events.filter((entry) => entry[0] === "client").length, 1, "client 只构造一次");
  const clientEvent = stubs.events.find((entry) => entry[0] === "client");
  assert.equal(clientEvent[1], "https://api.test/v1");
  assert.equal(clientEvent[2], "bge-m3");
  assert.equal(clientEvent[3], "EMBED_KEY");
  assert.equal(clientEvent[4], 7000);
  assert.equal(clientEvent[5], false, "测试环境没有 credentials 服务");
  assert.equal(stubs.events.filter((entry) => entry[0] === "coordinator").length, 1, "协调器只构造一次（root 级共享）");
  await fiber.dispose();
  assert.equal(stubs.coordinators[0].disposed, true, "卸载必须 dispose 协调器");
  for (const detach of detachers) detach();
  await ctx.fiber.dispose();
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});

test("0.5.1 真实 Loader 重载：行为字段变化 dispose+apply、preset-only 不重建、旧 runtime 释放", () => {
  const stubsUrl = writeStubModule(VECTOR_STUBS);
  const result = runMockScript(`
${bootstrap(stubsUrl, WARNINGS_HELPER)}
import { pathToFileURL } from "node:url";
test("real loader hot reload", async (t) => {
  const homeSegments = [];
  t.mock.module(spec("/lib/vector-index.js"), {
    namedExports: {
      VectorStore: stubs.FakeVectorStore, vectorSignature: stubs.vectorSignature, vectorDocument: stubs.vectorDocument,
      VECTOR_CACHE_VERSION: stubs.VECTOR_CACHE_VERSION, VECTOR_PRUNE_AFTER_MS: stubs.VECTOR_PRUNE_AFTER_MS, MAX_VECTOR_DIMENSION: stubs.MAX_VECTOR_DIMENSION,
    },
  });
  t.mock.module(spec("/lib/embeddings.js"), {
    defaultExport: {},
    namedExports: { EmbeddingClient: stubs.FakeEmbeddingClient, EmbeddingError: stubs.EmbeddingError ?? class extends Error {} },
  });
  t.mock.module(spec("/lib/vector-search.js"), {
    namedExports: {
      VectorSearchCoordinator: stubs.FakeVectorSearchCoordinator, fuseVectorCandidates: stubs.fuseVectorCandidates,
      rankVectorCandidates: stubs.rankVectorCandidates, VECTOR_MIN_SIMILARITY: stubs.VECTOR_MIN_SIMILARITY,
      VECTOR_TOP_K: stubs.VECTOR_TOP_K, FUSION_RRF_K: stubs.FUSION_RRF_K, INDEX_BATCH_SIZE: stubs.INDEX_BATCH_SIZE,
      MAX_CONSECUTIVE_FAILURES: stubs.MAX_CONSECUTIVE_FAILURES, CIRCUIT_COOLDOWN_MS: stubs.CIRCUIT_COOLDOWN_MS,
      RETRY_BASE_MS: stubs.RETRY_BASE_MS, RETRY_MAX_MS: stubs.RETRY_MAX_MS,
    },
  });
  t.mock.module("@deepseek-ai/dsh-home-paths", {
    defaultExport: {},
    namedExports: { dshHomePath: (...segments) => { homeSegments.push(segments); return homeFile(segments); }, resolveDshHome: () => process.env.DSH_HOME },
  });

  // 真实 Cordis 根 + 真实 DSH 服务（custom core），再挂真实 Loader。
  const ctx = new Context();
  provideWebServices(ctx);
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  await ctx.plugin(AgentRegistry);
  const logs = [];
  ctx.logger.exporter({ colors: 0, export: (message) => logs.push(message) });
  ctx.tools.register({ name: "read", description: "Read a file.", parameters: { type: "object", properties: {} }, output: { schema: { type: "object" }, render: () => [] }, execute: async () => ({}) });

  const oldAgent = { id: "reload-old", session: { id: "reload-old" }, status: "idle" };
  oldAgent.ctx = createScope(ctx, oldAgent).ctx;
  const detachOld = ctx.agents.enter(oldAgent, undefined);

  const { default: Loader } = await import("@deepseek-ai/cordis-plugin-loader");
  const rootUrl = pathToFileURL(root + "/").href;
  await ctx.plugin(Loader, { baseUrl: rootUrl });
  const loader = ctx.get("loader");
  await loader.root.create({
    id: "tool-registry",
    name: "./index.js",
    config: { enabled: true, autoMetadata: false, vectorSearch: false },
  });
  await loader.await();
  const entry = [...loader.entries()].find((row) => row.options.id === "tool-registry");
  assert.ok(entry, "真实 Loader 必须挂上 index.js");
  assert.equal(stubs.events.filter((event) => event[0] === "store").length, 0, "初始 vectorSearch=false 不得构造 store");

  const waitFor = async (predicate, label) => {
    for (let index = 0; index < 200; index += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("等待超时：" + label);
  };

  // 设置页保存：行为字段变化 → 插件级 dispose+apply → 构造向量 runtime。
  await entry.update({ config: {
    enabled: true, autoMetadata: false, vectorSearch: true,
    vectorBaseURL: "http://127.0.0.1:18888/v1", vectorModel: "bge-m3", vectorTimeoutMs: 30000,
  } });
  await waitFor(() => stubs.coordinators.length === 1, "vector runtime 构造");
  assert.equal(stubs.events.filter((event) => event[0] === "store").length, 1, "重载后构造一次 store");
  assert.equal(stubs.events.filter((event) => event[0] === "client").length, 1, "重载后构造一次 client");
  const clientEvent = stubs.events.find((event) => event[0] === "client");
  assert.equal(clientEvent[1], "http://127.0.0.1:18888/v1");
  assert.equal(clientEvent[2], "bge-m3");

  // 已有 Agent 与新 Agent 都必须拿到新 coordinator。
  await ctx.agents.announce(oldAgent, "startup");
  const newAgent = { id: "reload-new", session: { id: "reload-new" }, status: "idle" };
  newAgent.ctx = createScope(ctx, newAgent).ctx;
  const detachNew = ctx.agents.enter(newAgent, undefined);
  await ctx.agents.announce(newAgent, "startup");
  for (const agent of [oldAgent, newAgent]) {
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal });
    const search = ctx.tools.executable("tool_search", agent, toolSet);
    await search.execute({ query: "图片文字识别" }, {
      agent, signal: new AbortController().signal, callId: "hot-" + agent.id, rootCallId: "hot-" + agent.id,
      name: "tool_search", arguments: { query: "图片文字识别" }, token: Symbol("token"), deferContext() {}, concludeTurn() {},
    });
  }
  assert.deepEqual(stubs.searches.map((row) => row.query), ["图片文字识别", "图片文字识别"], "新旧 Agent 都发起向量查询");
  assert.ok(stubs.searches.every((row) => row.coordinator === stubs.coordinators[0]), "新旧 Agent 都必须走重载后的新 coordinator");

  // 只改 vectorPreset：不触发插件重载、不重建 runtime。
  const eventsBeforePreset = stubs.events.length;
  await entry.update({ config: {
    enabled: true, autoMetadata: false, vectorSearch: true,
    vectorBaseURL: "http://127.0.0.1:18888/v1", vectorModel: "bge-m3", vectorTimeoutMs: 30000,
    vectorPreset: "local-bge-m3",
  } });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(stubs.events.length, eventsBeforePreset, "preset-only 不得重建 store/client/coordinator");

  // 换模型：dispose 旧 runtime，构造新 runtime。
  await entry.update({ config: {
    enabled: true, autoMetadata: false, vectorSearch: true,
    vectorBaseURL: "http://127.0.0.1:18888/v1", vectorModel: "bge-base-zh-v1.5", vectorTimeoutMs: 10000,
    vectorPreset: "local-bge-m3",
  } });
  await waitFor(() => stubs.coordinators.length === 2, "换模型后构造新 runtime");
  assert.equal(stubs.coordinators[0].disposed, true, "旧 coordinator 必须 dispose");
  const clients = stubs.events.filter((event) => event[0] === "client");
  assert.equal(clients.at(-1)[2], "bge-base-zh-v1.5");
  {
    const toolSet = await ctx.tools.resolve({ agent: oldAgent, modelSelection: {}, signal: new AbortController().signal });
    const search = ctx.tools.executable("tool_search", oldAgent, toolSet);
    await search.execute({ query: "换模型后重试" }, {
      agent: oldAgent, signal: new AbortController().signal, callId: "hot-after-model", rootCallId: "hot-after-model",
      name: "tool_search", arguments: { query: "换模型后重试" }, token: Symbol("token"), deferContext() {}, concludeTurn() {},
    });
    assert.equal(stubs.searches.at(-1).coordinator, stubs.coordinators[1], "换模型后已有 Agent 必须用新 coordinator");
  }

  // 关闭向量：dispose runtime，之后不得再构造。
  await entry.update({ config: {
    enabled: true, autoMetadata: false, vectorSearch: false,
    vectorBaseURL: "http://127.0.0.1:18888/v1", vectorModel: "bge-base-zh-v1.5", vectorTimeoutMs: 10000,
  } });
  await waitFor(() => stubs.coordinators[1].disposed === true, "关闭向量后 dispose");
  const eventsAfterOff = stubs.events.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(stubs.coordinators.length, 2, "关闭后不得再构造协调器");
  assert.equal(stubs.events.length, eventsAfterOff);

  assert.deepEqual(warningsOf(logs).filter((line) => /热重载失败|网关安装失败|网关清理失败|Only one tool executor/.test(line)), [], "重载不得留下重复网关或清理失败告警");
  detachOld();
  detachNew();
  await ctx.fiber.dispose();
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});
