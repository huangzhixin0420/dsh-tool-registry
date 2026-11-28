/**
 * dsh-tool-registry：DSH 工具按需加载。
 *
 * 行为：
 * 1. 插件在**每个 Agent 的 scope** 上挂载（`agent/created`），不影响 root 视图；
 * 2. 用定制 DSH `tools.restrict({ allow, includeOwn: true })` 统一门控普通内置、
 *    MCP、Team 及其他 Agent own 层工具。allow = 仍注册的两个目录工具 + 已激活且
 *    仍存在的受管工具；未激活工具既不进模型可见集，也调不到。目录来自
 *    `tools.catalog(scope)` 的注册全集，不受 restriction/when 影响；
 * 3. 模型通过 `tool_search` 检索目录、`tool_activate` 激活工具；激活在下一次
 *    准入刷新后生效（`tool_activate` 执行尾与 `tool_search` 执行头都会刷新；
 *    DSH 的 `tools.resolve()` 每步重算 view，刷新后自然进入下一步的 admitted 集）；
 * 4. 只有 `tool_search`、`tool_activate` 常驻；`run_code` 是保留传输名，不注册、
 *    不激活、不进入 restriction。
 *
 * 历史：初版为继承层工具建**同名影子代理**注册回 Agent 层，用 `when` 条件门控。
 * 该方案与任何在 Agent 层注册同名工具的插件相撞（`tool "<name>" is already
 * registered in this scope`），且撞名与时序无关——2026-11-14 生产 web profile 与
 * `dsh-experimental-tool-agent-team` 的 `send_message` 相撞，导致新建会话失败。
 * 已废弃，现为上面的 restrict 准入层（见 `lib/shadow.js` 模块注释的完整分析）。
 *
 * 目录与双语增强：`tool_search` 每次执行时仍从实时注册全集
 * （`ShadowRegistry.catalogTools()`）构造条目并按名称稳定排序；空查询按目录分页。
 * `catalogTools()` 的值是 `{description, schemaText, schemaAnchors,
 * schemaValueAnchors}`：`pdf`/`csv`/`screenshot` 这类能力常只写在参数 schema 里，
 * 检索必须能看见。条目把四个字段原样带进匹配器，公开 hits 仍只有
 * `name/description/activated`——schema 与生成词表都绝不外泄。
 * 默认 `autoMetadata=true` 时，root 协调器对 `name + 内容签名` 在后台单飞生成
 * 中文 `cnSummary/cnKeywords` 与英文 `enKeywords`，成功后原子写入
 * `$DSH_HOME/storages/tool-registry/search-metadata.json`。搜索热路径只同步装饰
 * 当前语言路径需要的字段并立即返回，**零等待**：不 `await` 模型或缓存写盘；失败
 * 降级为原有本地检索。`autoMetadata=false` 时连 `dshHomePath()` 都不调用，完全
 * 本地，不读缓存、不写缓存、不调 LLM。缓存只增强召回，不决定工具存在、可见性、
 * 执行权或输出描述。
 *
 * 检索按查询语言分流：含汉字的查询走混合分词 token 覆盖召回 + 名称/英文描述
 * 整段子串 + 随包静态中文词条（`lib/static-lexicon.js`）+ 当前签名命中的生成
 * 中文元数据（当前签名始终优先）+ 同名最近变体兜底；token 覆盖规则由
 * `lib/chinese-lexicon.js`（本地 `segmentit` 分词）与 `lib/tool-catalog.js`
 * 的准入规则决定——强字段（名称/静态别名/动态关键词）至少命中一个查询 token，
 * 2–4 个有效 token 要求全覆盖，>4 个 token 要求覆盖率 ≥0.6；英文/中文描述与
 * 摘要只参与覆盖统计，不能单独召回。不含汉字的查询走按词匹配
 * （分词 + 轻量词形归一 + 确定性相关性排序 + 内置工具英文别名 +
 * 生成英文同义词 `enKeywords`，`lib/english-lexicon.js` 与
 * `lib/tool-catalog.js`），**绝不读取中文字段**；本地命中集与顺序与无生成词表时
 * 逐字相同，`enKeywords` 只新增或确定性重排。
 *
 * 两条路径都消费参数 schema（`lib/schema-search.js` 抽取，Task 2 匹配）：
 * 稀有 **schema 值锚点**（title/enum/const/examples 的值）可独立准入，
 * `schemaText`（属性名、参数描述）只参与覆盖/低权重排序，属性名绝不独立召回。
 * 中文生成元数据只进 CJK 路径，`enKeywords` 只进非 CJK 非空查询路径，空查询
 * 不装饰任何生成字段——三条路径互不读取对方的缓存字段。
 * 生成词表就绪后中文结果允许新增命中与确定性重排，但既有基准/ holdout 的
 * 期望工具不得丢失；新工具首次出现时存在「首次搜索本地兜底 → 后台生成 →
 * 后续搜索命中」的中文冷启动窗口。旧「同步翻译目录到 catalog.json、reindex
 * 重建」链未恢复。
 *
 * 中文检索口径更正（0.2.1）：旧「40 条真实模型基准 40/40」测的是**模型看完整
 * 目录后选工具**，不是检索命中；按真实匹配路径实测，0.2.0 的中文查询
 * `withHits=0/40`。词表即为此补上，同口径实测 40/40。
 * 注意 40 条基准与词表**部分同源**（24 条 verbatim 与约 65% 词条同出旧翻译缓存），
 * 40/40 不代表泛化率；泛化由独立 holdout（47 条，`tests/search-holdout.test.js`）
 * 度量。
 *
 * 英文检索口径更正（0.2.2）：0.2.1 对英文只做**整段子串**匹配，50 条英文自然语言
 * 查询实测仅召回 5 条（`natural` 组 0/18），`read file` 都搜不到 `read`（report §10）。
 * 0.2.2 改为按词匹配 + 词形归一 + 相关性排序，同一 50 条实测 50/50
 * （`tests/search-english.test.js`）。英文路径不受中文词表与中文生成元数据影响：
 * 这两者接入前后命中集与顺序逐字不变；当前签名的 `enKeywords` 只新增命中或
 * 确定性重排，绝不删除本地命中。含汉字的查询保留旧本地命中，中文生成词表
 * 就绪后允许新增命中与确定性重排（中文 40/40、holdout 47/47 的期望命中不回退）。
 *
 * 激活策略（0.2.3）：`tool_search` / `tool_activate` 的 **description** 明确要求
 * 「只在缺能力时搜索、只激活最小必要集、不预激活、不叠加重叠工具、bash 足够时
 * 只激活 bash」，末页 footer 保留一句同义短提醒。**只改提示文本，不改检索与激活
 * 逻辑**——不注入系统提示，准入/分页/排序行为与 0.2.2 完全一致。
 *
 * 源码核实（定制 core 0.2.2-rc.3.unified.1 / .unified.2 与 0.2.2-rc.5.unified.1）：
 * - `catalog(scope)` 返回近者覆盖后的注册全集；unified.2 起投影为模型可见字段
 *   （`name` / `description` / `parameters`，不含执行与展示回调，`parameters`
 *   是深拷贝），因此 schema 检索读到的就是模型会看到的参数形状；
 *   `restrict({ includeOwn: true })` 对继承层取交集并过滤本 scope 的 own 注册，
 *   而 `view()` 仍是可见性与执行的唯一准入源；
 * - 步首顺序是 `tools.resolve()` → `systemPrompt.assemble({toolSet})`，`resolve()`
 *   每步按当前注册表重算 admitted 集（`dsh-agent-loop/lib/index.js:673-683`），
 *   所以准入刷新后，下一步的模型可见集随之更新；
 * - `describe()` 无需裁剪：`executor.describe(this.definitions(scope, toolSet))`
 *   拿到的已是 admitted 集合（`dsh-tools/lib/index.js:418-424`）。
 *
 * 官方 core 兜底：`apply()` 在启用后立刻探测 `ctx.tools.catalog` 与
 * `ctx.tools.restrict`（见 {@link assertUnifiedCore}），缺失时直接抛出可读错误。
 * 否则官方 core 上要么在首个会话 `TypeError`，要么 `includeOwn` 被静默忽略、
 * own 层工具漏出准入——后者没有任何报错，最危险。
 *
 * 生命周期坑：
 * - 网关必须建在 **agent scope**；root 视图不受影响；
 * - 资源清理要注册进 `agent.ctx.effect(...)`；`agent/disposed` 触发时 scope
 *   已 dispose，此时再注册会抛 `cannot create effect on inactive context`；
 * - 不能在 `tools/change` 回调里做注册类操作（register/restrict → change →
 *   register 无限递归），准入刷新挂在目录工具执行点与安装点。
 *
 * @module dsh-tool-registry
 */

