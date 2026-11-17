/**
 * Executor 自动检测与 resume 激活恢复的行为测试（Task 3）。
 *
 * 全部用真实 Cordis / DSH 服务驱动，不读生产会话：
 * - `ToolsService` + `SystemPrompt` + `Session` 铸最小 runtime；
 * - executor 检测口径来自 spike（`llm-free-evidence/spike-executor-resume-output.txt`）：
 *   · agent scope 无 executor 时 resolve/assemble/execute 都抛
 *     `ToolExecutorUnavailableError` —— 目录工具自身也执行不了；
 *   · 生产 root（dsh-base patch）常驻 native executor，所以「链上已有可用 executor」
 *     是常态，本插件默认不得接管；
 *   · 同 scope 第二个 executor 抛 `Only one tool executor may be registered in each scope`。
 * - resume 数据源来自 spike S2：session 事件 `tool/call` 的 `data.name` 是可靠的历史
 *   调用名（`dsh-tools/lib/pipeline.js:188` 的 append 形状）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { Session } from "@deepseek-ai/dsh-session";
import { createScope } from "@deepseek-ai/dsh-scope";
import { NativeToolExecutor } from "@deepseek-ai/dsh-tool-executor-native";

import { installExecutor } from "../lib/executor.js";
import { restoreActivated } from "../lib/activation-history.js";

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

/**
 * 铸一个最小 runtime：root + agent scope（真实 createScope）。
 * @param {object} [options] - 选项。
 * @param {boolean} [options.rootExecutor] - root 是否常驻 native executor（生产默认）。
 * @returns {Promise<{ctx: Context, scopeCtx: object, agent: object, logs: string[]}>} runtime。
 */
async function runtime(options = {}) {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  /** @type {string[]} */
  const logs = [];
  ctx.logger.exporter({ colors: 0, levels: { default: 3 }, export: (message) => logs.push(`${message.type}: ${message.args.join(" ")}`) });

  const agent = { id: "exec-1", session: undefined, status: "idle" };
  const scope = createScope(ctx, agent);
  let scopeCtx;
  scope.ctx.plugin({
    name: "exec-scope",
    inject: ["tools"],
    apply(pluginCtx) {
      scopeCtx = pluginCtx;
      pluginCtx.tools.register(makeTool("read"));
      pluginCtx.tools.register(makeTool("bash"));
    },
  });
  await scope.ctx.fiber;
  if (options.rootExecutor !== false) {
    // 模拟 dsh-base：root 常驻 native executor。
    const rootExecutor = new NativeToolExecutor(ctx);
    ctx.effect(() => ctx.tools.setExecutor({
      describe: (visible) => rootExecutor.describe(visible),
      execute: (input) => rootExecutor.execute(input),
    }), "spike: root executor");
  }
  return { ctx, scopeCtx, agent, logs };
}

/** 步进一次（resolve → assemble），返回模型可见工具名。 */
async function step(ctx, agent) {
  const signal = new AbortController().signal;
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal });
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolSet });
  return { names: assembly.tools.map((tool) => tool.name).sort(), toolSet };
}

/** 按真实 pipeline 形状铸一段含历史工具调用的 session 种子。 */
function seedEvents(calls) {
  const events = [];
  let seq = 0;
  const push = (type, data, extra = {}) => {
    events.push({ seq: seq++, time: 1760000000000 + seq, type, data, ...extra });
  };
  push("request/header", {
    header: {
      id: "seed",
      tools: [{ name: "read", description: "tool read", parameters: { type: "object", properties: {} } }],
      config: { provider: "spike", model: "spike-model" },
    },
    reason: "initial",
  });
  push("user/message", { id: "m0", role: "user", content: [{ type: "text", text: "hi" }], source: { kind: "user" } }, { surfaceOp: "append" });
  let callSeq = 0;
  for (const call of calls) {
    callSeq += 1;
    push("assistant/message", {
      turn: callSeq, step: 1, stream: [],
      message: {
        id: `ma${callSeq}`, role: "assistant",
        content: [{ type: "tool-call", id: `c${callSeq}`, name: call, arguments: {} }],
        source: { kind: "model", provider: "spike", model: "spike-model" },
      },
    }, { surfaceOp: "append" });
    push("tool/call", { turn: callSeq, step: 1, callId: `c${callSeq}`, name: call, arguments: {} });
    push("tool/result", {
      turn: callSeq, step: 1,
      message: {
        id: `mr${callSeq}`, role: "tool", content: [{ type: "text", text: "ok" }],
        source: { kind: "tool", callId: `c${callSeq}` }, toolCallId: `c${callSeq}`,
      },
    }, { surfaceOp: "append" });
  }
  return events;
}

// ============================================================
// 1. installExecutor：默认不接管，链上无 executor 才装最小 delegate
// ============================================================

