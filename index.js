/**
 * dsh-tool-registry：DSH 工具按需加载。
 *
 * 行为：
 * 1. 插件在**每个 Agent 的 scope** 上挂载（`agent/created`），不影响 root 视图；
 * 2. 为 root 上已注册的工具建立同名影子代理，影子带 `when` 条件：
 *    未激活 → 既不进模型可见集，也调不到（`executable()` 返回 undefined）；
 * 3. 模型通过 `tool_search` 检索目录、`tool_activate` 激活工具；
 *    激活在**下一步**生效（准入在步首 `preStep` 解析）；
 * 4. 目录工具自身永久常驻（不挂 `when`）。
 *
 * 源码核实（DSH 0.2.2-rc.1）：
 * - `when` 条件在 `tools.resolve()` 里逐工具求值，未通过的进不了 admitted 集合：
 *   `dsh-tools/lib/index.js:542-558`；
 * - `when` 通过的注册会被 `executable()` 拒绝：
 *   `dsh-tools/lib/index.js:530-534`；
 * - 步首顺序是 `tools.resolve()` → `systemPrompt.assemble({toolSet})`，
 *   所以 `when` 过滤后的集合直接决定发给模型的工具列表：
 *   `dsh-agent-loop/lib/index.js:673-683`；
 * - `describe()` 无需裁剪：`executor.describe(this.definitions(scope, toolSet))`
 *   拿到的已是 admitted 集合（`dsh-tools/lib/index.js:418-424`）。
 *
 * 生命周期坑：
 * - 代理必须建在 **agent scope**，不能建在 root——root 上同名注册会抛
 *   `tool "X" is already registered`（同层重名禁止）；
 * - 资源清理要注册进 `agent.ctx.effect(...)`；`agent/disposed` 触发时 scope
 *   已 dispose，此时再注册会抛 `cannot create effect on inactive context`；
 * - `tools/change` 回调里不能注册代理（register → change → register 无限递归）。
 *
 * @module dsh-tool-registry
 */

import z from "@deepseek-ai/schemastery";
import { NativeToolExecutor } from "@deepseek-ai/dsh-tool-executor-native";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEFAULT_LIMIT, DEFAULT_SUMMARY_LENGTH, readConfig, search, toEntry } from "./lib/catalog.js";
import { ShadowRegistry } from "./lib/shadow.js";

/** 插件名。 */
export const name = "dsh-tool-registry";

/** 依赖的 DSH 服务。 */
export const inject = ["agents", "tools", "systemPrompt"];

/** 目录工具自身的名字；它们不参与代理，也不受激活状态影响。 */
export const CATALOG_TOOL_NAMES = Object.freeze(["tool_search", "tool_activate"]);

/**
 * 插件配置。
 */
export const Config = z.object({
  /** 是否启用按需加载。 */
  enabled: z.boolean().default(false).volatile(),
  /** 目录条目里工具描述的截断长度。 */
  summaryLength: z.number().default(DEFAULT_SUMMARY_LENGTH).volatile(),
  /** 单次 `tool_search` 默认返回条数。 */
  defaultLimit: z.number().default(DEFAULT_LIMIT).volatile(),
});

/**
 * 在一个 Agent 的 scope 上安装按需加载网关。
 * @param {object} ctx - agent scope 的插件上下文。
 * @param {object} config - 规范化后的配置。
 * @returns {() => void} 卸载函数。
 */