import { dshHomePath } from "@deepseek-ai/dsh-home-paths";
import z from "@deepseek-ai/schemastery";
import { NativeToolExecutor } from "@deepseek-ai/dsh-tool-executor-native";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { readConfig } from "./lib/catalog.js";
import { MetadataCoordinator } from "./lib/metadata-coordinator.js";
import { MetadataStore } from "./lib/search-metadata.js";
import { restoreActivated } from "./lib/activation-history.js";
import { installExecutor } from "./lib/executor.js";
import { ShadowRegistry } from "./lib/shadow.js";
import {
  DEFAULT_LIMIT,
  MAX_DESCRIPTION_LENGTH,
  matchEntries,
  normalizePageArgs,
  oneLineSummary,
  paginate,
} from "./lib/tool-catalog.js";

const CJK_QUERY = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/** 含汉字的查询只消费的中文生成元数据字段（Task 3 缓存：cnSummary/cnKeywords）。 */
const CHINESE_METADATA_FIELDS = Object.freeze(["cnSummary", "cnKeywords"]);

/** 不含汉字且非空的查询只消费的英文生成同义词字段（Task 3 缓存：enKeywords）。 */
const ENGLISH_METADATA_FIELDS = Object.freeze(["enKeywords"]);

/** 插件名。 */
export const name = "dsh-tool-registry";

