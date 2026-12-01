/**
 * 统一工具准入回归测试：普通内置、MCP、Team 及其他 Agent own 层工具全部经
 * `tool_search` 检索、`tool_activate` 激活后才进入模型 schema 与执行准入。
 *
 * 运行时使用定制 `@deepseek-ai/dsh-tools`：`0.2.2-rc.3.unified.1`、
 * `0.2.2-rc.3.unified.2` 或 `0.2.2-rc.5.unified.1`（三者接口一致）。
 * `catalog()` 是近者覆盖后的注册全集，`restrict({ allow, includeOwn: true })`
 * 同时管理 own 与继承层；可见性、执行仍由核心 `view()` 决定。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import AgentRegistry from "@deepseek-ai/dsh-agent";
import { NativeToolExecutor, apply as nativeExecutorApply } from "@deepseek-ai/dsh-tool-executor-native";
import { createScope, scopeTarget } from "@deepseek-ai/dsh-scope";

import { apply as registryApply, inject as registryInject, name as registryName } from "../index.js";
import { ShadowRegistry } from "../lib/shadow.js";

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tr-own-admission-"));
const CATALOG_TOOLS = ["tool_activate", "tool_search"];

/** 造一个最小工具定义，可指定 description、执行结果与 when 条件。 */
function makeTool(name, options = {}) {
  return {
    name,
    description: options.description ?? `tool ${name}`,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => options.value ?? { ok: name },
  };
}

/**
 * 造一个真实 Agent 生命周期 + 根工具的运行时。
 * @param {object} [options] - 选项。
 * @param {string[]} [options.rootTools] - root 注册工具名。
 * @param {object} [options.executor] - 自定义 root executor（模拟 PTC/第三方）。
 * @param {boolean} [options.withoutExecutor] - 不装 root executor。
 * @param {boolean} [options.trackAllow] - 记录每次 `restrict()` 下发的 allow。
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
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(AgentRegistry);
  const allowHistory = [];
  if (options.trackAllow) {
    const realRestrict = Object.getPrototypeOf(ctx.tools).restrict;
    ctx.tools.restrict = function (filter) {
      allowHistory.push([...filter.allow ?? []]);
      return realRestrict.call(this, filter);
    };
  }
  if (options.executor !== undefined) {
    ctx.effect(() => ctx.tools.setExecutor(options.executor), "test: custom executor");
  } else if (!options.withoutExecutor) {
    await ctx.plugin({ name: "native-tool-executor", inject: ["tools"], apply: nativeExecutorApply });
  }
  for (const name of options.rootTools ?? ["read", "write", "bash"]) {
    ctx.tools.register(makeTool(name, { description: `${name} inherited` }));
  }
  const logs = [];
  ctx.logger.exporter({ colors: 0, export: (message) => logs.push(message) });
  return {
    ctx,
    logs,
    allowHistory,
    warnings: () => logs
      .filter((message) => message.type === "warn" || message.type === "error")
      .map((message) => message.args
        .map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : typeof arg === "string" ? arg : JSON.stringify(arg)))
        .join(" "))
      .filter((line) => !line.includes("已安装最小 native delegate"))
      // Task 4 信息性后台告警不属于网关安装/准入失败：冷启动空缓存以及
      // 缺 llm/缺模型路由时协调器降级，本地检索仍完整可用。
      .filter((line) => !line.includes("读取元数据缓存失败，按空缓存启动（ENOENT）"))
      .filter((line) => !line.includes("dsh-tool-registry: 元数据生成失败")),
  };
}

/** 创建并 enter 一个真实 Agent scope。 */
function liveAgent(ctx, id) {
  const agent = { id, session: { id }, status: "idle" };
  const scope = createScope(ctx, agent);
  agent.ctx = scope.ctx;
  const detach = ctx.agents.enter(agent, undefined);
  return { agent, scope, detach };
}

