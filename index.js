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
 * 向量检索（0.4.0，默认关闭）：DSH 当前 checkout 没有可复用的 embedding/向量能力
 * （全仓无 `v1/embeddings` / `embeddingModel` / `vectorSearch` / `cosineSimilarity`），
 * 因此按 **OpenAI 兼容 embeddings 接口**实现（`lib/embeddings.js`），端点/模型/密钥
 * 全部来自配置（`vectorSearch` / `vectorBaseURL` / `vectorModel` / `vectorApiKey` /
 * `vectorApiKeyEnv` / `vectorTimeoutMs`）；`vectorPreset` 只是设置页的选卡提示，
 * 不参与检索。`vectorSearch=false` 时插件不解析向量
 * 路径、不构造客户端、不发任何请求，检索行为与旧版本逐字相同。
 *
 * 开启后：工具向量按 `name + 描述 + canonical 参数 schema + 模型名` 的内容签名
 * **增量维护**并缓存到 `$DSH_HOME/storages/tool-registry/tool-vectors.json`
 * （后台单飞批处理，最多 32 个/批、一次一批；成功后先内存再原子落盘）；`tool_search`
 * 对非空查询等待一次**有界**查询 embedding（超时 → 降级），再按 `lib/vector-search.js`
 * 的确定性 RRF 规则与关键词结果融合——关键词零命中时可由向量补足，关键词结果
 * 只新增或确定性重排，绝不删除。未配置/无索引/熔断/请求失败一律降级为关键词检索
 * 并记去重告警：`tool_search` 不会因向量链路失败而整体失败。公开返回结构
 * （`hits/total/offset/nextOffset`）与命中字段完全不变。
 *
 * 源码核实（DSH 0.3.0 架构）：
 * - **执行入口换了**：0.2.2 的 `tools.setExecutor({ describe, execute })` 在 0.3.0
 *   彻底消失。0.3.0 由 root tool registry 承担执行：`ctx.tools.setRoot(registry)`
 *   装一个 root，root 通过 `include()` 拿到每个 scope 当前可见的注册；模型步骤用
 *   `ToolStep.capture(tools, agent)` 抓一次声明，`ctx.tools.execute()` 只跑该
 *   步骤声明过的条目。`@deepseek-ai/dsh-tool-registry-native` 是默认 root，
 *   `dsh-base` 已经挂好它。**本插件不装 root**——那会抢占部署选择的执行模式。
 *   因此旧实现里「检测链上有没有 executor、没有就补 delegate」的那层复杂度整体
 *   消失，见 `lib/executor.js`。
 * - `catalog(scope)` 返回近者覆盖后的注册全集，**在 restriction 之前**；
 *   投影为模型可见字段（`name` / `description` / `parameters`，不含执行与
 *   展示回调，`parameters` 是脱离副本），因此 schema 检索读到的就是模型会看到的
 *   参数形状。
 * - `restrict({ includeOwn: true })` 对继承层取交集并过滤本 scope 的 own 注册；
 *   0.3.0 的 `includeOwn` 是 `ToolRestriction` 的可选字段（默认 `false`），
 *   开启后 allow 名单可以命名该 scope 自身注册的工具。
 * - 可见性由 core 的 scope 层模型求值（`visible()`/`names()`/`registered()`），
 *   执行由 root registry 承担；本插件不访问 `tools.layers` 或手工 scope 链。
 *
 * core 能力守卫：`apply()` 在启用后立刻**实测** core 是否提供
 * `catalog(scope)` 与 `restrict({ includeOwn: true })`（见
 * {@link assertUnifiedCore} 与 `lib/core-capabilities.js`），不满足时抛出可读
 * 错误。之所以必须实测而不是读源码：0.3.0 的 `restrict()` 对未知键不报错，
 * 不认 `includeOwn` 的 core 会**静默**只门控继承层，own 层工具漏出准入——
 * 没有异常、没有日志，最危险。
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
import { createScope } from "@deepseek-ai/dsh-scope";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { readConfig } from "./lib/catalog.js";
import { EmbeddingClient } from "./lib/embeddings.js";
import { VectorStore } from "./lib/vector-index.js";
import { VectorSearchCoordinator, fuseVectorCandidates } from "./lib/vector-search.js";
import { ModelDownloadManager } from "./lib/model-downloader.js";
import { registerModelApi } from "./lib/model-api.js";
import { LocalOnnxBackend } from "./lib/onnx/backend.js";
import { registerOnnxModelApi } from "./lib/onnx/model-api.js";
import { ONNX_MODEL_SPECS, resolveOnnxModelRoot } from "./lib/onnx/model-manifest.js";
import { createMirrorSource } from "./lib/onnx/mirror-source.js";
import { PINNED_TRANSFORMERS_VERSION, RuntimeInstaller } from "./lib/onnx/runtime-installer.js";
import { createLocalValidator } from "./lib/onnx/local-validate.js";
import {
  DEFAULT_VECTOR_BASE_URL,
  DEFAULT_VECTOR_MODEL,
  DEFAULT_VECTOR_MODEL_MIRROR,
  DEFAULT_VECTOR_TIMEOUT_MS,
  VECTOR_BACKEND_LOCAL_ONNX,
  isVectorConfigured,
  readVectorConfig,
} from "./lib/vector-config.js";
import { DEFAULT_VECTOR_PRESET } from "./lib/vector-presets.js";
import { MetadataCoordinator } from "./lib/metadata-coordinator.js";
import { MetadataStore } from "./lib/search-metadata.js";
import { restoreActivated } from "./lib/activation-history.js";
import { detectRootAvailable, hasRootRegistry, installExecutor } from "./lib/executor.js";
import { supportsIncludeOwn, supportsPreRestrictionCatalog } from "./lib/core-capabilities.js";
import { ShadowRegistry } from "./lib/shadow.js";
import {
  DEFAULT_LIMIT,
  MAX_DESCRIPTION_LENGTH,
  MAX_LIMIT,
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
export const inject = ["agents", "tools", "systemPrompt", "webServer"];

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
 * 在 root 上构造本实例专属的向量存储、embedding 客户端与检索协调器。
 *
 * 调用条件由 `apply()` 决定：`enabled=false` 或 `vectorSearch=false` 时**根本不
 * 调用本函数**，因此向量缓存路径（`dshHomePath()`）、文件读写、凭据服务查询与
 * 任何网络依赖都零访问——关闭开关就是彻底关闭。
 *
 * 构造一律 fail-open：路径解析、store、客户端、协调器任一异常只记 warning 并
 * 返回 `undefined`，网关回落纯关键词检索，`tool_search` 照常可用。`load()` 的
 * 异常单独记录（按空索引继续），不连带丢掉后台索引维护与卸载清理。
 *
 * 密钥不在这里解析：`EmbeddingClient` 每次请求现取（字面配置 → 凭据服务 →
 * 环境变量），所以凭据轮换无需重启插件，构造期也不读任何秘密。
 *
 * @param {object} ctx - root 插件上下文。
 * @param {{baseURL: string, model: string, apiKey: string, apiKeyEnv: string, timeoutMs: number}} settings - 规范化后的向量配置。
 * @returns {{store: VectorStore, coordinator: VectorSearchCoordinator} | undefined} 运行时就绪则返回。
 */
function createVectorRuntime(ctx, settings) {
  try {
    const file = dshHomePath("storages", "tool-registry", "tool-vectors.json");
    const store = new VectorStore({ file, model: settings.model, logger: ctx.logger });
    try {
      store.load();
    } catch (error) {
      ctx.logger?.warn?.(
        `dsh-tool-registry: 向量索引初始化失败，按空索引继续：${error?.message ?? String(error)}`,
      );
    }
    // 凭据服务可选：`ctx.get()` 不触发 inject 依赖，官方/隔离环境没有该服务时
    // 客户端自动回落到环境变量或「不带鉴权头」。
    let credentials;
    try {
      credentials = ctx.get?.("credentials");
    } catch {
      credentials = undefined;
    }
    const client = new EmbeddingClient({
      baseURL: settings.baseURL,
      model: settings.model,
      apiKey: settings.apiKey,
      apiKeyEnv: settings.apiKeyEnv,
      credentials,
      env: process.env,
      timeoutMs: settings.timeoutMs,
    });
    const coordinator = new VectorSearchCoordinator({ store, client, logger: ctx.logger });
    return { store, coordinator };
  } catch (error) {
    ctx.logger?.warn?.(
      `dsh-tool-registry: 向量检索初始化失败，已降级为关键词检索：${error?.message ?? String(error)}`,
    );
    return undefined;
  }
}

/**
 * 构造本地 ONNX 向量运行时（自包含推理路线）。
 *
 * 与 `createVectorRuntime` 的差别只在**向量从哪来**：
 * - HTTP 路线：`EmbeddingClient` 向 `{vectorBaseURL}/embeddings` 发请求；
 * - ONNX 路线：`LocalOnnxBackend` 在插件自己的子进程里跑 transformers.js，
 *   **不发起任何 HTTP 请求**，也不依赖外部进程、端口或 Python 环境。
 *
 * 缓存隔离键用后端给的**复合键** `local-onnx:<模型名>`——同一模型名在两条路线下
 * 分词不同（英文 `▁` 前缀标记之差），向量不在同一语义空间（实测余弦仅 0.94），
 * 复合键保证切换后端时缓存整体作废重建。
 *
 * @param {object} ctx - root 插件上下文。
 * @param {{model: string}} settings - 规范化后的向量配置。
 * @returns {{store: VectorStore, coordinator: VectorSearchCoordinator} | undefined} 运行时就绪则返回。
 */
function createLocalOnnxRuntime(ctx, settings) {
  try {
    const file = dshHomePath("storages", "tool-registry", "tool-vectors.json");
    const backend = new LocalOnnxBackend({
      dataDir: dshHomePath("storages", "tool-registry"),
      model: settings.model,
      logger: ctx.logger,
      ...(settings.modelMirror === undefined ? {} : { mirrorBase: settings.modelMirror }),
    });
    // 缓存键用复合键（后端:模型名），跨后端不复用错空间的向量。
    const store = new VectorStore({ file, model: backend.model, logger: ctx.logger });
    try {
      store.load();
    } catch (error) {
      ctx.logger?.warn?.(
        `dsh-tool-registry: 向量索引初始化失败，按空索引继续：${error?.message ?? String(error)}`,
      );
    }
    const coordinator = new VectorSearchCoordinator({ store, client: backend, logger: ctx.logger });
    return { store, coordinator };
  } catch (error) {
    ctx.logger?.warn?.(
      `dsh-tool-registry: 本地 ONNX 向量检索初始化失败，已降级为关键词检索：${error?.message ?? String(error)}`,
    );
    return undefined;
  }
}

/**
 * 取本次查询的向量候选并融合；任何异常都回退关键词结果。
 *
 * 这是 `tool_search` 与向量协调器之间唯一的接缝：协调器返回空候选（未配置、
 * 无索引、熔断、查询 embedding 失败）时原样返回关键词结果；有候选时按
 * `lib/vector-search.js` 的确定性 RRF 规则融合。向量链路的所有失败都已在协调器
 * 内记过告警，这里再兜一层 try/catch，保证 `tool_search` 永不因向量而 reject。
 *
 * @param {object} coordinator 向量协调器。
 * @param {Array<object>} entries 实时目录条目。
 * @param {Array<object>} searchable 已按查询语言装饰过的条目。
 * @param {Array<object>} keywordHits 关键词命中。
 * @param {string} query 查询串。
 * @param {{warn?: (message: string) => void}} [logger] 插件日志。
 * @returns {Promise<Array<object>>} 融合后的命中（失败时就是 keywordHits）。
 */
async function fuseWithVectors(coordinator, entries, searchable, keywordHits, query, logger) {
  try {
    const result = await coordinator.search(entries, query);
    if (!result || !Array.isArray(result.candidates) || result.candidates.length === 0) return keywordHits;
    const entriesByName = new Map(searchable.map((entry) => [entry.name, entry]));
    return fuseVectorCandidates(keywordHits, result.candidates, entriesByName);
  } catch (error) {
    logger?.warn?.(`dsh-tool-registry: 向量检索失败，已降级为关键词检索：${error?.message ?? String(error)}`);
    return keywordHits;
  }
}

/**
 * 判断 Loader 报告的变化路径是否命中行为字段。
 * @param {unknown} paths `loader/volatile-update` 的路径数组（如 `[["vectorSearch"]]`）。
 * @returns {boolean} 是否至少命中一个行为字段。
 */
export function touchesBehaviorFields(paths) {
  if (!Array.isArray(paths)) return false;
  return paths.some((path) => Array.isArray(path) && path.length > 0 && BEHAVIOR_FIELDS.includes(path[0]));
}

/**
 * 行为字段：变化会重建插件运行时（向量/元数据/网关）。
 *
 * 这些字段**必须保持 `.volatile()`**：DSH 0.2.2-rc.5 的
 * `dsh-settings/lib/index.js:507` 对非 volatile 路径直接抛
 * `Config field "..." is not volatile`，设置页保存会失败。volatile 的语义是
 * 「Loader 不重启插件、原地更新 ref」；本插件监听 `loader/volatile-update`，
 * 只要变化的路径命中这些字段，就主动 `ctx.fiber.restart()`，把「原地更新」
 * 升级成一次真正的 dispose + apply（3080 进程/PID 不变，配置即时生效）。
 */
export const BEHAVIOR_FIELDS = Object.freeze([
  "enabled",
  "autoMetadata",
  "vectorSearch",
  "vectorBackend",
  "vectorModelMirror",
  "vectorBaseURL",
  "vectorModel",
  "vectorApiKey",
  "vectorApiKeyEnv",
  "vectorTimeoutMs",
]);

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
  /** 是否启用向量检索；**默认关闭**。关闭时插件完全不解析向量存储路径、
   * 不构造向量客户端、不发起任何 embedding 请求，检索行为与旧版本逐字相同。 */
  vectorSearch: z.boolean().default(false).volatile(),
  /** 向量后端：`http` 走 OpenAI 兼容端点（需外部服务在跑），
   * `local-onnx` 用插件自带的 ONNX 推理（**不依赖任何外部服务、端口或进程**，
   * 跨系统通用）。默认 `http`——既有部署正在用 HTTP 路线，改默认值等于
   * 让升级即行为变更；`local-onnx` 由用户在设置页显式选择。 */
  vectorBackend: z.union([z.const("http"), z.const("local-onnx")]).default("http").volatile(),
  /** 模型源（只影响 ONNX 路线的**权重获取**，不影响检索请求）：
   * 缺省 = 官方分发仓（GitHub Release 整包，内网可达）；
   * 显式空串 = 不要镜像源，按清单逐文件从 `https://hf-mirror.com` 下载；
   * 填 `http(s)` 绝对地址则改从 `<镜像根>/<presetId>.tar.gz` 下整包，
   * 解包后仍逐文件核对清单 SHA-256。非 http(s) 地址一律归一为空串。 */
  vectorModelMirror: z.string().default(DEFAULT_VECTOR_MODEL_MIRROR).volatile(),
  /** 本机 OpenAI 兼容 embeddings 服务基址；0.6.0 默认 18888 本地服务，
   * 实际请求 `{vectorBaseURL}/embeddings`。服务必须按 `model` 路由到本地模型。 */
  vectorBaseURL: z.string().default(DEFAULT_VECTOR_BASE_URL).volatile(),
  /** embedding 模型名；同时是向量缓存的隔离键（换模型即整体重算）。
   * 默认 512 维本地 bge-small-zh-v1.5。 */
  vectorModel: z.string().default(DEFAULT_VECTOR_MODEL).volatile(),
  /** 字面密钥（`role('secret')`：不随设置接口回传、不进日志）。
   * 0.6.0 纯本地默认无鉴权；字段保留用于兼容旧 patch，设置页不再展示。 */
  vectorApiKey: z.string().role("secret").volatile(),
  /** 凭据引用名：旧配置兼容字段；0.6.0 默认空串（本机服务无鉴权），
   * 设置页不再展示，后端凭据解析保留但不触发。 */
  vectorApiKeyEnv: z.string().role("credential-ref").default("").volatile(),
  /** 单次向量请求超时（毫秒）：本机首次请求要懒加载模型，默认 30s；
   * 超时即降级为关键词检索，不会挂死 `tool_search`。 */
  vectorTimeoutMs: z.number().step(1).min(1).default(DEFAULT_VECTOR_TIMEOUT_MS).volatile(),
  /** 上次点选的本地模型预设 id（`local-minilm-multilingual` /
   * `local-bge-small-zh` / `local-bge-base-zh` / `local-bge-m3` / `custom`）。
   * **只是展示与兼容提示**：后端仍以解析后的 `vectorBaseURL` / `vectorModel`
   * 为准，字段被手改后设置页自动回落「自定义」。单独变化**不重建 runtime**。 */
  vectorPreset: z.string().default(DEFAULT_VECTOR_PRESET).volatile(),
});

