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
 * 检索索引：工具的 description 多为英文而模型用中文检索，纯字形匹配跨不过
 * 中英鸿沟（实测零命中 14/18）。因此插件用**会话当前的模型**把工具描述
 * 译成中英双关键词，缓存到 `~/.dsh/storages/tool-registry/catalog.json`，
 * 检索时按「名称 / 中文关键词 / 英文关键词 / 中文摘要 / 英文描述」五域
 * 加权打分，并做词组匹配。工具增减靠描述指纹增量比对，只重译变化的部分。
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
 * - 后台调 LLM 的先例：`ctx.llm.stream(options)` + `BlockAssembler` 读流，
 *   provider/model 取自 `agent.session.requestHeader().config`，
 *   见 `dsh-experimental-auto-review/lib/index.js:484-519`。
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

import path from "node:path";
import z from "@deepseek-ai/schemastery";
import { NativeToolExecutor } from "@deepseek-ai/dsh-tool-executor-native";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import { DEFAULT_LIMIT, DEFAULT_SUMMARY_LENGTH, readConfig } from "./lib/catalog.js";
import { CatalogStore } from "./lib/catalog-store.js";
import { searchEntries } from "./lib/indexer.js";
import { ShadowRegistry } from "./lib/shadow.js";
import { chunkTools, translateTools } from "./lib/translator.js";

/** 插件名。 */
export const name = "dsh-tool-registry";

/** 依赖的 DSH 服务。 */
export const inject = ["agents", "tools", "systemPrompt"];

/** 目录工具自身的名字；它们不参与代理，也不受激活状态影响。 */
export const CATALOG_TOOL_NAMES = Object.freeze(["tool_search", "tool_activate"]);

/** 缓存文件相对 DSH home 的位置。 */
export const CACHE_RELATIVE_PATH = "storages/tool-registry/catalog.json";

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
  /** 是否自动调用会话当前的模型翻译工具目录（关闭则只用英文描述检索，零 LLM 成本）。 */
  autoTranslate: z.boolean().default(true).volatile(),
});

/**
 * 解析缓存文件路径。
 * @param {string} dshHome - DSH home 目录。
 * @returns {string} 绝对路径。
 */
export function cachePath(dshHome) {
  return path.join(dshHome, CACHE_RELATIVE_PATH);
}

/**
 * 在一个 Agent 的 scope 上安装按需加载网关。
 * @param {object} ctx - agent scope 的插件上下文。
 * @param {object} config - 规范化后的配置。
 * @param {object} [options] - 附加选项。
 * @param {string} [options.dshHome] - DSH home 目录；给了就用落盘缓存。
 * @param {object} [options.agent] - Agent 实例；给了才能调 LLM 翻译。
 * @returns {() => void} 卸载函数。
 */