/** 依赖的 DSH 服务。 */
export const inject = ["agents", "tools", "systemPrompt"];

/** 目录工具自身的名字；它们不参与代理，也不受激活状态影响。 */
export const CATALOG_TOOL_NAMES = Object.freeze(["tool_search", "tool_activate"]);

/**
 * 在 root 上构造本实例专属的元数据缓存与协调器。
 *
 * 构造一律 fail-open：路径、store、协调器任一初始化异常都按现有插件日志
 * 契约只记 warning，返回 `undefined`，让网关按旧纯本地路径继续安装。
 * `load()` 的异常单独记录：这是按空缓存继续，不丢掉已构造的 store/协调器。
 * autoMetadata=false、enabled=false 时本函数根本不会被调用，因此路径解析、
 * 缓存读盘、协调器构造与后台 LLM 依赖全部零访问。
 *
 * @param {object} ctx - root 插件上下文。
 * @returns {{store: MetadataStore, coordinator: MetadataCoordinator} | undefined}
 */
function createMetadataRuntime(ctx) {
  try {
    const file = dshHomePath("storages", "tool-registry", "search-metadata.json");
    const store = new MetadataStore({ file, logger: ctx.logger });
    // 启动读盘失败只代表按空缓存继续，内存 store 与协调器仍然可用；单独
    // 吞掉它，不让一次 ENOENT/损坏文件连带丢掉后台生成能力与卸载清理。
    try {
      store.load();
    } catch (error) {
      ctx.logger?.warn?.(
        `dsh-tool-registry: 自动元数据初始化失败，已降级为纯本地检索：${error?.message ?? String(error)}`,
      );
    }
    const coordinator = new MetadataCoordinator({ store, logger: ctx.logger });
    return { store, coordinator };
  } catch (error) {
    ctx.logger?.warn?.(
      `dsh-tool-registry: 自动元数据初始化失败，已降级为纯本地检索：${error?.message ?? String(error)}`,
    );
    return undefined;
  }
}

/**
 * 把协调器返回值里的可选元数据字段按位置与名字合并回实时条目。
 *
 * 元数据只增强召回：合并结果绝不新增/删除条目，也不改 `name` / `description`。
 * 装饰项的字段可能是抛错的 getter（数组元素、字段、`name` 都由调用链保护），
 * 任一异常都回退到纯实时条目，绝不让 `tool_search` reject。
 *
 * @param {Array<object>} entries - 实时目录条目。
 * @param {Array<object>} resolved - 协调器返回值（与 entries 等长）。
 * @param {readonly string[]} fields - 本次查询允许读取的字段。
 * @param {{warn?: (message: string) => void}} [logger] - 插件日志。
 * @returns {Array<object>} 装饰后的新数组；异常时原样返回 entries。
 */
function decorateEntries(entries, resolved, fields, logger) {
  try {
    return entries.map((entry, index) => {
      const decorated = resolved[index];
      if (!decorated || typeof decorated !== "object" || decorated.name !== entry.name) return entry;
      const merged = { ...entry };
      for (const field of fields) merged[field] = decorated[field];
      return merged;
    });
  } catch (error) {
    logger?.warn?.(`dsh-tool-registry: 元数据装饰失败，已降级为实时本地检索：${error?.message ?? String(error)}`);
    return entries;
  }
}

/**
 * 插件配置。
 */
export const Config = z.object({
  /** 是否启用按需加载。 */
  enabled: z.boolean().default(false).volatile(),
  /** 是否后台生成并缓存双语检索元数据（中文 `cnSummary`/`cnKeywords` 与英文
   * `enKeywords`）；默认开启。关闭后完全本地：连 dshHomePath()、缓存读写与 LLM
   * 后台任务都不访问；开启时搜索热路径仍零等待。 */
  autoMetadata: z.boolean().default(true).volatile(),
});

/**
 * 在一个 Agent 的 scope 上安装按需加载网关。
 * @param {object} ctx - agent scope 的插件上下文。
 * @param {object} config - 规范化后的配置（只有 `enabled`）。
 * @param {object} [options] - 附加选项。
 * @param {object} [options.agent] - Agent 实例。
 * @param {object} [options.metadataCoordinator] - Task 2 的可选协调器；缺省时完全
 *   不读取缓存、不调度后台任务，目录检索保持旧纯本地路径。
 * @returns {() => void} 卸载函数。
 */
