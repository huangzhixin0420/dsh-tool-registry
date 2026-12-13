/**
 * 动态中文元数据检索的 RED/GREEN 回归。
 *
 * 验收口径（Task 3 brief / 设计文档「检索合成」）：
 * - 无元数据时微博 MCP 的中文说法不命中；有生成词表/摘要后命中；
 * - 另一个动态工具仅靠**运行时传入**的生成关键词即可召回，静态词表不手改；
 * - 仅 CJK 查询消费 cnSummary / cnKeywords，英文路径连字段都不读；
 * - 关键词整段/整词优先于摘要子串，同分按名称，结果不依赖输入顺序；
 * - 真实 tool_search 每次先取实时目录，再同步调用可选协调器；后台任务绝不
 *   阻塞 execute，缓存不能新增目录工具、改变描述、准入或激活；
 * - 无协调器时完全保持旧本地路径。
 *
 * @module tests/search-dynamic-metadata.test.js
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

import { installOnAgent } from "../index.js";
import { MetadataCoordinator } from "../lib/metadata-coordinator.js";
import { MetadataStore, metadataSignature } from "../lib/search-metadata.js";
import { matchEntries, matchEntriesWithoutChineseLexicon } from "../lib/tool-catalog.js";
import { lexiconTerms, STATIC_LEXICON } from "../lib/static-lexicon.js";

const SETTINGS = { enabled: true };
const WEIBO = Object.freeze({
  name: "mcp__weibo__weibo_post_status",
  description: "Post a new status to Weibo.",
});
const WEIBO_METADATA = Object.freeze({
  cnSummary: "发布一条微博动态。",
  cnKeywords: ["发微博", "发布微博", "获取微博热搜"],
});
const DECORATED_WEIBO = Object.freeze({ ...WEIBO, ...WEIBO_METADATA });
const VENDOR = Object.freeze({
  name: "mcp__vendor__qubit_calibrator",
  description: "Calibrate a qubit register.",
});
const VENDOR_METADATA = Object.freeze({
  cnSummary: "校准量子比特寄存器。",
  cnKeywords: ["量子纠缠校准", "量子比特校准"],
});
const DECORATED_VENDOR = Object.freeze({ ...VENDOR, ...VENDOR_METADATA });
const GHOST = Object.freeze({
  name: "mcp__cache_only__ghost",
  description: "This tool exists only in a stale cache.",
  cnKeywords: ["发微博", "量子纠缠校准"],
});

const names = (hits) => hits.map((entry) => entry.name);

/** 把动态元数据字段换成「一读就炸」的 getter，专测英文路径零读取。 */
function trapMetadata(entry, onRead = () => {}) {
  const clone = { ...entry };
  for (const key of ["cnSummary", "cnKeywords"]) {
    Object.defineProperty(clone, key, {
      enumerable: true,
      configurable: true,
      get() {
        onRead(key);
        throw new Error(`非 CJK 路径读取了 ${key}`);
      },
    });
  }
  return clone;
}

/** 与 integration.test.js 同型的真实 DSH 工具定义。 */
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
 * 假协调器：resolveEntries 同步返回装饰数组，同时模拟一个永不完成的后台任务。
 * 真实实现由 Task 2 提供；这里只验证 Task 3 的消费契约。
 */
function makeCoordinator({ decorate = () => undefined, injectGhost = false, transformResolved = (rows) => rows } = {}) {
  const calls = [];
  const background = [];
  const coordinator = {
    resolveEntries(entries, context) {
      calls.push({ entries, context });
      // 模拟 Task 2 的未完成模型批次；tool_search 不得 await 它。
      background.push(new Promise(() => {}));
      const resolved = entries.map((entry) => decorate(entry) ?? entry);
      // 伪造「缓存里才有的幽灵工具」。协调器契约不会返回额外条目；搜索侧必须只
      // 按实时目录的位置与名字消费返回值，绝不能让幽灵进入检索/准入。
      if (injectGhost && resolved.length > 0) resolved[0] = { ...GHOST };
      return transformResolved(resolved);
    },
  };
  return { coordinator, calls, backgroundStarted: () => background.length };
}

