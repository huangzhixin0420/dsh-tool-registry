# 中文分词检索与签名兜底 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让中文及中英混写查询通过本地分词稳定召回工具，并在描述签名变化时用同名最近词表临时兜底。

**Architecture:** 新增唯一的 `segmentit` 同步适配层，`tool-catalog` 在保留整段匹配的同时增加确定性 token 覆盖匹配。`MetadataStore` 提供同名最近变体只读查询，协调器按「当前签名优先、旧变体兜底但仍调度当前签名生成」装饰实时目录。

**Tech Stack:** Node.js >=20.18、ESM、node:test、segmentit 2.0.3、现有 english-lexicon/static-lexicon。

**Spec:** `docs/superpowers/specs/2026-11-17-chinese-tokenized-search-design.md`

## Global Constraints

- 源码只改 `/Users/leo/Development/dsh-tool-registry`；测试只在 `/Users/leo/Development/dsh-tool-registry-task2-copy` 运行。
- 不在源码仓安装依赖。隔离副本可用 `pnpm add --save-exact --lockfile=false segmentit@2.0.3` 安装已批准的新依赖；禁止 `npm install`。
- 不引入向量模型、在线分词或额外 LLM 调用；搜索热路径不等待模型或写盘。
- 非 CJK 英文及空查询结果保持逐字不变，英文路径不得读取 `cnSummary/cnKeywords`。
- 不提交、不推送、不发 npm registry、不自动部署生产；保留全部未提交基线，不 reset、不 clean。
- 每个实现任务先 RED 后 GREEN；完成后由 fresh reviewer 只读审查。最终生产部署另行确认。

## Review Focus

- 混合查询中拉丁 token 与中文 token 分布在不同字段时仍应召回，且不能读取英文专用路径禁止的元数据。
- 短查询漏掉任一有效 token 时不得命中；长查询只有泛词或摘要弱命中时不得进入结果。
- 分词器抛错、返回非法形状或单字/停用词查询必须安全降级，不得让搜索 reject 或召回整份目录。
- 旧签名兜底不得阻止当前签名后台生成，不得刷新旧变体 `lastSeen`，当前签名一旦出现必须立即优先。
- 同名工具描述被实质改写时旧词表只能影响召回，不能改写描述、激活状态或执行权。

---

### Task 1: 本地混合分词适配层

**Files:**
- Create: `lib/chinese-lexicon.js`
- Create: `tests/chinese-lexicon.test.js`
- Modify: `package.json`

**Interfaces:**
- Consumes: `contentTokens(text): string[]` from `lib/english-lexicon.js`；`segmentit@2.0.3`。
- Produces: `mixedTokenSequence(text: unknown, segment?: (text: string) => Array<string | {w: string, p?: number}>): string[]`，返回 lowercase、去停用词、保序且未去重的 token；`mixedContentTokens(...): string[]` 返回同一序列的稳定去重版本。拉丁标识符沿用 `contentTokens` 展开，中文使用分词器。`segmentit` 是 CommonJS，必须 default import 后解构 `Segment/useDefault`，读取 `doSegment` 项的 `w`；分词异常或非法返回返回 `[]`，不抛出。

- [ ] **Step 1: 写分词失败测试**

在 `tests/chinese-lexicon.test.js` 固定：
- `mixedContentTokens("weibo 微博")` 同时包含 `weibo`、`微博`。
- `mixedContentTokens("发布微博")` 包含 `发布`、`微博`；`mixedContentTokens("weibo_post")` 包含 `weibo`、`post`。
- `mixedContentTokens("怎么发微博")` 不含 `怎么`，但包含 `发`、`微博`。
- `mixedTokenSequence("发布微博 发布")` 保持 `发布、微博、发布` 的顺序与重复；`mixedContentTokens` 对同一输入稳定去重。
- 空值、标点、纯停用词返回 `[]`。
- 注入返回 `{w:"微博",p:1}` 时读取 `w`；注入抛错及非法返回的 `segment` 时返回 `[]`，不抛出。
- 真实 2.0.3 默认分词器对 `发微博/发布微博/weibo 微博/微博发布` 的输出分别包含 `发/微博`、`发布/微博`、`weibo/微博`、`微博/发布`。

- [ ] **Step 2: 运行测试确认 RED**

Run: `node --test tests/chinese-lexicon.test.js`（隔离副本）
Expected: FAIL，模块 `../lib/chinese-lexicon.js` 不存在。

- [ ] **Step 3: 添加精确依赖并实现适配层**

源码 `package.json` 增加 `"dependencies": { "segmentit": "2.0.3" }`。同步源码与副本后，仅在副本执行 `pnpm add --save-exact --lockfile=false segmentit@2.0.3`。实现 `mixedTokenSequence` 与 `mixedContentTokens`，通用中文停用词至少覆盖「怎么、如何、请、帮我、我想、我要、一下」，不得加入任何工具名或工具专属词。

- [ ] **Step 4: 运行聚焦测试确认 GREEN**

Run: `node --test tests/chinese-lexicon.test.js`
Expected: 全部 PASS，且分词器异常用例无未处理拒绝。

### Task 2: 中文与混合查询 token 召回

**Files:**
- Modify: `lib/tool-catalog.js`
- Modify: `tests/search-dynamic-metadata.test.js`
- Create: `tests/search-chinese-tokenized.test.js`

**Interfaces:**
- Consumes: `mixedTokenSequence()`、`mixedContentTokens()`、`lexiconTerms()`、现有 `nameTokens/contentTokens`。
- Produces: `matchEntries()` 对 CJK/混合查询的新 token 覆盖结果；既有导出签名不变。

- [ ] **Step 1: 写召回与精度失败测试**