/**
 * 在一个 Agent 的 scope 上安装按需加载网关。
 * @param {object} ctx - agent scope 的插件上下文。
 * @param {object} config - 规范化后的配置（只有 `enabled`）。
 * @param {object} [options] - 附加选项。
 * @param {object} [options.agent] - Agent 实例。
 * @param {object} [options.metadataCoordinator] - Task 2 的可选协调器；缺省时完全
 *   不读取缓存、不调度后台任务，目录检索保持旧纯本地路径。
 * @param {object} [options.vectorCoordinator] - 可选的向量检索协调器；缺省时
 *   **完全不触碰向量链路**（旧行为）。传入时只对非空查询生效：先同步增量维护索引，
 *   再等待一次有界查询 embedding，成功则按确定性 RRF 规则与关键词结果融合。
 * @returns {() => void} 卸载函数。
 */
/**
 * 把当前目录归一成向量索引需要的条目（与 tool_search 使用同一构造，避免两套口径）。
 * @param {import("./lib/shadow.js").ShadowRegistry} shadows 影子注册表。
 * @returns {Array<object>} 名称/描述/schema 检索字段。
 */
function catalogEntries(shadows) {
  return [...shadows.catalogTools().entries()]
    .map(([entryName, info]) => ({
      name: entryName,
      description: oneLineSummary(info.description),
      schemaText: info.schemaText,
      schemaAnchors: info.schemaAnchors,
      schemaValueAnchors: info.schemaValueAnchors,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function installOnAgent(ctx, config, options = {}) {
  const tools = ctx.tools;
  const activated = new Set();
  const reserved = new Set(CATALOG_TOOL_NAMES);
  // 可选增强：只有 Task 4 注入协调器时才同步调度后台生成。调用本身对所有查询
  // 都发生；返回值是否附加 cn* 字段由调用点在 query 分类后决定，避免英文/空查询
  // 读取这些字段。工具存在与准入始终由实时 catalog 决定。
  const metadataCoordinator = options.metadataCoordinator;
  // 向量检索是第二个可选增强，与元数据完全解耦：缺省时搜索路径连一次函数调用
  // 都不多（保持旧行为逐字不变）；空查询仍不触达向量链路（浏览目录不需要语义）。
  const vectorCoordinator = options.vectorCoordinator;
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

  // 0.3.0 没有 executor 槽位这回事了：执行由 root tool registry 承担
  // （`dsh-base` 默认挂 `@deepseek-ai/dsh-tool-registry-native`），本插件
  // **不接管** root——接管会抢占部署选择的执行模式（PTC root 与 native root
  // 语义不同），那是部署的决定，不是按需加载插件的决定。
  //
  // 准入层仍然需要，载体从 executor 换成了 scope restriction：
  // `ctx.tools.restrict({ allow, includeOwn: true })` 在 agent scope 上掩蔽
  // 未激活工具（含该 scope 自身注册的工具），保留目录工具与已激活工具。
  // 详见 `lib/shadow.js` 与 `lib/executor.js`。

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
        description: `Page size (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}). Raise it only when you need a wider overview; if a query returns more than this, it is usually too broad — refine the query instead of paging.`,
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
      render: (args, value) => {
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
        // 空查询是「浏览目录」：翻页是正常用法，footer 文案保持原样。
        // 非空查询被截断：优先建议**细化查询**而不是继续翻页——默认页只有
        // DEFAULT_LIMIT 条，命中溢出通常说明查询太宽，翻页只会把更多噪声灌进上下文。
        const queried = typeof args?.query === "string" && args.query.trim().length > 0;
        const truncationHint = queried && value.nextOffset !== null
          ? " This result is truncated: refine the query with a more specific term; only page with offset if you really need the wider view."
          : "";
        const footer = value.nextOffset !== null
          ? `\nShowing ${value.hits.length} of ${value.total} (from offset ${value.offset}). Next page: offset ${value.nextOffset}.${truncationHint}`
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
      const entries = catalogEntries(shadows);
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
      const keywordHits = trimmed.length === 0 ? entries : matchEntries(searchable, query);
      // 向量检索只在非空查询 + 注入了协调器时参与：协调器内部对未配置/无索引/
      // 熔断/失败一律返回空候选，这里原样保留关键词结果（同一引用），因此关闭
      // 或降级时的命中集与排序与旧版本完全一致。融合只会新增或确定性重排，
      // 分页与公开 hits 结构不变。
      const matched = trimmed.length === 0 || vectorCoordinator === undefined
        ? keywordHits
        : await fuseWithVectors(vectorCoordinator, entries, searchable, keywordHits, query, ctx.logger);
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

  // 执行入口：
  //
  // - **0.3.0（root registry 形态）**：执行根由部署选择并挂载（`dsh-base` 默认挂
  //   `@deepseek-ai/dsh-tool-registry-native`），本插件**不接管** root——接管会
  //   抢占部署选择的执行模式（PTC root 与 native root 语义不同）。这里只做一次
  //   只读探测：缺 root 时留一条 debug 痕迹，让目录工具先装上，真正的失败由核心
  //   在首个会话以 `ToolRegistryUnavailableError` 报出。
  // - **0.2.2（executor 形态）**：`installExecutor` 沿 scope 链检测链上是否已有
  //   executor；生产 root 常驻 native executor，默认不接管；链上确实没有时才补
  //   一个最小 delegate（否则目录工具连 schema 都渲染不出来）。
  //
  // 两种形态下准入层都一样：`shadows.sync(ctx)` 的 `restrict({ allow,
  // includeOwn: true })`。
  if (hasRootRegistry(tools)) {
    detectRootAvailable({ tools, logger: ctx.logger });
  } else {
    ctx.effect(
      () => installExecutor({
        tools,
        logger: ctx.logger,
        scope: options.agent,
        createDelegate: async () => {
          // 0.2.2 的 native executor：`describe()`/`execute()` 原样投影 admitted 集。
          const { NativeToolExecutor } = await loadNativeToolExecutor();
          const delegate = new NativeToolExecutor(ctx);
          return {
            describe: (visible) => delegate.describe(visible),
            execute: (input) => delegate.execute(input),
          };
        },
      }),
      "tool-registry: 工具执行委托",
    );
  }

  // 0.7.0：安装/配置热重载后主动把当前目录交给向量协调器，后台立即补索引，
  // 不再等用户下一次 tool_search。vectorSearch=false（未注入协调器）时根本不调用，
  // 保持零向量网络请求。回调失败只记日志，绝不阻塞 apply/目录工具安装。
  const onCatalog = typeof options.onCatalog === "function"
    ? options.onCatalog
    : (typeof vectorCoordinator?.retain === "function" ? (entries) => vectorCoordinator.retain(entries) : undefined);
  if (onCatalog !== undefined) {
    try {
      onCatalog(catalogEntries(shadows));
    } catch (error) {
      ctx.logger?.warn?.(`dsh-tool-registry: 主动向量索引调度失败，保持关键词检索：${error?.message ?? String(error)}`);
    }
  }

  return () => {
    shadows.dispose();
  };
}

/**
 * 进程内每个 Agent 的网关记录。
 *
 * 为什么放在模块级 WeakMap 而不是 `apply` 闭包里：同一个 root 可能同时挂着
 * 多个插件实例（重复加载不是不可能的），而网关装在 **agent scope** 上——
 * 同一个 Agent 上装两份网关会让两个目录工具注册撞名（`tool "tool_search" is
 * already registered in this scope`）。只听各实例自己的闭包，会让第二个实例
 * 对同一 Agent 再装一遍，把整条安装链炸掉。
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
 * 造一个临时探测 scope：给能力探测一个带 scope 标签的上下文。
 *
 * core 的 `restrict()` 在无 scope 的上下文里会直接抛错（那会掩蔽所有
 * Agent），因此探测必须落在自己的 scope 上。scope 键是一个临时对象，与任何
 * 生产 Agent 无关；探测完成后立即 dispose。
 *
 * @param {object} ctx - 插件 root 上下文（须已注入 `tools`）。
 * @returns {{ctx: object, dispose: () => void}|undefined} 探测 scope；造不出时为
 *   undefined（守卫会据此报「能力不可用」）。
 */
function createProbeScope(ctx) {
  try {
    // `apply()` 的 ctx 本身就是注入了 `tools` 的插件上下文，scope 的 ctx 继承
    // 铸造者的依赖 API，因此可以直接在这里 mint 探测 scope。
    const scopeKey = { id: "dsh-tool-registry-capability-probe" };
    const scope = createScope(ctx, scopeKey);
    const scopeCtx = scope.ctx;
    // scope 的 ctx 必须真的能拿到 `tools`：否则探测无法判定，按「不可用」处理。
    if (scopeCtx?.tools === undefined || scopeCtx?.tools === null) {
      scope.dispose();
      return undefined;
    }
    return { scopeCtx, scopeKey, dispose: () => { scope.dispose(); } };
  } catch {
    return undefined;
  }
}

/**
 * 动态取 0.2.2 代际的 `NativeToolExecutor`。
 *
 * 0.3.0 已删除 executor 概念，包 `@deepseek-ai/dsh-tool-executor-native` 也不存在
 * （npm 最高 0.2.3-alpha.2）。这里用**动态 import** 而不是顶层静态 import：静态
 * import 会在 0.3.0 下直接 `ERR_MODULE_NOT_FOUND`，让插件连加载都做不到。
 *
 * 0.3.0 路径永远走不到这个函数（`hasRootRegistry(tools)` 为真时用 root 形态）。
 *
 * @returns {Promise<{NativeToolExecutor: new (ctx: object) => object}>} executor 类。
 */
async function loadNativeToolExecutor() {
  // 一次性缓存：0.2.2 代际的 import 只尝试一次，成功与失败都不重试，
  // 避免每个 Agent 安装期重复 import 失败刷日志。
  nativeExecutorModulePromise ??= import("@deepseek-ai/dsh-tool-executor-native");
  return nativeExecutorModulePromise;
}

/** 0.2.2 专有 executor 包的动态 import 结果缓存（promise 在首次调用时创建）。 */
let nativeExecutorModulePromise;

/**
 * 启动能力守卫：确认运行时 core 提供统一准入扩展。
 *
 * 只探测能力表面，不比对版本号。0.3.0 的 core 提供 `catalog(scope)` 与
 * `restrict({ allow, includeOwn })`；官方 0.3.0-rc.1 发布包两者都有
 * `restrict`，但 **没有** `catalog`，且 `restrict` 不认 `includeOwn`——
 * 那会静默只门控继承层，own 层的 Team/MCP 工具直接漏出准入。
 *
 * `includeOwn` 的识别方式是**实测行为**而不是读源码：0.3.0 的 `restrict()`
 * 对未知键不报错（TypeScript 结构类型在运行时被擦掉），所以「传了
 * `includeOwn` 且 own 层工具真的被掩蔽」才是唯一可靠的判据。探测用一个
 * 一次性 scope 完成，不碰生产注册表。
 *
 * 注意调用点在 `enabled` 判定之后：插件停用时保持完全惰性，不因宿主 core
 * 版本不对而让 profile 起不来。
 *
 * @param {object|undefined} tools - `ctx.tools` 服务。
 * @returns {void}
 * @throws {Error} 缺少准入扩展时抛出。
 */
function assertUnifiedCore(tools, probeScope) {
  if (typeof tools?.catalog === "function" && typeof tools?.restrict === "function") {
    if (supportsIncludeOwn(probeScope)) return;
    throw new Error(
      "dsh-tool-registry 需要 DSH core @deepseek-ai/dsh-tools 提供 " +
        "restrict({ allow, includeOwn: true })（0.3.0 起 includeOwn 覆盖 own 层注册）；" +
        "当前运行时的 restrict() 不认 includeOwn，own 层的 Team/MCP 工具会漏出准入。" +
        "请升级到 0.3.0 及以后的定制 core，或停用本插件。",
    );
  }
  throw new Error(
    "dsh-tool-registry 需要 DSH core @deepseek-ai/dsh-tools 提供 tools.catalog(scope) 与 " +
      "restrict({ allow, includeOwn: true })；当前运行时缺少这些扩展。" +
      "请改用 0.3.0 及以后的核心，或停用本插件。",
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
  // 行为字段变化 = 重建运行时。DSH Loader 对 volatile 字段只做原地 ref 更新、
  // 不重启插件（否则设置页保存会被 dsh-settings 的 volatile 校验拒绝），所以
  // 这里把「原地更新」升级为一次真正的插件级重启：dispose 旧 runtime/网关/
  // listener，再用当前 config 重新 apply。PID 不变，已有 Agent 由新 apply 的
  // startup 补装路径重新挂载。
  let runtimeReloadQueued = false;
  const requestRuntimeReload = () => {
    if (runtimeReloadQueued === true) return;
    runtimeReloadQueued = true;
    // 等本次 settings 写入栈走完再重启，避免在 Loader 的 volatile 提交中途
    // dispose 自己。
    queueMicrotask(() => {
      try {
        const fiber = ctx?.fiber;
        if (fiber === undefined || typeof fiber.restart !== "function") return;
        Promise.resolve(fiber.restart()).catch((error) => {
          ctx.logger?.warn?.(`dsh-tool-registry: 配置热重载失败，需要重启 DSH 才能生效：${error?.message ?? String(error)}`);
        });
      } catch (error) {
        ctx.logger?.warn?.(`dsh-tool-registry: 配置热重载失败，需要重启 DSH 才能生效：${error?.message ?? String(error)}`);
      }
    });
  };
  if (typeof ctx?.on === "function") {
    ctx.on("loader/volatile-update", (paths) => {
      if (touchesBehaviorFields(paths)) requestRuntimeReload();
    });
  }
  const settings = readConfig(config);
  if (!settings.enabled) return;
  // 能力探测需要一个带 scope 标签的上下文：core 的 `restrict()` 拒绝在无 scope
  // 的上下文里工作（那会掩蔽所有 Agent）。探测 scope 是临时对象，探测完立即
  // 释放，不碰任何生产 Agent。
  const probeScope = createProbeScope(ctx);
  try {
    assertUnifiedCore(ctx.tools, probeScope);
  } finally {
    probeScope?.dispose?.();
  }
  // 仅启用且 autoMetadata 开启时构造本实例的缓存与协调器。false 时连
  // dshHomePath() 都不调用，因此也没有缓存读写与 LLM 后台任务。
  const metadataRuntime = settings.autoMetadata ? createMetadataRuntime(ctx) : undefined;
  const metadataCoordinator = metadataRuntime?.coordinator;
  // 向量检索独立开关：默认 false。关闭时这里连 readVectorConfig 之后的路径解析
  // 都不做——不读配置里的端点、不碰向量缓存文件、不构造客户端，因此零请求。
  const vectorSettings = readVectorConfig(config);
  // 后端分流：`local-onnx` 走插件自带的 ONNX 推理（不依赖外部服务、端口或进程），
  // `http` 走 OpenAI 兼容端点。两者共用同一套向量缓存与检索逻辑。
  const useLocalOnnx = vectorSettings.backend === VECTOR_BACKEND_LOCAL_ONNX;
  const vectorRuntime = vectorSettings.vectorSearch && isVectorConfigured(vectorSettings)
    ? (useLocalOnnx
      ? createLocalOnnxRuntime(ctx, vectorSettings)
      : createVectorRuntime(ctx, vectorSettings))
    : undefined;
  // 已开启但配置不全：明确告警一次（可观测），检索保持关键词路径。
  if (vectorSettings.vectorSearch && !isVectorConfigured(vectorSettings)) {
    ctx.logger?.warn?.(
      useLocalOnnx
        ? "dsh-tool-registry: 已开启本地 ONNX 向量检索但未配置 vectorModel，保持关键词检索（不发起推理）"
        : "dsh-tool-registry: 已开启向量检索但未配置 vectorBaseURL / vectorModel，保持关键词检索（不发起向量请求）",
    );
  }
  const vectorCoordinator = vectorRuntime?.coordinator;

  // 0.7.1 模型下载 API：webServer 是 **静态 inject** 的服务，这里直接使用注入值，
  // 不再用 ctx.get 猜测/静默跳过。0.3.0 官方插件模式：
  // ctx.webServer.register({kind,path,auth:'required',handler})——路由级鉴权由 web server
  // 在派发前完成（0.3.0 的 ctx.connection.requestRejection() 已移除）。
  // 缺服务时由 Cordis 依赖解析显式阻止 apply。
  const modelManager = new ModelDownloadManager({
    logger: ctx.logger,
    baseURL: vectorSettings.baseURL,
    timeoutMs: vectorSettings.timeoutMs,
  });
  const webServer = ctx.webServer;
  if (webServer === undefined || webServer === null || typeof webServer.register !== "function") {
    throw new TypeError("dsh-tool-registry 需要 webServer 服务（static inject）");
  }
  ctx.effect(() => registerModelApi({ webServer, manager: modelManager, logger: ctx.logger }), "tool-registry: 模型下载 API");
  ctx.effect(() => () => modelManager.dispose(), "tool-registry: 模型下载任务释放");

  // 0.8.0 本地 ONNX 模型 API：与上面的 HTTP 路线**完全独立**——
  // 权重格式不同（ONNX vs PyTorch）、目录不同（onnx-<名> vs <名>）、
  // 就绪判定也不同（还要看 transformers 运行时在不在）。
  //
  // **只在 `vectorBackend=local-onnx` 时才装配**：否则会白白解析 home 路径与
  // 模型根目录，破坏「未启用本地向量路线时零路径访问」的契约。
  if (useLocalOnnx) {
    const onnxInstaller = new RuntimeInstaller(
      dshHomePath("storages", "tool-registry"),
      PINNED_TRANSFORMERS_VERSION,
      { logger: ctx.logger },
    );
    const onnxModelRoot = resolveOnnxModelRoot();
    const onnxManager = new ModelDownloadManager({
      logger: ctx.logger,
      specs: ONNX_MODEL_SPECS,
      root: onnxModelRoot,
      // 设置页的「下载并启用」与运行时的按需下载必须用同一个源，否则会出现
      // 「页面显示已装好、检索却说没装」的错觉。
      ...(vectorSettings.modelMirror === undefined || vectorSettings.modelMirror.length === 0
        ? {}
        : { mirror: createMirrorSource({ base: vectorSettings.modelMirror }) }),
      // **本地维度自检**：默认实现会请求 `{vectorBaseURL}/embeddings`，而 ONNX
      // 路线没有外部端点——走默认必然失败（「当前没有配置 vectorBaseURL」），
      // 并把已经装好的模型误判成 `failed`。必须注入本地直载自检。
      // 与 lib/onnx/runtime.js 的下载器共用同一份实现，避免两处漂移。
      validate: createLocalValidator({
        runtimeDir: onnxInstaller.runtimeDir,
        modelRoot: onnxModelRoot,
        logger: ctx.logger,
      }),
    });
    ctx.effect(
      () => registerOnnxModelApi({
        webServer,
        manager: onnxManager,
        installer: onnxInstaller,
        logger: ctx.logger,
        // validate 端点做**真实推理自检**（加载权重跑一次、核对输出维度），
        // 不只是查文件在不在——权重截断/外部权重缺一半/运行时不对都只有
        // 真跑一次才暴露。已有成功结果会复用，不重复加载。
        validateLocally: createLocalValidator({
          runtimeDir: onnxInstaller.runtimeDir,
          modelRoot: onnxModelRoot,
          logger: ctx.logger,
        }),
      }),
      "tool-registry: ONNX 模型 API",
    );
    ctx.effect(() => () => onnxManager.dispose(), "tool-registry: ONNX 模型下载任务释放");
  }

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
          const dispose = installOnAgent(gatewayCtx, settings, {
          agent,
          metadataCoordinator,
          vectorCoordinator,
          onCatalog: vectorCoordinator === undefined ? undefined : (entries) => vectorCoordinator.retain(entries),
        });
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
    // 向量协调器：取消在途 embedding、清空队列并失效旧代次；迟到结果不得写缓存。
    // 清理失败同样只记日志，不打断网关回收。
    if (vectorCoordinator !== undefined) {
      try {
        vectorCoordinator.dispose();
      } catch (error) {
        ctx.logger?.warn?.(`dsh-tool-registry: 向量检索清理失败：${error?.message ?? String(error)}`);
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
export {
  DEFAULT_VECTOR_API_KEY_ENV,
  DEFAULT_VECTOR_BASE_URL,
  DEFAULT_VECTOR_MODEL,
  DEFAULT_VECTOR_MODEL_MIRROR,
  DEFAULT_VECTOR_TIMEOUT_MS,
  defaultVectorConfig,
  isVectorConfigured,
  normalizeMirrorBase,
  readVectorConfig,
} from "./lib/vector-config.js";
export { assertSafeMemberPath, createMirrorSource, unpackMirrorArchive } from "./lib/onnx/mirror-source.js";
export {
  CUSTOM_PRESET_ID,
  DEFAULT_VECTOR_PRESET,
  LOCAL_EMBEDDING_BASE_URL,
  VECTOR_PRESETS,
  VECTOR_PRESET_IDS,
  findVectorPreset,
  inferVectorPreset,
  resolveVectorPreset,
} from "./lib/vector-presets.js";
export { EmbeddingClient, EmbeddingError } from "./lib/embeddings.js";
export {
  MAX_VECTOR_DIMENSION,
  VECTOR_CACHE_VERSION,
  VECTOR_PRUNE_AFTER_MS,
  VectorStore,
  vectorDocument,
  vectorSignature,
} from "./lib/vector-index.js";
export {
  CIRCUIT_COOLDOWN_MS,
  FUSION_RRF_K,
  INDEX_BATCH_SIZE,
  MAX_CONSECUTIVE_FAILURES,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  VECTOR_MIN_SIMILARITY,
  VECTOR_TOP_K,
  VectorSearchCoordinator,
  fuseVectorCandidates,
  rankVectorCandidates,
} from "./lib/vector-search.js";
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