/** 通过根插件 apply 装载网关，使用真实 agent/created 派发。 */
async function loadPlugin(ctx, agent) {
  const fiber = ctx.plugin(
    { name: registryName, inject: registryInject, apply: registryApply },
    { enabled: true },
  );
  await fiber;
  if (agent !== undefined) await ctx.agents.announce(agent, "startup");
  return fiber;
}

/** 解析一步模型工具集与 schema；executor 的 describe 也走同一链路。 */
async function step(ctx, agent) {
  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });
  return { names: assembly.tools.map((tool) => tool.name).sort(), toolSet, signal, assembly };
}

/** 用当前准入集调用工具；未准入返回 UNKNOWN_TOOL。 */
async function callTool(ctx, agent, toolSet, name, args = {}) {
  const definition = ctx.tools.executable(name, agent, toolSet);
  if (definition === undefined) return { ok: false, error: "UNKNOWN_TOOL" };
  return {
    ok: true,
    value: await definition.execute(args, {
      agent,
      signal: new AbortController().signal,
      callId: "c1",
      rootCallId: "c1",
      name,
      arguments: args,
      token: Symbol("token"),
      deferContext() {},
      concludeTurn() {},
    }),
  };
}

/** 在 Agent own 层注册工具，返回注销函数。 */
async function registerOwn(agent, name, options = {}) {
  let release;
  const fiber = agent.ctx.plugin({
    name: `own-${name}`,
    inject: ["tools"],
    apply(ownCtx) {
      release = ownCtx.tools.register(makeTool(name, options));
    },
  });
  await fiber;
  return () => release();
}

/** 读取当前实时目录的一页名字。 */
async function catalogNames(ctx, agent, toolSet, limit = 50) {
  const result = await callTool(ctx, agent, toolSet, "tool_search", { query: "", limit });
  assert.equal(result.ok, true, `tool_search 必须可执行：${JSON.stringify(result)}`);
  return result.value.hits.map((hit) => hit.name);
}

