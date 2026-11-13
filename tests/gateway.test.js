import { test } from "node:test";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { createScope } from "@deepseek-ai/dsh-scope";
import { installOnAgent } from "../index.js";

const SETTINGS = { enabled: true, summaryLength: 120, defaultLimit: 10 };

function makeTool(name, description = `tool ${name}`) {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => ({ ok: name }),
  };
}

/** 造一个带 root 工具 + agent scope 网关的最小运行时。 */
async function harness(rootToolNames = ["read", "write", "bash"]) {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  /** @type {Map<string, () => void>} root 工具的注销函数。 */
  const rootDisposers = new Map();
  for (const name of rootToolNames) {
    rootDisposers.set(name, ctx.tools.register(makeTool(name)));
  }

  const agent = { id: "a1" };
  const scope = createScope(ctx, agent);
  const fiber = scope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, SETTINGS);
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await fiber;

  const signal = new AbortController().signal;
  /** 模拟 agent-loop 的 preStep：resolve → assemble(带 toolSet)。 */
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

test("未激活的工具既不进入模型可见集也调不到", async () => {
  const { step, callTool } = await harness();
  const { toolSet, assembly } = await step();

  assert.deepEqual(assembly.tools.map((t) => t.name).sort(), ["tool_activate", "tool_search"]);
  assert.equal(await callTool("write", {}, toolSet), undefined);
  assert.equal(await callTool("bash", {}, toolSet), undefined);
});

test("tool_search 能搜到未激活的工具并标出激活状态", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();

  const result = await callTool("tool_search", { query: "write" }, toolSet);
  assert.equal(result.total, 1);
  assert.equal(result.hits[0].name, "write");
  assert.equal(result.hits[0].activated, false);
});

test("tool_activate 后下一步该工具才可见可调", async () => {
  const { step, callTool } = await harness();
  const first = await step();
  assert.equal(first.assembly.tools.some((t) => t.name === "write"), false);

  const activated = await callTool("tool_activate", { names: ["write"] }, first.toolSet);
  assert.deepEqual(activated.activated, ["write"]);
  assert.deepEqual(activated.unknown, []);

  const second = await step();
  assert.equal(second.assembly.tools.some((t) => t.name === "write"), true);
  assert.equal(second.assembly.tools.some((t) => t.name === "bash"), false);
  assert.deepEqual(await callTool("write", {}, second.toolSet), { ok: "write" });
});

test("tool_activate 忽略未知工具名", async () => {
  const { step, callTool } = await harness();
  const { toolSet } = await step();
  const result = await callTool("tool_activate", { names: ["nope", "read"] }, toolSet);
  assert.deepEqual(result.activated, ["read"]);
  assert.deepEqual(result.unknown, ["nope"]);
});

test("目录工具自身不受激活状态影响", async () => {
  const { step, agent } = await harness();
  const { toolSet } = await step();
  assert.equal(toolSet.view(agent).has("tool_search"), true);
  assert.equal(toolSet.view(agent).has("tool_activate"), true);
});

test("root 视图不受影响：全局工具仍可见", async () => {
  const { ctx } = await harness();
  const rootVisible = [...ctx.tools.view(undefined).visible.keys()];
  assert.ok(rootVisible.includes("read"));
  assert.ok(rootVisible.includes("write"));
});

test("MCP 重连后代理指向新 definition（描述随之更新）", async () => {
  const { ctx, step, callTool, rootDisposers } = await harness(["read"]);
  const first = await step();
  await callTool("tool_activate", { names: ["read"] }, first.toolSet);

  // 注销旧代，注册新代（模拟 MCP 重连：unregister → register 新 definition）
  rootDisposers.get("read")();
  ctx.tools.register(makeTool("read", "tool read (v2)"));

  // 步首同步会刷新代理指向的 definition
  const second = await step();
  const visible = second.assembly.tools.find((t) => t.name === "read");
  assert.equal(visible?.description, "tool read (v2)");
  assert.deepEqual(await callTool("read", {}, second.toolSet), { ok: "read" });
});

test("root 工具被注销后，对应代理也随之撤除", async () => {
  const { ctx, agent, step, rootDisposers, callTool } = await harness(["read", "write"]);
  const { toolSet } = await step();
  rootDisposers.get("write")();

  // 目录工具执行时会同步代理
  const result = await callTool("tool_search", { query: "" }, toolSet);
  assert.equal(result.hits.some((h) => h.name === "write"), false);
  assert.equal(result.hits.some((h) => h.name === "read"), true);
  void agent;
});

test("代理的 execute 在未激活时抛出明确错误", async () => {
  const { ctx, agent, step } = await harness(["read"]);
  const { toolSet } = await step();
  // 绕过 toolSet 直接取代理定义（模拟模型凭记忆调用）
  const proxy = ctx.tools.view(agent).visible.get("read");
  await assert.rejects(
    () => proxy.execute({}, { agent, signal: new AbortController().signal, callId: "c", rootCallId: "c", name: "read", arguments: {}, token: Symbol("t"), deferContext() {}, concludeTurn() {} }),
    /not activated/,
  );
  void toolSet;
});

test("tool_search 结果含 activated 标记（已激活的工具）", async () => {
  const { step, callTool } = await harness(["read", "write"]);
  const first = await step();
  await callTool("tool_activate", { names: ["read"] }, first.toolSet);

  const second = await step();
  const result = await callTool("tool_search", { query: "tool" }, second.toolSet);
  const byName = Object.fromEntries(result.hits.map((h) => [h.name, h.activated]));
  assert.equal(byName.read, true);
  assert.equal(byName.write, false);
});

test("tool_search 的 limit 参数生效", async () => {
  const { step, callTool } = await harness(["read", "write", "bash"]);
  const { toolSet } = await step();
  const result = await callTool("tool_search", { query: "tool", limit: 2 }, toolSet);
  assert.equal(result.hits.length, 2);
  assert.equal(result.total, 3);
  assert.equal(result.truncated, true);
});
