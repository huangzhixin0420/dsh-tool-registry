/**
 * 生命周期集成测试：Agent 创建/销毁、补装竞态、安装失败隔离、root 卸载与 HMR 重载。
 *
 * 用**真实**的 Cordis / DSH 服务（`Context`、`ToolsService`、`SystemPrompt`、
 * `SessionProjectionRegistry`、`AgentRegistry`、`createScope`）驱动插件的
 * `apply()`，不走桩：
 * - `ctx.agents.enter(agent)` + `ctx.agents.announce(agent, source)` 是 DSH 真实的
 *   注册/发布路径；`announce` 内部是 `ctx.serial(carrier, "agent/created", …)`，
 *   会 **await** 监听器 —— 所以「监听器等待安装」「监听器抛错让 resume 失败」
 *   这两件事都能在真实链路上被观察到（`dsh-agent/lib/index.js:703-711`）。
 * - Agent 的 scope 用 `createScope(ctx, agent)` 铸造，`agent.ctx` 就是网关要挂的上下文。
 *
 * 测试把 `DSH_HOME` 指到临时目录实现隔离：绝不碰真实的 `~/.dsh`。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { createScope, scopeTarget } from "@deepseek-ai/dsh-scope";

import { apply as registryApply, inject as registryInject, name as registryName } from "../index.js";

/** 临时 DSH home：`apply()` 在安装时才读取 `DSH_HOME`，模块加载期不读。 */
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tr-lifecycle-"));

/** 目录工具名（常驻，不参与代理）。 */
const CATALOG_TOOLS = ["tool_activate", "tool_search"];

/** 造一个最小可用工具定义。 */
function makeTool(name, description = `tool ${name}`) {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => ({ ok: name }),
  };
}

/** 0.7.1 static inject 所需的 web 服务桩；生命周期测试不实际发 HTTP。 */
function provideWebServices(ctx) {
  if (typeof ctx.get !== "function" || ctx.get("webServer") === undefined) {
    ctx.provide("webServer", { register: () => () => {} });
  }
  if (typeof ctx.get !== "function" || ctx.get("connection") === undefined) {
    ctx.provide("connection", { requestRejection: () => undefined });
  }
}

/**
 * 造一个带真实服务的最小运行时。
 * @param {object} [options] - 选项。
 * @param {string[]} [options.rootTools] - root 层工具名。
 * @returns {Promise<{ctx: Context, logs: Array<object>, warnings: () => string[]}>} 运行时。
 */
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
  for (const name of options.rootTools ?? ["read", "write", "bash"]) {
    ctx.tools.register(makeTool(name));
  }
  /** @type {Array<object>} 结构化日志消息。 */
  const logs = [];
  ctx.logger.exporter({ colors: 0, export: (message) => logs.push(message) });
  return { ctx, logs, warnings: () => warningsOf(logs), ownWarnings: () => registryWarningsOf(logs) };
}

/**
 * 把结构化日志里的 warn/error 折成可断言的字符串。
 *
 * 本 harness 与隔离 spike 同构：root **没有**常驻 executor，所以每个网关
 * 安装都会走「链上无 executor → 补最小 native delegate」的恢复路径并留下一条
 * 明确 warn（`lib/executor.js` 的设计行为，由 tests/executor.test.js 固定）。
 * 这条是信息性告警而非安装失败，这里过滤掉它，「不应产生告警」断言的语义
 * 保持为「无安装失败/恢复失败告警」不变。协调器在缺 llm/缺路由时按设计
 * 记降级告警，以及首次启动缺元数据缓存文件的 ENOENT 告警，都属于后台增强的
 * 信息性告警，也一并过滤。
 * @param {Array<object>} logs - 日志消息。
 * @returns {string[]} 文案。
 */
function warningsOf(logs) {
  return logs
    .filter((message) => message.type === "warn" || message.type === "error")
    .map((message) => message.args
      .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : typeof arg === "string" ? arg : JSON.stringify(arg)))
      .join(" "))
    .filter((line) => !line.includes("已安装最小 native delegate"))
    // 协调器后台任务在缺 llm/缺路由时按设计只记降级告警，搜索与网关仍本地
    // 可用；它不是安装失败。旧生命周期断言仍只考察网关安装/恢复失败。
    .filter((line) => !line.includes("dsh-tool-registry: 元数据生成失败"))
    // 首次启动没有元数据缓存文件是正常冷启动：store.load() 按契约记一条
    // ENOENT 信息性告警，但不是网关安装/恢复失败。这里不把它计入旧生命周期
    // 断言的「不应产生告警」集合。
    .filter((line) => !line.includes("读取元数据缓存失败，按空缓存启动（ENOENT）"));
}

/**
 * 只取本插件自己记的 warn/error。
 *
 * Cordis 在插件 apply 抛错时也会自己记一条 error（`fiber._reload()` 的 catch），
 * 那条是框架行为、不是本插件记录，所以断言「记录了几条安装失败」时按前缀区分。
 * @param {Array<object>} logs - 日志消息。
 * @returns {string[]} 本插件记的文案。
 */
function registryWarningsOf(logs) {
  return warningsOf(logs).filter((line) => line.includes("dsh-tool-registry"));
}

/**
 * 造一个已 `enter` 进 AgentRegistry 的 Agent（尚未 announce）。
 * @param {Context} ctx - root 上下文。
 * @param {string} id - 会话 id（agent.id 必须等于 session.id）。
 * @returns {{agent: object, scope: object, detach: () => void}} Agent 及其 scope。
 */