test("own Team/MCP 形态工具可搜索，但初始不可见不可调；激活后下一步可执行", async () => {
  const { ctx } = await runtime();
  const { agent } = liveAgent(ctx, "own-basic");
  await registerOwn(agent, "send_message", { description: "team send_message" });
  await registerOwn(agent, "mcp__weibo__weibo_post_status", { description: "Post a new status to Weibo." });
  const fiber = await loadPlugin(ctx, agent);

  const first = await step(ctx, agent);
  assert.deepEqual(first.names, CATALOG_TOOLS, "新会话只常驻两个目录工具");
  assert.equal(ctx.tools.view(agent).visible.has("send_message"), false, "own Team 默认隐藏");
  assert.equal(ctx.tools.executable("send_message", agent, first.toolSet), undefined, "own Team 带 toolSet 不可调");
  assert.equal(ctx.tools.executable("send_message", agent), undefined, "own Team 绕过 toolSet 也不可调");

  const names = await catalogNames(ctx, agent, first.toolSet);
  assert.deepEqual(names, [
    "bash", "mcp__weibo__weibo_post_status", "read", "send_message", "write",
  ], "普通内置、MCP 与 Team own 工具都在同一实时目录");

  const activated = await callTool(ctx, agent, first.toolSet, "tool_activate", {
    names: ["send_message", "mcp__weibo__weibo_post_status"],
  });
  assert.deepEqual(activated.value.activated, ["send_message", "mcp__weibo__weibo_post_status"]);
  assert.deepEqual(activated.value.unknown, []);

  const second = await step(ctx, agent);
  assert.deepEqual(second.names, [
    "mcp__weibo__weibo_post_status", "send_message", "tool_activate", "tool_search",
  ]);
  assert.deepEqual(await callTool(ctx, agent, second.toolSet, "send_message"), {
    ok: true, value: { ok: "send_message" },
  });
  assert.equal((await callTool(ctx, agent, second.toolSet, "mcp__weibo__weibo_post_status")).ok, true);

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("两个目录工具始终可执行，run_code 不注册、不激活、不进入 restriction", async () => {
  const { ctx } = await runtime({ rootTools: ["read"] });
  const { agent } = liveAgent(ctx, "own-reserved");
  const fiber = await loadPlugin(ctx, agent);
  const first = await step(ctx, agent);
  for (const name of CATALOG_TOOLS) {
    assert.ok(first.names.includes(name), `${name} 必须常驻`);
    assert.notEqual(ctx.tools.executable(name, agent, first.toolSet), undefined, `${name} 必须可调`);
  }
  const search = await callTool(ctx, agent, first.toolSet, "tool_search", { query: "run_code" });
  assert.deepEqual(search.value.hits, [], "run_code 不得进入目录");
  const activate = await callTool(ctx, agent, first.toolSet, "tool_activate", { names: ["run_code"] });
  assert.deepEqual(activate.value, { activated: [], unknown: ["run_code"] });
  assert.equal(ctx.tools.view(agent).visible.has("run_code"), false);
  assert.equal(
    ctx.tools.catalog(agent).some((definition) => definition.name === "run_code"),
    false,
    "run_code 不得出现在公共 catalog 中（保留传输名，不是注册工具）",
  );
  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("动态新增 own 工具先隐藏再激活；删除后从目录和 allow 消失；同名重注册仍默认隐藏", async () => {
  const { ctx, allowHistory } = await runtime({ rootTools: ["read"], trackAllow: true });
  const { agent } = liveAgent(ctx, "own-dynamic");
  const fiber = await loadPlugin(ctx, agent);
  const first = await step(ctx, agent);
  const release = await registerOwn(agent, "mcp__late__tool", { description: "late MCP tool" });

  const second = await step(ctx, agent);
  assert.deepEqual(second.names, CATALOG_TOOLS, "动态新增工具不在旧 allow 中，默认隐藏");
  assert.equal(ctx.tools.executable("mcp__late__tool", agent, second.toolSet), undefined);
  assert.deepEqual(await catalogNames(ctx, agent, second.toolSet), ["mcp__late__tool", "read"]);

  const activated = await callTool(ctx, agent, second.toolSet, "tool_activate", { names: ["mcp__late__tool"] });
  assert.deepEqual(activated.value.activated, ["mcp__late__tool"]);
  const third = await step(ctx, agent);
  assert.ok(third.names.includes("mcp__late__tool"), "激活后下一步可见");
  assert.equal((await callTool(ctx, agent, third.toolSet, "mcp__late__tool")).ok, true);
  assert.ok(allowHistory.at(-1).includes("mcp__late__tool"), "激活后的 allow 必须含该工具");

  release();
  const fourth = await step(ctx, agent);
  assert.equal(fourth.names.includes("mcp__late__tool"), false, "删除后不可见");
  assert.deepEqual(await catalogNames(ctx, agent, fourth.toolSet), ["read"], "删除后从目录消失");
  const reactivate = await callTool(ctx, agent, fourth.toolSet, "tool_activate", { names: ["mcp__late__tool"] });
  assert.deepEqual(reactivate.value, { activated: [], unknown: ["mcp__late__tool"] });
  assert.equal(ctx.tools.view(agent).visible.has("mcp__late__tool"), false);
  assert.equal(allowHistory.at(-1).includes("mcp__late__tool"), false, "删除后的 allow 不得含该工具");

  // MCP 重连常见形态：注销后以**同名**注册第二代 definition。旧 activated 记录
  // 不得让第二代自动继承激活，否则「动态新增默认隐藏」被绕过。
  const releaseAgain = await registerOwn(agent, "mcp__late__tool", {
    description: "late MCP tool v2",
    value: { generation: "v2" },
  });
  const fifth = await step(ctx, agent);
  const reRegisteredCatalog = new Map(ctx.tools.catalog(agent).map((definition) => [definition.name, definition]));
  assert.equal(reRegisteredCatalog.get("mcp__late__tool")?.description, "late MCP tool v2", "catalog 必须是第二次注册的新定义");
  const refreshed = await callTool(ctx, agent, fifth.toolSet, "tool_search", { query: "late MCP tool v2" });
  assert.equal(refreshed.ok, true, `重注册后目录工具必须仍可调：${JSON.stringify(refreshed)}`);
  assert.deepEqual(refreshed.value.hits.map((hit) => hit.name), ["mcp__late__tool"], "第二代工具实时可检索");
  const afterRefresh = await step(ctx, agent);
  assert.equal(allowHistory.at(-1).includes("mcp__late__tool"), false, "旧 activated 不得让同名重注册自动进入 allow");
  assert.equal(afterRefresh.names.includes("mcp__late__tool"), false, "重注册后仍须默认隐藏");
  assert.equal(ctx.tools.view(agent).visible.has("mcp__late__tool"), false, "重注册后 view 必须掩蔽");
  assert.equal(ctx.tools.executable("mcp__late__tool", agent, afterRefresh.toolSet), undefined, "重注册后必须不可调");

  const reActivated = await callTool(ctx, agent, afterRefresh.toolSet, "tool_activate", { names: ["mcp__late__tool"] });
  assert.deepEqual(reActivated.value.activated, ["mcp__late__tool"], "再次激活必须成功");
  const sixth = await step(ctx, agent);
  assert.ok(sixth.names.includes("mcp__late__tool"), "再次激活后下一步可见");
  assert.deepEqual(await callTool(ctx, agent, sixth.toolSet, "mcp__late__tool"), {
    ok: true, value: { generation: "v2" },
  }, "再次激活后执行的是第二次注册的新定义");
  releaseAgain();

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("own 与 inherited 同名：目录仅一条，描述与执行都是 own 定义", async () => {
  const { ctx } = await runtime({ rootTools: ["send_message"] });
  const { agent } = liveAgent(ctx, "own-shadow");
  await registerOwn(agent, "send_message", { description: "team send_message", value: { source: "own" } });
  const fiber = await loadPlugin(ctx, agent);
  const first = await step(ctx, agent);
  const names = await catalogNames(ctx, agent, first.toolSet);
  assert.equal(names.filter((name) => name === "send_message").length, 1, "目录按近者覆盖只保留一条");
  assert.deepEqual(names, ["send_message"]);
  const catalog = new Map(ctx.tools.catalog(agent).map((definition) => [definition.name, definition]));
  assert.equal(catalog.get("send_message")?.description, "team send_message");
  assert.equal(catalog.size, 3, "catalog 含 own send_message、两个目录工具，同名 inherited 不重复");

  const activated = await callTool(ctx, agent, first.toolSet, "tool_activate", { names: ["send_message"] });
  assert.deepEqual(activated.value.activated, ["send_message"]);
  const second = await step(ctx, agent);
  assert.equal(second.assembly.tools.find((tool) => tool.name === "send_message")?.description, "team send_message");
  assert.deepEqual(await callTool(ctx, agent, second.toolSet, "send_message"), {
    ok: true, value: { source: "own" },
  });

  await fiber.dispose();
  await ctx.fiber.dispose();
});

test("resume 用 managedNames 全集口径恢复 own 工具，历史中已消失的名字被忽略", async () => {
  const { ctx, warnings } = await runtime({ rootTools: ["read"] });
  const { agent, detach } = liveAgent(ctx, "own-resume");
  await registerOwn(agent, "send_message", { description: "team send_message" });

  const events = [];
  let seq = 0;
  const push = (type, data, extra = {}) => {
    events.push({ seq: seq++, time: 1760000000000 + seq, type, data, ...extra });
  };
  push("request/header", {
    header: {
      id: "own-resume",
      tools: [{ name: "send_message", description: "team send_message", parameters: { type: "object", properties: {} } }],
      config: { provider: "spike", model: "spike-model" },
    },
    reason: "initial",
  });
  push("user/message", { id: "m0", role: "user", content: [{ type: "text", text: "hi" }], source: { kind: "user" } }, { surfaceOp: "append" });
  push("assistant/message", {
    turn: 1, step: 1, stream: [],
    message: {
      id: "ma1", role: "assistant",
      content: [{ type: "tool-call", id: "c1", name: "send_message", arguments: {} }],
      source: { kind: "model", provider: "spike", model: "spike-model" },
    },
  }, { surfaceOp: "append" });
  push("tool/call", { turn: 1, step: 1, callId: "c1", name: "send_message", arguments: {} });
  push("tool/result", {
    turn: 1, step: 1,
    message: {
      id: "mr1", role: "tool",
      content: [{ type: "text", text: "ok" }],
      source: { kind: "tool", callId: "c1" }, toolCallId: "c1",
    },
  }, { surfaceOp: "append" });
  push("tool/call", { turn: 1, step: 2, callId: "c2", name: "ghost_tool", arguments: {} });
  const { Session } = await import("@deepseek-ai/dsh-session");
  agent.session = Session.create("own-resume", events, undefined);

  const fiber = await loadPlugin(ctx, agent);
  await untilRestored();
  const initial = await step(ctx, agent);
  const refreshed = await callTool(ctx, agent, initial.toolSet, "tool_search", { query: "" });
  assert.equal(refreshed.ok, true, "目录工具刷新准入必须成功");
  const resumed = await step(ctx, agent);
  assert.deepEqual(resumed.names, ["send_message", "tool_activate", "tool_search"]);
  assert.equal((await callTool(ctx, agent, resumed.toolSet, "send_message")).ok, true);
  assert.equal(resumed.names.includes("ghost_tool"), false, "已消失的历史工具不得恢复");
  assert.equal(resumed.names.includes("read"), false, "未用过的继承层工具仍隐藏");
  assert.deepEqual(warnings(), []);

  void detach;
  await fiber.dispose();
  await ctx.fiber.dispose();
});

/** 等待 fire-and-forget 的 resume 恢复写入 activated，再触发一次目录工具刷新准入。 */
function untilRestored() {
  return new Promise((resolve) => setImmediate(resolve));
}

for (const order of ["gateway-first", "team-first"]) {
  test(`${order}：own Team 与网关双向安装顺序不撞名，初始都隐藏`, async () => {
    const { ctx, warnings } = await runtime();
    const { agent } = liveAgent(ctx, `own-${order}`);
    if (order === "team-first") await registerOwn(agent, "send_message", { description: "team send_message" });
    let fiber;
    if (order === "gateway-first") {
      ctx.on("agent/created", async ({ agent: created }) => {
        if (created.id === agent.id) await registerOwn(created, "send_message", { description: "team send_message" });
      });
      fiber = await loadPlugin(ctx, agent);
    } else {
      fiber = await loadPlugin(ctx, agent);
    }
    assert.deepEqual(warnings(), [], "不得出现同层同名注册失败");
    const first = await step(ctx, agent);
    assert.deepEqual(first.names, CATALOG_TOOLS);
    assert.equal(ctx.tools.executable("send_message", agent, first.toolSet), undefined);
    assert.ok((await catalogNames(ctx, agent, first.toolSet)).includes("send_message"));
    await fiber.dispose();
    await ctx.fiber.dispose();
  });
}

test("dispose 与 HMR 后恢复原生 own/继承层可见性，且只保留一份目录工具", async () => {
  const { ctx, warnings } = await runtime({ rootTools: ["read"] });
  const { agent } = liveAgent(ctx, "own-hmr");
  await registerOwn(agent, "send_message", { description: "team send_message" });
  let fiber = await loadPlugin(ctx, agent);
  let current = await step(ctx, agent);
  assert.deepEqual(current.names, CATALOG_TOOLS);

  const nativeAfterDispose = () => {
    const names = [...ctx.tools.view(agent).visible.keys()].sort();
    assert.deepEqual(names, ["read", "send_message"], "卸载后恢复原生可见性");
  };
  await fiber.dispose();
  nativeAfterDispose();

  for (let round = 1; round <= 2; round++) {
    fiber = await loadPlugin(ctx);
    current = await step(ctx, agent);
    assert.deepEqual(current.names, CATALOG_TOOLS, `第 ${round} 轮 HMR 恢复统一准入`);
    for (const name of CATALOG_TOOLS) {
      assert.equal(current.names.filter((entry) => entry === name).length, 1, "目录工具只能注册一份");
    }
    await fiber.dispose();
    nativeAfterDispose();
  }
  assert.deepEqual(warnings(), []);
  await ctx.fiber.dispose();
});

test("旧 allow 恢复仍含 reserved，并继续使用完整 catalog 口径", async () => {
  const { ctx } = await runtime();
  const presetKey = "preset:own-restore";
  const presetScope = createScope(ctx, presetKey);
  let registerPreset;
  const presetFiber = presetScope.ctx.plugin({
    name: "own-restore-preset",
    inject: ["tools"],
    apply(presetCtx) {
      registerPreset = () => {
        presetCtx.tools.register(makeTool("read", { description: "preset read" }));
        presetCtx.tools.register(makeTool("write", { description: "preset write" }));
      };
    },
  });
  await presetFiber;
  const agent = { id: "own-restore" };
  const agentScope = createScope(ctx, agent, { parent: presetKey });
  let probeCtx;
  const agentFiber = agentScope.ctx.plugin({
    name: "own-restore-gateway",
    inject: ["tools"],
    apply(pluginCtx) {
      probeCtx = pluginCtx;
      for (const name of CATALOG_TOOLS) {
        pluginCtx.tools.register(makeTool(name, { description: `catalog ${name}` }));
      }
      registerOwnSync(pluginCtx, "send_message");
    },
  });
  function registerOwnSync(pluginCtx, name) {
    pluginCtx.tools.register(makeTool(name, { description: "team send_message" }));
  }
  await agentFiber;

  const activated = new Set(["read", "send_message"]);
  const shadows = new ShadowRegistry({
    tools: probeCtx.tools,
    activated,
    reserved: new Set(CATALOG_TOOLS),
    ctx: probeCtx,
  });
  registerPreset();
  const first = shadows.sync(probeCtx);
  assert.deepEqual([...first.allow].sort(), [...CATALOG_TOOLS, "read", "send_message"].sort());
  assert.equal(ctx.tools.view(agent).visible.has("write"), false);

  const realRestrict = probeCtx.tools.restrict.bind(probeCtx.tools);
  let calls = 0;
  probeCtx.tools.restrict = (filter) => {
    calls += 1;
    if (calls === 1) throw new Error("模拟下新失败");
    assert.equal(filter.includeOwn, true, "恢复调用也必须使用 includeOwn");
    return realRestrict(filter);
  };
  activated.add("write");
  const restored = shadows.sync(probeCtx);
  probeCtx.tools.restrict = realRestrict;
  assert.deepEqual([...restored.allow].sort(), [...CATALOG_TOOLS, "read", "send_message"].sort(),
    "恢复返回旧 allow，其中保留两个 reserved 目录工具");
  assert.equal(ctx.tools.view(agent).visible.has("tool_search"), true, "旧 allow 恢复后目录工具必须仍可见");
  assert.equal(ctx.tools.view(agent).visible.has("tool_activate"), true, "旧 allow 恢复后目录工具必须仍可见");
  assert.equal(ctx.tools.view(agent).visible.has("write"), false, "旧限制继续掩蔽未放的 write");
  assert.equal(calls, 2);

  await agentFiber.dispose();
  await ctx.fiber.dispose();
});

test("PTC/既有 executor 不被替换：run_code 表示仍由原 executor 提供", async () => {
  const { ctx } = await runtime({ rootTools: ["read"], withoutExecutor: true });
  let described = 0;
  let executed = 0;
  const ptc = {
    describe(tools) {
      described += 1;
      const schemas = tools.map((definition) => ({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }));
      schemas.push({ name: "run_code", description: "Run code in PTC mode", parameters: { type: "object", properties: {} } });
      return { schemas, knownNames: schemas.map((schema) => schema.name) };
    },
    execute(input) {
      executed += 1;
      const native = new NativeToolExecutor(ctx);
      return native.execute(input);
    },
  };
  ctx.effect(() => ctx.tools.setExecutor(ptc), "test: ptc executor");

  const { agent } = liveAgent(ctx, "own-ptc");
  const fiber = await loadPlugin(ctx, agent);
  const first = await step(ctx, agent);
  assert.ok(described > 0, "PTC executor 的 describe 必须继续生效");
  assert.ok(first.names.includes("run_code"), "PTC 的 run_code presentation 保持不变");
  assert.deepEqual(first.names.filter((name) => name !== "run_code"), CATALOG_TOOLS);
  assert.deepEqual(await callTool(ctx, agent, first.toolSet, "run_code"), { ok: false, error: "UNKNOWN_TOOL" }, "run_code 不是已注册工具，不会被本插件执行");
  assert.equal((await callTool(ctx, agent, first.toolSet, "tool_search", { query: "read" })).ok, true);
  assert.equal(executed, 0, "直接调用 definition.execute 不应触发 executor.execute");
  const ptcBatch = await ctx.tools.execute({
    calls: [{ type: "tool-call", id: "x", name: "tool_search", arguments: "{\"query\":\"read\"}" }],
    agent,
    signal: new AbortController().signal,
    toolSet: first.toolSet,
  });
  assert.equal(ptcBatch.results?.length ?? 0, 1, "目录工具执行必须仍走原 PTC executor");
  assert.equal(executed, 1, "PTC executor 的 execute 必须被调用一次");

  await fiber.dispose();
  await ctx.fiber.dispose();
});

/** 是否在运行时 cwd 指向的隔离测试副本里（而不是原仓/全局/生产安装树）。 */
function assertIsolatedCorePath(resolved) {
  const cwd = process.cwd();
  assert.ok(
    resolved.startsWith(`${cwd}/node_modules/@deepseek-ai/dsh-tools/`),
    `运行时 core 必须来自当前测试副本的 node_modules，实际：${resolved}`,
  );
  assert.equal(cwd.endsWith("/dsh-tool-registry"), false, "测试不得在交付仓 cwd 执行");
  assert.equal(resolved.includes("/Users/leo/Development/dsh-tool-registry/node_modules"), false);
  assert.equal(resolved.includes("/Users/leo/.local/lib/node_modules/@deepseek-ai/dsh"), false);
  assert.equal(resolved.includes("/Users/leo/.dsh/profiles/"), false);
}

test("定制 core 版本与公共 catalog 接口在副本运行时可用", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const { realpathSync } = await import("node:fs");
  const pkgPath = require.resolve("@deepseek-ai/dsh-tools/package.json");
  const pkg = require("@deepseek-ai/dsh-tools/package.json");
  assert.match(
    pkg.version,
    /^0\.2\.2-rc\.(3|5)\.unified\.\d+$/,
    `定制 core 必须是 rc.3/rc.5 unified 基线，实际：${pkg.version}`,
  );
  assert.equal(typeof ToolsService.prototype.catalog, "function");
  assertIsolatedCorePath(realpathSync(pkgPath));
});

/** 显式覆盖 scopeTarget，避免 lint 对该导入的未使用误报。 */
void scopeTarget;
