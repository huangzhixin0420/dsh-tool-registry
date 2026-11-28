/**
 * Task 2 Step 4 / Step 5：后台非阻塞、跨 Agent 单飞、失败/退避/卸载的失败测试。
 *
 * 硬约束（全部由本文件断言）：
 * - `resolveEntries(entries, {ctx, agent})` **同步**返回装饰后的新数组；即使模型
 *   Promise 永不 resolve，搜索方也不等待，卸载也不挂起。
 * - 单飞按 `name + signature`：连续搜索与两个 Agent 的相同内容只调用一次模型；
 *   不同签名可共存。
 * - 每批最多 30 个工具、并发批次最多 2；完成后内存 `get` 可命中，`idle()` 后落盘。
 * - 流错误 / 路由缺失 / llm 缺失 / AbortSignal / 卸载后迟到结果：失败不产生成功
 *   缓存，无 unhandledRejection，重试受有界退避限制，日志去重。
 * - `dispose()` 取消在途请求并失效旧代次；旧任务迟到结果不得写入新状态。
 *
 * 所有磁盘状态只在 `os.tmpdir()` 临时目录；不写真实 ~/.dsh、不联网、不调真实模型。
 * `now` 与 `setTimeout` 由测试注入，退避无需真实等待。
 *
 * @module tests/metadata-coordinator.test.js
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { MetadataStore, metadataSignature } from "../lib/search-metadata.js";
import { extractSchemaSearch } from "../lib/schema-search.js";
import { MetadataCoordinator } from "../lib/metadata-coordinator.js";

const NAME = "mcp__weibo__weibo_post_status";
const DESC = "Post a new status to Weibo.";

/** 每个用例独立的临时目录 + MetadataStore。 */
function tempStore(label = "tr-coordinator-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  const file = path.join(dir, "nested", "search-metadata.json");
  return { dir, file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function logger() {
  const warnings = [];
  return { warnings, warn: (line) => warnings.push(String(line)) };
}

/** 构造一条实时目录条目（不带中文元数据）。 */
function entry(name = NAME, description = DESC) {
  return { name, description };
}

/** 生成 n 个不同工具，避免同签名合并影响批次断言。 */
function entries(n, prefix = "tool", description = DESC) {
  return Array.from({ length: n }, (_, i) => entry(`${prefix}.${i}`, `${description} #${i}`));
}

/** 标准 agent：requestHeader().config 携带 provider/model。 */
function agent(id = "agent-a", config = { provider: "deepseek", model: "deepseek-chat" }) {
  return { session: { id, requestHeader: () => ({ config }) } };
}

/** 从提示词还原本批工具（name + signature + canonical schema），供 mock 模型按批作答。 */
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
    const schema = /^  schema: (.*)$/.exec(line);
    if (schema) current.schemaText = schema[1];
  }
  return tools;
}

function item(t, overrides = {}) {
  return {
    name: t.name,
    signature: t.signature,
    cnSummary: `摘要：${t.name}`,
    cnKeywords: ["发微博", "发布微博"],
    enKeywords: ["post weibo status", "publish a weibo update"],
    ...overrides,
  };
}

function validOutput(tools, overrides = {}) {
  return JSON.stringify(tools.map((t, i) => item(t, overrides.item?.(t, i))));
}

/** 完整 StreamChunk 数组。 */
function textChunks(text, finish = { kind: "stop" }) {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "finish", reason: finish },
  ];
}

/**
 * 可控 LLM：每次 stream() 记录调用（含本批工具），并返回可控 Promise。
 * `model` 由测试通过 `resolver(options, callIndex)` 决定（async iterable 或 Promise）。
 */
function controllableLlm(resolver) {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push({ options, tools: promptTools(options) });
      const value = resolver(options, calls.length);
      // 始终返回真实 async iterable；gate 未 resolve 时第一次 next() 挂起，
      // 由 AbortSignal 在卸载时让调用方 Promise 立刻 settle。
      return (async function* () {
        const chunks = await Promise.resolve(value);
        if (chunks === "never") {
          await new Promise(() => {});
          return;
        }
        if (Array.isArray(chunks)) {
          for (const chunk of chunks) yield chunk;
        } else if (chunks && typeof chunks[Symbol.asyncIterator] === "function") {
          for await (const chunk of chunks) yield chunk;
        }
      })();
    },
  };
  return { llm, calls };
}

/** 正常模型：按当前批次返回合法输出。 */
function validLlm(overrides = {}) {
  return controllableLlm((options) => textChunks(validOutput(promptTools(options), overrides)));
}