export function installOnAgent(ctx, config, options = {}) {
  const tools = ctx.tools;
  const activated = new Set();
  const reserved = new Set(CATALOG_TOOL_NAMES);
  // scope 传 agent：工具可能注册在 preset 层（agent 的父 scope），
  // 只看 global 层会漏掉它们，那些工具就永远不被代理覆盖、始终可见。
  const shadows = new ShadowRegistry({ tools, activated, reserved, scope: options.agent });

  const store = options.dshHome === undefined
    ? null
    : new CatalogStore({ file: cachePath(options.dshHome), logger: ctx.logger });

  /** 无落盘缓存时的内存目录（无翻译关键词，只有英文描述）。 */
  const memoryEntries = new Map();

  /** 翻译失败时的降级提示（给模型看）。 */
  let translateError;

  // executor 只是原样委托：模型可见的工具集合由 `when` 门控后的 toolSet 决定，
  // executor 不做额外裁剪。原生 executor 已被 root 占用（同一 scope 只能有一个
  // executor），所以这里必须自带一份 delegate 而不是复用 root 的实例。
  const delegate = new NativeToolExecutor(ctx);
  tools.setExecutor({
    describe: (visible) => delegate.describe(visible),
    execute: (input) => delegate.execute(input),
  });

  /**
   * 当前作用域的工具视图。
   *
   * 有 agent 时走 `view(agent)`（agent → preset → global 全链）；没有时退回
   * global 视图（单测与无 agent 上下文的场景）。
   * @returns {{visible: Map<string, object>, knownNames: Set<string>, restrictableNames: Set<string>}} 视图。
   */
  function scopeView() {
    return options.agent === undefined ? tools.view(undefined) : tools.view(options.agent);
  }

  /**
   * 取出当前作用域的工具集（agent → preset → global 全链）。
   *
   * **必须用 agent scope 全链而不是 global 层**：DSH 的 scope 链是
   * 「agent → preset → … → global」，生产 web profile 里大部分内置工具注册在
   * preset 层。只看 global 层会漏掉它们，翻译索引与影子代理都会漏。
   *
   * @returns {Map<string, string>} 工具名 → 描述。
   */
  function liveTools() {
    const live = new Map();
    for (const [name, definition] of scopeView().visible) {
      if (reserved.has(name)) continue;
      live.set(name, String(definition.description ?? ""));
    }
    return live;
  }

  /**
   * 把缓存里的目录补全成检索条目：英文描述取自当前工具集（保证最新）。
   *
   * 没有落盘缓存时（单测、无 dshHome）退化为「只用当前工具集」——此时没有
   * 翻译关键词，检索只能靠英文描述，但不会崩。
   * @param {Map<string, string>} live - 当前工具集。
   * @returns {Array<object>} 目录条目。
   */
  function buildEntries(live) {
    if (store === null) {
      return [...live.entries()].map(([name, enDesc]) => ({
        name,
        enDesc,
        cnSummary: "",
        cnKeywords: [],
        enKeywords: [],
      }));
    }
    const entries = [];
    for (const [name, entry] of store.entries) {
      const enDesc = live.get(name);
      if (enDesc === undefined) continue;
      entries.push({
        name,
        enDesc,
        cnSummary: entry.cnSummary,
        cnKeywords: entry.cnKeywords,
        enKeywords: entry.enKeywords,
      });
    }
    return entries;
  }

  /**
   * 增量同步缓存：把新增/描述变化的工具送去翻译，退出的工具直接移除。
   * @param {Map<string, string>} live - 当前工具集。
   * @param {boolean} force - 强制重译全部。
   * @returns {Promise<void>} 完成即 resolve；失败不抛出（降级）。
   */
  async function syncCatalog(live, force = false) {
    if (store === null) {
      // 无落盘缓存：不翻译，直接用内存目录（无关键词，仅英文描述可检索）。
      memoryEntries.clear();
      for (const [name, description] of live) {
        memoryEntries.set(name, { enDesc: description });
      }
      return;
    }
    const diff = store.diff(live);
    store.remove(diff.removed);
    if (diff.removed.length > 0) store.save();

    const stale = force ? [...live.keys()] : [...diff.added, ...diff.changed];
    if (stale.length === 0) return;
    if (!config.autoTranslate) {
      translateError = `autoTranslate 已关闭，${stale.length} 个工具未建立检索索引（仅能用英文原描述检索）`;
      return;
    }
    if (options.agent === undefined) {
      translateError = "取不到 Agent，无法调用模型翻译工具目录";
      return;
    }
    try {
      const pending = stale.map((name) => ({ name, description: live.get(name) ?? "" }));
      const translated = [];
      for (const batch of chunkTools(pending)) {
        const items = await translateTools({ ctx, agent: options.agent, tools: batch });
        for (const item of items) {
          const source = pending.find((tool) => tool.name === item.name);
          if (source === undefined) continue;
          translated.push({ ...item, description: source.description });
        }
      }
      store.applyTranslations(translated);
      store.save();
      translateError = undefined;
      if (translated.length < pending.length) {
        translateError = `${pending.length - translated.length} 个工具翻译失败，仍可用英文原描述检索`;
      }
    } catch (error) {
      translateError = `目录翻译失败（${error?.message ?? error}），当前仅能用英文原描述检索`;
    }
  }

  /** 翻译进行中的 promise，避免并发重复翻译。 */
  let translating;

  /**
   * 保证索引是最新的（必要时触发翻译）。
   * @param {boolean} force - 强制重译。
   * @returns {Promise<void>} 完成即 resolve。
   */
  function ensureIndexed(force = false) {
    if (translating !== undefined) return translating;
    const live = liveTools();
    translating = syncCatalog(live, force).finally(() => {
      translating = undefined;
    });
    return translating;
  }

  const searchTool = defineTool({
    name: "tool_search",
    description:
      "Search the tool catalog by keyword. Returns matching tool names with a one-line summary. "
      + "Use it to discover tools that are not currently callable; then call tool_activate with the names you need. "
      + "Chinese and English keywords both work.",
    parameters: {
      query: {
        type: "string",
        required: true,
        description: "Keyword(s) matched against tool names, Chinese keywords and English keywords.",
      },
      limit: {
        type: "number",
        description: `Maximum number of results (default ${config.defaultLimit}, max 30).`,
      },
      reindex: {
        type: "boolean",
        description:
          "Rebuild the search index for the named tools (or all tools when names is empty) "
          + "by asking the current model to re-translate them. Use when a search returned nothing useful.",
      },
      names: {
        type: "array",
        items: { type: "string" },
        description: "Tool names to rebuild the index for. Required when reindex is true; empty means all tools.",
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
          indexed: { type: "integer", required: true },
          notice: { type: "string" },
        },
      },
      render: (_args, value) => {
        if (value.hits.length === 0) {
          const hint = value.notice === undefined
            ? "Try a different keyword, or call tool_search with reindex=true to rebuild the index."
            : value.notice;
          return [{ type: "text", text: `No matching tools. ${hint}` }];
        }
        const lines = value.hits.map((hit) => `- ${hit.name}${hit.activated ? " (already activated)" : ""}: ${hit.description}`);
        const footer = value.truncated
          ? `\nShowing ${value.hits.length} of ${value.total} matches. Narrow the query or raise the limit.`
          : `\n${value.total} match(es). Activate with tool_activate.`;
        const notice = value.notice === undefined ? "" : `\nNote: ${value.notice}`;
        return [{ type: "text", text: `${lines.join("\n")}${footer}${notice}` }];
      },
    },
    async execute(args) {
      shadows.sync(ctx);
      const live = liveTools();

      if (args.reindex === true) {
        const requested = Array.isArray(args.names) ? args.names.map(String) : [];
        if (requested.length > 0) {
          for (const name of requested) {
            const definition = scopeView().visible.get(name);
            if (definition === undefined) continue;
            store?.remove([name]);
          }
          store?.save();
        }
        await ensureIndexed(requested.length === 0);
      } else {
        await ensureIndexed(false);
      }

      const entries = buildEntries(live);
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : config.defaultLimit;
      const result = searchEntries(entries, args.query, limit);
      const notice = translateError
        ?? (entries.length < live.size ? `${live.size - entries.length} 个工具尚未建立检索索引` : undefined);
      return {
        hits: result.hits.map((hit) => ({
          name: hit.name,
          description: String(hit.cnSummary ?? "").slice(0, config.summaryLength)
            || String(hit.enDesc ?? "").slice(0, config.summaryLength),
          activated: activated.has(hit.name),
        })),
        total: result.total,
        truncated: result.truncated,
        indexed: entries.length,
        ...(notice === undefined ? {} : { notice }),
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

  return () => {
    store?.save();
    shadows.dispose();
  };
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
  ctx.on("agent/created", ({ agent, source }) => {
    const scopeCtx = agent.ctx;
    const fiber = scopeCtx.plugin({
      name: "tool-registry-gateway",
      inject: ["tools", "systemPrompt"],
      apply(gatewayCtx) {
        const dispose = installOnAgent(gatewayCtx, settings, {
          dshHome: dshHomePath(),
          agent,
        });
        gatewayCtx.effect(() => dispose, "tool-registry: 按需加载网关");
      },
    });
    void fiber;
  });
}

export { readConfig, normalizeConfig } from "./lib/catalog.js";
export { CatalogStore, fingerprint } from "./lib/catalog-store.js";
export { searchEntries, scoreEntry, tokenize, isEmptyQuery, nameParts, STOP_WORDS } from "./lib/indexer.js";
export { ShadowRegistry } from "./lib/shadow.js";
export {
  TRANSLATE_SYSTEM,
  buildPrompt,
  chunkTools,
  currentRoute,
  parseTranslation,
  readText,
  translateTools,
} from "./lib/translator.js";
