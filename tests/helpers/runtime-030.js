/**
 * 0.3.0 测试运行时：把 DSH 0.3.0 的工具组合铸成一个最小可用环境。
 *
 * ## 为什么需要这个共享装置
 *
 * 0.2.2 的工具执行链是「executor + resolve() + executable()」：
 *
 * - `ctx.tools.resolve({ agent, ... })` 算出一个 `toolSet`（准入集）；
 * - `ctx.tools.executable(name, agent, toolSet)` 解析可执行定义；
 * - prompt 组装前先 `executor.describe()`。
 *
 * 0.3.0 把它换成了「root registry + ToolStep」：
 *
 * - `ctx.tools.setRoot(registry)` 装执行根（`@deepseek-ai/dsh-tool-registry-native`）；
 * - `ToolStep.capture(tools, agent)` 抓一次**该步骤可见**的条目声明；
 * - `ctx.tools.execute({ calls, signal, agent, toolStep })` 跑这批调用，只跑该
 *   步骤声明过的条目；
 * - `systemPrompt.assemble({ agent, scope, toolStep })` 用同一份声明渲染 prompt。
 *
 * 两条链的语义一样（声明 → 执行），但调用面完全不同。测试断言的是**行为**
 * （未激活的工具不可见、不可调；激活后可见可调），不是调用面，所以这里把 0.3.0
 * 的调用面包成与 0.2.2 同形的小工具，测试正文只需改调用点，不改断言。
 *
 * ## `patchToolsCompat(ctx)`
 *
 * 给一个**已经挂好 0.3.0 工具服务**的 ctx 补上 0.2.2 的两个只读/取用面：
 *
 * - `ctx.tools.resolve({ agent })` → 返回一个 `toolStep` 替身；
 * - `ctx.tools.executable(name, scope, toolStep)` → 按「可见 + 该步骤声明过」
 *   解析可执行定义。
 *
 * 这两个方法在 0.3.0 的 `ToolsService` 上**不存在**，补它们只为让测试正文
 * 少改；它们不改变 core 的任何行为。
 *
 * @module dsh-tool-registry/tests/helpers/runtime-030
 */

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { createScope } from "@deepseek-ai/dsh-scope";
import { ToolStep } from "@deepseek-ai/dsh-tools/pipeline";

/** 造一个最小工具定义。 */
export function makeTool(name, description = `tool ${name}`) {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
    execute: async () => ({ ok: name }),
  };
}

/**
 * 给 ctx 补上 0.2.2 的 `resolve()` / `executable()` 只读面。
 *
 * @param {Context} ctx - 已挂好 ToolsService 的上下文。
 * @returns {Context} 同一个 ctx（就地补方法）。
 */
export function patchToolsCompat(ctx) {
  const tools = ctx.tools;
  if (tools === undefined || tools === null) return ctx;
  if (typeof tools.resolve !== "function") {
    tools.resolve = async ({ agent }) => ToolStep.capture(tools, agent);
  }
  if (typeof tools.view !== "function") {
    // 0.2.2 的 `view(scope).visible`：一个 name → definition 的 Map。
    // 0.3.0 的可见集由 core 私下维护，公开面是 `getAll(scope)`。
    tools.view = (scope) => {
      const visible = new Map();
      for (const definition of tools.getAll(scope)) visible.set(definition.name, definition);
      return {
        visible,
        knownNames: new Set(visible.keys()),
        restrictableNames: new Set(visible.keys()),
      };
    };
  }
  if (typeof tools.executable !== "function") {
    tools.executable = (name, scope, toolStep) => {
      const definition = tools.get(name, scope);
      if (definition === undefined) return undefined;
      if (toolStep !== undefined && !toolStep.declares(definition)) return undefined;
      return definition;
    };
  }
  return ctx;
}

/**
 * 铸一个 0.3.0 的最小工具运行时。
 *
 * @returns {Promise<Context>} 已挂好 SystemPrompt / ToolsService / native root
 *   的 root 上下文。
 */
export async function mountRuntime() {
  const ctx = new Context();
  await ctx.plugin(MemorySessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolsService);
  await ctx.plugin(NativeToolRegistry);
  patchToolsCompat(ctx);
  return ctx;
}