以微博工具（name 含 `weibo`，description 为英文）和动态关键词 `["发微博", "发布微博", "获取微博热搜"]` 固定：
- `weibo 微博`、`微博 发`、`微博发布`、`怎么发微博` 均召回微博工具。
- 拉丁 token 只命中名称、中文 token 只命中关键词时也允许合并覆盖。
- 所有查询均要求名称/静态别名/动态关键词至少一个字段有 token 强命中，摘要-only 不得单独召回。
- 2–4 个有效 token 的短查询必须全覆盖；少一个有效 token 不得命中。
- 超过 4 个有效 token 的长查询覆盖率必须 `>=0.6`；只有摘要弱命中不得召回。
- 连续 token 短语排在非连续全覆盖之前；单字 CJK 查询不启用新 token 扩展；分词异常逐条回退到旧整段结果；同分按名称排序且输入乱序不改变结果。

- [ ] **Step 2: 运行测试确认 RED**

Run: `node --test tests/search-chinese-tokenized.test.js tests/search-dynamic-metadata.test.js`
Expected: 新增混合/换序/覆盖断言 FAIL，既有测试保持原结果。

- [ ] **Step 3: 实现确定性 token 覆盖匹配**

在 `matchChineseEntries` 外只计算一次查询 token 序列。保留现有 `CJK_LOCAL_SCORE/CJK_ALIAS_SCORE/CJK_KEYWORD_SCORE/CJK_SUMMARY_SCORE` 与精确/整段逻辑；新增 token 分数不高于关键词整段命中，并用保序序列区分连续短语与非连续覆盖。每个工具分别构造名称、英文描述、静态别名、动态关键词、摘要 token 集，按上述强字段与覆盖阈值准入。任何分词异常只影响该次增强，保留旧本地命中。

- [ ] **Step 4: 验证中文聚焦及英文不变性**

Run: `node --test tests/search-chinese-tokenized.test.js tests/search-dynamic-metadata.test.js tests/search-english-invariance.test.js tests/search-english.test.js`
Expected: 全部 PASS；非 CJK 查询的命中集合与顺序不变，`cn*` throwing getter 零读取。

### Task 3: 同名最近词表临时兜底

**Files:**
- Modify: `lib/search-metadata.js`
- Modify: `lib/metadata-coordinator.js`
- Modify: `tests/search-metadata.test.js`
- Modify: `tests/metadata-coordinator.test.js`
- Modify: `tests/search-dynamic-metadata.test.js`

**Interfaces:**
- Consumes: 现有多版本 Map、`lastSeen`、当前签名调度逻辑。
- Produces: `MetadataStore.getLatest(name: string): {cnSummary: string, cnKeywords: string[]} | undefined`，不刷新任何时间；协调器内部能区分当前签名命中与旧变体兜底。

- [ ] **Step 1: 写缓存与协调器失败测试**

固定：
- 同名两个变体时 `getLatest()` 返回 `lastSeen` 较新的防御性拷贝；不存在或非法名字返回 `undefined`。
- 调用 `getLatest()` 前后变体 `lastSeen` 不变，过期回收语义不变。
- 当前签名 miss、旧变体存在时，`resolveEntries()` 同步附加旧词表，同时把当前签名排入后台生成。
- 当前签名命中时优先当前词表且不重复排队；当前签名生成后立即可读并覆盖旧兜底。
- 旧词表不得改变实时 description、工具存在、激活或执行权。

- [ ] **Step 2: 运行测试确认 RED**

Run: `node --test tests/search-metadata.test.js tests/metadata-coordinator.test.js tests/search-dynamic-metadata.test.js`
Expected: `getLatest is not a function` 或「旧词表存在但未调度当前签名」断言 FAIL。

- [ ] **Step 3: 实现最近变体查询与双状态装饰**

实现 `getLatest()`，按 `lastSeen` 选择并在并列时保持确定性。协调器先 `get(name,currentSignature)`，miss 时 `getLatest(name)`；只有当前签名命中才跳过生成，旧兜底仍执行现有 pending/running/retry 单飞判断。

- [ ] **Step 4: 运行缓存与检索测试确认 GREEN**

Run: `node --test tests/search-metadata.test.js tests/metadata-coordinator.test.js tests/search-dynamic-metadata.test.js tests/lifecycle.test.js`
Expected: 全部 PASS；旧变体时间未刷新，当前签名优先生效，卸载与 autoMetadata=false 零访问契约不变。

### Task 4: 文档、全量回归与审查

**Files:**
- Modify: `README.md`
- Modify: `index.js`（只更新匹配行为注释）
- Modify: `lib/tool-catalog.js` 模块注释
- Modify: `lib/search-metadata.js` 模块注释
- Modify: `lib/metadata-coordinator.js` 模块注释

**Interfaces:**
- Consumes: Task 1–3 最终行为。
- Produces: 可审查、可独立验收的完整工作区；不包含生产部署。

- [ ] **Step 1: 更新文档与注释**

说明本地分词、混合查询覆盖规则、同名最近变体兜底及「当前签名始终优先」。删除「只做整段子串」「其他签名绝不返回」等旧口径；不篡改历史设计记录。

- [ ] **Step 2: 同步源码与隔离副本并全量验证**

Run: `npm test`
Expected: 全部 PASS，0 fail。
Run: `node --unhandled-rejections=strict --test tests/*.test.js`
Expected: 全部 PASS，0 fail、0 unhandled rejection。
Run: `git diff --check`（源码仓）
Expected: 无输出、exit 0。

- [ ] **Step 3: fresh-context 审查**

提供完整工作区快照、设计、计划、测试输出和 deferred minors。Critical/Important 必须按 TDD 修复并重跑双模式全量；Minor 记录台账，不擅自扩大范围。生产部署仍需用户单独确认。