/** 造一个带 agent scope 网关与可选协调器的运行时。 */
async function harness({ rootTools = [], metadataCoordinator, agent: agentOption } = {}) {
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
      llmCalls += 1;
      throw new Error("tool_search 不得调用 llm.stream");
    },
  });
  for (const [name, description, parameters] of rootTools) {
    ctx.tools.register(makeTool(name, description, parameters));
  }

  const agent = agentOption ?? { id: "task3-agent" };
  const scope = createScope(ctx, agent);
  let gatewayCtx;
  const fiber = scope.ctx.plugin({
    name: "task3-gateway",
    inject: ["tools", "systemPrompt"],
    apply(agentCtx) {
      gatewayCtx = agentCtx;
      const dispose = installOnAgent(agentCtx, SETTINGS, { agent, metadataCoordinator });
      agentCtx.effect(() => dispose, "task3: 清理网关");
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
  return {
    ctx,
    agent,
    gatewayCtx,
    toolSet,
    callTool,
    llmCalls: () => llmCalls,
    registerTool: (name, description) => ctx.tools.register(makeTool(name, description)),
  };
}

/** 给 execute 的 Promise 加超时，证明它不等待后台未完成任务。 */
async function resolveBefore(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================
// Step 1：微博 MCP 的 RED 回归
// ============================================================

test("微博 MCP：无元数据时 发微博 / 发布微博 / 微博 都不命中", () => {
  for (const query of ["发微博", "发布微博", "微博"]) {
    assert.deepEqual(
      names(matchEntries([WEIBO], query)),
      [],
      `无元数据「${query}」必须空命中`,
    );
  }
});

test("微博 MCP：带生成词表和中文摘要后三条说法全部命中", () => {
  for (const query of ["发微博", "发布微博", "微博", "发布一条微博动态"]) {
    assert.deepEqual(
      names(matchEntries([DECORATED_WEIBO], query)),
      [WEIBO.name],
      `带元数据「${query}」必须命中 ${WEIBO.name}`,
    );
  }
});

test("另一个动态工具：仅靠运行时生成关键词命中，无需静态词表改码", () => {
  const query = "量子纠缠校准";
  assert.deepEqual(names(matchEntries([VENDOR], query)), [], "无元数据应空命中");
  assert.deepEqual(names(matchEntries([DECORATED_VENDOR], query)), [VENDOR.name]);
  assert.deepEqual(lexiconTerms(VENDOR.name), [], "动态工具不得被塞进静态词表");
  assert.equal(Object.hasOwn(STATIC_LEXICON, VENDOR.name), false, "静态词表不得新增动态工具键");
  const staticTerms = Object.values(STATIC_LEXICON).flat();
  assert.ok(!staticTerms.includes(query), `生成关键词「${query}」不得抄进静态词表`);
  const lexiconSource = fs.readFileSync(new URL("../lib/static-lexicon.js", import.meta.url), "utf8");
  assert.doesNotMatch(lexiconSource, new RegExp(query), "静态词表源码不得手改加入该关键词");
});

// ============================================================
// Step 3：中文元数据打分、稳定排序与路径隔离
// ============================================================

test("关键词整段/整词优先于摘要子串，新命中可以重排但不丢失旧命中", () => {
  const entries = [
    { name: "aa_local", description: "校准仪器" },
    { name: "mm_summary", description: "Unrelated", cnSummary: "校准仪器说明" },
    { name: "zz_keyword", description: "Unrelated", cnKeywords: ["校准仪器"] },
  ];
  assert.deepEqual(
    names(matchEntries(entries, "校准仪器")),
    ["zz_keyword", "aa_local", "mm_summary"],
    "关键词精确 > 旧本地命中 > 摘要子串",
  );

  const phraseEntries = [
    { name: "aa_summary_exact", description: "Unrelated", cnSummary: "请帮我校准仪器" },
    { name: "zz_keyword", description: "Unrelated", cnKeywords: ["校准仪器"] },
  ];
  assert.deepEqual(
    names(matchEntries(phraseEntries, "请帮我校准仪器")),
    ["zz_keyword", "aa_summary_exact"],
    "关键词整词命中必须优先于摘要整句命中",
  );
});

test("同分按名称稳定排序，结果与输入顺序无关", () => {
  const entries = [
    { name: "zz_keyword", description: "Unrelated", cnKeywords: ["校准仪器"] },
    { name: "aa_keyword", description: "Unrelated", cnKeywords: ["校准仪器"] },
    { name: "mm_keyword", description: "Unrelated", cnKeywords: ["校准仪器"] },
  ];
  const expected = ["aa_keyword", "mm_keyword", "zz_keyword"];
  assert.deepEqual(names(matchEntries(entries, "校准仪器")), expected);
  assert.deepEqual(names(matchEntries([...entries].reverse(), "校准仪器")), expected);
});

test("非法元数据字段安全降级；空词/非字符串/非数组不制造命中", () => {
  const entries = [
    { name: "mcp__broken_summary", description: "Unrelated", cnSummary: 42, cnKeywords: null },
    { name: "mcp__broken_keywords", description: "Unrelated", cnKeywords: "校准仪器" },
    { name: "mcp__mixed", description: "Unrelated", cnKeywords: [null, 42, "", "  ", " 校准仪器 "] },
  ];
  assert.deepEqual(names(matchEntries(entries, "校准仪器")), ["mcp__mixed"]);
  assert.deepEqual(names(matchEntries([{ name: "mcp__single", cnSummary: "校准仪器" }], "校")), []);
});

test("非 CJK 查询不读取 cnSummary / cnKeywords（getter 读取即抛错）", () => {
  const entries = [trapMetadata(DECORATED_WEIBO), trapMetadata({ name: "read", description: "Read a UTF-8 text file." })];
  for (const query of ["weibo_post", "post status", "read file", ""]) {
    assert.doesNotThrow(
      () => matchEntries(entries, query),
      `英文路径「${query}」不得读取动态元数据字段`,
    );
    assert.doesNotThrow(
      () => matchEntriesWithoutChineseLexicon(entries, query),
      `英文词表探针「${query}」也不得读取动态元数据字段`,
    );
  }
  assert.ok(names(matchEntries(entries, "weibo_post")).includes(WEIBO.name));
});

// ============================================================
// Task 3：生成英文同义词（enKeywords）只进非 CJK 匹配
// ============================================================

const QUBIT_EN = Object.freeze({
  name: "mcp__vendor__qubit_calibrator",
  description: "Calibrate a qubit register.",
  enKeywords: ["quantum entanglement tuning", "qubit coherence alignment"],
});

test("enKeywords 让纯英文查询召回描述里没有该说法的工具（Task 3 的核心收益）", () => {
  assert.deepEqual(
    names(matchEntries([VENDOR], "quantum entanglement")),
    [],
    "无英文同义词时该说法必须空命中",
  );
  assert.deepEqual(
    names(matchEntries([QUBIT_EN], "quantum entanglement")),
    [VENDOR.name],
    "有当前签名生成的英文同义词即可召回",
  );
  assert.deepEqual(
    names(matchEntries([QUBIT_EN], "QUANTUM ENTANGLEMENT")),
    [VENDOR.name],
    "英文同义词与大小写无关",
  );
  assert.deepEqual(
    names(matchEntries([QUBIT_EN], "qubit coherence alignments")),
    [VENDOR.name],
    "同义词同样走既有词形归一口径（复数 ≡ 词根）",
  );
});

test("enKeywords 命中排在名称命中之后（合成同义词不得盖过实时本地信号）", () => {
  const entries = [
    { name: "zz_keyword_only", description: "Unrelated description.", enKeywords: ["quantum entanglement"] },
    { name: "aa_quantum_tool", description: "Unrelated description." },
  ];
  assert.deepEqual(names(matchEntries(entries, "quantum")), ["aa_quantum_tool", "zz_keyword_only"]);
});

test("CJK 查询绝不读取 enKeywords（getter 抛错也不影响中文召回）", () => {
  const trapped = { ...DECORATED_WEIBO };
  Object.defineProperty(trapped, "enKeywords", {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error("CJK 路径读取了 enKeywords");
    },
  });
  for (const query of ["发微博", "发布微博", "发布一条微博动态"]) {
    assert.doesNotThrow(() => matchEntries([trapped], query), "中文路径不得读取 enKeywords");
    assert.deepEqual(names(matchEntries([trapped], query)), [WEIBO.name], `中文召回不受影响：「${query}」`);
  }
});

test("enKeywords 内容不得让中文查询命中（只进非 CJK 匹配）", () => {
  const entry = {
    name: "mcp__vendor__qubit_calibrator",
    description: "Calibrate a qubit register.",
    enKeywords: ["量子纠缠校准", "量子比特校准"],
  };
  for (const query of ["量子纠缠校准", "量子比特校准"]) {
    assert.deepEqual(names(matchEntries([entry], query)), [], `中文查询「${query}」不得消费 enKeywords`);
  }
});

test("非法 enKeywords 安全降级：非数组/全非法项不制造命中，混入非法项只用合法项", () => {
  const notArray = { name: "t_not_array", description: "Unrelated.", enKeywords: "quantum entanglement" };
  const allBad = { name: "t_all_bad", description: "Unrelated.", enKeywords: [null, 42, "", "  "] };
  const mixed = { name: "t_mixed", description: "Unrelated.", enKeywords: ["quantum entanglement", 7] };
  const thrower = { name: "t_thrower", description: "Unrelated." };
  Object.defineProperty(thrower, "enKeywords", {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error("坏 enKeywords");
    },
  });

  assert.deepEqual(names(matchEntries([notArray, allBad, thrower], "quantum entanglement")), []);
  assert.deepEqual(names(matchEntries([mixed], "quantum entanglement")), ["t_mixed"]);
  assert.deepEqual(names(matchEntries([thrower], "quantum entanglement")), [], "抛错字段降级为空，不得让搜索失败");
});

// ============================================================
// Step 5：真实 tool_search 接入可选协调器
// ============================================================

test("tool_search 将实时排序条目与 {ctx,agent} 传给协调器，且同步返回不等后台", async () => {
  const { coordinator, calls, backgroundStarted } = makeCoordinator({
    decorate: (entry) => (entry.name === WEIBO.name ? { ...entry, ...WEIBO_METADATA } : undefined),
    injectGhost: true,
  });
  const runtime = await harness({
    rootTools: [
      ["read", "Read a UTF-8 text file and return its contents."],
      [WEIBO.name, WEIBO.description],
      [VENDOR.name, VENDOR.description],
    ],
    metadataCoordinator: coordinator,
  });

  const searchPromise = runtime.callTool("tool_search", { query: "发微博" });
  const result = await resolveBefore(searchPromise, 1000, "tool_search 等待了后台生成任务");
  assert.equal(backgroundStarted(), 1, "协调器同步调度了一个后台任务，但 execute 不得 await");
  assert.equal(runtime.llmCalls(), 0, "tool_search 自身不得调用 LLM");

  assert.equal(calls.length, 1, "每次 execute 必须调用一次 resolveEntries");
  const { entries, context } = calls[0];
  assert.equal(context.agent, runtime.agent, "必须传递触发任务的 Agent 身份");
  assert.equal(context.ctx, runtime.gatewayCtx, "必须传递网关 scope 的 ctx 身份");
  assert.deepEqual(
    entries.map((entry) => entry.name),
    [VENDOR.name, WEIBO.name, "read"].sort(),
    "传给协调器的必须是实时 tools.catalog(scope) 的名称排序快照",
  );
  for (const entry of entries) {
    // Task 4 起实时条目还携带 schema 检索字段（能力词只写在参数 schema 里），
    // 但仍不得预先携带任何缓存元数据字段。
    assert.deepEqual(
      Object.keys(entry).sort(),
      ["description", "name", "schemaAnchors", "schemaText", "schemaValueAnchors"],
      "实时条目只带实时目录字段（含 schema 检索字段），不得携带缓存字段",
    );
    assert.equal(typeof entry.schemaText, "string");
    assert.ok(Array.isArray(entry.schemaAnchors));
    assert.ok(Array.isArray(entry.schemaValueAnchors));
  }

  assert.deepEqual(result.hits.map((hit) => hit.name), [WEIBO.name], "返回值直接用于中文匹配");
  assert.equal(result.total, 1);
  assert.deepEqual(
    Object.keys(result.hits[0]).sort(),
    ["activated", "description", "name"],
    "输出 hit 不得泄漏 cnSummary / cnKeywords / 缓存幽灵工具",
  );
  assert.equal(result.hits[0].description, WEIBO.description, "缓存不得改写实时英文描述");
  assert.equal(result.hits[0].activated, false, "缓存不得改变激活状态");
  assert.equal(runtime.ctx.tools.view(runtime.agent).visible.has(WEIBO.name), false, "缓存不得授予可见性");
  assert.equal(runtime.ctx.tools.executable(WEIBO.name, runtime.agent, runtime.toolSet), undefined, "缓存不得授予执行权");
  assert.equal(runtime.ctx.tools.view(runtime.agent).visible.has(GHOST.name), false, "缓存幽灵工具不得进入准入");

  const browse = await runtime.callTool("tool_search", { query: "" });
  assert.deepEqual(
    browse.hits.map((hit) => hit.name),
    [VENDOR.name, WEIBO.name, "read"].sort(),
    "空查询仍由实时目录分页，协调器返回的幽灵工具不得出现",
  );
  assert.equal(calls.length, 2, "空查询也应触发后台元数据协调");
  assert.equal(browse.hits.some((hit) => hit.name === GHOST.name), false);
});

test("审查回归：tool_search 英文/空查询不得读取协调器返回的 cn* getter，结果与无协调器逐字相同", async () => {
  const getterReads = [];
  const { coordinator, calls, backgroundStarted } = makeCoordinator({
    decorate: (entry) => trapMetadata(entry, (key) => getterReads.push(`${entry.name}:${key}`)),
  });
  const rootTools = [
    ["read", "Read a UTF-8 text file and return its contents."],
    ["grep", "Search file contents with a regular expression."],
    [WEIBO.name, WEIBO.description],
  ];
  const withCoordinator = await harness({ rootTools, metadataCoordinator: coordinator });
  const plain = await harness({ rootTools });

  const cases = [
    { query: "" },
    { query: "   " },
    { query: "read file" },
    { query: "REGULAR EXPRESSION" },
    { query: "weibo_post" },
    { query: "zzz_no_such_tool" },
    { query: "", limit: 2 },
    { query: "file", limit: 1, offset: 1 },
  ];
  for (const args of cases) {
    const decorated = await withCoordinator.callTool("tool_search", args);
    const baseline = await plain.callTool("tool_search", args);
    assert.deepEqual(
      decorated,
      baseline,
      `「${args.query}」必须逐字等于无协调器结果；协调器不得影响英文/空查询`,
    );
  }
  assert.deepEqual(
    getterReads,
    [],
    `英文与空查询路径读取了 cn* 字段：${getterReads.join(", ")}；必须零触发`,
  );
  assert.equal(calls.length, cases.length, "每次 execute 仍须同步调用 resolveEntries 以保留后台生成");
  assert.equal(backgroundStarted(), cases.length, "协调器仍可调度后台批次");
  for (const call of calls) {
    assert.equal(call.context.agent, withCoordinator.agent);
    assert.equal(call.context.ctx, withCoordinator.gatewayCtx);
    assert.deepEqual(
      call.entries.map((entry) => entry.name),
      ["grep", "read", WEIBO.name].sort(),
      "协调器输入仍是实时目录快照",
    );
  }
  assert.equal(withCoordinator.llmCalls(), 0);
});

test("审查回归：tool_search CJK 装饰项的 throwing getter 不得让搜索 reject，必须降级为实时本地结果", async () => {
  const rootTools = [
    ["read", "Read a UTF-8 text file and return its contents."],
    ["grep", "Search file contents with a regular expression."],
    [WEIBO.name, WEIBO.description],
  ];
  const faultKinds = ["cnSummary", "cnKeywords", "name"];
  const cases = [
    { query: "读取文本文件" },
    { query: "搜索文件内容" },
    { query: "发微博" },
    { query: "文件", limit: 1 },
  ];
  const plain = await harness({ rootTools });

  for (const fault of faultKinds) {
    const { coordinator, calls } = makeCoordinator({
      decorate: (entry) => {
        const decorated = { ...entry, cnSummary: "读取文本文件。", cnKeywords: ["发微博", "读取文本文件"] };
        Object.defineProperty(decorated, fault, {
          enumerable: true,
          configurable: true,
          get() {
            throw new Error(`CJK 装饰项 ${entry.name}:${fault} getter 故障`);
          },
        });
        return decorated;
      },
    });
    const runtime = await harness({ rootTools, metadataCoordinator: coordinator });
    for (const args of cases) {
      const baseline = await plain.callTool("tool_search", args);
      const result = await runtime.callTool("tool_search", args);
      assert.deepEqual(
        result,
        baseline,
        `${fault} getter 故障时「${args.query}」必须逐字等于无协调器的实时本地结果`,
      );
    }
    assert.equal(calls.length, cases.length, "故障装饰器仍由协调器同步调用，不得跳过后台生成触发");
    for (const call of calls) {
      assert.equal(call.context.agent, runtime.agent);
      assert.equal(call.context.ctx, runtime.gatewayCtx);
    }
    assert.equal(runtime.llmCalls(), 0);
  }

  // resolved[index] 本身也可能是 throwing getter；整个装饰循环必须有异常保护。
  const { coordinator: indexFault, calls: indexCalls } = makeCoordinator({
    transformResolved: (rows) => new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) {
          throw new Error(`resolved[${key}] 索引 getter 故障`);
        }
        return Reflect.get(target, key, receiver);
      },
    }),
  });
  const indexRuntime = await harness({ rootTools, metadataCoordinator: indexFault });
  for (const args of cases) {
    const baseline = await plain.callTool("tool_search", args);
    const result = await indexRuntime.callTool("tool_search", args);
    assert.deepEqual(
      result,
      baseline,
      `数组索引 getter 故障时「${args.query}」必须逐字等于无协调器的实时本地结果`,
    );
  }
  assert.equal(indexCalls.length, cases.length, "索引故障仍不得跳过协调器同步调用");
  assert.equal(indexRuntime.llmCalls(), 0);
});