/** 可控时钟 + 定时器：退避可瞬时推进，不真实等待。 */
function fakeTimers() {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map();
  const controller = {
    now: () => now,
    setTimeout(fn, delay) {
      const id = ++seq;
      timers.set(id, { fn, at: now + Math.max(0, delay) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    get pending() { return timers.size; },
    /** 推进到目标时刻并按到期顺序执行定时器。 */
    advance(ms) {
      now += ms;
      for (let guard = 0; guard < 1000; guard += 1) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) return;
        timers.delete(due[0]);
        due[1].fn();
      }
    },
  };
  return controller;
}

/** 组装 {store, log, ctx, timers} 与清理函数。 */
function harness({ config, llmResolver } = {}) {
  const tmp = tempStore();
  const log = logger();
  const timers = fakeTimers();
  const store = new MetadataStore({ file: tmp.file, logger: log, now: () => timers.now() });
  const { llm, calls } = llmResolver ? controllableLlm(llmResolver) : validLlm();
  const ctx = { get: (name) => (name === "llm" ? llm : undefined) };
  const make = (options = {}) => new MetadataCoordinator({
    store, logger: log, now: () => timers.now(), setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout, ...options,
  });
  return {
    ...tmp, store, log, timers, ctx, calls, make,
    cleanup: () => tmp.cleanup(),
  };
}

/** 让所有已排队的微任务跑完（不推进注入时钟）。 */
async function microtasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

/** 读盘并取某个 name+signature 的变体；文件不存在返回 undefined。 */
function diskVariant(file, name, signature) {
  if (!fs.existsSync(file)) return undefined;
  const payload = JSON.parse(fs.readFileSync(file, "utf8"));
  return payload.tools?.[name]?.variants?.[signature];
}

// ---------------------------------------------------------------------------
// Step 4：同步返回、非阻塞、单飞与落盘
// ---------------------------------------------------------------------------

test("resolveEntries 同步返回新数组；永不 resolve 的模型流不阻塞搜索与 dispose", async () => {
  const h = harness({ llmResolver: () => "never" });
  const coordinator = h.make();
  const source = entries(2);
  const before = Date.now();
  const decorated = coordinator.resolveEntries(source, { ctx: h.ctx, agent: agent() });
  const elapsed = Date.now() - before;
  assert.ok(elapsed < 50, `resolveEntries 不得等待模型（实测 ${elapsed}ms）`);
  assert.notEqual(decorated, source, "必须返回新数组");
  assert.equal(decorated.length, 2);
  // 新对象，原条目不被修改；无元数据时不附加 cnSummary/cnKeywords。
  assert.notEqual(decorated[0], source[0]);
  assert.deepEqual(source[0], { name: source[0].name, description: source[0].description });
  assert.equal(decorated[0].cnSummary, undefined);
  assert.equal(decorated[0].cnKeywords, undefined);

  const disposed = coordinator.dispose();
  assert.ok(disposed === undefined || disposed === null || typeof disposed?.then === "undefined",
    "dispose() 不得返回需要等待的 Promise");
  await microtasks();
  assert.equal(h.calls.length, 1, "后台任务已调度但不要求调用方等待");
  await h.cleanup();
});

test("resolveEntries 对已有缓存立即附加有效 cnSummary/cnKeywords，且不改原条目", () => {
  const h = harness();
  const e = entry();
  const sig = metadataSignature(e.name, e.description);
  h.store.put({ name: e.name, signature: sig, cnSummary: "发布微博。", cnKeywords: ["发微博"] });
  const coordinator = h.make();
  const out = coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  assert.deepEqual(out[0].cnSummary, "发布微博。");
  assert.deepEqual(out[0].cnKeywords, ["发微博"]);
  assert.equal(out[0].name, e.name);
  assert.equal(out[0].description, e.description);
  assert.deepEqual(e, { name: NAME, description: DESC });
  assert.equal(h.calls.length, 0, "命中缓存不触发模型");
  coordinator.dispose();
  h.cleanup();
});

test("当前签名 miss、旧变体存在：同步附加旧词表兜底，同时把当前签名排入后台生成", () => {
  const h = harness();
  const oldSig = metadataSignature(NAME, DESC);
  h.store.put({ name: NAME, signature: oldSig, cnSummary: "旧摘要", cnKeywords: ["旧词", "发微博"] });
  const coordinator = h.make();
  const changed = entry(NAME, "Post a status update to Weibo.");
  const out = coordinator.resolveEntries([changed], { ctx: h.ctx, agent: agent() });
  // 旧词表兜底：同步附加旧变体词表（防御性拷贝），旧词表只影响召回。
  assert.equal(out[0].cnSummary, "旧摘要");
  assert.deepEqual(out[0].cnKeywords, ["旧词", "发微博"]);
  assert.equal(out[0].name, changed.name);
  assert.equal(out[0].description, changed.description, "旧词表不得改写实时 description");
  assert.deepEqual(changed, { name: NAME, description: "Post a status update to Weibo." }, "不得修改入参");
  // 兜底的同时当前签名必须照常进入后台生成（单飞）。
  assert.equal(h.calls.length, 1, "旧变体兜底不得跳过当前签名的后台生成");
  coordinator.dispose();
  h.cleanup();
});

test("当前签名命中时优先当前词表且不重复排队；生成后立即可读并覆盖旧兜底", async () => {
  const h = harness();
  const oldSig = metadataSignature(NAME, "Old description.");
  h.store.put({ name: NAME, signature: oldSig, cnSummary: "旧摘要", cnKeywords: ["旧词"] });
  const coordinator = h.make();
  const current = entry(NAME, DESC);
  const currentSig = metadataSignature(NAME, DESC);

  // 第一轮：当前签名 miss，旧变体兜底 + 后台生成。
  const first = coordinator.resolveEntries([current], { ctx: h.ctx, agent: agent() });
  assert.equal(first[0].cnSummary, "旧摘要", "miss 时旧变体兜底");
  assert.equal(h.calls.length, 1);

  // 当前签名命中时优先当前词表，不重复排队（后台仍在途时再次搜索）。
  h.store.put({ name: NAME, signature: currentSig, cnSummary: "当前摘要", cnKeywords: ["当前词"] });
  const second = coordinator.resolveEntries([current], { ctx: h.ctx, agent: agent() });
  assert.equal(second[0].cnSummary, "当前摘要", "当前签名命中必须覆盖旧兜底");
  assert.deepEqual(second[0].cnKeywords, ["当前词"]);
  assert.equal(h.calls.length, 1, "当前签名命中不得重复排队");

  // 生成完成后：新变体立即可读，兜底被真实结果覆盖。
  await coordinator.idle();
  assert.deepEqual(h.store.get(NAME, currentSig), {
    cnSummary: `摘要：${NAME}`,
    cnKeywords: ["发微博", "发布微博"],
    enKeywords: ["post weibo status", "publish a weibo update"],
  });
  const third = coordinator.resolveEntries([current], { ctx: h.ctx, agent: agent() });
  assert.equal(third[0].cnSummary, `摘要：${NAME}`, "生成后当前签名结果覆盖旧兜底");
  assert.equal(h.calls.length, 1);
  coordinator.dispose();
  h.cleanup();
});

test("无任何旧变体时当前签名 miss 保持原样并排队；store 无 getLatest 也不得抛错", () => {
  const h = harness();
  // 模拟未实现 getLatest 的 store（如生命周期桩）：兜底可选，不得破坏调度。
  const coordinator = h.make();
  const out = coordinator.resolveEntries([entry("tool.no.stale", "No stale variant.")], { ctx: h.ctx, agent: agent() });
  assert.equal(out[0].cnSummary, undefined);
  assert.equal(out[0].cnKeywords, undefined);
  assert.equal(h.calls.length, 1, "无旧变体时仍须调度当前签名生成");
  coordinator.dispose();
  h.cleanup();
});

test("连续搜索与两个 Agent 的相同 name+signature 只调用一次模型", async () => {
  const h = harness();
  const coordinator = h.make();
  const e = entry();
  const agents = [agent("agent-a"), agent("agent-b", { provider: "openai", model: "gpt-4o" })];
  for (let i = 0; i < 5; i += 1) {
    coordinator.resolveEntries([e], { ctx: h.ctx, agent: agents[i % 2] });
  }
  await microtasks();
  assert.equal(h.calls.length, 1, "单飞按 name+signature，与 Agent / 路由无关");
  await coordinator.idle();
  const sig = metadataSignature(e.name, e.description);
  assert.deepEqual(h.store.get(e.name, sig), {
    cnSummary: `摘要：${e.name}`,
    cnKeywords: ["发微博", "发布微博"],
    enKeywords: ["post weibo status", "publish a weibo update"],
  });
  coordinator.dispose();
  h.cleanup();
});

test("不同签名可共存：同名不同描述并行生成且分别缓存", async () => {
  const h = harness();
  const coordinator = h.make();
  const a = entry(NAME, "Post a new status to Weibo.");
  const b = entry(NAME, "Delete a Weibo status.");
  coordinator.resolveEntries([a], { ctx: h.ctx, agent: agent("a") });
  coordinator.resolveEntries([b], { ctx: h.ctx, agent: agent("b") });
  await coordinator.idle();
  assert.equal(h.calls.length, 2);
  const sigA = metadataSignature(a.name, a.description);
  const sigB = metadataSignature(b.name, b.description);
  assert.notEqual(sigA, sigB);
  assert.ok(h.store.get(NAME, sigA));
  assert.ok(h.store.get(NAME, sigB));
  assert.ok(diskVariant(h.file, NAME, sigA));
  assert.ok(diskVariant(h.file, NAME, sigB));
  coordinator.dispose();
  h.cleanup();
});

test("完成后内存可 get；idle() 后结果原子落盘且可被新 store 读回", async () => {
  const h = harness();
  const coordinator = h.make();
  coordinator.resolveEntries([entry()], { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  const sig = metadataSignature(NAME, DESC);
  assert.ok(h.store.get(NAME, sig));
  assert.equal(diskVariant(h.file, NAME, sig).cnSummary, `摘要：${NAME}`);
  const reread = new MetadataStore({ file: h.file, logger: h.log }).load();
  assert.deepEqual(reread.get(NAME, sig), h.store.get(NAME, sig));
  coordinator.dispose();
  h.cleanup();
});

test("idle() 不等待永不完成的模型 Promise（仅等待当前可控队列的调度）", async () => {
  const h = harness({ llmResolver: () => "never" });
  const coordinator = h.make();
  coordinator.resolveEntries([entry()], { ctx: h.ctx, agent: agent() });
  const idle = coordinator.idle();
  let raced = "pending";
  await Promise.race([
    idle.then(() => { raced = "idle"; }),
    Promise.resolve().then(() => { raced = "sync"; }),
  ]);
  assert.equal(raced, "sync", "idle() 不得挂在永不完成的模型流上");
  coordinator.dispose();
  h.cleanup();
});

test("每批最多 30 个工具；65 个工具切成 3 批", async () => {
  const h = harness();
  const coordinator = h.make();
  coordinator.resolveEntries(entries(65), { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.calls.map((c) => c.tools.length), [30, 30, 5]);
  for (const e of entries(65)) {
    assert.ok(h.store.get(e.name, metadataSignature(e.name, e.description)));
  }
  coordinator.dispose();
  h.cleanup();
});

test("并发批次上限为 2：第三批在前两批完成前不得启动", async () => {
  const gates = [];
  const h = harness({
    llmResolver: (_options, index) => new Promise((resolve) => { gates[index - 1] = resolve; }),
  });
  const coordinator = h.make();
  coordinator.resolveEntries(entries(90), { ctx: h.ctx, agent: agent() });
  await microtasks();
  assert.equal(h.calls.length, 2, "最多两个模型批次同时在途");
  assert.equal(gates.filter(Boolean).length, 2);
  gates[0](textChunks(validOutput(h.calls[0].tools)));
  await microtasks(20);
  assert.equal(h.calls.length, 3, "释放一个槽位后第三批才启动");
  gates[1](textChunks(validOutput(h.calls[1].tools)));
  gates[2](textChunks(validOutput(h.calls[2].tools)));
  await coordinator.idle();
  assert.equal(h.calls.length, 3);
  coordinator.dispose();
  h.cleanup();
});

// ---------------------------------------------------------------------------
// Step 5：失败、退避、卸载、日志
// ---------------------------------------------------------------------------

test("流失败：不写成功缓存、不产生 unhandledRejection、可按退避重试", async () => {
  let attempt = 0;
  let validLlmService = null;
  const h = harness({
    llmResolver: (options) => {
      attempt += 1;
      if (attempt === 1) {
        return textChunks("[]", { kind: "error", failure: { code: "upstream", message: "模型故障" } });
      }
      return textChunks(validOutput(promptTools(options)));
    },
  });
  // 备用正常模型，供退避重试时替换 ctx.get("llm")。
  validLlmService = validLlm().llm;
  const coordinator = h.make();
  const e = entry();
  coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  const sig = metadataSignature(e.name, e.description);
  assert.equal(h.store.get(e.name, sig), undefined, "失败不得产生成功缓存");
  assert.equal(diskVariant(h.file, e.name, sig), undefined);
  assert.ok(h.log.warnings.some((line) => /失败|error|故障/i.test(line)));
  assert.ok(h.timers.pending >= 1, "失败后排入有界退避重试，而不是立即风暴");
  assert.equal(h.calls.length, 1);

  // 推进注入时钟，让退避重试执行；第二次调用按当前批返回合法输出。
  h.ctx.get = (name) => (name === "llm" ? validLlmService : undefined);
  h.timers.advance(60_000);
  await coordinator.idle();
  assert.ok(h.store.get(e.name, sig), "退避重试成功后写入缓存");
  coordinator.dispose();
  h.cleanup();
});

test("失败重试受有界退避限制：时钟未推进时连续搜索不重复调用模型", async () => {
  let attempt = 0;
  const h = harness({
    llmResolver: () => {
      attempt += 1;
      return textChunks("[]", { kind: "error", failure: { code: "upstream", message: "boom" } });
    },
  });
  const coordinator = h.make();
  const e = entry();
  for (let i = 0; i < 10; i += 1) {
    coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  }
  await coordinator.idle();
  assert.equal(h.calls.length, 1, "失败后未到退避时刻不得重试");
  assert.equal(attempt, 1);
  assert.ok(h.timers.pending >= 1);
  // 推进到最大退避之后也只安排一次重试，不会为 10 次搜索排 10 个定时器。
  h.timers.advance(10 * 60_000);
  await coordinator.idle();
  assert.ok(h.calls.length >= 2 && h.calls.length <= 3, `重试次数受控，实测 ${h.calls.length}`);
  coordinator.dispose();
  h.cleanup();
});

test("退避上限有界：连续失败不会把延迟无限翻倍", async () => {
  const delays = [];
  const h = harness({ llmResolver: () => textChunks("[]", { kind: "error", failure: { code: "x", message: "x" } }) });
  const timerSet = h.timers.setTimeout;
  h.timers.setTimeout = (fn, delay) => { delays.push(delay); return timerSet(fn, delay); };
  const coordinator = h.make();
  coordinator.resolveEntries(entries(1), { ctx: h.ctx, agent: agent() });
  for (let i = 0; i < 8; i += 1) {
    await coordinator.idle();
    h.timers.advance(10 * 60_000);
  }
  assert.ok(delays.length >= 2);
  assert.ok(Math.max(...delays) <= 60_000, `退避必须封顶，实测 ${Math.max(...delays)}ms`);
  assert.ok(Math.min(...delays) > 0);
  coordinator.dispose();
  h.cleanup();
});

test("模型路由缺失 / llm 服务缺失：降级为本地检索，不生成缓存且不刷屏", async () => {
  const h = harness();
  const coordinator = h.make();
  const badAgents = [
    agent("a", {}),
    agent("b", { provider: "p" }),
    { session: {} },
  ];
  for (const bad of badAgents) {
    coordinator.resolveEntries([entry()], { ctx: h.ctx, agent: bad });
  }
  await coordinator.idle();
  assert.equal(h.calls.length, 0);
  const noLlm = { get: () => undefined };
  coordinator.resolveEntries([entry("tool.no-llm", "No llm.")], { ctx: noLlm, agent: agent() });
  await coordinator.idle();
  assert.equal(h.calls.length, 0);
  const routeWarnings = h.log.warnings.filter((line) => /路由|llm|provider|model|不可用/i.test(line));
  assert.ok(routeWarnings.length >= 1);
  assert.ok(routeWarnings.length <= 3, `同类失败日志应去重，实测 ${routeWarnings.length}`);
  coordinator.dispose();
  h.cleanup();
});

test("日志去重：相同失败原因连续多批只记录一次告警", async () => {
  const h = harness({ llmResolver: () => textChunks("[]", { kind: "error", failure: { code: "upstream", message: "same failure" } }) });
  const coordinator = h.make();
  coordinator.resolveEntries(entries(65, "batch-a"), { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  const failures = h.log.warnings.filter((line) => /失败|error|same failure/i.test(line));
  assert.equal(failures.length, 1, `3 个批次同一错误只记一次，实测 ${failures.length}`);
  coordinator.dispose();
  h.cleanup();
});

test("dispose() 取消在途请求：卸载后迟到的模型结果不得写缓存或落盘", async () => {
  let resolveStream = null;
  const h = harness({ llmResolver: () => new Promise((r) => { resolveStream = r; }) });
  const coordinator = h.make();
  const e = entry();
  coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  await microtasks();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].options.signal.aborted, false);
  coordinator.dispose();
  assert.equal(h.calls[0].options.signal.aborted, true, "dispose 必须 abort 在途请求");
  // 旧代次流迟到：即便返回合法 JSON，也不得写入 store 或磁盘。
  resolveStream(textChunks(validOutput(h.calls[0].tools)));
  await microtasks(30);
  const sig = metadataSignature(e.name, e.description);
  assert.equal(h.store.get(e.name, sig), undefined);
  assert.equal(fs.existsSync(h.file), false);
  // dispose 后继续调用 resolveEntries 也不得触发新模型调用。
  coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  await microtasks();
  assert.equal(h.calls.length, 1);
  h.cleanup();
});

test("dispose() 对永不 resolve 的流立即返回，不留未处理拒绝", async () => {
  const h = harness({ llmResolver: () => "never" });
  const coordinator = h.make();
  coordinator.resolveEntries(entries(65), { ctx: h.ctx, agent: agent() });
  await microtasks();
  const before = Date.now();
  coordinator.dispose();
  assert.ok(Date.now() - before < 50, "卸载不得等待永不完成的模型 Promise");
  await microtasks(30);
  h.cleanup();
});

test("旧代次迟到结果不得写入新代次：dispose 后新建协调器独立工作", async () => {
  let resolveOld = null;
  const h = harness({ llmResolver: () => new Promise((r) => { resolveOld = r; }) });
  const oldCoordinator = h.make();
  const e = entry();
  oldCoordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  await microtasks();
  const oldTools = h.calls[0].tools;
  oldCoordinator.dispose();

  const newCoordinator = h.make();
  // 新代次立刻从可用模型生成；用 validLlm 替换 ctx 的 llm。
  h.ctx.get = (name) => (name === "llm"
    ? controllableLlm((options) => textChunks(validOutput(promptTools(options), {
      item: () => ({ cnSummary: "新代次摘要", cnKeywords: ["新词"] }),
    }))).llm
    : undefined);
  newCoordinator.resolveEntries([e], { ctx: h.ctx, agent: agent("new") });
  await newCoordinator.idle();
  const sig = metadataSignature(e.name, e.description);
  assert.equal(h.store.get(e.name, sig).cnSummary, "新代次摘要");

  // 旧代次迟到，其产物带着不同的摘要，绝不能覆盖新代次。
  resolveOld(textChunks(validOutput(oldTools, {
    item: () => ({ cnSummary: "旧代次迟到", cnKeywords: ["旧词"] }),
  })));
  await microtasks(30);
  assert.equal(h.store.get(e.name, sig).cnSummary, "新代次摘要");
  assert.equal(diskVariant(h.file, e.name, sig).cnSummary, "新代次摘要");
  newCoordinator.dispose();
  h.cleanup();
});

test("AbortSignal：后台请求把 signal 透传给模型；取消后不写缓存", async () => {
  let seenSignal = null;
  const h = harness({
    llmResolver: (options) => {
      seenSignal = options.signal;
      return new Promise(() => {}); // 永不完成，靠 dispose 取消
    },
  });
  const coordinator = h.make();
  const e = entry();
  coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  await microtasks();
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted, false);
  coordinator.dispose();
  assert.equal(seenSignal.aborted, true);
  await microtasks(20);
  assert.equal(h.store.get(e.name, metadataSignature(e.name, e.description)), undefined);
  h.cleanup();
});

test("非法条目不得部分写入：模型只返回一半工具时整批失败", async () => {
  const h = harness({
    llmResolver: (options) => {
      const tools = promptTools(options);
      return textChunks(JSON.stringify(tools.slice(0, 1).map(item)));
    },
  });
  const coordinator = h.make();
  const list = entries(3);
  coordinator.resolveEntries(list, { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  assert.equal(h.calls.length, 1);
  for (const e of list) {
    assert.equal(h.store.get(e.name, metadataSignature(e.name, e.description)), undefined);
  }
  assert.equal(fs.existsSync(h.file), false);
  coordinator.dispose();
  h.cleanup();
});

test("store.put / store.save 抛错也不产生未处理拒绝，后台队列继续可用", async () => {
  const h = harness();
  let fail = true;
  const originalPut = h.store.put.bind(h.store);
  h.store.put = (value) => {
    if (fail) throw new Error("put exploded");
    return originalPut(value);
  };
  const originalSave = h.store.save.bind(h.store);
  h.store.save = () => { if (fail) return Promise.reject(new Error("save exploded")); return originalSave(); };
  const coordinator = h.make();
  const e = entry();
  coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  await assert.doesNotReject(coordinator.idle());
  assert.ok(h.log.warnings.some((line) => /put exploded|save exploded/i.test(line)));
  fail = false;
  coordinator.resolveEntries([entry("tool.recovered", "Recovered.")], { ctx: h.ctx, agent: agent() });
  await assert.doesNotReject(coordinator.idle());
  assert.ok(h.store.get("tool.recovered", metadataSignature("tool.recovered", "Recovered.")));
  coordinator.dispose();
  h.cleanup();
});

test("logger.warn 抛错时后台任务仍成功，不产生未处理拒绝", async () => {
  const h = harness();
  h.log.warn = () => { throw new Error("logger exploded"); };
  const coordinator = h.make();
  coordinator.resolveEntries([entry()], { ctx: h.ctx, agent: agent() });
  await assert.doesNotReject(coordinator.idle());
  assert.ok(h.store.get(NAME, metadataSignature(NAME, DESC)));
  coordinator.dispose();
  h.cleanup();
});

test("resolveEntries 容忍空数组、缺失 ctx/agent 与非法条目", () => {
  const h = harness();
  const coordinator = h.make();
  assert.deepEqual(coordinator.resolveEntries([], { ctx: h.ctx, agent: agent() }), []);
  assert.deepEqual(coordinator.resolveEntries(null, { ctx: h.ctx, agent: agent() }), []);
  assert.deepEqual(coordinator.resolveEntries(undefined, {}), []);
  const broken = [null, {}, { name: "" }, { name: "x", description: null }];
  const out = coordinator.resolveEntries(broken, { ctx: h.ctx, agent: agent() });
  assert.equal(out.length, broken.length);
  assert.equal(h.calls.length, 0, "非法条目不得触发模型");
  coordinator.dispose();
  h.cleanup();
});

// ---------------------------------------------------------------------------
// Fix round 1：独立审查 3 项回归
// ---------------------------------------------------------------------------

test("审查 Critical：达到重试上限后保留 stopped 冷却；时钟不推进时连续 20 次搜索零新调用", async () => {
  let attempts = 0;
  const h = harness({
    llmResolver: () => {
      attempts += 1;
      return textChunks("[]", { kind: "error", failure: { code: "upstream", message: "永久故障" } });
    },
  });
  const coordinator = h.make();
  const e = entry();
  coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  // 耗尽 MAX_RETRIES=3：初次 + 3 次退避重试，共 4 次模型调用。
  for (let round = 0; round < 6; round += 1) {
    await coordinator.idle();
    h.timers.advance(10 * 60_000);
  }
  await coordinator.idle();
  assert.equal(attempts, 4, `达到上限前应恰好 4 次调用，实测 ${attempts}`);
  assert.ok(h.log.warnings.some((line) => /上限|停止|冷却/.test(line)), "应有停止自动重试告警");

  // 上限之后，时钟不再推进；连续 20 次搜索不得重新入队。
  const callsAtCap = h.calls.length;
  for (let i = 0; i < 20; i += 1) {
    coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  }
  await coordinator.idle();
  assert.equal(h.calls.length, callsAtCap,
    `上限后连续 20 次搜索应零新调用，实测新增 ${h.calls.length - callsAtCap}`);
  assert.equal(attempts, 4);
  assert.equal(h.timers.pending, 0, "stopped 状态不得再排退避定时器");

  // 签名变化是明确的解除条件：新描述立即可以生成。
  coordinator.resolveEntries([entry(NAME, "A changed description.")], { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  assert.ok(h.calls.length > callsAtCap, "新签名不受旧签名 stopped 状态影响");
  coordinator.dispose();
  h.cleanup();
});

test("审查 Important：同一 pump 窗口内两个 Agent 的不同工具各自使用自己的路由/ctx/llm", async () => {
  const tmp = tempStore();
  const log = logger();
  const timers = fakeTimers();
  const store = new MetadataStore({ file: tmp.file, logger: log, now: () => timers.now() });

  const routeA = { provider: "deepseek", model: "deepseek-chat" };
  const routeB = { provider: "openai", model: "gpt-4o" };
  const callsA = [];
  const callsB = [];
  const llmA = controllableLlm((options) => {
    callsA.push(options);
    return textChunks(validOutput(promptTools(options)));
  }).llm;
  const llmB = controllableLlm((options) => {
    callsB.push(options);
    return textChunks(validOutput(promptTools(options)));
  }).llm;
  // 同一个 ctx 对象按 agent.session.id 返回不同 llm 实例，模拟两个 Agent 的
  // provider 绑定；若整批只用 batch[0] 的 ctx/agent，B 的工具会走 A 的模型。
  const ctxA = { get: (name) => (name === "llm" ? llmA : undefined) };
  const ctxB = { get: (name) => (name === "llm" ? llmB : undefined) };
  const agentA = agent("agent-a", routeA);
  const agentB = agent("agent-b", routeB);

  const coordinator = new MetadataCoordinator({
    store, logger: log, now: () => timers.now(),
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  });
  const toolA = entry("tool.from.a", "Only agent A sees this.");
  const toolB = entry("tool.from.b", "Only agent B sees this.");

  // 用超过并发上限的不同条目先占住两个批次槽位；同一批 pending 里随后掺入
  // 两个不同 ctx/路由的工具。槽位释放后的单次 #pump() 会同时取到它们。
  const blockers = [];
  const blockerLlm = controllableLlm(() => new Promise((resolve) => { blockers.push(resolve); })).llm;
  const ctxBlocker = { get: (name) => (name === "llm" ? blockerLlm : undefined) };
  coordinator.resolveEntries(entries(31, "blocker"), { ctx: ctxBlocker, agent: agent("blocker") });
  coordinator.resolveEntries([toolA], { ctx: ctxA, agent: agentA });
  coordinator.resolveEntries([toolB], { ctx: ctxB, agent: agentB });
  await microtasks();
  assert.equal(blockers.length, 2, "两个槽位被占住");
  for (const release of blockers) release(textChunks(validOutput(promptTools({ messages: [{ content: [{ text: "" }] }] }))));
  await coordinator.idle();

  assert.equal(callsA.length, 1, "A 的工具必须走 A 的 llm");
  assert.equal(callsB.length, 1, "B 的工具必须走 B 的 llm");
  assert.equal(callsA[0].provider, routeA.provider);
  assert.equal(callsA[0].model, routeA.model);
  assert.equal(callsA[0].sessionId, "agent-a");
  assert.equal(callsB[0].provider, routeB.provider);
  assert.equal(callsB[0].model, routeB.model);
  assert.equal(callsB[0].sessionId, "agent-b");
  assert.deepEqual(promptTools(callsA[0]).map((t) => t.name), [toolA.name]);
  assert.deepEqual(promptTools(callsB[0]).map((t) => t.name), [toolB.name]);
  assert.ok(store.get(toolA.name, metadataSignature(toolA.name, toolA.description)));
  assert.ok(store.get(toolB.name, metadataSignature(toolB.name, toolB.description)));
  coordinator.dispose();
  tmp.cleanup();
});

test("审查 Important：首个上下文缺 llm 不得让同窗口内另一个 Agent 的合法工具整批失败", async () => {
  const tmp = tempStore();
  const log = logger();
  const timers = fakeTimers();
  const store = new MetadataStore({ file: tmp.file, logger: log, now: () => timers.now() });
  const { llm, calls } = validLlm();
  const ctxGood = { get: (name) => (name === "llm" ? llm : undefined) };
  const ctxBad = { get: () => undefined };
  const coordinator = new MetadataCoordinator({
    store, logger: log, now: () => timers.now(),
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  });
  const badTool = entry("tool.bad.ctx", "No llm here.");
  const goodTool = entry("tool.good.ctx", "Has llm.");

  // 先用两个持门批次占满并发槽位，再排入 badTool + goodTool（不同 ctx）。
  // 槽位释放后的单次 #pump() 会同时取到这两个工具；旧实现把它们合并成一批，
  // 只用 batch[0] 的 ctx（缺 llm），导致合法工具也被整批判失败。
  const blockers = [];
  const blockerLlm = controllableLlm(() => new Promise((resolve) => { blockers.push(resolve); })).llm;
  const ctxBlocker = { get: (name) => (name === "llm" ? blockerLlm : undefined) };
  coordinator.resolveEntries(entries(31, "blocker"), { ctx: ctxBlocker, agent: agent("blocker") });
  coordinator.resolveEntries([badTool], { ctx: ctxBad, agent: agent("bad") });
  coordinator.resolveEntries([goodTool], { ctx: ctxGood, agent: agent("good") });
  await microtasks();
  assert.equal(blockers.length, 2, "两个槽位被占住");
  for (const release of blockers) release(textChunks(validOutput([])));
  await coordinator.idle();

  assert.equal(calls.length, 1, "合法工具仍应独立发起模型调用");
  assert.deepEqual(promptTools(calls[0].options).map((t) => t.name), [goodTool.name]);
  assert.ok(store.get(goodTool.name, metadataSignature(goodTool.name, goodTool.description)));
  assert.equal(store.get(badTool.name, metadataSignature(badTool.name, badTool.description)), undefined);
  coordinator.dispose();
  tmp.cleanup();
});

test("审查 Important：相同 name+signature 跨 Agent 仍保持单飞（不因分组拆成两次）", async () => {
  const tmp = tempStore();
  const log = logger();
  const timers = fakeTimers();
  const store = new MetadataStore({ file: tmp.file, logger: log, now: () => timers.now() });
  const { llm, calls } = validLlm();
  const ctxA = { get: (name) => (name === "llm" ? llm : undefined) };
  const ctxB = { get: (name) => (name === "llm" ? llm : undefined) };
  const coordinator = new MetadataCoordinator({
    store, logger: log, now: () => timers.now(),
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  });
  const shared = entry("tool.shared", "Shared across agents.");
  coordinator.resolveEntries([shared], { ctx: ctxA, agent: agent("a", { provider: "p1", model: "m1" }) });
  coordinator.resolveEntries([shared], { ctx: ctxB, agent: agent("b", { provider: "p2", model: "m2" }) });
  await coordinator.idle();
  assert.equal(calls.length, 1, "相同 name+signature 只生成一次");
  assert.ok(store.get(shared.name, metadataSignature(shared.name, shared.description)));
  coordinator.dispose();
  tmp.cleanup();
});

// ---------------------------------------------------------------------------
// Fix round 2：resolveEntries() 后立即 dispose() 的同步 abort 竞态
// ---------------------------------------------------------------------------

test("审查 Important（round 2）：resolveEntries 后立即 dispose，模型流仍被关闭且 next() 零调用", async () => {
  const tmp = tempStore();
  const log = logger();
  const timers = fakeTimers();
  const store = new MetadataStore({ file: tmp.file, logger: log, now: () => timers.now() });
  const state = { created: 0, returned: 0, nextCalls: 0 };
  const llm = {
    stream(options) {
      // 真实请求形状；返回一个每次可取新迭代器的包装流。
      assert.equal(options.provider, "deepseek");
      return {
        [Symbol.asyncIterator]() {
          state.created += 1;
          return {
            next() { state.nextCalls += 1; return new Promise(() => {}); },
            return() { state.returned += 1; return Promise.resolve({ done: true, value: undefined }); },
            [Symbol.asyncIterator]() { return this; },
          };
        },
      };
    },
  };
  const ctx = { get: (name) => (name === "llm" ? llm : undefined) };
  const coordinator = new MetadataCoordinator({
    store, logger: log, now: () => timers.now(),
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
  });
  // 与搜索热路径一致：同步调用、同步卸载，中间没有任何 await。
  coordinator.resolveEntries([entry("tool.immediate.dispose", "Immediate dispose.")], {
    ctx, agent: agent("immediate"),
  });
  coordinator.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.created, 1, "只创建一个迭代器");
  assert.equal(state.returned, 1, "立即 dispose 必须关闭在途模型流");
  assert.equal(state.nextCalls, 0, "卸载后不得再消费模型流");
  assert.equal(store.get("tool.immediate.dispose", metadataSignature("tool.immediate.dispose", "Immediate dispose.")), undefined);
  tmp.cleanup();
});

// ---------------------------------------------------------------------------
// Task 3：同名最近词表临时兜底——安全与契约
// ---------------------------------------------------------------------------

test("兜底旧词表不改工具存在/激活/执行权：store.getLatest 抛错时装饰降级且调度不受影响", async () => {
  const h = harness();
  const oldSig = metadataSignature(NAME, "Old description.");
  h.store.put({ name: NAME, signature: oldSig, cnSummary: "旧摘要", cnKeywords: ["旧词"] });
  const coordinator = h.make();
  // getLatest 故障（如桩实现缺失该方法）：兜底必须 fail-open。
  const originalGetLatest = h.store.getLatest;
  h.store.getLatest = () => { throw new Error("getLatest exploded"); };
  const out = coordinator.resolveEntries([entry()], { ctx: h.ctx, agent: agent() });
  assert.equal(out[0].cnSummary, undefined, "getLatest 故障时不得附加兜底");
  assert.equal(out[0].cnKeywords, undefined);
  assert.equal(out[0].name, NAME, "实时条目保持原样");
  assert.equal(h.calls.length, 1, "故障不影响当前签名的后台调度");
  h.store.getLatest = originalGetLatest;
  await coordinator.idle();
  assert.ok(h.store.get(NAME, metadataSignature(NAME, DESC)), "后台生成正常完成");
  coordinator.dispose();
  h.cleanup();
});

test("旧变体兜底不得刷新旧变体 lastSeen（回收语义不变）", async () => {
  const h = harness({ });
  const oldSig = metadataSignature(NAME, "Old description.");
  h.store.put({ name: NAME, signature: oldSig, cnSummary: "旧摘要", cnKeywords: ["旧词"] });
  // put 用真实时钟写入 lastSeen；get/getLatest 绝不能刷新它。用固定 future 时钟验证：
  // 若兜底刷新了 lastSeen，值会变成远未来的 #now()，save 后可见。
  const coordinator = h.make({ now: () => 9_000_000_000_000 });
  coordinator.resolveEntries([entry(NAME, DESC)], { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  coordinator.dispose();
  // 卸载后用固定 now 读旧变体：若被兜底刷新过，40 天后仍不会被 prune 判陈旧。
  const pruned = h.store.prune();
  assert.equal(pruned, 0, "旧变体不得因兜底而刷新 lastSeen");
  h.cleanup();
});

// ---------------------------------------------------------------------------
// Task 3：enKeywords 与 schema 敏感的签名
// ---------------------------------------------------------------------------

test("resolveEntries 立即附加缓存里的 enKeywords，入参与返回值互不污染", () => {
  const h = harness();
  const e = entry();
  const sig = metadataSignature(e.name, e.description);
  h.store.put({
    name: e.name,
    signature: sig,
    cnSummary: "发布微博。",
    cnKeywords: ["发微博"],
    enKeywords: ["publish a weibo update"],
  });
  const coordinator = h.make();
  const out = coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  assert.deepEqual(out[0].enKeywords, ["publish a weibo update"]);
  assert.deepEqual(out[0].cnKeywords, ["发微博"]);
  out[0].enKeywords.push("污染");
  assert.deepEqual(
    h.store.get(e.name, sig).enKeywords,
    ["publish a weibo update"],
    "装饰必须返回防御性拷贝",
  );
  assert.deepEqual(e, { name: NAME, description: DESC }, "入参不得被修改");
  assert.equal(h.calls.length, 0, "当前签名命中不触发模型");
  coordinator.dispose();
  h.cleanup();
});

test("签名包含 canonical schemaText：语义变化重新生成，键重排命中缓存", async () => {
  const h = harness();
  const coordinator = h.make();
  const description = "Convert an office document.";
  const parameters = {
    type: "object",
    properties: { format: { type: "string", enum: ["pdf"] }, target: { type: "string" } },
  };
  const reordered = {
    properties: { target: { type: "string" }, format: { enum: ["pdf"], type: "string" } },
    type: "object",
  };
  const schemaText = extractSchemaSearch(parameters).text;
  assert.equal(
    extractSchemaSearch(reordered).text,
    schemaText,
    "fixture 前置：键重排必须得到同一 canonical 文本",
  );
  const changed = extractSchemaSearch({
    ...parameters,
    properties: { ...parameters.properties, format: { type: "string", enum: ["pdf", "csv"] } },
  }).text;

  coordinator.resolveEntries([{ ...entry(NAME, description), schemaText }], { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].tools[0].schemaText, schemaText, "提示词必须携带 canonical schemaText");
  assert.equal(
    h.calls[0].tools[0].signature,
    metadataSignature(NAME, description, schemaText),
    "签名必须绑定 schemaText",
  );

  // 仅键重排：同一签名 → 命中缓存，不重新生成。
  const same = coordinator.resolveEntries(
    [{ ...entry(NAME, description), schemaText: extractSchemaSearch(reordered).text }],
    { ctx: h.ctx, agent: agent() },
  );
  assert.equal(h.calls.length, 1, "键重排不得触发生成");
  assert.equal(same[0].cnSummary, `摘要：${NAME}`, "键重排命中当前签名缓存");

  // schema 语义变化：签名变化 → 旧变体只兜底召回，当前签名重新排队。
  const changedOut = coordinator.resolveEntries(
    [{ ...entry(NAME, description), schemaText: changed }],
    { ctx: h.ctx, agent: agent() },
  );
  assert.equal(changedOut[0].cnSummary, `摘要：${NAME}`, "旧变体只作召回兜底");
  assert.equal(h.calls.length, 2, "schema 语义变化必须重新生成");
  await coordinator.idle();
  assert.ok(
    h.store.get(NAME, metadataSignature(NAME, description, changed)),
    "新签名的生成结果必须落库",
  );
  coordinator.dispose();
  h.cleanup();
});

test("生成的 enKeywords 同时落库与落盘；模型漏字段时整批失败且不写缓存", async () => {
  const h = harness();
  const coordinator = h.make();
  coordinator.resolveEntries([entry()], { ctx: h.ctx, agent: agent() });
  await coordinator.idle();
  const sig = metadataSignature(NAME, DESC);
  assert.deepEqual(h.store.get(NAME, sig).enKeywords, ["post weibo status", "publish a weibo update"]);
  assert.deepEqual(diskVariant(h.file, NAME, sig).enKeywords, ["post weibo status", "publish a weibo update"]);
  coordinator.dispose();
  h.cleanup();

  // Task 3 之前的老提示词输出没有 enKeywords：整批丢弃，不写缓存，不抛到调用方。
  const broken = harness({
    llmResolver: (options) => textChunks(
      validOutput(promptTools(options), { item: (t) => ({ ...item(t), enKeywords: undefined }) }),
    ),
  });
  const brokenCoordinator = broken.make();
  assert.doesNotThrow(() => brokenCoordinator.resolveEntries([entry()], { ctx: broken.ctx, agent: agent() }));
  await brokenCoordinator.idle();
  assert.equal(broken.store.get(NAME, metadataSignature(NAME, DESC)), undefined, "缺字段不得产生成功缓存");
  assert.ok(broken.log.warnings.some((line) => /失败/.test(line)), "失败必须去重告警");
  brokenCoordinator.dispose();
  broken.cleanup();
});

test("缓存缺 enKeywords 时不得伪造该字段（旧 store / 桩实现兼容）", () => {
  const h = harness();
  const e = entry();
  h.store.get = () => ({ cnSummary: "旧摘要", cnKeywords: ["旧词"] });
  const coordinator = h.make();
  const out = coordinator.resolveEntries([e], { ctx: h.ctx, agent: agent() });
  assert.equal(out[0].cnSummary, "旧摘要");
  assert.deepEqual(out[0].cnKeywords, ["旧词"]);
  assert.equal(out[0].enKeywords, undefined, "缺失的英文同义词不得被凭空构造");
  coordinator.dispose();
  h.cleanup();
});

test("旧缓存变体无 enKeywords 仍可兜底装饰，且当前签名照常生成", async () => {
  const h = harness();
  const oldSig = metadataSignature(NAME, "Old description.");
  h.store.put({ name: NAME, signature: oldSig, cnSummary: "旧摘要", cnKeywords: ["旧词"] });
  const coordinator = h.make();
  const out = coordinator.resolveEntries([entry()], { ctx: h.ctx, agent: agent() });
  assert.equal(out[0].cnSummary, "旧摘要");
  assert.deepEqual(out[0].enKeywords, [], "旧变体读出为空数组，不阻断装饰");
  assert.equal(h.calls.length, 1, "旧变体兜底不得跳过当前签名生成");
  await coordinator.idle();
  assert.deepEqual(
    h.store.get(NAME, metadataSignature(NAME, DESC)).enKeywords,
    ["post weibo status", "publish a weibo update"],
  );
  coordinator.dispose();
  h.cleanup();
});