test("root 已有 executor 时不安装 delegate，不改变其调用", async () => {
  const { ctx, scopeCtx, agent, logs } = await runtime();
  let delegateCalls = 0;
  const disposer = installExecutor({
    tools: ctx.tools,
    logger: ctx.logger,
    scope: scopeCtx,
    createDelegate: () => {
      delegateCalls += 1;
      throw new Error("chain has an executor: delegate must not be created");
    },
  });

  assert.equal(typeof disposer, "function", "无操作也必须是可安全调用的 disposer");
  disposer();
  assert.equal(delegateCalls, 0, "链上已有 executor 时绝不能创建 delegate");
  assert.equal(logs.some((line) => line.includes("dsh-tool-registry") && line.includes("executor")), true,
    "跳过决定应留可观察痕迹（debug 级别，不进 warn）");

  // 生产语义：模型可见集与执行都走 root executor，行为不变。
  const { names } = await step(ctx, agent);
  assert.deepEqual(names, ["bash", "read"], "root executor 常驻时可见集就是全部注册工具");
  const batch = await ctx.tools.execute({ calls: [{ id: "x", name: "read", arguments: {} }], agent, signal: new AbortController().signal });
  assert.equal(batch.results?.length ?? 0, 1, "执行链不变");

  await ctx.fiber.dispose();
});

test("scoped 已被第三方占用 executor 时不接管", async () => {
  const { ctx, scopeCtx, agent } = await runtime();
  // 第三方先占 agent scope 的 executor 槽位。
  const thirdParty = new NativeToolExecutor(scopeCtx);
  let thirdPartyCalls = 0;
  scopeCtx.effect(() => scopeCtx.tools.setExecutor({
    describe: (visible) => thirdParty.describe(visible),
    execute: (input) => {
      thirdPartyCalls += 1;
      return thirdParty.execute(input);
    },
  }), "third-party executor");

  let delegateCreated = false;
  const disposer = installExecutor({
    tools: ctx.tools,
    logger: ctx.logger,
    scope: scopeCtx,
    createDelegate: () => {
      delegateCreated = true;
      return new NativeToolExecutor(scopeCtx);
    },
  });

  assert.equal(delegateCreated, false, "scoped 槽位被占时不得创建 delegate");
  await ctx.tools.execute({ calls: [{ id: "x", name: "read", arguments: {} }], agent, signal: new AbortController().signal });
  assert.equal(thirdPartyCalls, 1, "第三方 executor 的调用路径不得被改变");
  disposer?.();

  await ctx.fiber.dispose();
});

test("链上无 executor 时安装 delegate，目录工具可执行；卸载精确释放", async () => {
  const { ctx, scopeCtx, agent, logs } = await runtime({ rootExecutor: false });
  const delegate = new NativeToolExecutor(scopeCtx);
  let delegateExecutes = 0;
  const disposer = installExecutor({
    tools: ctx.tools,
    logger: ctx.logger,
    scope: scopeCtx,
    createDelegate: () => ({
      describe: (visible) => delegate.describe(visible),
      execute: (input) => {
        delegateExecutes += 1;
        return delegate.execute(input);
      },
    }),
  });

  assert.equal(typeof disposer, "function", "安装成功必须返回精确 disposer");
  // 补 delegate 是链上断裂的**罕见恢复路径**：一条明确 warn 留痕（不会在常规
  // 生产刷屏——生产 root 常驻 executor，走的是上面测试固定的 debug 路径）。
  assert.equal(
    logs.some((line) => line.startsWith("warn") && line.includes("dsh-tool-registry") && line.includes("delegate")),
    true,
    "链上无 executor 补 delegate 必须留一条明确 warn",
  );
  // 之前这里抛 ToolExecutorUnavailableError：目录工具连 schema 都渲染不出来。
  const { names, toolSet } = await step(ctx, agent);
  assert.deepEqual(names, ["bash", "read"], "delegate 就位后 resolve/assemble 不再抛");
  const batch = await ctx.tools.execute({ calls: [{ id: "x", name: "read", arguments: {} }], agent, signal: new AbortController().signal, toolSet });
  assert.equal(batch.results?.length ?? 0, 1, "目录工具与原生工具都要能执行");
  assert.equal(delegateExecutes, 1, "执行必须经过本插件 delegate");

  // 卸载精确释放：重装不再撞槽位。
  disposer();
  const again = installExecutor({
    tools: ctx.tools,
    logger: ctx.logger,
    scope: scopeCtx,
    createDelegate: () => new NativeToolExecutor(scopeCtx),
  });
  assert.equal(typeof again, "function", "卸载后槽位已释放，重装应成功");

  again();
  await ctx.fiber.dispose();
});

// ============================================================
// 2. restoreActivated：只恢复仍存在且受管的名字
// ============================================================