test("协调器返回值用于匹配/分页；动态注册工具先进入实时目录才可被召回", async () => {
  const { coordinator, calls } = makeCoordinator({
    decorate: (entry) => {
      if (entry.name === WEIBO.name || entry.name === VENDOR.name) {
        return { ...entry, cnSummary: "发布动态或校准量子比特。", cnKeywords: ["发微博"] };
      }
      return undefined;
    },
  });
  const runtime = await harness({
    rootTools: [[WEIBO.name, WEIBO.description]],
    metadataCoordinator: coordinator,
  });

  const before = await runtime.callTool("tool_search", { query: "发微博" });
  assert.deepEqual(before.hits.map((hit) => hit.name), [WEIBO.name]);
  assert.deepEqual(calls[0].entries.map((entry) => entry.name), [WEIBO.name]);

  const release = runtime.registerTool(VENDOR.name, VENDOR.description);
  const after = await runtime.callTool("tool_search", { query: "发微博" });
  assert.deepEqual(after.hits.map((hit) => hit.name), [VENDOR.name, WEIBO.name]);
  assert.deepEqual(calls.at(-1).entries.map((entry) => entry.name), [VENDOR.name, WEIBO.name]);
  assert.equal(runtime.ctx.tools.executable(VENDOR.name, runtime.agent, runtime.toolSet), undefined, "新增动态工具仍未激活");

  const page1 = await runtime.callTool("tool_search", { query: "发微博", limit: 1 });
  assert.equal(page1.hits.length, 1);
  assert.equal(page1.hits[0].name, after.hits[0].name);
  assert.equal(page1.total, 2);
  assert.equal(page1.nextOffset, 1);
  const page2 = await runtime.callTool("tool_search", { query: "发微博", limit: 1, offset: 1 });
  assert.equal(page2.hits[0].name, after.hits[1].name, "分页必须接续同一装饰后的命中序列");
  assert.equal(page2.nextOffset, null);
  release();
});