function liveAgent(ctx, id) {
  const agent = { id, session: { id }, status: "idle" };
  const scope = createScope(ctx, agent);
  agent.ctx = scope.ctx;
  const detach = ctx.agents.enter(agent, undefined);
  return { agent, scope, detach };
}

/**
 * 加载本插件（真实的 `apply` + `inject`，配置按生产默认打开 `enabled`）。
 *
 * `Config.enabled` 默认 false，必须显式打开，否则 `apply()` 直接返回，
 * 测试测的就不是生命周期而是「插件没启用」。Task 4 可显式传入完整配置。
 * @param {Context} ctx - root 上下文。
 * @param {object} [config] - 插件配置，默认打开 enabled。
 * @returns {Promise<object>} 加载完成的 fiber。
 */
async function loadPlugin(ctx, config = { enabled: true }) {
  const fiber = ctx.plugin(
    { name: registryName, inject: registryInject, apply: registryApply },
    config,
  );
  await fiber;
  return fiber;
}

/**
 * 按 agent-loop 的顺序算一遍模型可见工具：`resolve` → `assemble({toolSet})`。
 * @param {Context} ctx - root 上下文。
 * @param {object} agent - Agent 实例。
 * @returns {Promise<{names: string[], toolSet: object, signal: AbortSignal}>} 可见工具名与 toolSet。
 */
async function step(ctx, agent) {
  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });
  return { names: assembly.tools.map((tool) => tool.name).sort(), toolSet, signal };
}

/**
 * 等到条件成立（用于等待异步 fiber 卸载完成）。
 * @param {() => boolean} predicate - 条件。
 * @param {string} label - 超时说明。
 * @returns {Promise<void>} 条件成立即 resolve。
 */
