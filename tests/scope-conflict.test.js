/**
 * 回归测试：agent 层工具与网关抢同一作用域导致
 * `tool "<name>" is already registered in this scope` 的生产故障。
 *
 * 生产事故（2026-11-14 07:34，DSH web profile）：
 * - `tool-agent-team` 在每个 Agent 的 **agent scope** 注册 `send_message` 等 Team 工具；
 * - 本插件把 agent 作用域可见链里的工具复制成**同名影子代理**并注册回同一 agent 层；
 * - 两层同层同名二次 insert → `dsh-tools` 抛 `tool "send_message" is already registered
 *   in this scope`；agent-team 的 install 没有 try/catch，异常经 `agent/created`
 *   冒泡成 `failed to create session`。
 *
 * 这里用**真实** `Context` / `ToolsService` / `SystemPrompt` / `AgentRegistry` /
 * `createScope` 复现，不走桩。核心覆盖：
 * 1. agent 层先注册工具再装网关：必须成功，且本层工具保持可见可调。
 * 2. 真实 agent/created 生命周期下的两种安装顺序（gateway→team、team→gateway）都成功。
 * 3. preset 与 agent 各有 `send_message`：近者覆盖、不抛错。
 * 4. `tool_search` / `tool_activate` 反复 sync 幂等。
 * 5. preset/global 未激活工具仍不可见不可调，激活后恢复（门控不能被修没）。
 * 6. 安装失败不得留下半残网关（全工具常驻）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import { ShadowRegistry } from "../lib/shadow.js";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { createScope, scopeTarget } from "@deepseek-ai/dsh-scope";

import { apply as registryApply, inject as registryInject, name as registryName } from "../index.js";

/** 临时 DSH home，绝不碰真实 `~/.dsh`。 */
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tr-scope-conflict-"));

/** 常驻目录工具名。 */
const CATALOG_TOOLS = ["tool_activate", "tool_search"];

/** preset 层 `tool-subagent-control` 注册的三件套（真实插件同名）。 */
const SUBAGENT_CONTROL_TOOLS = ["list_agents", "send_message", "interrupt_agent"];

/** agent 层 `tool-agent-team` 注册的 Team 工具（真实插件同名，顺序同源码）。 */
const TEAM_TOOLS = [
  "spawn_teammate",
  "send_message",
  "list_agents",
  "wait_agent",
  "interrupt_agent",
  "team_task_create",
  "team_task_list",
  "team_task_get",
  "team_task_update",
];

/** 造一个最小工具定义。 */
function makeTool(name, description = `tool ${name}`) {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => ({ ok: name }),
  };
}

/** Task 4 信息性后台告警不属于网关安装/准入失败。 */
function isTask4InfoWarning(line) {
  return line.includes("读取元数据缓存失败，按空缓存启动（ENOENT）")
    || line.includes("dsh-tool-registry: 元数据生成失败");
}

/**
 * 造一个带真实服务的运行时。
 * @param {object} [options] - 选项。
 * @param {string[]} [options.globalTools] - global 层工具名。
 * @param {string[]} [options.presetTools] - preset 层工具名（挂在 agent 的父 scope）。
 * @returns {Promise<object>} 运行时句柄。
 */
/** 0.7.1 static inject 的 web 服务桩；不实际发 HTTP。 */
function provideWebServices(ctx) {
  if (typeof ctx.get !== "function" || ctx.get("webServer") === undefined) {
    ctx.provide("webServer", { register: () => () => {} });
  }
  if (typeof ctx.get !== "function" || ctx.get("connection") === undefined) {
    ctx.provide("connection", { requestRejection: () => undefined });
  }
}