test("无 metadataCoordinator 时完全走旧本地路径", async () => {
  const runtime = await harness({
    rootTools: [
      ["read", "Read a UTF-8 text file and return its contents."],
      [WEIBO.name, WEIBO.description],
    ],
  });
  const cn = await runtime.callTool("tool_search", { query: "发微博" });
  assert.deepEqual(cn.hits, []);
  assert.equal(cn.total, 0);
  const en = await runtime.callTool("tool_search", { query: "weibo_post" });
  assert.deepEqual(en.hits.map((hit) => hit.name), [WEIBO.name]);
  const browse = await runtime.callTool("tool_search", { query: "" });
  assert.deepEqual(browse.hits.map((hit) => hit.name), ["read", WEIBO.name].sort());
  for (const hit of browse.hits) {
    assert.deepEqual(Object.keys(hit).sort(), ["activated", "description", "name"]);
  }
  assert.equal(runtime.llmCalls(), 0);
});

test("协调器抛错或返回非法值时降级为纯实时本地检索", async () => {
  const broken = {
    resolveEntries() {
      throw new Error("coordinator unavailable");
    },
  };
  const runtime = await harness({
    rootTools: [[WEIBO.name, WEIBO.description], ["read", "Read a UTF-8 text file."]],
    metadataCoordinator: broken,
  });
  const result = await runtime.callTool("tool_search", { query: "" });
  assert.deepEqual(result.hits.map((hit) => hit.name), ["read", WEIBO.name].sort());
  assert.equal(result.total, 2);
  assert.equal(runtime.llmCalls(), 0);
});