async function until(predicate, label) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`[deadline] ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * 断言该 Agent 目前只有两个常驻目录工具可见、原生与 own 工具都调不到。
 * @param {Context} ctx - root 上下文。
 * @param {object} agent - Agent 实例。
 * @param {string[]} [ownNames] - 该 Agent own 层已注册的额外工具。
 * @returns {Promise<void>} 断言完成。
 */
async function assertGatewayOnly(ctx, agent, ownNames = []) {
  const { names, toolSet } = await step(ctx, agent);
  assert.deepEqual(names, CATALOG_TOOLS, "模型可见集必须恰好只有两个目录工具");
  assert.equal(ctx.tools.executable("read", agent, toolSet), undefined, "继承层工具不得可调");
  for (const name of ownNames) {
    assert.equal(ctx.tools.executable(name, agent, toolSet), undefined, `own 层 ${name} 未激活不得可调`);
  }
  assert.equal(ctx.tools.executable("tool_search", agent, toolSet) !== undefined, true, "目录工具必须可调");
}

/** 在 Agent own scope 注册一个探针工具，返回注销函数。 */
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

// ============================================================
// 1. 已有 Agent 的补装
// ============================================================

test("apply 前已存在的 Agent 会被补装网关", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const first = liveAgent(ctx, "s1");
  const second = liveAgent(ctx, "s2");
  // 先走真实的 announce（此时还没有插件监听器）：Agent 已在 ctx.agents.list() 里。
  await ctx.agents.announce(first.agent, "startup");
  await ctx.agents.announce(second.agent, "startup");
  assert.deepEqual(ctx.agents.list().map((agent) => agent.id), ["s1", "s2"]);

  const fiber = await loadPlugin(ctx);

  await assertGatewayOnly(ctx, first.agent);
  await assertGatewayOnly(ctx, second.agent);
  assert.deepEqual(warnings(), [], "补装不应产生告警");

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("root 视图不受影响：补装只作用于 Agent scope", async () => {
  const { ctx } = await runtime();
  const { agent } = liveAgent(ctx, "s3");
  await ctx.agents.announce(agent, "startup");
  const fiber = await loadPlugin(ctx);

  const rootVisible = [...ctx.tools.view(undefined).visible.keys()].sort();
  assert.deepEqual(rootVisible, ["bash", "read", "write"], "root 层不应出现目录工具或代理");

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 2. 去重：重复 apply / 重复事件
// ============================================================

test("重复 apply （同一 root 两个 fiber）不会重复注册", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const first = await loadPlugin(ctx);
  const second = await loadPlugin(ctx);

  const { agent } = liveAgent(ctx, "s4");
  // 两个实例的监听器都会收到这条事件；若不去重，第二次安装会撞
  // "Only one tool executor may be registered in each scope" / 重名注册。
  await ctx.agents.announce(agent, "resume");

  await assertGatewayOnly(ctx, agent);
  assert.deepEqual(warnings(), [], "重复 apply 不应产生安装失败告警");

  // 任一实例卸载都不得拆掉另一个实例仍在用的网关（共享所有权）。
  await second.dispose();
  await assertGatewayOnly(ctx, agent);
  assert.equal(ctx.tools.view(agent).visible.has("tool_search"), true, "先走的实例不能拆别人的网关");

  // 最后一个实例卸载时网关才真正撤除，且 executor 槽位随之释放。
  await first.dispose();
  await until(() => ctx.tools.view(agent).visible.has("tool_search") === false, "最后一个实例卸载后网关应撤除");

  // 重新加载必须能装上（槽位确实被释放了）。
  const third = await loadPlugin(ctx);
  await assertGatewayOnly(ctx, agent);
  assert.deepEqual(warnings(), [], "共享所有权下的卸载/重载不应产生告警");

  await third.dispose();
  await ctx.fiber.dispose();
});

test("同一 Agent 的重复 agent/created 派发不会重复注册", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const fiber = await loadPlugin(ctx);
  const { agent } = liveAgent(ctx, "s5");
  await ctx.agents.announce(agent, "startup");
  await assertGatewayOnly(ctx, agent);

  // 沿用注册表真实的 carrier 再派发一次创建事件：重复安装会撞 executor 槽位。
  await ctx.serial(scopeTarget(agent, agent), "agent/created", { agent, source: "startup" });

  await assertGatewayOnly(ctx, agent);
  assert.deepEqual(warnings(), [], "重复事件必须被去重，而不是安装失败后吞掉");

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("agent/created 监听器返回可等待的安装结果", async () => {
  const { ctx } = await runtime();
  const fiber = await loadPlugin(ctx);
  const { agent } = liveAgent(ctx, "s11");

  // DSH 的 `agents.register()`/`resume()` 用 `ctx.serial(carrier, "agent/created")`
  // 派发并 **await** 监听器返回值（`dsh-agent/lib/index.js:703-711`）。
  // 监听器必须返回安装 Promise，首轮才可能等网关装好；返回 undefined 时
  // 安装只是「碰巧在微任务里先跑完」，异步安装一变慢就会被首轮看见空视图。
  const listeners = ctx.events.dispatch("serial", [
    scopeTarget(agent, agent),
    "agent/created",
    { agent, source: "startup" },
  ]);
  assert.equal(listeners.length, 1, "本测试只登记了本插件的一个创建监听器");

  const returned = listeners[0]({ agent, source: "startup" });
  assert.equal(typeof returned?.then, "function", "监听器必须返回可等待的安装结果");
  assert.equal(ctx.tools.view(agent).visible.has("tool_search"), false, "安装应当尚未完成");

  await returned;
  await assertGatewayOnly(ctx, agent);

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 3. 安装失败不得让 resume 失败
// ============================================================

test("scope 已销毁（同步抛错）时事件不外抛，且记录警告", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const fiber = await loadPlugin(ctx);
  const agent = { id: "s6", session: { id: "s6" }, status: "idle" };
  const scope = createScope(ctx, agent);
  agent.ctx = scope.ctx;
  ctx.agents.enter(agent, undefined);
  // 真实场景：Agent 创建途中 scope 已关闭，`scope.ctx.plugin()` 同步抛
  // "cannot create effect on inactive context"。
  await scope.dispose();

  await assert.doesNotReject(async () => {
    await ctx.agents.announce(agent, "resume");
  }, "安装同步失败不得让 resume/创建失败");

  const recorded = ownWarnings();
  assert.equal(recorded.length, 1, `应记录一条安装失败告警，实际：${JSON.stringify(recorded)}`);
  assert.match(recorded[0], /s6/);
  assert.match(recorded[0], /inactive context|安装失败/i);

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("网关安装失败（目录工具名被占用）不让 resume 失败，且失败后可重试", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const fiber = await loadPlugin(ctx);
  const { agent } = liveAgent(ctx, "s7");
  // 占用目录工具名：安装时 `tools.register("tool_search")` 会抛
  // `tool "tool_search" is already registered`。
  // `ctx.tools` 只能在声明了 inject 的插件上下文里读，所以借一个小插件注册。
  let release = () => {};
  const squatter = agent.ctx.plugin({
    name: "squatter",
    inject: ["tools"],
    apply(scopeCtx) {
      release = scopeCtx.tools.register(makeTool("tool_search", "被别的插件占用"));
    },
  });
  await squatter;

  await assert.doesNotReject(async () => {
    await ctx.agents.announce(agent, "resume");
  }, "异步安装失败不得让 resume/创建失败");

  const recorded = ownWarnings();
  assert.equal(recorded.length, 1, `应记录一条安装失败告警，实际：${JSON.stringify(recorded)}`);
  assert.match(recorded[0], /s7/);
  assert.match(recorded[0], /already registered/);

  // 失败不能污染去重：冲突解除后，新一次创建事件必须真的把网关装上。
  release();
  await ctx.serial(scopeTarget(agent, agent), "agent/created", { agent, source: "resume" });
  await assertGatewayOnly(ctx, agent);
  assert.deepEqual(ownWarnings(), recorded, "重试成功不应再产生告警");

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 4. 卸载与销毁
// ============================================================

test("root 插件卸载时释放它创建的 gateway fiber", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const fiber = await loadPlugin(ctx);
  const { agent } = liveAgent(ctx, "s8");
  await ctx.agents.announce(agent, "startup");
  await assertGatewayOnly(ctx, agent);

  await fiber.dispose();

  // 网关撤除：目录工具与代理都消失，原生工具回到视图。
  const view = ctx.tools.view(agent).visible;
  assert.equal(view.has("tool_search"), false, "卸载后目录工具应被撤除");
  assert.equal(view.has("tool_activate"), false, "卸载后目录工具应被撤除");
  assert.equal(view.has("read"), true, "卸载后原生工具应重新可见");

  // executor 槽位也必须释放，否则重新加载会抛
  // "Only one tool executor may be registered in each scope"。
  const again = await loadPlugin(ctx);
  await assertGatewayOnly(ctx, agent);
  assert.deepEqual(warnings(), [], "卸载/重载不应产生告警");

  await again.dispose();
  await ctx.fiber.dispose();
});

test("Agent 销毁时撤除网关并移除记录（同一 Agent 可被重新装回）", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const fiber = await loadPlugin(ctx);
  const { agent, detach } = liveAgent(ctx, "s9");
  await ctx.agents.announce(agent, "startup");
  await assertGatewayOnly(ctx, agent);

  detach();
  await until(() => ctx.tools.view(agent).visible.has("tool_search") === false, "agent/disposed 后网关应撤除");
  assert.deepEqual(ctx.agents.list(), [], "注册表不应再有该 Agent");

  // 记录若未清理，去重会让这次恢复被跳过（视图仍没有目录工具）。
  await ctx.serial(scopeTarget(agent, agent), "agent/created", { agent, source: "resume" });
  await assertGatewayOnly(ctx, agent);
  assert.deepEqual(warnings(), [], "销毁清理不应产生告警");

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 5. HMR 重载
// ============================================================

test("HMR 卸载再加载：老会话网关恢复，且只保留两个目录工具", async () => {
  const { ctx, warnings, ownWarnings } = await runtime();
  const { agent } = liveAgent(ctx, "s10");
  await ctx.agents.announce(agent, "startup");
  const releaseOwn = await registerOwnTool(agent.ctx, "team_probe", "team own probe");

  let fiber = await loadPlugin(ctx);
  await assertGatewayOnly(ctx, agent, ["team_probe"]);

  // 连续两轮 HMR：每轮卸载旧实例、加载新实例。
  for (const round of [1, 2]) {
    await fiber.dispose();
    await until(() => ctx.tools.view(agent).visible.has("tool_search") === false, `第 ${round} 轮卸载后网关应撤除`);
    assert.deepEqual(visibleNames(ctx, agent), ["bash", "read", "team_probe", "write"].sort(),
      `第 ${round} 轮卸载后 own 与继承层工具必须恢复原生可见性`);

    fiber = await loadPlugin(ctx);
    await assertGatewayOnly(ctx, agent, ["team_probe"]);

    const names = [...ctx.tools.view(agent).visible.keys()];
    for (const tool of CATALOG_TOOLS) {
      assert.equal(names.filter((name) => name === tool).length, 1, `${tool} 只能注册一份（第 ${round} 轮）`);
    }
  }

  assert.deepEqual(warnings(), [], "HMR 重载不应产生告警");
  releaseOwn();

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 6. fix round 1：审查发现的两个 Important
// ============================================================

test("root 卸载后，排在慢监听器之后的 agent/created 不得再安装网关", async () => {
  const { ctx, warnings } = await runtime();
  const { agent } = liveAgent(ctx, "late-1");

  // Cordis 的 `ctx.serial` 在**开始等待前**就把回调列表快照好
  // （`cordis/lib/index.js:873-880`：先 `_resolve` 拿 callbacks，再逐个 await）。
  // 所以本插件的监听器即使排在慢监听器之后，root 卸载也不会把它从本轮派发里去掉。
  const gate = deferred();
  const slowStarted = deferred();
  // 先登记慢监听器，再加载本插件 → 本轮派发里慢监听器在前。
  const slow = ctx.plugin({
    name: "slow-observer",
    apply(observerCtx) {
      observerCtx.on("agent/created", async () => {
        slowStarted.resolve();
        await gate.promise;
      });
    },
  });
  await slow;
  const plugin = await loadPlugin(ctx);

  const announcing = ctx.agents.announce(agent, "startup");
  await slowStarted.promise;

  // 慢监听器还卡着 → 本插件监听器尚未被调用（本轮派发已快照）；此刻 HMR 卸载。
  await plugin.dispose();
  assert.equal(hasGateway(ctx, agent), false, "卸载时网关应已撤除");

  // 放行慢监听器：本插件的监听器现在才被调用（迟到的安装尝试）。
  gate.resolve();
  await announcing;

  assert.deepEqual(
    visibleNames(ctx, agent),
    ["bash", "read", "write"],
    "卸载后迟到的监听器不得再装网关（否则目录工具残留且无人回收）",
  );
  assert.equal(hasGateway(ctx, agent), false, "卸载后目录工具必须不存在");

  // 新实例必须能装上：残留的 executor 槽位会让它抛
  // "Only one tool executor may be registered in each scope"。
  const next = await loadPlugin(ctx);
  assert.equal(hasGateway(ctx, agent), true, "新实例应能装上网关");
  assert.deepEqual(warnings(), [], `不应产生告警：${JSON.stringify(warnings())}`);

  await next.dispose();
  await slow.dispose();
  await ctx.fiber.dispose();
});

test("agent/disposed 后立刻用同一 Agent 对象重发布：不得装第二份、不得永久失去网关", async () => {
  const { ctx, warnings } = await runtime();
  const fiber = await loadPlugin(ctx);
  const { agent, detach } = liveAgent(ctx, "re-1");
  await ctx.agents.announce(agent, "startup");
  assert.equal(hasGateway(ctx, agent), true, "首次安装应成功");

  // `detach()` 同步派发 `agent/disposed`（`emitDisposed` 是同步 emit），
  // 但释放 fiber 是异步的（`fiber.dispose()` 返回 Promise）。
  // **不 await、不轮询**：就在 disposed 派发的同一同步栈里重新 enter + announce，
  // 这正是审查指出的窗口。
  let republishing;
  ctx.on("agent/disposed", () => {
    if (republishing !== undefined) return;
    ctx.agents.enter(agent, undefined);
    republishing = ctx.agents.announce(agent, "resume");
  });
  detach();
  assert.equal(typeof republishing?.then, "function", "重发布应已发起");
  await republishing;

  assert.equal(hasGateway(ctx, agent), true, "重发布后网关必须可用（否则永久无网关）");
  // 口径用「模型实际可见集」（assemble 后的 toolSet），不是合并视图：
  // 合并视图里原生工具本来就在，只有经过 `when` 门控的装配结果才是准入集合。
  const { names } = await step(ctx, agent);
  assert.deepEqual(names, CATALOG_TOOLS, "网关必须仍只暴露两个目录工具");
  assert.deepEqual(warnings(), [], `不应产生告警：${JSON.stringify(warnings())}`);

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 7. Task 3：resume 激活恢复（端到端）
// ============================================================

test("resume 后历史已用的受管工具直接可调，无需重新激活", async () => {
  const { ctx, warnings } = await runtime();
  const fiber = await loadPlugin(ctx);
  const { agent, detach } = liveAgent(ctx, "resume-1");
  await ctx.agents.announce(agent, "startup");
  await assertGatewayOnly(ctx, agent);
  const releaseOwn = await registerOwnTool(agent.ctx, "team_probe", "team own probe");

  // 给该会话铸历史：模型曾调用过 read 与 own 层的 team_probe（以及一个已下线的 ghost）。
  // 真实 resume 由持久层铸种子；这里用同一条 Session.create 路径等价重放。
  const events = [];
  let seq = 0;
  const push = (type, data, extra = {}) => {
    events.push({ seq: seq++, time: 1760000000000 + seq, type, data, ...extra });
  };
  push("request/header", {
    header: {
      id: "resume-1",
      tools: [{ name: "read", description: "tool read", parameters: { type: "object", properties: {} } }],
      config: { provider: "spike", model: "spike-model" },
    },
    reason: "initial",
  });
  push("user/message", { id: "m0", role: "user", content: [{ type: "text", text: "hi" }], source: { kind: "user" } }, { surfaceOp: "append" });
  push("assistant/message", {
    turn: 1, step: 1, stream: [],
    message: {
      id: "ma1", role: "assistant",
      content: [{ type: "tool-call", id: "c1", name: "read", arguments: {} }],
      source: { kind: "model", provider: "spike", model: "spike-model" },
    },
  }, { surfaceOp: "append" });
  push("tool/call", { turn: 1, step: 1, callId: "c1", name: "read", arguments: {} });
  push("tool/call", { turn: 1, step: 2, callId: "c2", name: "team_probe", arguments: {} });
  push("tool/result", {
    turn: 1, step: 1,
    message: {
      id: "mr1", role: "tool", content: [{ type: "text", text: "ok" }],
      source: { kind: "tool", callId: "c1" }, toolCallId: "c1",
    },
  }, { surfaceOp: "append" });
  // 替换 agent 的 session：模拟 resume 后的会话（含历史）。
  // 0.3.0 的 Session 由 `Session.fromData` 构造，测试用 testkit 的
  // `createUnpublishedSession`（Memory 数据源）拿到一个带事件的会话。
  const { createUnpublishedSession } = await import("@deepseek-ai/dsh-agent-loop-testkit");
  agent.session = await createUnpublishedSession(ctx, { id: "resume-1", seed: events });

  // 真实 resume 路径：detach（同步派发 agent/disposed，异步释放）→ 重新 enter
  // + announce（source: "resume"）。网关在重装时读到该会话历史并恢复激活。
  detach();
  await until(() => ctx.tools.view(agent).visible.has("tool_search") === false, "旧网关应撤除");
  ctx.agents.enter(agent, undefined);
  const announcing = ctx.agents.announce(agent, "resume");
  await announcing;
  await new Promise((resolve) => setImmediate(resolve));
  const refresh = await step(ctx, agent);
  const definition = ctx.tools.executable("tool_search", agent, refresh.toolSet);
  await definition.execute({ query: "" }, {
    agent, signal: new AbortController().signal, callId: "refresh", rootCallId: "refresh",
    name: "tool_search", arguments: { query: "" }, token: Symbol("token"),
    deferContext() {}, concludeTurn() {},
  });

  // 恢复生效的口径：read 与 own team_probe 在下一步都进 admitted 集（不需要重新激活）。
  const { names, toolSet } = await step(ctx, agent);
  assert.deepEqual(
    names.sort(),
    ["read", "team_probe", "tool_activate", "tool_search"],
    `历史用过的继承层与 own 工具应随 resume 恢复：实际：${JSON.stringify(names)}`,
  );
  assert.equal(ctx.tools.executable("read", agent, toolSet) !== undefined, true, "恢复的继承层工具必须可调");
  assert.equal(ctx.tools.executable("team_probe", agent, toolSet) !== undefined, true, "恢复的 own 工具必须可调");
  assert.equal(ctx.tools.executable("bash", agent, toolSet), undefined, "未用过的工具仍被掩蔽");
  assert.deepEqual(warnings(), [], `正常恢复不应产生告警：${JSON.stringify(warnings())}`);
  releaseOwn();

  await fiber.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 8. Task 4：autoMetadata 与 root 协调器生命周期
// ============================================================

/** 测试文件的绝对路径前缀（ESM mock 要精确到同一个 URL）。 */
const REPO_ROOT = path.dirname(fileURLToPath(new URL("../index.js", import.meta.url)));

/**
 * 运行一个使用 Node ESM module mock 的子测试脚本。
 *
 * 运行一个使用 Node ESM module mock 的子测试脚本。
 * @param {string} script - 子脚本源码。
 * @returns {{status: number|null, stdout: string, stderr: string}} 退出结果。
 */
function runMockScript(script) {
  const file = path.join(REPO_ROOT, "tests", `.task4-mock-${randomUUID()}.mjs`);
  // 0.7.1 起 webServer/connection 是静态 inject；子脚本里的真实 Cordis Context
  // 也要先提供这两个服务，否则框架会等待依赖而不是执行 apply。
  const prepared = `const provideWebServices = (ctx) => {\n  if (typeof ctx.get !== "function" || ctx.get("webServer") === undefined) ctx.provide("webServer", { register: () => () => {} });\n  if (typeof ctx.get !== "function" || ctx.get("connection") === undefined) ctx.provide("connection", { requestRejection: () => undefined });\n};\n`
    + script.replaceAll("const ctx = new Context();", "const ctx = new Context(); provideWebServices(ctx);");
  fs.writeFileSync(file, prepared);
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

/** 给子脚本用的公共桩代码：store/coordinator/路径与 LLM 任一访问都立即抛错。 */
const TRAP_STUBS = `
const traps = [];
class TrapMetadataStore {
  constructor(options) { traps.push(["store", options?.file]); this.options = options; }
  load() { traps.push(["load"]); return this; }
  get() { traps.push(["get"]); throw new Error("autoMetadata=false 读取了缓存"); }
  put() { traps.push(["put"]); throw new Error("autoMetadata=false 写入了缓存"); }
  save() { traps.push(["save"]); throw new Error("autoMetadata=false 保存了缓存"); }
}
class TrapMetadataCoordinator {
  constructor(options) { traps.push(["coordinator", options?.store?.options?.file]); this.options = options; }
  resolveEntries() { traps.push(["resolveEntries"]); throw new Error("autoMetadata=false 访问了协调器"); }
  dispose() { traps.push(["dispose"]); }
}
const trapLlm = {
  stream() { traps.push(["llm"]); throw new Error("autoMetadata=false 调用了 LLM"); }
};
function trapHomePath(...segments) { traps.push(["dshHomePath", segments.join("/")]); throw new Error("autoMetadata=false 访问了 home 路径"); }
export { traps, TrapMetadataStore, TrapMetadataCoordinator, trapLlm, trapHomePath };
`;

/**
 * 写一份临时抛错桩模块，供子脚本用 t.mock.module 替换。
 * @returns {string} 桩模块 file:// URL 字符串（可直接嵌入子脚本源码）。
 */
function writeTrapModule() {
  const file = path.join(TMP_HOME, `task4-traps-${randomUUID()}.mjs`);
  fs.writeFileSync(file, TRAP_STUBS);
  return JSON.stringify(pathToFileURL(file).href);
}

test("autoMetadata=false：缓存、home 路径与 LLM 抛错桩零访问，网关仍可搜索", () => {
  const trapsUrl = writeTrapModule();
  const result = runMockScript(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { createScope } from "@deepseek-ai/dsh-scope";
import { traps, TrapMetadataStore, TrapMetadataCoordinator, trapLlm, trapHomePath } from ${trapsUrl};
const root = process.cwd().replace(/\\\/tests$/, "");
const spec = (p) => root + p;
test("zero access", async (t) => {
  t.mock.module(spec("/lib/search-metadata.js"), {
    defaultExport: {},
    namedExports: { MetadataStore: TrapMetadataStore, metadataSignature: () => "trap", METADATA_PROMPT_VERSION: "trap" },
  });
  t.mock.module(spec("/lib/metadata-coordinator.js"), {
    defaultExport: {},
    namedExports: { MetadataCoordinator: TrapMetadataCoordinator, MAX_BATCH: 30, MAX_CONCURRENT_BATCHES: 2, RETRY_MAX_MS: 60000 },
  });
  t.mock.module("@deepseek-ai/dsh-home-paths", {
    defaultExport: {},
    namedExports: { dshHomePath: trapHomePath, resolveDshHome: () => { throw new Error("no home"); } },
  });
  const { apply, name, inject } = await import(spec("/index.js") + "?task4-off=1");
  const ctx = new Context();
  provideWebServices(ctx);
  await ctx.plugin(MemorySessionDataService);

  await ctx.plugin(SessionProjectionRegistry);

  await ctx.plugin(SystemPrompt, {});

  await ctx.plugin(ToolsService);

  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  patchToolsCompat(ctx);
  await ctx.plugin(AgentRegistry);
  ctx.provide("llm", trapLlm);
  ctx.tools.register({ name: "read", description: "Read a file.", parameters: { type: "object", properties: {} }, output: { schema: { type: "object" }, render: () => [] }, execute: async () => ({}) });
  const agent = { id: "off-1", session: { id: "off-1" }, status: "idle" };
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
  assert.deepEqual(result.hits.map((h) => h.name), ["read"]);
  assert.deepEqual(traps, [], "缓存/协调器/home/LLM 任一访问都不允许");
  await fiber.dispose();
  detach();
  await ctx.fiber.dispose();
  assert.deepEqual(traps, [], "卸载也不得访问缓存/协调器/home/LLM");
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});

test("autoMetadata=true：dshHomePath 构造缓存路径，协调器传给多个 Agent 且卸载时 dispose", () => {
  const trapsUrl = writeTrapModule();
  const result = runMockScript(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { createScope } from "@deepseek-ai/dsh-scope";
import { traps } from ${trapsUrl};
const root = process.cwd().replace(/\\\/tests$/, "");
const spec = (p) => root + p;
test("lifecycle", async (t) => {
  const events = [];
  class FakeMetadataStore {
    constructor(options) { this.options = options; events.push(["store", options.file]); }
    load() { events.push(["load"]); return this; }
    get() { return undefined; }
    put() {}
    save() { return Promise.resolve(); }
  }
  const coordinators = [];
  class FakeMetadataCoordinator {
    constructor(options) { this.options = options; this.resolved = []; this.disposed = false; coordinators.push(this); events.push(["coordinator"]); }
    resolveEntries(entries, context) { this.resolved.push({ entries: entries.length, ctx: context?.ctx, agent: context?.agent }); return entries; }
    dispose() { this.disposed = true; events.push(["dispose"]); }
  }
  const homeSegments = [];
  const cacheFile = process.env.DSH_HOME + "/storages/tool-registry/search-metadata.json";
  t.mock.module(spec("/lib/search-metadata.js"), { defaultExport: {}, namedExports: { MetadataStore: FakeMetadataStore, metadataSignature: () => "sig", METADATA_PROMPT_VERSION: "x" } });
  t.mock.module(spec("/lib/metadata-coordinator.js"), { defaultExport: {}, namedExports: { MetadataCoordinator: FakeMetadataCoordinator, MAX_BATCH: 30, MAX_CONCURRENT_BATCHES: 2, RETRY_MAX_MS: 60000 } });
  t.mock.module("@deepseek-ai/dsh-home-paths", { defaultExport: {}, namedExports: { dshHomePath: (...segments) => { homeSegments.push(segments); return cacheFile; }, resolveDshHome: () => process.env.DSH_HOME } });
  const { apply, name, inject } = await import(spec("/index.js") + "?task4-on=1");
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
    ctx.agents.enter(agent, undefined);
    return agent;
  });
  const fiber = await ctx.plugin({ name, inject, apply }, { enabled: true });
  for (const agent of agents) await ctx.agents.announce(agent, "startup");
  const toolSet = await ctx.tools.resolve({ agent: agents[0], modelSelection: {}, signal: new AbortController().signal });
  const search = ctx.tools.executable("tool_search", agents[0], toolSet);
  await search.execute({ query: "read" }, {
    agent: agents[0], signal: new AbortController().signal, callId: "on", rootCallId: "on",
    name: "tool_search", arguments: { query: "read" }, token: Symbol("token"), deferContext() {}, concludeTurn() {},
  });
  assert.deepEqual(homeSegments[0], ["storages", "tool-registry", "search-metadata.json"]);
  assert.equal(coordinators.length, 1, "每个 root 实例只创建一个协调器");
  assert.equal(coordinators[0].options.store.options.file, cacheFile);
  assert.deepEqual(events.filter((e) => e[0] === "load").length, 1, "启动时只读一次缓存");
  assert.deepEqual(coordinators[0].resolved.map((r) => r.agent.id), ["on-1"], "搜索把协调器接到对应 Agent 网关");
  assert.ok(coordinators[0].resolved[0].ctx, "resolveEntries 收到触发搜索的 scope ctx");
  await fiber.dispose();
  assert.equal(coordinators[0].disposed, true, "root 卸载必须 dispose 协调器");
  assert.deepEqual(events.filter((e) => e[0] === "dispose").length, 1, "重复卸载不得重复 dispose");
  await ctx.fiber.dispose();
  assert.deepEqual(traps, []);
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});

test("HMR 卸载后旧代次协调器不再被搜索，新实例创建独立协调器", () => {
  const trapsUrl = writeTrapModule();
  const result = runMockScript(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { createScope } from "@deepseek-ai/dsh-scope";
import { traps } from ${trapsUrl};
const root = process.cwd().replace(/\\\/tests$/, "");
const spec = (p) => root + p;
test("hmr", async (t) => {
  const coordinators = [];
  class FakeMetadataStore {
    constructor(options) { this.options = options; }
    load() { return this; }
    get() { return undefined; }
    put() {}
    save() { return Promise.resolve(); }
  }
  class FakeMetadataCoordinator {
    constructor() { this.calls = 0; this.disposed = false; coordinators.push(this); }
    resolveEntries(entries) { this.calls += 1; if (this.disposed) throw new Error("旧代次仍被读取"); return entries; }
    dispose() { this.disposed = true; }
  }
  t.mock.module(spec("/lib/search-metadata.js"), { defaultExport: {}, namedExports: { MetadataStore: FakeMetadataStore, metadataSignature: () => "sig", METADATA_PROMPT_VERSION: "x" } });
  t.mock.module(spec("/lib/metadata-coordinator.js"), { defaultExport: {}, namedExports: { MetadataCoordinator: FakeMetadataCoordinator, MAX_BATCH: 30, MAX_CONCURRENT_BATCHES: 2, RETRY_MAX_MS: 60000 } });
  t.mock.module("@deepseek-ai/dsh-home-paths", { defaultExport: {}, namedExports: { dshHomePath: (...p) => p.join("/"), resolveDshHome: () => process.env.DSH_HOME } });
  const { apply, name, inject } = await import(spec("/index.js") + "?task4-hmr=1");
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
  const agent = { id: "hmr-1", session: { id: "hmr-1" }, status: "idle" };
  const scope = createScope(ctx, agent);
  agent.ctx = scope.ctx;
  ctx.agents.enter(agent, undefined);
  const first = await ctx.plugin({ name, inject, apply }, { enabled: true });
  await ctx.agents.announce(agent, "startup");
  const old = coordinators[0];
  const call = async () => {
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal });
    const search = ctx.tools.executable("tool_search", agent, toolSet);
    return search.execute({ query: "read" }, {
      agent, signal: new AbortController().signal, callId: "hmr", rootCallId: "hmr",
      name: "tool_search", arguments: { query: "read" }, token: Symbol("token"), deferContext() {}, concludeTurn() {},
    });
  };
  assert.equal((await call()).total, 1);
  assert.equal(old.calls, 1);
  await first.dispose();
  assert.equal(old.disposed, true);
  const second = await ctx.plugin({ name, inject, apply }, { enabled: true });
  const fresh = coordinators[1];
  assert.notEqual(fresh, old, "新实例必须创建新协调器");
  assert.equal((await call()).total, 1, "老会话经 HMR 补装后仍可本地检索");
  assert.equal(fresh.calls, 1, "新实例搜索只走新协调器");
  assert.equal(old.calls, 1, "旧代次不得收到新搜索");
  await second.dispose();
  assert.equal(fresh.disposed, true);
  await ctx.fiber.dispose();
  assert.deepEqual(traps, []);
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});

test("初始化与卸载错误按 fail-open 日志契约降级，网关仍可启动", () => {
  const trapsUrl = writeTrapModule();
  const result = runMockScript(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { patchToolsCompat } from "./helpers/runtime-030.js";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { createScope } from "@deepseek-ai/dsh-scope";
import { traps } from ${trapsUrl};
const root = process.cwd().replace(/\\\/tests$/, "");
const spec = (p) => root + p;
test("fail open", async (t) => {
  class FailStore {
    constructor() {}
    load() { throw new Error("缓存初始化故障"); }
  }
  class FailCoordinator {
    resolveEntries(entries) { return entries; }
    dispose() { throw new Error("协调器卸载故障"); }
  }
  t.mock.module(spec("/lib/search-metadata.js"), { defaultExport: {}, namedExports: { MetadataStore: FailStore, metadataSignature: () => "sig", METADATA_PROMPT_VERSION: "x" } });
  t.mock.module(spec("/lib/metadata-coordinator.js"), { defaultExport: {}, namedExports: { MetadataCoordinator: FailCoordinator, MAX_BATCH: 30, MAX_CONCURRENT_BATCHES: 2, RETRY_MAX_MS: 60000 } });
  t.mock.module("@deepseek-ai/dsh-home-paths", { defaultExport: {}, namedExports: { dshHomePath: (...p) => p.join("/"), resolveDshHome: () => process.env.DSH_HOME } });
  const { apply, name, inject } = await import(spec("/index.js") + "?task4-failopen=1");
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
  const agent = { id: "fail-1", session: { id: "fail-1" }, status: "idle" };
  const scope = createScope(ctx, agent);
  agent.ctx = scope.ctx;
  ctx.agents.enter(agent, undefined);
  const fiber = await ctx.plugin({ name, inject, apply }, { enabled: true });
  await ctx.agents.announce(agent, "startup");
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal });
  assert.ok(ctx.tools.executable("tool_search", agent, toolSet), "初始化失败不得阻止网关安装");
  await fiber.dispose();
  const lines = logs.filter((m) => m.type === "warn" || m.type === "error").map((m) => m.args.map(String).join(" "));
  assert.ok(lines.some((line) => line.includes("dsh-tool-registry") && line.includes("协调器卸载故障")), JSON.stringify(lines));
  await ctx.fiber.dispose();
  assert.deepEqual(traps, []);
});
  `);
  assert.equal(result.status, 0, `子测试失败：\n${result.stdout}\n${result.stderr}`);
});