/**
 * 造一个带 agent scope 的 0.3.0 运行时，并给出 0.2.2 同形的小工具。
 *
 * @param {object} [options] - 选项。
 * @param {string[]} [options.rootToolNames] - 注册在 root 层的工具名。
 * @param {(ctx: object) => void} [options.onAgentScope] - 在 agent scope 上装
 *   插件的钩子（插件的 `installOnAgent` 走这里）。
 * @returns {Promise<object>} 运行时。
 */
export async function createRuntime({ rootToolNames = [], onAgentScope } = {}) {
  const ctx = await mountRuntime();
  /** @type {Map<string, () => void>} root 工具的注销函数。 */
  const rootDisposers = new Map();
  for (const name of rootToolNames) {
    rootDisposers.set(name, ctx.tools.register(makeTool(name)));
  }

  const agent = { id: "a1" };
  const scope = createScope(ctx, agent);
  let gatewayCtx;
  const fiber = scope.ctx.plugin({
    name: "gateway",
    inject: ["tools", "systemPrompt"],
    apply(innerCtx) {
      gatewayCtx = innerCtx;
      if (onAgentScope !== undefined) onAgentScope(innerCtx);
    },
  });
  await fiber;

  const signal = new AbortController().signal;
  /**
   * 模拟 agent-loop 的 preStep：抓一次声明 + 组装 prompt。
   * @returns {Promise<{toolStep: object, assembly: object}>} 步骤声明与 prompt。
   */
  const step = async () => {
    const toolStep = ToolStep.capture(ctx.tools, agent);
    const assembly = await ctx.systemPrompt.assemble({
      agent,
      scope: agent,
      modelSelection: {},
      toolStep,
    });
    return { toolStep, assembly };
  };
  /**
   * 按步骤声明解析并执行一个调用。
   *
   * 语义与 0.2.2 的 `executable(name, agent, toolSet)` 一致：**不可见或未在
   * 该步骤声明中**就返回 undefined（相当于「调不到」）。
   *
   * @param {string} name - 工具名。
   * @param {object} [args] - 参数。
   * @param {object} [toolStep] - 步骤声明（缺省重新抓一次）。
   * @returns {Promise<object|undefined>} 结果；不可见/不可调时为 undefined。
   */
  const callTool = async (name, args, toolStep) => {
    const step_ = toolStep ?? ToolStep.capture(ctx.tools, agent);
    const definition = ctx.tools.get(name, agent);
    if (definition === undefined) return undefined;
    if (!step_.declares(definition)) return undefined;
    const result = await ctx.tools.execute({
      calls: [{
        type: "tool-call",
        id: "c1",
        name,
        arguments: JSON.stringify(args ?? {}),
      }],
      signal,
      agent,
      toolStep: step_,
    });
    const first = result.results[0]?.result;
    if (first === undefined) return undefined;
    if (first.isError) return undefined;
    return first.value;
  };

  /**
   * 0.2.2 的 `ctx.tools.view(scope).visible` 在 0.3.0 的等价物：可见条目名。
   *
   * 0.3.0 没有公开的 `view()`——可见集由 core 私下维护，公开面是
   * `getAll(scope)`（root 当前提供的条目）与 `get(name, scope)`（单个条目）。
   * 测试断言「某工具当前不可见」，用 `getAll(scope)` 判即可。
   *
   * @param {object} [scope] - 查看的 scope；缺省为 agent。
   * @returns {string[]} 可见的工具名。
   */
  const visibleNames = (scope_ = agent) => ctx.tools.getAll(scope_).map((definition) => definition.name);

  /**
   * 0.2.2 的 `ctx.tools.executable(name, scope, toolSet)` 在 0.3.0 的等价物。
   *
   * @param {string} name - 工具名。
   * @param {object} [scope] - 查看的 scope。
   * @param {object} [toolStep] - 步骤声明。
   * @returns {object|undefined} 可执行定义；不可执行时为 undefined。
   */
  const executable = (name, scope_ = agent, toolStep) => {
    const definition = ctx.tools.get(name, scope_);
    if (definition === undefined) return undefined;
    if (toolStep !== undefined && !toolStep.declares(definition)) return undefined;
    return definition;
  };

  return {
    ctx,
    agent,
    scope,
    gatewayCtx,
    step,
    callTool,
    visibleNames,
    executable,
    rootDisposers,
    signal,
  };
}