export function installOnAgent(ctx, config) {
  const tools = ctx.tools;
  const activated = new Set();
  const reserved = new Set(CATALOG_TOOL_NAMES);
  const shadows = new ShadowRegistry({ tools, activated, reserved });

  // executor 只是原样委托：模型可见的工具集合由 `when` 门控后的 toolSet 决定，
  // executor 不做额外裁剪。原生 executor 已被 root 占用（同一 scope 只能有一个
  // executor），所以这里必须自带一份 delegate 而不是复用 root 的实例。
  const delegate = new NativeToolExecutor(ctx);
  tools.setExecutor({
    describe: (visible) => delegate.describe(visible),
    execute: (input) => delegate.execute(input),
  });

  const searchTool = defineTool({
    name: "tool_search",
    description:
      "Search the tool catalog by keyword. Returns matching tool names with a one-line summary. "
      + "Use it to discover tools that are not currently callable; then call tool_activate with the names you need.",
    parameters: {
      query: {
        type: "string",
        required: true,
        description: "Keyword(s) matched against tool names and descriptions.",
      },
      limit: {
        type: "number",
        description: `Maximum number of results (default ${config.defaultLimit}, max 30).`,
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          hits: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                name: { type: "string", required: true },
                description: { type: "string", required: true },
                activated: { type: "boolean", required: true },
              },
            },
          },
          total: { type: "integer", required: true },
          truncated: { type: "boolean", required: true },
        },
      },
      render: (_args, value) => {
        if (value.hits.length === 0) {
          return [{ type: "text", text: "No matching tools. Try a different keyword." }];
        }
        const lines = value.hits.map((hit) => `- ${hit.name}${hit.activated ? " (already activated)" : ""}: ${hit.description}`);
        const footer = value.truncated
          ? `\nShowing ${value.hits.length} of ${value.total} matches. Narrow the query or raise the limit.`
          : `\n${value.total} match(es). Activate with tool_activate.`;
        return [{ type: "text", text: `${lines.join("\n")}${footer}` }];
      },
    },
    async execute(args) {
      shadows.sync(ctx);
      const entries = [];
      for (const [toolName, definition] of tools.view(undefined).visible) {
        if (reserved.has(toolName)) continue;
        entries.push(toEntry(toolName, definition, config.summaryLength));
      }
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : config.defaultLimit;
      const result = search(entries, args.query, limit);
      return {
        hits: result.hits.map((hit) => ({ ...hit, activated: activated.has(hit.name) })),
        total: result.total,
        truncated: result.truncated,
      };
    },
    presentCall(args) {
      return { card: "generic", kind: "read", title: `Search tools: ${args.query}` };
    },
  });

  const activateTool = defineTool({
    name: "tool_activate",
    description:
      "Enable catalog tools so their schemas become callable. Takes effect on your next model step: "
      + "the tool appears in the tool list only after this call completes.",
    parameters: {
      names: {
        type: "array",
        required: true,
        items: { type: "string" },
        description: "Tool names to enable, exactly as returned by tool_search.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          activated: { type: "array", required: true, items: { type: "string" } },
          unknown: { type: "array", required: true, items: { type: "string" } },
        },
      },
      render: (_args, value) => {
        const known = value.activated.length > 0
          ? `Enabled: ${value.activated.join(", ")}. They become callable on your next step.`
          : "No tools were enabled.";
        const unknown = value.unknown.length > 0
          ? `\nUnknown names ignored: ${value.unknown.join(", ")}.`
          : "";
        return [{ type: "text", text: `${known}${unknown}` }];
      },
    },
    async execute(args) {
      shadows.sync(ctx);
      const known = new Set(shadows.managedNames());
      const enabled = [];
      const unknown = [];
      for (const raw of args.names ?? []) {
        const name = String(raw);
        if (!known.has(name)) {
          unknown.push(name);
          continue;
        }
        activated.add(name);
        enabled.push(name);
      }
      return { activated: enabled, unknown };
    },
    presentCall(args) {
      return { card: "generic", kind: "read", title: `Enable ${args.names?.length ?? 0} tool(s)` };
    },
  });

  tools.register(searchTool);
  tools.register(activateTool);
  shadows.sync(ctx);

  return () => shadows.dispose();
}

/**
 * 插件入口。
 * @param {object} ctx - cordis 插件上下文（root）。
 * @param {unknown} config - 配置（字段级 volatile 引用或普通对象）。
 * @returns {void}
 */
export function apply(ctx, config) {
  const settings = readConfig(config);
  if (!settings.enabled) return;

  // 每个 Agent 各自挂一份网关：影子代理必须建在 agent scope，
  // 否则与 root 的同名注册冲突（`tool "X" is already registered`）。
  ctx.on("agent/created", ({ agent }) => {
    const scopeCtx = agent.ctx;
    const fiber = scopeCtx.plugin({
      name: "tool-registry-gateway",
      inject: ["tools", "systemPrompt"],
      apply(gatewayCtx) {
        const dispose = installOnAgent(gatewayCtx, settings);
        gatewayCtx.effect(() => dispose, "tool-registry: 按需加载网关");
      },
    });
    void fiber;
  });
}

export { readConfig, normalizeConfig, search, toEntry, matches } from "./lib/catalog.js";
export { ShadowRegistry } from "./lib/shadow.js";