test("resume 恢复历史已用且受管的工具，消失的名字被忽略", async () => {
  const { ctx, scopeCtx, agent } = await runtime({ rootExecutor: false });
  const delegate = new NativeToolExecutor(scopeCtx);
  const disposer = installExecutor({
    tools: ctx.tools,
    logger: ctx.logger,
    scope: scopeCtx,
    createDelegate: () => ({
      describe: (visible) => delegate.describe(visible),
      execute: (input) => delegate.execute(input),
    }),
  });

  // 历史调用过 read（仍受管）与 ghost（已下线，不在目录里）。
  agent.session = Session.create(agent.id, seedEvents(["read", "ghost"]), undefined);
  const activated = new Set();
  // isManaged 由调用方（网关）用目录受管名集合判定：ghost 不在目录里。
  const managed = new Set(["read", "bash"]);

  await restoreActivated(agent, activated, (name) => managed.has(name), ctx.logger);

  assert.deepEqual([...activated].sort(), ["read"], "只有仍存在且受管的名字进 activated");
  assert.equal(typeof disposer, "function", "无害路径不抛");

  disposer();
  await ctx.fiber.dispose();
});

test("历史读取失败只警告，不阻断创建", async () => {
  const { ctx, scopeCtx, agent, logs } = await runtime({ rootExecutor: false });
  const activated = new Set();
  const brokenAgent = {
    id: agent.id,
    get session() {
      throw new Error("storage boom");
    },
  };

  const restored = restoreActivated(brokenAgent, activated, () => true, ctx.logger);
  await restored;

  assert.deepEqual([...activated], [], "恢复失败时 activated 保持为空");
  assert.equal(
    logs.some((line) => line.includes("dsh-tool-registry") && line.includes("历史")),
    true,
    "必须有一条可观察的恢复失败警告",
  );

  await ctx.fiber.dispose();
});

test("isManaged 过滤：目录工具自身与未受管名字不恢复", async () => {
  const { ctx, agent } = await runtime({ rootExecutor: false });
  // 目录工具名出现在历史里（模型调过 tool_search）也不得恢复成受管激活。
  agent.session = Session.create(agent.id, seedEvents(["tool_search", "read"]), undefined);
  const activated = new Set();
  const reserved = new Set(CATALOG_TOOLS);

  await restoreActivated(
    agent,
    activated,
    (name) => !reserved.has(name),
    ctx.logger,
  );

  assert.deepEqual([...activated].sort(), ["read"], "目录工具自身不得进 activated");

  await ctx.fiber.dispose();
});

test("isManaged 抛错只警告，不 reject、不阻断创建", async () => {
  const { ctx, scopeCtx, agent, logs } = await runtime({ rootExecutor: false });
  // 真实场景：isManaged 是 shadows.managedNames().includes(name)，内部走
  // tools.view()/originalDefinition()，工具 description 可能是 getter——抛错
  // 必须与「历史读取失败」同口径：只警告、降级为空集，绝不 reject。
  agent.session = Session.create(agent.id, seedEvents(["read", "bash"]), undefined);
  const activated = new Set();
  let calls = 0;
  const brokenManaged = (name) => {
    calls += 1;
    if (name === "read") throw new Error("description getter boom");
    return true;
  };

  // fix 前：restoreActivated 在此 reject（未处理拒绝），index.js 的
  // fire-and-forget 调用点没人 await，直接违反 --unhandled-rejections=strict。
  const restored = restoreActivated(agent, activated, brokenManaged, ctx.logger);
  await restored;

  assert.deepEqual([...activated].sort(), [], "过滤/并入抛错时 activated 保持为空");
  assert.equal(calls >= 1, true, "isManaged 至少被调用过一次（异常确实发生在过滤阶段）");
  assert.equal(
    logs.some((line) => line.includes("dsh-tool-registry") && line.includes("恢复")),
    true,
    "过滤阶段失败必须留一条可观察警告",
  );

  await ctx.fiber.dispose();
});

test("降级警告自身抛错也不得让 restoreActivated reject", async () => {
  const { ctx, agent } = await runtime({ rootExecutor: false });
  // 极端路径：历史读取抛错后，连 logger.warn 自己也抛错（logger 故障/代理异常）。
  // 本函数对调用方的契约是**永不 reject**——warn 抛错若逃逸，会变成未处理
  // 拒绝，直接违反 --unhandled-rejections=strict 的全套测试模式。
  const brokenAgent = {
    id: "warn-boom",
    get session() {
      throw new Error("storage boom");
    },
  };
  const activated = new Set();
  const brokenLogger = {
    warn: () => {
      throw new Error("logger transport boom");
    },
  };

  const restored = restoreActivated(brokenAgent, activated, () => true, brokenLogger);
  await restored;

  assert.deepEqual([...activated], [], "warn 抛错时 activated 仍保持为空");

  await ctx.fiber.dispose();
});
