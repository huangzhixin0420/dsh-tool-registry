/**
 * 执行根（root tool registry）适配与 resume 激活恢复的行为测试。
 *
 * ## 0.3.0 的形态
 *
 * 0.2.2 的执行链是「executor」：插件要自己探测链上有没有 executor、没有就补一个
 * delegate，还要防「同 scope 第二个 executor」的槽位竞争。0.3.0 把 executor 概念
 * 整个删掉了：
 *
 * - 执行由 **root tool registry** 承担（`ctx.tools.setRoot(registry)`），默认是
 *   `@deepseek-ai/dsh-tool-registry-native`，`dsh-base` 已经挂好；
 * - 插件**不接管** root——接管会抢占部署选择的执行模式（PTC root 与 native root
 *   语义不同），那是部署的决定；
 * - 因此 `lib/executor.js` 只剩一个**只读探测**（`detectRootAvailable`），
 *   不再安装任何东西。
 *
 * 本文件固定两件事：
 * - root 可用性探测的行为（有 root → 可用；无 root → 不可用且不抛）；
 * - `restoreActivated` 的恢复语义（只恢复仍存在且受管的名字；任何异常都只
 *   警告、不 reject）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { PersistedSessionDataService } from "@deepseek-ai/dsh-session-data-persisted";
import { createUnpublishedSession } from "@deepseek-ai/dsh-agent-loop-testkit";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import { createScope } from "@deepseek-ai/dsh-scope";
import { ToolStep } from "@deepseek-ai/dsh-tools/pipeline";

import { detectRootAvailable } from "../lib/executor.js";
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
 * @param {boolean} [options.withRoot] - 是否挂 native root（生产默认 true）。
 * @returns {Promise<{ctx: Context, scopeCtx: object, agent: object, logs: string[]}>} runtime。
 */
async function runtime(options = {}) {
  const ctx = new Context();
  await ctx.plugin(MemorySessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt, {});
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
  if (options.withRoot !== false) {
    // 模拟 dsh-base：root 常驻 native root registry。
    const { NativeToolRegistry } = await import("@deepseek-ai/dsh-tool-registry-native");
    ctx.tools.setRoot(new NativeToolRegistry());
  }
  return { ctx, scopeCtx, agent, logs };
}

/** 步进一次（ToolStep.capture → assemble），返回模型可见工具名。 */
async function step(ctx, agent) {
  const signal = new AbortController().signal;
  const toolStep = ToolStep.capture(ctx.tools, agent);
  const assembly = await ctx.systemPrompt.assemble({ agent, scope: agent, modelSelection: {}, toolStep });
  return { names: assembly.tools.map((tool) => tool.name).sort(), toolStep };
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
// 1. detectRootAvailable：只读探测，不接管 root
// ============================================================

test("root 在位时探测为可用，且不改变任何执行路径", async () => {
  const { ctx, agent } = await runtime();
  assert.equal(detectRootAvailable({ tools: ctx.tools, logger: ctx.logger }), true, "有 root 时必须探测为可用");

  // 生产语义：模型可见集与执行都走 root，行为不变。
  const { names } = await step(ctx, agent);
  assert.deepEqual(names, ["bash", "read"], "root 在位时可见集就是全部注册工具");
  const batch = await ctx.tools.execute({
    calls: [{ type: "tool-call", id: "x", name: "read", arguments: "{}" }],
    agent,
    signal: new AbortController().signal,
  });
  assert.equal(batch.results?.length ?? 0, 1, "执行链不变");

  await ctx.fiber.dispose();
});

test("root 缺失时探测为不可用，但只记 debug 痕迹、不抛错", async () => {
  const { ctx, logs } = await runtime({ withRoot: false });
  assert.equal(detectRootAvailable({ tools: ctx.tools, logger: ctx.logger }), false, "无 root 时必须探测为不可用");
  assert.equal(
    logs.some((line) => line.includes("dsh-tool-registry") && line.includes("工具根")),
    true,
    "缺 root 应留一条可观察痕迹（debug 级别，不进 warn）",
  );
  assert.equal(
    logs.some((line) => line.startsWith("warn") && line.includes("dsh-tool-registry")),
    false,
    "缺 root 不是插件故障，不得刷 warn",
  );

  await ctx.fiber.dispose();
});

test("tools 服务缺失或形状不符时探测为不可用且不抛错", () => {
  assert.equal(detectRootAvailable({ tools: undefined }), false);
  assert.equal(detectRootAvailable({ tools: {} }), false);
  assert.equal(detectRootAvailable({ tools: { getAll: () => { throw new Error("boom"); } } }), false);
});

// ============================================================
// 2. restoreActivated：只恢复仍存在且受管的名字
// ============================================================

test("resume 恢复历史已用且受管的工具，消失的名字被忽略", async () => {
  const { ctx, agent } = await runtime();

  // 历史调用过 read（仍受管）与 ghost（已下线，不在目录里）。
  agent.session = await createUnpublishedSession(ctx, { id: agent.id, seed: seedEvents(["read", "ghost"]) });
  const activated = new Set();
  // isManaged 由调用方（网关）用目录受管名集合判定：ghost 不在目录里。
  const managed = new Set(["read", "bash"]);

  await restoreActivated(agent, activated, (name) => managed.has(name), ctx.logger);

  assert.deepEqual([...activated].sort(), ["read"], "只有仍存在且受管的名字进 activated");

  await ctx.fiber.dispose();
});

test("历史读取失败只警告，不阻断创建", async () => {
  const { ctx, agent, logs } = await runtime();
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
  const { ctx, agent } = await runtime();
  // 目录工具名出现在历史里（模型调过 tool_search）也不得恢复成受管激活。
  agent.session = await createUnpublishedSession(ctx, { id: agent.id, seed: seedEvents(["tool_search", "read"]) });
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
  const { ctx, agent, logs } = await runtime();
  // 真实场景：isManaged 是 shadows.managedNames().includes(name)，内部走
  // tools.catalog()，工具 description 可能是 getter——抛错必须与「历史读取
  // 失败」同口径：只警告、降级为空集，绝不 reject。
  agent.session = await createUnpublishedSession(ctx, { id: agent.id, seed: seedEvents(["read", "bash"]) });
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
  const { ctx, agent } = await runtime();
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