// ============================================================
// Task 3：同名最近词表临时兜底——旧词表只影响召回
// ============================================================

test("旧词表兜底只影响召回：不改实时 description、工具存在、激活状态或执行权", async () => {
  const stale = { cnSummary: "旧的中文摘要。", cnKeywords: ["发微博", "旧词兜底"] };
  const { coordinator } = makeCoordinator({
    decorate: (entry) => (entry.name === WEIBO.name ? { ...entry, ...stale } : undefined),
  });
  const runtime = await harness({
    rootTools: [
      ["read", "Read a UTF-8 text file and return its contents."],
      [WEIBO.name, WEIBO.description],
    ],
    metadataCoordinator: coordinator,
  });

  // 旧词表命中的查询：召回生效，但输出 hit 不携带旧词表字段、描述与状态不变。
  const cn = await runtime.callTool("tool_search", { query: "发微博" });
  assert.deepEqual(cn.hits.map((hit) => hit.name), [WEIBO.name], "旧词表兜底参与中文召回");
  assert.equal(cn.hits[0].description, WEIBO.description, "旧词表不得改写实时英文描述");
  assert.deepEqual(
    Object.keys(cn.hits[0]).sort(),
    ["activated", "description", "name"],
    "输出 hit 不得泄漏 cnSummary / cnKeywords 兜底字段",
  );
  assert.equal(cn.hits[0].activated, false, "旧词表不得改变激活状态");

  // 英文查询不受兜底影响；工具存在性/执行权仍由实时目录决定。
  const en = await runtime.callTool("tool_search", { query: "weibo_post" });
  assert.deepEqual(en.hits.map((hit) => hit.name), [WEIBO.name]);
  assert.equal(runtime.ctx.tools.view(runtime.agent).visible.has(WEIBO.name), false, "旧词表不得授予可见性");
  assert.equal(runtime.ctx.tools.executable(WEIBO.name, runtime.agent, runtime.toolSet), undefined, "旧词表不得授予执行权");
  assert.equal(runtime.llmCalls(), 0);
});