test("root inject 固定为 agents/tools/systemPrompt/webServer；0.3.0 不再依赖 connection，不新增 llm", async () => {
  const { ctx, warnings } = await runtime();
  // 0.3.0：鉴权改由 web server 的路由级 `auth: "required"` 承担，
  // `ctx.connection.requestRejection()` 已移除，所以不再需要 connection 服务。
  assert.deepEqual(registryInject, ["agents", "tools", "systemPrompt", "webServer"]);
  assert.equal(registryInject.includes("llm"), false);
  const fiber = await loadPlugin(ctx, { enabled: true, autoMetadata: true });
  const { agent } = liveAgent(ctx, "no-llm");
  await ctx.agents.announce(agent, "startup");
  await assertGatewayOnly(ctx, agent);
  const { toolSet } = await step(ctx, agent);
  const search = ctx.tools.executable("tool_search", agent, toolSet);
  const result = await search.execute({ query: "read" }, {
    agent, signal: new AbortController().signal, callId: "nl", rootCallId: "nl",
    name: "tool_search", arguments: { query: "read" }, token: Symbol("token"), deferContext() {}, concludeTurn() {},
  });
  assert.equal(result.total, 1, "缺 llm 服务时仍可本地检索");
  assert.deepEqual(warnings(), [], "不因缺 llm 服务产生安装失败告警");
  await fiber.dispose();
  await ctx.fiber.dispose();
});
function hasGateway(ctx, agent) {
  const view = ctx.tools.view(agent).visible;
  return CATALOG_TOOLS.every((tool) => view.has(tool));
}

/** 该 Agent scope 的可见工具名（排序）。 */
function visibleNames(ctx, agent) {
  return [...ctx.tools.view(agent).visible.keys()].sort();
}

/** 一个可手动完成的 Promise。 */
function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
