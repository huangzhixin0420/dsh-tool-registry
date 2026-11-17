# 自动多语言工具检索 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让动态 MCP 和其他新增工具通过后台 LLM 中文词表自动可被中文检索，同时保持搜索非阻塞、英文检索不变和本地兜底。

**Architecture:** 实时 `tools.catalog(scope)` 仍是唯一目录来源。root 级协调器按 `name + SHA-256 签名` 共享缓存、单飞并发生成中文元数据；Agent 网关同步装饰当前条目并立即搜索，后台完成后再原子落盘。具体向量运行时不属于本期。

**Tech Stack:** Node.js 20+ ESM、node:test、DSH Cordis 服务、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-home-paths`、现有 SettingsFormModel。

**Spec:** `docs/superpowers/specs/2026-11-16-automatic-multilingual-tool-search-design.md`

## Global Constraints

- `tool_search` 不 await LLM，不在搜索调用链写缓存；默认 `autoMetadata=true`，关闭后不读缓存、不写缓存、不调 LLM。
- 缓存只增强检索，不决定工具存在、准入或激活；单个 Agent 缺席不得删除其他 Agent 的共享元数据。
- 不含 CJK 的查询命中集与顺序逐字不变；中文允许新增命中和重排，但既有基准期望工具不得丢失。
- 使用 `dshHomePath()` 和临时 `DSH_HOME` 隔离测试，禁止写真实 `~/.dsh`。
- 不修改 DSH 核心；不实现向量运行时或假配置开关；不提交、推送或发布，生产不做功能测试。
- 保留工作区全部预存改动，禁止 reset/clean；每个行为先 RED 后 GREEN。

## Review Focus

- 未完成或永不 resolve 的模型流：搜索、卸载不得等待；由 Task 2 的可控 Promise/AbortSignal 测试覆盖。
- 同名工具在不同 Agent 有不同描述：不得互相误用或覆盖；由 Task 1 多签名缓存和 Task 2 跨 Agent 测试覆盖。
- 模型返回额外工具、重复名称、非法关键词：不得写入错误条目；由 Task 2 严格解析测试覆盖。
- 两个后台批次同时结束：保存不得整文件覆盖丢数据；由 Task 1 串行合并保存测试覆盖。
- 配置热重载/关闭增强：旧任务不得在新代次继续写入；由 Task 4 生命周期和开关测试覆盖。

---

### Task 1: 内容签名与多版本元数据缓存

**Files:**
- Create: `lib/search-metadata.js`
- Create: `tests/search-metadata.test.js`

**Interfaces:**
- Produces: `METADATA_PROMPT_VERSION`、`metadataSignature(name, description) -> string`、`class MetadataStore`。
- `new MetadataStore({ file, logger, now })`；`load()` 容错同步读取；`get(name, signature)` 返回 `{cnSummary, cnKeywords}` 或 `undefined`。
- `put({name, signature, cnSummary, cnKeywords})` 只更新内存；`save()` 串行读-合并-写；`prune()` 惰性回收 30 天未见的变体。
- 后续任务只通过 `get/put/save/prune` 使用缓存，不读取其内部 Map。

- [ ] **Step 1: 写签名、合法读取和多版本共存失败测试**

断言相同输入签名稳定、名称/描述/提示版本任一变化签名不同；同名两个签名可同时 `get`；损坏 JSON、错误字段类型、超长/超量关键词安全丢弃；`get` 不返回过期签名之外的数据。

- [ ] **Step 2: 运行测试确认 RED**

Run: `node --test tests/search-metadata.test.js`
Expected: 因模块或导出不存在而 FAIL。

- [ ] **Step 3: 实现 `search-metadata.js`**

用 `node:crypto` SHA-256，输入为 `METADATA_PROMPT_VERSION + "\0" + name + "\0" + normalizedDescription`。缓存采用 `tools[name].variants[signature]`；校验所有外部数据，保存使用唯一临时文件和原子 rename。

- [ ] **Step 4: 写并发保存与回收失败测试**

用两个交错保存/磁盘预存变体验证最终文件不丢条目；以注入 `now` 验证 30 天回收。保存前重读磁盘并合并，root 内保存 Promise 串行化。

- [ ] **Step 5: 运行缓存测试和既有目录测试**

Run: `node --test tests/search-metadata.test.js tests/catalog.test.js`
Expected: PASS，既有目录测试不变红。

### Task 2: LLM 解析、后台生成与跨 Agent 单飞

**Files:**
- Create: `lib/metadata-generator.js`
- Create: `lib/metadata-coordinator.js`
- Create: `tests/metadata-generator.test.js`
- Create: `tests/metadata-coordinator.test.js`
- Test: `tests/search-metadata.test.js`

**Interfaces:**
- Consumes: Task 1 的 `MetadataStore`、`metadataSignature`。
- Produces: `parseMetadata(text, expected) -> Array`；`generateMetadata({ctx, agent, tools, signal}) -> Promise<Array>`。
- `tools` 元素为 `{name, signature, description}`；生成结果为 `{name, signature, cnSummary, cnKeywords}`。
- Produces: `class MetadataCoordinator({store, logger})`；`resolveEntries(entries, {ctx, agent})` 同步返回附加有效 `cnSummary/cnKeywords` 的新数组并调度后台任务；`idle()` 仅供测试等待当前队列；`dispose()` 取消并失效旧代次。

- [ ] **Step 1: 写严格解析和真实流读取失败测试**

覆盖代码块外 JSON、额外/未知工具名、重复名称、错误签名、缺字段、非字符串关键词；`generateMetadata` 使用当前 `session.requestHeader().config` 路由、内容块数组、低温及 `BlockAssembler` 读取文本。非法条目不得部分写入。

- [ ] **Step 2: 运行解析测试确认 RED**

Run: `node --test tests/metadata-generator.test.js`
Expected: 因模块或导出不存在而 FAIL。

- [ ] **Step 3: 实现 `metadata-generator.js`**

复用旧 `183e682:lib/translator.js` 的 DSH 流式调用先例，但只生成 `cnSummary/cnKeywords`，并绑定调用方给出的签名。每批最多 30 个工具由协调器负责。

- [ ] **Step 4: 写异步非阻塞和单飞失败测试**

用可控未完成流验证 `resolveEntries` 同步返回；连续搜索和两个 Agent 的相同签名只调用一次模型；不同签名可共存；完成后缓存可 `get`，调用 `idle()` 后结果落盘。

- [ ] **Step 5: 写失败、退避和卸载失败测试**

覆盖流错误、模型路由/llm 缺失、AbortSignal、卸载后迟到结果、日志去重；不得出现 unhandledRejection，失败不产生成功缓存，后续重试受有界退避限制。并发批次上限为 2。

- [ ] **Step 6: 实现最小协调器并运行测试**

Run: `node --test tests/metadata-generator.test.js tests/metadata-coordinator.test.js tests/search-metadata.test.js`
Expected: PASS；所有模型 Promise 均由后台完整捕获。

### Task 3: 中文动态召回与英文不变性

**Files:**
- Modify: `lib/tool-catalog.js:82-313`
- Modify: `index.js:137-235`
- Modify: `tests/catalog.test.js`
- Create: `tests/search-dynamic-metadata.test.js`
- Modify: `tests/search-english.test.js`
- Modify: `tests/search-english-invariance.test.js`

**Interfaces:**
- Consumes: Task 2 `MetadataCoordinator.resolveEntries(entries, {ctx, agent})`。
- 目录条目扩展为可选 `{name, description, cnSummary?, cnKeywords?}`；`matchEntries(entries, query)` 的既有调用方保持兼容。
- `installOnAgent(ctx, config, {agent, metadataCoordinator?})`；无协调器时完全走旧本地路径。

- [ ] **Step 1: 写微博 MCP 的 RED 回归**

同一 `{name:"mcp__weibo__weibo_post_status", description:"Post a new status to Weibo."}`：无元数据时 `发微博/发布微博/微博` 为空；带 `cnKeywords:["发微博","发布微博","发博文"]` 和中文摘要时命中。另一个动态工具用生成关键词验证无需静态词表改码。

- [ ] **Step 2: 运行动态检索测试确认 RED**

Run: `node --test tests/search-dynamic-metadata.test.js`
Expected: 带元数据的中文查询仍 FAIL。

- [ ] **Step 3: 实现中文元数据匹配与稳定排序**

仅 CJK 路径消费 `cnSummary/cnKeywords`；关键词整段/整词优先于摘要子串，同分按名称。英文路径不得读取这些字段。

- [ ] **Step 4: 更新中文结果契约测试并保留召回下界**

把要求旧中文完整集合/顺序逐字相同的断言改为：既有 40 条和 47 条期望工具仍命中，新增动态命中允许重排。不得删除英文不变性或降低 holdout 期望。

- [ ] **Step 5: 接入真实 `tool_search` 并验证异步返回**

在 `execute` 构造实时排序条目后调用可选 `metadataCoordinator.resolveEntries`；返回值直接用于现有匹配/分页。用假协调器验证实时条目和 `{ctx,agent}` 被传递，无协调器行为不变。

- [ ] **Step 6: 运行全部检索测试**

Run: `node --test tests/catalog.test.js tests/catalog-baseline.test.js tests/search-dynamic-metadata.test.js tests/search-english.test.js tests/search-english-invariance.test.js tests/search-holdout.test.js tests/integration.test.js`
Expected: PASS；微博中文命中，英文结果逐项不变。

### Task 4: root 生命周期、配置和设置页

**Files:**
- Modify: `index.js:83-108,329-560`
- Modify: `lib/catalog.js`
- Modify: `client.js`
- Modify: `cordis.patch.yml`
- Modify: `package.json`
- Modify: `tests/catalog.test.js`
- Modify: `tests/client.test.js`
- Modify: `tests/lifecycle.test.js`
- Modify: `tests/integration.test.js`

**Interfaces:**
- Consumes: Task 1–3 的 store/coordinator 和可选 `installOnAgent` 参数。
- `readConfig(config) -> {enabled:boolean, autoMetadata:boolean}`；Config/YAML/UI 默认 `autoMetadata=true`，`enabled` 默认仍为 false。
- root `apply` 在启用且 `autoMetadata=true` 时创建 store/coordinator；root `inject` 不增加 llm。

- [ ] **Step 1: 写配置、关闭行为和 peer 声明失败测试**

覆盖 volatile/普通配置、缺省 true、显式 false；false 时缓存和 llm 抛错桩零访问。`package.json` 恢复兼容范围内的 `@deepseek-ai/dsh-llm` 与 `@deepseek-ai/dsh-home-paths` peer 声明。

- [ ] **Step 2: 写 root 生命周期失败测试**

`apply` 创建的协调器传给每个 Agent；HMR/dispose 取消在途任务并阻止旧代次写入；不新增必需 inject，缺 llm 的现有 Context 仍可启动。直接 `installOnAgent` 不传协调器时旧零 LLM 测试继续有效。

- [ ] **Step 3: 实现 root 接线与配置**

由 `dshHomePath()` 构造 `storages/tool-registry/search-metadata.json`；仅 autoMetadata=true 时实例化/加载 store。所有初始化和卸载错误按现有 fail-open 日志契约处理。

- [ ] **Step 4: 写设置页双字段失败测试**

断言 `FIELD_ORDER=["enabled","autoMetadata"]`、两个 spec 同属一个 SettingsFormModel、一次完整快照保存；摘要区分「已启用，自动中文词表」和「已启用，仅本地检索」。保持现有紧凑尺寸。

- [ ] **Step 5: 实现 UI 与 YAML 默认值**

复用现有布尔 spec、投影、开关渲染和单批保存模式；不新增向量配置或数值输入。

- [ ] **Step 6: 运行生命周期、配置和客户端测试**

Run: `node --test tests/catalog.test.js tests/client.test.js tests/lifecycle.test.js tests/scope-conflict.test.js tests/own-admission.test.js tests/integration.test.js`
Expected: PASS，无未处理拒绝和真实 home 写入。

### Task 5: 文档、全量回归与隔离真实链路

**Files:**
- Modify: `README.md`
- Modify: `index.js` 模块注释
- Modify: `docs/superpowers/specs/2026-11-14-llm-free-catalog-design.md` 历史说明
- Modify: `docs/superpowers/specs/2026-11-16-automatic-multilingual-tool-search-design.md` 实施状态/偏差
- Test: `tests/*.test.js`

**Interfaces:**
- Consumes: Task 1–4 全部公开行为。
- Produces: 可审计的测试数字、隔离验证记录和待发布工作区；不生成生产发布物。

- [ ] **Step 1: 更新产品口径与旧注释**

把「零 LLM/无缓存」改为「搜索热路径零等待；autoMetadata=false 完全本地」，说明缓存路径、后台生成、跨 Agent 语义、英文不变性和中文冷启动窗口。

- [ ] **Step 2: 运行标准全量测试**

Run: `npm test`
Expected: 全部 PASS；记录实际总数，不沿用 333。

- [ ] **Step 3: 运行严格未处理拒绝检查**

Run: `node --unhandled-rejections=strict --test tests/*.test.js`
Expected: 全部 PASS，无后台 Promise 泄漏。

- [ ] **Step 4: 在临时 DSH_HOME 做真实模型隔离验收**

验证微博 MCP 首次搜索不等待、后台真实模型产出合法词表、后续 `发微博` 命中、激活与 mock 执行成功；不向生产微博发帖，不创建生产测试会话。记录模型路由、实测耗时、调用次数和缓存路径。

- [ ] **Step 5: 审查工作区并停止**

Run: `git status --short` 与 `git diff --check`
Expected: 无空白错误；只保留本任务源码/测试/文档和预存改动，无临时日志、缓存或测试产物。发布生产等待用户另行确认。