export function installOnAgent(ctx, config, options = {}) {
  const tools = ctx.tools;
  const activated = new Set();
  const reserved = new Set(CATALOG_TOOL_NAMES);
  // 可选增强：只有 Task 4 注入协调器时才同步调度后台生成。调用本身对所有查询
  // 都发生；返回值是否附加 cn* 字段由调用点在 query 分类后决定，避免英文/空查询
  // 读取这些字段。工具存在与准入始终由实时 catalog 决定。
  const metadataCoordinator = options.metadataCoordinator;
  const resolveMetadata = typeof metadataCoordinator?.resolveEntries === "function"
    ? (entries) => {
      try {
        const resolved = metadataCoordinator.resolveEntries(entries, { ctx, agent: options.agent });
        // 协调器故障/非法返回不得让搜索失败。这里不读取任何元数据字段：CJK
        // 分支只取 cn*，非 CJK 非空查询只取 enKeywords，空查询不装饰。
        return Array.isArray(resolved) && resolved.length === entries.length ? resolved : entries;
      } catch (error) {
        ctx.logger?.warn?.(`dsh-tool-registry: 元数据协调失败，已降级为实时本地检索：${error?.message ?? String(error)}`);
        return entries;
      }
    }
    : (entries) => entries;
  // 准入层：用 `restrict({ allow, includeOwn: true })` 掩蔽全部未激活工具，
  // **不注册任何同名工具**，因此不会与 Agent 层自身注册的工具（Team、MCP 等）撞名。
  // 传 ctx（含 scope 与 logger）：sync 恢复失败/恢复成功都要留可观察告警。
  const shadows = new ShadowRegistry({ tools, activated, reserved, ctx, scope: options.agent });

  // resume 激活恢复（同步收集，恢复异常只警告）：把历史里「仍存在且受管」的
  // 工具名并入 activated，随首次准入 sync 一起生效。恢复是体验增强，绝不能
  // 让会话创建失败；读取失败时 activated 保持为空，模型可重新检索激活。
  restoreActivated(options.agent, activated, (name) => shadows.managedNames().includes(name), ctx.logger);

  // executor 自动检测（Task 3）：默认不接管第三方/部署 executor——
  // 生产 root 常驻 native executor（dsh-base patch），此时 delegate 会抢走
  // scoped 选择链上的调用，绝不能装。只有链上确实没有 executor（隔离 spike
  // 实证：resolve/assemble/execute 全部抛 ToolExecutorUnavailableError）才补
  // 最小 delegate，否则目录工具连 schema 都渲染不出来。
  //
  // **顺序很关键**：安装放在下面（两个 register 与首次 `shadows.sync(ctx)`
  // 全部成功之后）才执行——cordis 的 `ctx.effect` 工厂在 apply 同步栈立即
  // 运行，所以 effect 的书写位置就是执行位置。
  // `setExecutor` 的清理只把 `record.executor` 置空，而 `selectExecutor` 沿
  // scope 链遇到该 record 就 break、**不会回退到 root**
  // （`dsh-tools/lib/index.js:626-634`，隔离探针实测：释放后
  // `TOOL_EXECUTOR_UNAVAILABLE` 且 scoped record 仍留在 map 里）。
  // 因此半途失败绝不能先占这个槽位，否则该会话**永久**不可用。

  const searchTool = defineTool({
    name: "tool_search",
    description:
      "Search the tool catalog only when the current task needs a capability you do not already have. "
      + "Returns tool names with one-line descriptions. "
      + "Call with an empty query to page through the whole catalog (stable name order); "
      + "with a query, tools whose name, description, parameter schema (formats or actions declared "
      + "only in arguments, such as pdf/csv/screenshot), or built-in Chinese alias matches are returned. "
      + "Chinese and English queries are both supported; generated bilingual synonyms extend recall on both sides. "
      + "Consider only the essential tools the task requires, then activate the smallest set needed to finish it. "
      + "Do not pre-activate tools, and do not stack tools that overlap in function for backup or convenience. "
      + "If bash alone can complete the task, activate only bash and no other specialized tool.",
    parameters: {
      query: {
        type: "string",
        required: true,
        description: "Empty string to browse the catalog, or keyword(s) matched against tool names, descriptions, parameter schemas, and Chinese/English aliases or generated synonyms.",
      },
      limit: {
        type: "number",
        description: `Page size (1-50, default ${DEFAULT_LIMIT}).`,
      },
      offset: {
        type: "number",
        description: "Page start index for the empty-query browse; use nextOffset from the previous page.",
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
          offset: { type: "integer", required: true },
          // DSH schema 编译器不支持 type 数组（"must be string/…/or use oneOf"），
          // nullable 用 oneOf 表达：nextOffset 必须显式存在，值为整数或 null。
          nextOffset: { oneOf: [{ type: "integer" }, { type: "null" }], required: true },
        },
      },
      render: (_args, value) => {
        if (value.hits.length === 0) {
          // 两种空结果要区分：
          // - 空查询（浏览目录）翻页越界：目录本身非空，提示用 nextOffset 回到
          //   有效的页；查询串不是匹配问题。
          // - 非空查询无命中：提示改用空查询浏览目录（目录始终可翻页）。
          if (value.offset > 0) {
            return [{ type: "text", text: "No tools at this offset — the page is past the end of the catalog. Call tool_search with an empty query and no offset to start from the first page." }];
          }
          return [{ type: "text", text: "No matching tools. Call tool_search with an empty query (\"\") to browse the whole catalog." }];
        }
        const lines = value.hits.map((hit) => `- ${hit.name}${hit.activated ? " (already activated)" : ""}: ${hit.description}`);
        const footer = value.nextOffset !== null
          ? `\nShowing ${value.hits.length} of ${value.total} (from offset ${value.offset}). Next page: offset ${value.nextOffset}.`
          : `\n${value.hits.length} of ${value.total} tool(s) shown (from offset ${value.offset}). Activate only the tools you need for this task.`;
        return [{ type: "text", text: `${lines.join("\n")}${footer}` }];
      },
    },
    async execute(args) {
      shadows.sync(ctx);
      // 目录直出：每次执行都从实时注册全集取全量（新增/注销工具即时反映），
      // 按名称稳定排序；协调器只同步装饰已有条目，不决定工具存在。全程不 await 模型。
      // 条目内部携带 schema 检索字段：能力词（pdf/csv/screenshot）常只写在参数
      // schema 里，公开 hits 仍只有 name/description/activated，schema 绝不外泄。
      // `schemaAnchors` 只是「属性名 + 关键字值」的合并锚点传输契约；独立准入只
      // 消费 `schemaValueAnchors`（仅 title/enum/const/examples 的值）。
      const live = shadows.catalogTools();
      const entries = [...live.entries()]
        .map(([entryName, info]) => ({
          name: entryName,
          description: oneLineSummary(info.description),
          schemaText: info.schemaText,
          schemaAnchors: info.schemaAnchors,
          schemaValueAnchors: info.schemaValueAnchors,
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      // 先归一化并分类 query：中文只消费 cn*，非 CJK 非空查询只消费 enKeywords，
      // 空查询不装饰任何字段——三条路径互不读取对方的生成元数据。
      const query = typeof args.query === "string" ? args.query : "";
      const trimmed = query.trim();
      const isChineseQuery = trimmed.length > 0 && CJK_QUERY.test(query);
      const fields = isChineseQuery ? CHINESE_METADATA_FIELDS : trimmed.length > 0 ? ENGLISH_METADATA_FIELDS : [];
      const resolved = resolveMetadata(entries);
      // 协调器仍被同步调用以保留后台生成，但不 await 模型或缓存写盘；装饰项只
      // 按位置与名字合并到实时条目上，绝不新增/删除条目或改写 name/description。
      const searchable = fields.length === 0
        ? entries
        : decorateEntries(entries, resolved, fields, ctx.logger);
      const matched = trimmed.length === 0 ? entries : matchEntries(searchable, query);
      const page = normalizePageArgs(args);
      const result = paginate(matched, page);
      return {
        hits: result.page.map((entry) => ({
          name: entry.name,
          description: entry.description,
          activated: activated.has(entry.name),
        })),
        total: matched.length,
        offset: page.offset,
        // 简报契约：nextOffset 显式为「下一页偏移或 null」，末页/空命中也必须带键。
        nextOffset: result.nextOffset,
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
      + "the tool appears in the tool list only after this call completes. "
      + "Activate only the smallest set of tools you are about to call for the current task; "
      + "do not batch-activate or activate speculatively for later use. "
      + "If bash is sufficient, activate only bash.",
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
      // 先按当前目录判定合法名字，再改状态，**最后**刷新准入。
      // 归因注意：DSH 的 `tools.resolve()` 每步都会重算 view 并重新求值准入，
      // 「激活不生效」从来不是 resolve 的问题；旧实现的缺陷在 **sync 时机**——
      // 现在状态改动后立即 sync，掩蔽集与 `activated` 同步。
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
      shadows.sync(ctx);
      return { activated: enabled, unknown };
    },
    presentCall(args) {
      return { card: "generic", kind: "read", title: `Enable ${args.names?.length ?? 0} tool(s)` };
    },
  });

  // 先把所有会失败的注册做完，成功后才进入 executor 安装。
  // 这样目录工具名被占用之类的失败不会留下半残状态。
  tools.register(searchTool);
  tools.register(activateTool);
  // 恢复的名字已在准入 sync 时生效（activated 在网关构造时就已并入历史用过的
  // 受管工具名），这里的 sync 是安装点的刷新：把掩蔽集对齐当前激活状态。
  shadows.sync(ctx);

  // executor 安装（effect 工厂在 apply 同步栈立即执行）：放在两个 register
  // 与首次 sync 之后，实际顺序与上面的「顺序很关键」注释及 README 一致——
  // 注册失败时根本走不到这里，executor 槽位不被占用。
  ctx.effect(
    () => installExecutor({
      tools,
      logger: ctx.logger,
      scope: options.agent,
      createDelegate: () => {
        const delegate = new NativeToolExecutor(ctx);
        return {
          describe: (visible) => delegate.describe(visible),
          execute: (input) => delegate.execute(input),
        };
      },
    }),
    "tool-registry: 工具执行委托",
  );

  return () => {
    shadows.dispose();
  };
}

/**
 * 进程内每个 Agent 的网关记录。
 *
 * 为什么放在模块级 WeakMap 而不是 `apply` 闭包里：同一个 root 可能同时挂着
 * 多个插件实例（重复加载不是不可能的），而网关装在 **agent scope** 上，
 * 一个 scope 只能有一个 tool executor（`tools.setExecutor()` 第二次会抛
 * `Only one tool executor may be registered in each scope`）。只听各实例自己的
 * 闭包，会让第二个实例对同一 Agent 再装一遍，把整条安装链炸掉。
 * WeakMap 以 Agent 本身为键，天然按 Agent 去重，也不阻止 Agent 回收。
 *
 * `owners` 是共享该网关的实例标记：谁先卸载都只交还自己那一份，
 * 最后一个所有者离开时才真正释放 fiber —— 否则两个实例共存时，
 * 先卸载的那个会把另一个仍在用的网关拆掉。
 *
 * @type {WeakMap<object, {owners: Set<object>, fiber: unknown, promise: Promise<void>}>}
 */
const gateways = new WeakMap();

/**
 * 启动能力守卫：确认运行时 core 提供统一准入扩展。
 *
 * 只探测能力表面，不比对版本号——定制 core 的 `0.2.2-rc.3.unified.*` 与
 * `0.2.2-rc.5.unified.*` 都提供同一对接口，而官方 core 两者都没有：
 * 官方 core 没有 `catalog()`；`restrict()` 存在但不认 `includeOwn`，会静默
 * 只门控继承层，own 层的 Team/MCP 工具直接漏出准入。
 *
 * 注意调用点在 `enabled` 判定之后：插件停用时保持完全惰性，不因宿主 core
 * 是官方版本而让 profile 起不来。
 *
 * @param {object|undefined} tools - `ctx.tools` 服务。
 * @returns {void}
 * @throws {Error} 缺少定制 core 扩展时抛出。
 */
function assertUnifiedCore(tools) {
  if (typeof tools?.catalog === "function" && typeof tools?.restrict === "function") return;
  throw new Error(
    "dsh-tool-registry 需要定制 core @deepseek-ai/dsh-tools（提供 tools.catalog(scope) 与 " +
      "restrict({ allow, includeOwn: true })），版本不低于 0.2.2-rc.3.unified.1；" +
      "当前运行时缺少这些扩展，是官方 core。请改用 0.2.2-rc.3.unified.1 或 " +
      "0.2.2-rc.5.unified.1 定制 core，或停用本插件。",
  );
}

/**
 * 插件入口。
 *
 * 生命周期契约（对应 dsh-agent 的真实时序）：
 * - `agent/created` 是 `ctx.serial(carrier, "agent/created", …)` 派发的，监听器
 *   的返回值会被 **await**（`dsh-agent/lib/index.js:703-711`），所以这里返回安装
 *   Promise：首轮开始前网关一定装好；
 * - 反之，监听器抛错会让 `agents.register()`/`resume()` 失败。安装失败必须在这里
 *   完全吞掉并记 warning —— 工具目录装不上也不能让会话起不来；
 * - `apply()` 之前就已存在的 Agent 不会再有 `agent/created`，必须遍历
 *   `ctx.agents.list()` 补装，否则 HMR 重载后老会话永远失去网关；
 * - 网关 fiber 建在 agent scope 下，**不是** root fiber 的子节点，root 卸载不会
 *   连带回收，所以 root 必须自己持有映射并在卸载时释放。
 *
 * @param {object} ctx - cordis 插件上下文（root）。
 * @param {unknown} config - 配置（字段级 volatile 引用或普通对象）。
 * @returns {void|Promise<void>} 有已存在 Agent 时返回补装完成的 Promise。
 */
export function apply(ctx, config) {
  const settings = readConfig(config);
  if (!settings.enabled) return;
  assertUnifiedCore(ctx.tools);
  // 仅启用且 autoMetadata 开启时构造本实例的缓存与协调器。false 时连
  // dshHomePath() 都不调用，因此也没有缓存读写与 LLM 后台任务。
  const metadataRuntime = settings.autoMetadata ? createMetadataRuntime(ctx) : undefined;
  const metadataCoordinator = metadataRuntime?.coordinator;

  /** 本实例装过网关的 Agent；WeakMap 不可遍历，卸载要靠它。 */
  const installed = new Set();
  /** 本实例的身份标记，用于区分同一 Agent 上别的实例装的网关。 */
  const owner = {};
  /**
   * 本实例是否已卸载（HMR 卸载后置 true）。
   *
   * 关键：`ctx.serial` 在开始 await 前就**快照**了监听器列表
   * （`cordis/lib/index.js:873-880`）。若本插件的 `agent/created` 排在某个慢
   * 监听器之后，root 卸载会先跑完清理，本监听器此后仍会被调用。此时若照常安装，
   * 会留下一个无人持有的 gateway fiber（目录工具与 executor 槽位永不回收），
   * 并让新模块实例装不上。所以在 `attach()` 入口用这个标记短路。
   */
  let closed = false;

  /**
   * 记录安装/清理失败。**只在内部记日志**，绝不向外抛。
   * @param {string} id - Agent id。
   * @param {string} source - 触发来源。
   * @param {unknown} error - 失败原因。
   * @returns {void}
   */
  function warnInstall(id, source, error) {
    ctx.logger?.warn?.(
      `dsh-tool-registry: Agent ${id} 网关安装失败（source=${source}），本次跳过：${error?.message ?? String(error)}`,
    );
  }

  /**
   * 释放一个网关记录。
   *
   * 卸载期 scope 可能已经销毁，`fiber.dispose()` 会失败；清理阶段的异常
   * 只记日志，不能反过来打断 root 卸载。
   * @param {{fiber: unknown}} entry - 网关记录。
   * @param {string} id - Agent id（日志用）。
   * @returns {Promise<void>} 释放完成。
   */
  function release(entry, id) {
    if (entry.fiber === undefined) return Promise.resolve();
    try {
      return Promise.resolve(entry.fiber.dispose()).catch((error) => {
        ctx.logger?.warn?.(`dsh-tool-registry: Agent ${id} 网关清理失败：${error?.message ?? String(error)}`);
      });
    } catch (error) {
      ctx.logger?.warn?.(`dsh-tool-registry: Agent ${id} 网关清理失败：${error?.message ?? String(error)}`);
      return Promise.resolve();
    }
  }

  /**
   * 把某个 Agent 的网关记录标记为「正在释放」并真正释放它。
   *
   * 释放是异步的（`fiber.dispose()` 返回 Promise），而 `agent/disposed` 是同步
   * emit。**记录不能在 emit 时立刻删**：同一 Agent 对象可能在释放完成前就被
   * 重新 enter + announce，那时会读到空记录、装第二份，撞上尚未释放的 executor
   * 槽位（`Only one tool executor may be registered in each scope`），之后
   * 该 Agent 就永久没有网关。
   *
   * 因此这里把删除也推迟到释放完成之后；窗口内的 `attach()` 从 `releasing`
   * 拿到同一个 Promise，等它结束再重新安装。
   * @param {object} agent - Agent 实例。
   * @param {{owners: Set<object>, fiber: unknown, promise: Promise<void>}} entry - 网关记录。
   * @returns {Promise<void>} 释放完成。
   */
  function retire(agent, entry) {
    const id = agent?.id ?? "<unknown>";
    // 记录保持「releasing」状态：`attach()` 见到它就复用这里的 Promise。
    const done = entry.promise.then(() => release(entry, id));
    entry.releasing = done.then(() => {
      if (gateways.get(agent) === entry) gateways.delete(agent);
    });
    return entry.releasing;
  }

  /**
   * 给一个 Agent 装网关；同一个 Agent 只装一次。
   *
   * 去重是**同步**登记的：先占位再 await，所以 `agent/created` 与
   * `ctx.agents.list()` 补装撞在一起时，后来者拿到的是同一个安装 Promise，
   * 不会出现「监听器装了、补装又装一遍」的双份 executor / 双份目录工具。
   *
   * @param {object} agent - Agent 实例。
   * @param {string} source - 触发来源（`agent/created` 的 source 或 `startup`）。
   * @returns {Promise<void>} 安装结束（成功或已记录失败）即 resolve，永不 reject。
   */
  function attach(agent, source) {
    const id = agent?.id ?? "<unknown>";
    // root 已卸载：`ctx.serial` 快照下来的监听器可能迟到，这里必须短路，
    // 否则会留下无人回收的网关并让新实例装不上。
    if (closed) return Promise.resolve();
    if (agent === undefined || agent === null || agent.ctx === undefined) {
      warnInstall(id, source, new Error("Agent 没有可用的 scope（agent.ctx）"));
      return Promise.resolve();
    }
    const existing = gateways.get(agent);
    if (existing !== undefined) {
      if (existing.releasing !== undefined) {
        // 旧网关正在释放（agent/disposed 的同一同步栈里被重新发布）：
        // 等它释放完再装，否则会撞上还没腾出来的 executor 槽位。
        return existing.releasing.then(() => attach(agent, source));
      }
      // 已有网关（可能是另一个实例装的）：登记共享所有权即可，绝不重复安装。
      existing.owners.add(owner);
      installed.add(agent);
      return existing.promise;
    }

    const entry = { owners: new Set([owner]), fiber: undefined, promise: Promise.resolve(), releasing: undefined };
    try {
      entry.fiber = agent.ctx.plugin({
        name: "tool-registry-gateway",
        inject: ["tools", "systemPrompt"],
        apply(gatewayCtx) {
          const dispose = installOnAgent(gatewayCtx, settings, { agent, metadataCoordinator });
          gatewayCtx.effect(() => dispose, "tool-registry: 按需加载网关");
        },
      });
    } catch (error) {
      // scope 已销毁（`cannot create effect on inactive context`）等同步失败。
      warnInstall(id, source, error);
      return Promise.resolve();
    }

    installed.add(agent);
    entry.promise = Promise.resolve(entry.fiber).then(
      () => {},
      (error) => {
        // 安装失败：撤掉记录，让后续创建事件/重载能重新尝试；同时释放
        // 失败 fiber 占的 runtime 槽位（副作用已由 cordis 自行回收）。
        if (gateways.get(agent) === entry) gateways.delete(agent);
        installed.delete(agent);
        warnInstall(id, source, error);
        return release(entry, id);
      },
    );
    gateways.set(agent, entry);
    return entry.promise;
  }

  // `agent/created` 是 serial 且被 await 的：返回 Promise 让首轮等安装完成。
  ctx.on("agent/created", ({ agent, source } = {}) => attach(agent, source ?? "created"));

  // Agent 销毁：撤网关。记录删除推迟到释放完成（见 `retire`），
  // 这样同一 Agent 在该窗口内被重新发布时不会装第二份。
  ctx.on("agent/disposed", ({ agent } = {}) => {
    try {
      const entry = gateways.get(agent);
      if (entry === undefined || !entry.owners.has(owner)) return;
      installed.delete(agent);
      retire(agent, entry).catch((error) => {
        ctx.logger?.warn?.(`dsh-tool-registry: 处理 agent/disposed 失败：${error?.message ?? String(error)}`);
      });
    } catch (error) {
      ctx.logger?.warn?.(`dsh-tool-registry: 处理 agent/disposed 失败：${error?.message ?? String(error)}`);
    }
  });

  // root 卸载：网关 fiber 不是 root fiber 的子节点，必须显式释放，
  // 否则目录工具与 executor 槽位会残留，重载时直接撞 "Only one tool executor"。
  // 只交还本实例的所有权：另一个仍存活的实例还在用同一个网关时不能拆它。
  ctx.effect(() => () => {
    // 先关闸：`ctx.serial` 已经快照的监听器此后即使被调用也装不上。
    closed = true;
    // 同步取消在途模型批次并失效旧代次：后续迟到结果不得写本实例的 store，
    // 也不得启动新任务。协调器 dispose 失败只记日志，不打断网关清理。
    if (metadataCoordinator !== undefined) {
      try {
        metadataCoordinator.dispose();
      } catch (error) {
        ctx.logger?.warn?.(`dsh-tool-registry: 自动元数据清理失败：${error?.message ?? String(error)}`);
      }
    }
    const releasing = [];
    for (const agent of [...installed]) {
      installed.delete(agent);
      const entry = gateways.get(agent);
      if (entry === undefined) continue;
      entry.owners.delete(owner);
      if (entry.owners.size > 0) continue;
      releasing.push(retire(agent, entry));
    }
    return Promise.all(releasing).then(() => undefined);
  }, "tool-registry: 网关映射");

  // 补装：apply 之前就已存在的 Agent 不会再收到 `agent/created`。
  const existing = typeof ctx.agents?.list === "function" ? ctx.agents.list() : [];
  if (existing.length === 0) return;
  return Promise.all(existing.map((agent) => attach(agent, "startup"))).then(() => undefined);
}

export { readConfig } from "./lib/catalog.js";
export { ShadowRegistry } from "./lib/shadow.js";
export {
  DEFAULT_LIMIT,
  MAX_DESCRIPTION_LENGTH,
  MAX_LIMIT,
  matchEntries,
  normalizePageArgs,
  oneLineSummary,
  paginate,
} from "./lib/tool-catalog.js";