async function runtime(options = {}) {
  process.env.DSH_HOME = TMP_HOME;
  const ctx = new Context();
  provideWebServices(ctx);
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  await ctx.plugin(AgentRegistry);
  // 0.3.0：root 层的执行根由 `dsh-base` 提供（native root）。缺了它时任何
  // 工具查询都会抛 `TOOL_REGISTRY_UNAVAILABLE`，测不出「网关是否被装上」。

  for (const name of options.globalTools ?? ["read", "write", "bash"]) {
    ctx.tools.register(makeTool(name, `global ${name}`));
  }

  /** @type {Array<object>} */
  const logs = [];
  ctx.logger.exporter({ colors: 0, export: (message) => logs.push(message) });

  const presetKey = options.presetTools === undefined ? undefined : "preset:standard";
  if (presetKey !== undefined) {
    const presetScope = createScope(ctx, presetKey);
    await presetScope.ctx.plugin({
      name: "preset-tool-subagent-control",
      inject: ["tools"],
      apply(scopeCtx) {
        for (const name of options.presetTools) {
          scopeCtx.tools.register(makeTool(name, `preset ${name}`));
        }
      },
    });
  }

  return {
    ctx,
    logs,
    presetKey,
    warnings: () => logs
      .filter((message) => message.type === "warn" || message.type === "error")
      .map((message) => message.args
        .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : typeof arg === "string" ? arg : JSON.stringify(arg)))
        .join(" "))
      // Task 4 信息性后台告警不属于网关安装/准入失败。
      .filter((line) => !isTask4InfoWarning(line)),
    ownWarnings: () => logs
      .filter((message) => message.type === "warn" || message.type === "error")
      .map((message) => message.args
        .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : typeof arg === "string" ? arg : JSON.stringify(arg)))
        .join(" "))
      .filter((line) => line.includes("dsh-tool-registry"))
      .filter((line) => !isTask4InfoWarning(line)),
  };
}

/**
 * 造一个已 enter 进 AgentRegistry 的 Agent，scope 的父指向 preset。
 * @param {Context} ctx - root 上下文。
 * @param {string} id - 会话 id。
 * @param {string} [presetKey] - preset scope key。
 * @returns {{agent: object, scope: object}} Agent 与 scope。
 */
function liveAgent(ctx, id, presetKey) {
  const agent = { id, session: { id }, status: "idle" };
  const scope = createScope(ctx, agent, presetKey === undefined ? {} : { parent: presetKey });
  agent.ctx = scope.ctx;
  ctx.agents.enter(agent, undefined);
  return { agent, scope };
}

/**
 * 加载本插件（真实 apply + inject）。
 * @param {Context} ctx - root 上下文。
 * @returns {Promise<object>} fiber。
 */
async function loadPlugin(ctx) {
  const fiber = ctx.plugin(
    { name: registryName, inject: registryInject, apply: registryApply },
    { enabled: true },
  );
  await fiber;
  return fiber;
}

/**
 * 在某个 scope 上装一组工具，模拟另一个插件（team / preset）的注册。
 * @param {object} scope - 目标 scope（`agent.ctx` 或 preset scope）。
 * @param {string} label - fiber 名。
 * @param {string[]} names - 工具名。
 * @returns {Promise<object>} fiber。
 */
async function installTools(scope, label, names) {
  const fiber = scope.plugin({
    name: label,
    inject: ["tools"],
    apply(scopeCtx) {
      for (const name of names) scopeCtx.tools.register(makeTool(name, `${label} ${name}`));
    },
  });
  await fiber;
  return fiber;
}

/**
 * 按 agent-loop 的顺序算模型可见工具：`resolve` → `assemble({toolSet})`。
 * @param {Context} ctx - root 上下文。
 * @param {object} agent - Agent 实例。
 * @returns {Promise<{names: string[], toolSet: object, signal: AbortSignal}>} 结果。
 */
async function step(ctx, agent) {
  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });
  return { names: assembly.tools.map((tool) => tool.name).sort(), toolSet, signal, assembly };
}

/**
 * 调一个工具，返回结果或抛错。
 * @param {Context} ctx - root 上下文。
 * @param {object} agent - Agent 实例。
 * @param {object} toolSet - 步准入集合。
 * @param {string} name - 工具名。
 * @param {object} [args] - 参数。
 * @returns {Promise<{ok: boolean, value?: unknown, error?: string}>} 结果。
 */