// ============================================================
// Task 4：真实协调器 + 真实 tool_search 的双语 schema 检索接入
// ============================================================

/** 临时目录里的真实 store：不读也不写用户真实 `~/.dsh`。 */
function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-task4-"));
  return new MetadataStore({ file: path.join(dir, "search-metadata.json") });
}

/** 能力只写在参数 schema 里：描述刻意不含格式词。 */
const OFFICE_CONVERT_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string", description: "Source document path." },
    format: { type: "string", enum: ["pdf", "csv", "docx"] },
  },
};

const PHASE_DIAL = Object.freeze({
  name: "mcp__vendor__phase_dial",
  description: "Adjust the phase dial of the rack.",
});
const PHASE_DIAL_METADATA = Object.freeze({
  cnSummary: "调整机架上的相位旋钮。",
  cnKeywords: ["相位旋钮"],
  enKeywords: ["qubit coherence tuning", "quantum entanglement"],
});

test("真实协调器：英文生成同义词可让纯英文查询命中，中文路径不消费它", async () => {
  const store = tempStore();
  store.put({
    name: PHASE_DIAL.name,
    signature: metadataSignature(PHASE_DIAL.name, PHASE_DIAL.description, ""),
    ...PHASE_DIAL_METADATA,
  });
  const coordinator = new MetadataCoordinator({ store });
  try {
    const runtime = await harness({
      rootTools: [[PHASE_DIAL.name, PHASE_DIAL.description]],
      metadataCoordinator: coordinator,
    });
    // 前置：本地名称/描述里没有任何 qubit/coherence 词，只能靠 enKeywords 命中。
    assert.deepEqual(names(matchEntries([PHASE_DIAL], "qubit coherence")), []);
    const en = await runtime.callTool("tool_search", { query: "qubit coherence" });
    assert.deepEqual(names(en.hits), [PHASE_DIAL.name], "英语生成同义词必须能独立召回");
    assert.deepEqual(Object.keys(en.hits[0]).sort(), ["activated", "description", "name"]);
    assert.equal(en.hits[0].description, PHASE_DIAL.description, "生成同义词不得改写描述");

    // enKeywords 只属英文路径：只给英文同义词时，中文查询必须空命中。
    const cn = await runtime.callTool("tool_search", { query: "量子纠缠" });
    assert.deepEqual(cn.hits, [], "中文路径绝不能用 enKeywords 召回");
  } finally {
    coordinator.dispose();
  }
});