async function callTool(ctx, agent, toolSet, name, args = {}) {
  const definition = ctx.tools.executable(name, agent, toolSet);
  if (definition === undefined) return { ok: false, error: "UNKNOWN_TOOL" };
  try {
    const value = await definition.execute(args, {
      agent,
      signal: new AbortController().signal,
      callId: "c1",
      rootCallId: "c1",
      name,
      arguments: args,
      token: Symbol("token"),
      deferContext() {},
      concludeTurn() {},
    });
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

// ============================================================
// 1. agent 层先注册工具，再装网关
// ============================================================

test("agent 层先注册工具再装网关：安装成功，本层工具先隐藏再激活", async () => {
  const { ctx, ownWarnings } = await runtime();
  const { agent } = liveAgent(ctx, "s-1");
  await installTools(agent.ctx, "team", ["spawn_teammate", "send_message"]);

  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");

  assert.deepEqual(ownWarnings(), [], `网关不得因 agent 层已有工具而安装失败：${JSON.stringify(ownWarnings())}`);

  const first = await step(ctx, agent);
  // 0.3.0：own 层工具也统一经过目录检索与激活，未激活时不可见不可调。
  assert.deepEqual(first.names, CATALOG_TOOLS, "未激活的 own 工具必须隐藏");
  const searched = await callTool(ctx, agent, first.toolSet, "tool_search", { query: "team" });
  assert.equal(searched.ok, true, `tool_search 必须可调：${JSON.stringify(searched)}`);
  for (const name of ["spawn_teammate", "send_message"]) {
    assert.ok(searched.value.hits.some((hit) => hit.name === name), `目录必须含 ${name}`);
  }
  const activated = await callTool(ctx, agent, first.toolSet, "tool_activate", { names: ["spawn_teammate", "send_message"] });
  assert.deepEqual(activated.value.activated, ["spawn_teammate", "send_message"]);
  const second = await step(ctx, agent);
  assert.ok(second.names.includes("send_message"), `激活后 send_message 必须可见，实际：${second.names}`);
  assert.ok(second.names.includes("spawn_teammate"), `激活后 spawn_teammate 必须可见，实际：${second.names}`);
  const called = await callTool(ctx, agent, second.toolSet, "send_message");
  assert.equal(called.ok, true, `agent 层 send_message 激活后必须可调，实际：${JSON.stringify(called)}`);
  assert.deepEqual(called.value, { ok: "send_message" });

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("agent 层工具名与继承层同名：不得抛错，且模型看到 agent 层那份", async () => {
  const { ctx, ownWarnings } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-2", "preset:standard");
  await installTools(agent.ctx, "team", ["send_message"]);

  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");
  assert.deepEqual(ownWarnings(), []);

  const catalog = new Map(ctx.tools.catalog(agent).map((definition) => [definition.name, definition]));
  assert.match(String(catalog.get("send_message")?.description), /^team send_message/, "catalog 近者（agent 层）必须覆盖远者（preset 层）");

  const first = await step(ctx, agent);
  assert.deepEqual(first.names, CATALOG_TOOLS, "未激活的同名 own 工具必须隐藏");
  const searched = await callTool(ctx, agent, first.toolSet, "tool_search", { query: "send_message" });
  assert.deepEqual(searched.value.hits.map((hit) => hit.name), ["send_message"], "同名目录只能有一条");
  assert.match(searched.value.hits[0].description, /^team send_message/);
  await callTool(ctx, agent, first.toolSet, "tool_activate", { names: ["send_message"] });
  const second = await step(ctx, agent);
  assert.ok(second.names.includes("send_message"));
  const visible = second.assembly?.tools.find((tool) => tool.name === "send_message");
  assert.match(String(visible?.description), /^team send_message/, "激活后执行 own 定义");
  const called = await callTool(ctx, agent, second.toolSet, "send_message");
  assert.equal(called.ok, true, `近者激活后必须可调，实际：${JSON.stringify(called)}`);
  assert.deepEqual(called.value, { ok: "send_message" });

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 2. 真实生命周期下两种安装顺序
// ============================================================

/**
 * 在真实 `agent/created` 派发下，按指定顺序安装 gateway 与 team。
 * @param {"gateway-first"|"team-first"} order - 顺序。
 * @param {boolean} teamDuringDispatch - team 是否在 created 派发的同一同步栈内安装。
 * @returns {Promise<object>} 断言所需句柄。
 */
async function announceBoth(order, teamDuringDispatch) {
  const { ctx, ownWarnings } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-order", "preset:standard");
  let fiber;

  if (order === "team-first") {
    await installTools(agent.ctx, "team", TEAM_TOOLS);
  }

  if (teamDuringDispatch) {
    // 另一插件也监听 agent/created 并在派发期间注册工具——这正是生产的真实形态：
    // `tool-agent-team` 在自己的 `agent/created` 监听器里 `maybeInstall(agent)`。
    // cordis 按注册顺序 **串行 await** 各监听器，所以本插件的监听器可能排在它之前，
    // 也就是「网关先装、team 后注册」。
    ctx.on("agent/created", async ({ agent: created }) => {
      if (created.id !== agent.id) return;
      if (order === "gateway-first") await installTools(created.ctx, "team", TEAM_TOOLS);
    });
  }

  fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");

  if (!teamDuringDispatch && order === "gateway-first") {
    await installTools(agent.ctx, "team", TEAM_TOOLS);
  }

  return { ctx, agent, fiber, ownWarnings };
}

for (const order of ["gateway-first", "team-first"]) {
  test(`真实生命周期：${order} 两种插件都成功安装`, async () => {
    const { ctx, agent, fiber, ownWarnings } = await announceBoth(order, true);

    assert.deepEqual(ownWarnings(), [], `${order} 不得产生安装失败告警：${JSON.stringify(ownWarnings())}`);

    const first = await step(ctx, agent);
    assert.deepEqual(first.names, CATALOG_TOOLS, `${order}: 未激活时只常驻目录工具`);
    const catalog = new Map(ctx.tools.catalog(agent).map((definition) => [definition.name, definition]));
    for (const name of TEAM_TOOLS) {
      assert.ok(catalog.has(name), `${order}: own 层 ${name} 必须进目录，实际：${[...catalog.keys()]}`);
    }

    await fiber.dispose();
    await ctx.fiber.dispose();
  });
}

test("网关装好之后 team 才注册（初始 sync 之后才出现新名字）：不得撞名", async () => {
  const { ctx, ownWarnings } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-late", "preset:standard");

  // 先完整装好网关并跑一次步首+目录工具（让 shadow 完成初始同步）。
  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");
  const first = await step(ctx, agent);
  await callTool(ctx, agent, first.toolSet, "tool_search", { query: "agent" });

  // 现在 team 才注册——此时 agent 层没有这些名字，初始 sync 早已过去。
  await installTools(agent.ctx, "team", TEAM_TOOLS);

  // 再跑目录工具，触发 sync：不得抛错。
  const second = await step(ctx, agent);
  const searched = await callTool(ctx, agent, second.toolSet, "tool_search", { query: "agent" });
  assert.equal(searched.ok, true, `sync 不得在 team 后注册时报撞名：${JSON.stringify(searched)}`);

  const activated = await callTool(ctx, agent, second.toolSet, "tool_activate", { names: ["read", ...TEAM_TOOLS] });
  assert.equal(activated.ok, true, `tool_activate 不得抛错：${JSON.stringify(activated)}`);
  assert.equal(activated.value.unknown.length, 0, "动态新增 own 工具必须可激活");

  assert.deepEqual(ownWarnings(), []);
  const { names } = await step(ctx, agent);
  for (const name of TEAM_TOOLS) {
    assert.ok(names.includes(name), `team 工具 ${name} 激活后必须可见，实际：${names}`);
  }

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 3. preset 与 agent 同名：近者覆盖
// ============================================================

test("preset 与 agent 各有 send_message：不抛错，近者覆盖，未激活时继承层被掩蔽", async () => {
  const { ctx, ownWarnings } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-3", "preset:standard");
  await installTools(agent.ctx, "team", ["send_message"]);

  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");
  assert.deepEqual(ownWarnings(), []);

  const first = await step(ctx, agent);
  assert.deepEqual(first.names, CATALOG_TOOLS, "own 与继承层同名工具未激活时也必须隐藏");
  const searched = await callTool(ctx, agent, first.toolSet, "tool_search", { query: "send_message" });
  assert.deepEqual(searched.value.hits.map((hit) => hit.name), ["send_message"], "同名目录只有一条");
  assert.match(searched.value.hits[0].description, /^team send_message/);
  await callTool(ctx, agent, first.toolSet, "tool_activate", { names: ["send_message"] });
  const second = await step(ctx, agent);
  // preset 层其余继承工具在未激活时仍被门控住。
  assert.equal(second.names.includes("list_agents"), false, `preset 层未激活工具必须不可见，实际：${second.names}`);
  assert.equal(second.names.includes("interrupt_agent"), false);
  const visible = second.assembly?.tools.find((tool) => tool.name === "send_message");
  assert.match(String(visible?.description), /^team send_message/);

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 4. 反复 sync 幂等
// ============================================================

test("tool_search / tool_activate 反复调用：sync 幂等，不抛错、不重复注册", async () => {
  const { ctx, ownWarnings } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-4", "preset:standard");
  await installTools(agent.ctx, "team", TEAM_TOOLS);

  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");

  for (let round = 1; round <= 3; round++) {
    const { toolSet } = await step(ctx, agent);
    const search = await callTool(ctx, agent, toolSet, "tool_search", { query: "tool" });
    assert.equal(search.ok, true, `第 ${round} 轮 tool_search 抛错：${JSON.stringify(search)}`);

    const activate = await callTool(ctx, agent, toolSet, "tool_activate", { names: ["read"] });
    assert.equal(activate.ok, true, `第 ${round} 轮 tool_activate 抛错：${JSON.stringify(activate)}`);
    assert.deepEqual(activate.value.activated, ["read"]);

    // 反复激活同一名字不得让工具集膨胀或抛错。
    const again = await callTool(ctx, agent, toolSet, "tool_activate", { names: ["read"] });
    assert.equal(again.ok, true);
    assert.deepEqual(again.value.activated, ["read"]);

    const { names } = await step(ctx, agent);
    assert.deepEqual(names, [...CATALOG_TOOLS, "read"].sort(), `第 ${round} 轮已激活的 read 可见，其余保持隐藏`);
    const catalog = new Map(ctx.tools.catalog(agent).map((definition) => [definition.name, definition]));
    for (const name of TEAM_TOOLS) {
      assert.ok(catalog.has(name), `第 ${round} 轮 team 工具 ${name} 必须在实时目录里`);
    }
  }

  assert.deepEqual(ownWarnings(), []);
  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 5. 门控不能被修没
// ============================================================

test("preset/global 未激活工具仍不可见不可调，激活后恢复", async () => {
  const { ctx } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-5", "preset:standard");
  await installTools(agent.ctx, "team", ["send_message"]);

  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");

  const first = await step(ctx, agent);
  assert.deepEqual(first.names, CATALOG_TOOLS, `未激活时只常驻目录工具，own 与继承层统一门控，实际：${first.names}`);

  // 继承层与 own 层未激活工具都不可见不可调（有 toolSet 与无 toolSet 都要挡住）。
  for (const name of ["read", "write", "bash", "list_agents", "interrupt_agent", "send_message"]) {
    assert.equal(ctx.tools.executable(name, agent, first.toolSet), undefined, `${name} 未激活不得可调（带 toolSet）`);
    assert.equal(ctx.tools.executable(name, agent), undefined, `${name} 未激活不得可调（无 toolSet）`);
  }

  // 激活后恢复可见可调（own 与继承层同一 allow 口径）。
  const activated = await callTool(ctx, agent, first.toolSet, "tool_activate", { names: ["read", "list_agents", "send_message"] });
  assert.equal(activated.ok, true);
  assert.deepEqual(activated.value.activated.sort(), ["list_agents", "read", "send_message"].sort());
  assert.deepEqual(activated.value.unknown, []);

  const second = await step(ctx, agent);
  assert.ok(second.names.includes("read"), `激活后 read 必须可见，实际：${second.names}`);
  assert.ok(second.names.includes("list_agents"), `激活后 list_agents 必须可见，实际：${second.names}`);
  assert.ok(second.names.includes("send_message"), `激活后 own send_message 必须可见，实际：${second.names}`);
  assert.equal(second.names.includes("write"), false, `未激活的 write 必须仍不可见，实际：${second.names}`);

  const readCall = await callTool(ctx, agent, second.toolSet, "read");
  assert.equal(readCall.ok, true, `激活后 read 必须可调：${JSON.stringify(readCall)}`);
  assert.deepEqual(readCall.value, { ok: "read" });

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 6. 安装失败不留半残网关
// ============================================================

test("网关安装失败（目录工具名被占用）不得导致全工具常驻", async () => {
  const { ctx, ownWarnings } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-6", "preset:standard");

  // 占住目录工具名，强制网关安装失败。
  let release = () => {};
  const squatter = agent.ctx.plugin({
    name: "squatter",
    inject: ["tools"],
    apply(scopeCtx) {
      release = scopeCtx.tools.register(makeTool("tool_search", "被别的插件占用"));
    },
  });
  await squatter;

  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");

  // DSH 的 announce 会先以 startup、再以 created 派发，同一 Agent 因此被尝试两次，
  // 断言「至少记录了一条失败告警」而不是精确条数。
  const failed = ownWarnings();
  assert.ok(failed.length >= 1, `应记录安装失败告警：${JSON.stringify(failed)}`);
  assert.match(failed[0], /already registered/);

  // 关键：安装失败**不改变**工具可见面。
  // 这是刻意的降级语义——网关没装上时，本插件没有任何门控能力，
  // 此时能保证的是「不留下半残状态」：要么完整按需加载，要么完整回退到
  // 原生全可见，绝不出现「目录工具在、但工具已被掩蔽却无法激活」的死局。
  await release();
  const { names } = await step(ctx, agent);
  assert.ok(names.includes("read"), `安装失败应回退为原生全可见（不得半残），实际：${names}`);
  for (const name of SUBAGENT_CONTROL_TOOLS) {
    assert.ok(names.includes(name), `回退态下继承层 ${name} 应可见，实际：${names}`);
  }
  // 半残的判据：目录工具不存在，所以不可能「看见 tool_search 却无法激活」。
  assert.equal(names.includes("tool_search"), false, "安装失败时不得留下目录工具");

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("安装失败后可重试成功，且不含残留代理", async () => {
  const { ctx, ownWarnings } = await runtime({ presetTools: SUBAGENT_CONTROL_TOOLS });
  const { agent } = liveAgent(ctx, "s-7", "preset:standard");
  await installTools(agent.ctx, "team", ["send_message"]);

  let release = () => {};
  const squatter = agent.ctx.plugin({
    name: "squatter",
    inject: ["tools"],
    apply(scopeCtx) {
      release = scopeCtx.tools.register(makeTool("tool_search", "被别的插件占用"));
    },
  });
  await squatter;

  const fiber = await loadPlugin(ctx);
  await ctx.agents.announce(agent, "created");
  assert.ok(ownWarnings().length >= 1, `应记录安装失败告警：${JSON.stringify(ownWarnings())}`);

  const failedNames = (await step(ctx, agent)).names;
  // 与上一条一致：失败态是「完整回退」，不是「半残掩蔽」。
  assert.ok(failedNames.includes("read"), `失败态应回退为原生全可见，实际：${failedNames}`);
  // 注意 `tool_search` 这个名字此刻属于占位插件，不能用来判断本插件是否装上；
  // 用本插件独有的 `tool_activate` 作为「网关是否完整安装」的判据。
  assert.equal(failedNames.includes("tool_activate"), false, `失败态不得留下本插件的目录工具，实际：${failedNames}`);

  // 解除冲突后重试。
  release();
  await ctx.serial(scopeTarget(agent, agent), "agent/created", { agent, source: "resume" });

  const { names, toolSet } = await step(ctx, agent);
  assert.ok(names.includes("tool_search"), "重试后网关必须真的装上");
  assert.deepEqual(names, CATALOG_TOOLS, "重试成功后 own 与继承层工具都应被门控");

  const searched = await callTool(ctx, agent, toolSet, "tool_search", { query: "read" });
  assert.equal(searched.ok, true, `重试后 tool_search 必须可用：${JSON.stringify(searched)}`);

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 7. 准入刷新（sync）异常恢复
// ============================================================

/**
 * 给 ShadowRegistry 建最小桩：真实 ToolsService + 两级 scope 复刻生产形态。
 * Agent own 层注册两个目录工具，preset 层承载被门控的继承工具；
 * `includeOwn: true` 与完整 catalog 口径都在这个真实链路上断言。
 */
async function shadowHarness() {
  const ctx = new Context();
  provideWebServices(ctx);
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);

  const presetKey = "preset:shadow-harness";
  const presetScope = createScope(ctx, presetKey);
  let registerGlobal;
  const presetFiber = presetScope.ctx.plugin({
    name: "shadow-harness-preset",
    inject: ["tools"],
    apply(presetCtx) {
      registerGlobal = (names) => {
        for (const name of names) presetCtx.tools.register(makeTool(name, `preset ${name}`));
      };
    },
  });
  await presetFiber;

  const agent = { id: "shadow-harness-agent" };
  const agentScope = createScope(ctx, agent, { parent: presetKey });
  let harnessCtx;
  const agentFiber = agentScope.ctx.plugin({
    name: "shadow-harness-agent-gateway",
    inject: ["tools"],
    apply(pluginCtx) {
      harnessCtx = pluginCtx;
      for (const name of CATALOG_TOOLS) {
        pluginCtx.tools.register(makeTool(name, `catalog ${name}`));
      }
      const activated = new Set();
      const shadows = new ShadowRegistry({
        tools: pluginCtx.tools,
        activated,
        reserved: new Set(["tool_search", "tool_activate"]),
        ctx: pluginCtx,
      });
      pluginCtx.tools.__harness = { activated, shadows };
    },
  });
  await agentFiber;
  const tools = harnessCtx.tools;
  const { activated, shadows } = tools.__harness;
  const realRestrict = tools.restrict.bind(tools);
  const dispose = () => agentFiber.dispose();
  return { ctx, agent, presetKey, harnessCtx, tools, activated, shadows, realRestrict, registerGlobal, dispose };
}

/** 步首可见面（agent 视角，模拟 agent-loop 的 resolve → view）。 */
function visibleNames(tools, agent) {
  return [...tools.view(agent).visible.keys()].sort();
}

test("准入刷新时 restrict 抛错：恢复旧 allow，旧限制继续生效", async () => {
  const { agent, harnessCtx, tools, activated, shadows, realRestrict, registerGlobal, dispose } = await shadowHarness();
  registerGlobal(["read", "write"]);

  // 初始 sync：write 未激活，应被掩蔽。
  activated.add("read");
  const first = shadows.sync(harnessCtx);
  assert.deepEqual([...first.allow].sort(), [...CATALOG_TOOLS, "read"].sort(), "初始 sync 只放行两个 reserved 与已激活的 read");
  const initial = visibleNames(tools, agent);
  assert.ok(initial.includes("read"), `初始态 read 必须可见：${initial}`);
  assert.equal(initial.includes("write"), false, `初始态 write 必须被掩蔽：${initial}`);

  // 模拟下一次刷新时 restrict() 基础设施故障：**只有第一次调用**抛错——
  // 下新失败，随后的恢复调用走真实 restrict 才能验证「旧限制真的被重建」。
  let failures = 0;
  const originalRestrict = tools.restrict.bind(tools);
  tools.restrict = (filter) => {
    failures += 1;
    if (failures === 1) throw new Error("模拟 restrict 基础设施故障");
    return originalRestrict(filter);
  };
  activated.add("write"); // 目标状态变了，但 restrict 必然失败
  const second = shadows.sync(harnessCtx);
  tools.restrict = realRestrict;

  // 语义一：sync 返回「实际生效」的旧 allow，而不是目标 allow。
  assert.deepEqual([...second.allow].sort(), [...CATALOG_TOOLS, "read"].sort(), `恢复后应返回含 reserved 的旧 allow，实际：${JSON.stringify(second.allow)}`);
  // 两次调用 = 一次下新失败 + 一次恢复成功；第二次已是恢复，不再重复下新。
  assert.equal(failures, 2, "应恰好一次下新失败 + 一次恢复调用");

  // 语义二：旧的限制（只放行 read）仍然生效，绝不出现全工具常驻的 fail-open。
  const after = visibleNames(tools, agent);
  assert.ok(after.includes("read"), `恢复后 read 必须可见：${after}`);
  assert.equal(after.includes("write"), false, `restrict 失败必须恢复旧限制掩蔽 write，实际：${after}`);

  // 恢复后 sync 能正常前进到新目标状态。
  const third = shadows.sync(harnessCtx);
  assert.deepEqual([...third.allow].sort(), [...CATALOG_TOOLS, "read", "write"].sort());
  assert.deepEqual(visibleNames(tools, agent), [...CATALOG_TOOLS, "read", "write"].sort());

  dispose();
});

test("恢复也抛错：撤清本插件全部限制并抛出，供网关完整回退", async () => {
  const { agent, harnessCtx, tools, activated, shadows, realRestrict, registerGlobal, dispose } = await shadowHarness();
  registerGlobal(["read", "write"]);

  activated.add("read");
  shadows.sync(harnessCtx);
  const initial = visibleNames(tools, agent);
  assert.equal(initial.includes("write"), false, "前置：write 应被初始限制掩蔽");

  // restrict 永久故障：下新与恢复都会失败。
  tools.restrict = () => {
    throw new Error("模拟限制服务整体不可用");
  };
  activated.add("write");
  let thrown;
  try {
    shadows.sync(harnessCtx);
  } catch (error) {
    thrown = error;
  }
  tools.restrict = realRestrict;

  // 本插件不是安全边界：恢复失败时完整撤清限制（fail-open 到原生全可见），
  // 并抛出让网关完整回退，绝不留在「旧限制已撤、新限制未下」的半残状态，
  // 更不能 fail-closed 卡死会话。
  assert.ok(thrown instanceof Error, `恢复失败必须抛出，实际：${thrown}`);
  assert.match(thrown.message, /工具准入刷新失败/);
  assert.match(thrown.message, /模拟限制服务整体不可用/, "错误链必须保留原始原因");

  const after = visibleNames(tools, agent);
  assert.ok(after.includes("read"), `撤清后 read 必须可见：${after}`);
  assert.ok(after.includes("write"), `撤清后 write 必须可见（完整回退，不半残）：${after}`);

  // 撤清后本插件不再持有任何 restriction：服务恢复后一次 sync 即落到新目标。
  const next = shadows.sync(harnessCtx);
  assert.deepEqual([...next.allow].sort(), [...CATALOG_TOOLS, "read", "write"].sort());

  dispose();
});

test("恢复失败撤清后 dispose 不再误撤、不再残留", async () => {
  const { agent, harnessCtx, tools, activated, shadows, realRestrict, registerGlobal, dispose } = await shadowHarness();
  registerGlobal(["read"]);

  activated.add("read");
  shadows.sync(harnessCtx);
  assert.equal(visibleNames(tools, agent).includes("read"), true);

  tools.restrict = () => {
    throw new Error("boom");
  };
  activated.delete("read"); // 目标是空 allow；下新失败 → 恢复失败 → 撤清 + 抛出
  assert.throws(() => shadows.sync(harnessCtx), /工具准入刷新失败/);
  tools.restrict = realRestrict;

  // 撤清后 dispose 必须是空操作：不抛错、不产生任何新 effect。
  shadows.dispose();
  assert.equal(visibleNames(tools, agent).includes("read"), true, "dispose 后工具仍可见");

  dispose();
});

test("准入刷新失败恢复成功后，appliedAllow 与返回值都等于实际下发的 restoreAllow", async () => {
  const { agent, harnessCtx, tools, activated, shadows, realRestrict, registerGlobal, dispose } = await shadowHarness();
  registerGlobal(["read", "stale"]);

  activated.add("read");
  activated.add("stale");
  const first = shadows.sync(harnessCtx);
  assert.deepEqual([...first.allow].sort(), [...CATALOG_TOOLS, "read", "stale"].sort());

  // 注销 stale 后刷新：目标 allow 只含 read + reserved；模拟第一次 restrict 抛错，
  const originalCatalog = tools.catalog.bind(tools);
  tools.catalog = (scope) => originalCatalog(scope).filter((definition) => definition.name !== "stale");
  let failures = 0;
  const originalRestrict = tools.restrict.bind(tools);
  const restoreCalls = [];
  tools.restrict = (filter) => {
    failures += 1;
    if (failures === 1) throw new Error("模拟 restrict 基础设施故障");
    restoreCalls.push([...filter.allow ?? []]);
    return originalRestrict(filter);
  };
  const second = shadows.sync(harnessCtx);
  tools.restrict = realRestrict;
  tools.catalog = originalCatalog;

  const expectedRestoreAllow = [...CATALOG_TOOLS, "read"].sort();
  assert.deepEqual(restoreCalls[0]?.sort(), expectedRestoreAllow, "恢复调用必须只下发过滤后的 restoreAllow");
  assert.deepEqual([...second.allow].sort(), expectedRestoreAllow, "sync 返回值必须等于实际生效的 restoreAllow");
  assert.deepEqual([...shadows.appliedAllow].sort(), expectedRestoreAllow, "appliedAllow 必须等于实际生效的 restoreAllow，而非未过滤的 previous");

  dispose();
});

// ============================================================
// 8. 死代码与 manifest 静态断言
// ============================================================

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readFile(relative) {
  return fs.readFileSync(path.join(ROOT, relative), "utf8");
}

test("memoryEntries 与 CatalogStore.list()/has() 无消费者后方可删除", () => {
  const sources = ["index.js", "lib/shadow.js", "lib/catalog.js", "lib/catalog-store.js", "lib/indexer.js", "lib/translator.js", "client.js"]
    .filter((file) => fs.existsSync(path.join(ROOT, file)));
  const production = sources.map(readFile).join("\n");
  assert.equal(production.includes("memoryEntries"), false, "memoryEntries 在生产代码里必须已删除");
  // 只匹配 CatalogStore 形态的 `.list()`；`ctx.agents.list()` 是 cordis 合法 API，不相干。
  assert.doesNotMatch(production, /store\.list\(\)/, "CatalogStore.list() 在生产代码里必须已删除");
  assert.doesNotMatch(production, /store\.has\(/, "CatalogStore.has() 在生产代码里必须已删除（改用 entries.has 或等价物）");
});

test("@deepseek-ai/dsh-scope 必须声明为直接 peer", () => {
  const manifest = JSON.parse(readFile("package.json"));
  const peers = manifest.peerDependencies ?? {};
  assert.ok("@deepseek-ai/dsh-scope" in peers, "lib/shadow.js 直接 import 的 @deepseek-ai/dsh-scope 必须进 peerDependencies");
  assert.match(String(peers["@deepseek-ai/dsh-scope"]), /^\^?\d|^>=|\*/, "peer 声明必须带版本范围");
});

test("ShadowRegistry 类内 sync(ctx) 仅一份（防旧版残留实现复活）", () => {
  const source = readFile("lib/shadow.js");
  // 类方法形态：两空格缩进的 `sync(ctx) {`。历史事故：旧版 sync（无异常恢复）
  // 被新版覆盖后残留在类里，类声明了两个同名方法——后者覆盖前者，但读者会
  // 读到与实际行为不符的旧文档，且旧实现随时可能被误启用。
  const declarations = source.match(/^  sync\(ctx\) \{/gm) ?? [];
  assert.equal(
    declarations.length,
    1,
    `ShadowRegistry 类内只能有一份 sync(ctx) 实现，实际发现 ${declarations.length} 份`,
  );
});