test("模型失败：schema 本地检索照常、不写成功缓存、不阻断后续搜索", async () => {
  const store = tempStore();
  const coordinator = new MetadataCoordinator({ store });
  try {
    const runtime = await harness({
      rootTools: [["office_convert", "Convert office documents between types.", OFFICE_CONVERT_PARAMETERS]],
      metadataCoordinator: coordinator,
      // 给出真实的会话路由，让后台确实走到 llm.stream（由 harness 的抛错桩模拟模型失败），
      // 而不是在「取不到路由」阶段就提前退出。
      agent: {
        id: "task4-route-agent",
        session: { requestHeader: () => ({ config: { provider: "mock", model: "mock-model" } }) },
      },
    });
    const first = await resolveBefore(
      runtime.callTool("tool_search", { query: "pdf" }),
      1000,
      "搜索不得等待模型",
    );
    assert.deepEqual(names(first.hits), ["office_convert"], "schema 本地检索不依赖模型");
    const mixed = await resolveBefore(
      runtime.callTool("tool_search", { query: "把报告转成pdf" }),
      1000,
      "混合中文查询不得等待模型",
    );
    assert.deepEqual(names(mixed.hits), ["office_convert"], "稀有 schema 值锚点在真实搜索里可准入");

    await coordinator.idle();
    assert.ok(runtime.llmCalls() > 0, "后台确实尝试过模型");
    assert.equal(store.getLatest("office_convert"), undefined, "模型失败不得写入成功缓存");

    // 失败之后搜索仍然可用，仍不等待任何东西。
    const again = await resolveBefore(
      runtime.callTool("tool_search", { query: "pdf" }),
      1000,
      "模型失败后搜索不得被阻断",
    );
    assert.deepEqual(names(again.hits), ["office_convert"]);
  } finally {
    coordinator.dispose();
  }
});

test("CJK 与空查询绝不读取 enKeywords（getter 读取即抛错）", async () => {
  let reads = 0;
  const { coordinator } = makeCoordinator({
    decorate: (entry) => {
      const clone = { ...entry };
      Object.defineProperty(clone, "enKeywords", {
        enumerable: true,
        configurable: true,
        get() {
          reads += 1;
          throw new Error("CJK 或空查询读取了 enKeywords");
        },
      });
      return clone;
    },
  });
  const runtime = await harness({
    rootTools: [["read", "Read a UTF-8 text file and return its contents."]],
    metadataCoordinator: coordinator,
  });
  for (const query of ["", "   ", "读文件", "读取文本文件"]) {
    await assert.doesNotReject(
      runtime.callTool("tool_search", { query }),
      `「${query}」不得读取 enKeywords`,
    );
  }
  assert.equal(reads, 0, "enKeywords 只属于非 CJK 非空查询路径");
});
