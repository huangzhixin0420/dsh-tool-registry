# dsh-tool-registry 纯本地目录 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 保留 restrict 按需准入，删除 tool_search 热路径中的 LLM 翻译、缓存和复杂打分，并修复 executor、resume 与准入异常边界。

**Architecture:** `ShadowRegistry` 继续只门控继承层；Agent 生命周期管理保留。目录始终从实时继承层生成，`tool_search` 以固定 160 字符单行描述和 offset/limit 分页返回，模型直接完成语义选择；只有 40 条基准不达标才加入静态双语词表。

**Tech Stack:** Node.js >=20.18、ES modules、node:test、Cordis、DSH 0.2.2-rc.1 兼容段、Schemastery。

**Spec:** `docs/superpowers/specs/2026-11-14-llm-free-catalog-design.md`

## Global Constraints

- 保留现有全部未提交修复，不回退、不覆盖、不创建提交或公开release。
- 不改 DSH 核心或其他插件，不恢复同名影子代理，不把准入描述成安全边界。
- 每个行为变化先取得对应 RED，再最小实现至 GREEN；共享 `index.js` 的任务顺序执行。
- 所有功能验证使用隔离 DSH home/profile；生产只做部署后的进程与 HTTP 健康检查。
- 最终配置只保留真实有效字段；默认 `enabled=false` 不变。
- 最终 `tool_search` 不调用 LLM、不读或写目录缓存、不创建 timer/shared task。
- 最终版本从 0.1.6 向前升，禁止覆盖任何同版本 artifact。

## Review Focus

- 动态新增、消失或改名的继承层工具：目录必须实时准确，过期激活名不得让 restrict 抛错；Task 2/4 测试。
- own 层与继承层同名、双向注册顺序：不得撞名，own 层近者覆盖；Task 2 保留并运行现有冲突测试。
- `offset/limit` 为负数、小数、NaN、超大值以及描述含换行/Unicode：必须规范化且输出单行；Task 4 测试。
- resume 历史中包含已消失工具或第三方 executor：恢复不得让会话创建失败或静默替换 executor；Task 3 测试。
- 中文查询与无词表动态工具：不得触发 LLM；目录直出不达标时才走静态词表，动态工具英文可发现；Task 4 测试。

---

### Task 1: 固定基线与检索验收数据

**Files:**
- Create: `tests/fixtures/catalog-queries.json`
- Create: `tests/catalog-baseline.test.js`
- Create: `.superpowers/sdd/2026-11-14-llm-free-catalog/llm-free-evidence/`

**Interfaces:**
- Consumes: 当前 `tool_search` 行为和 README 的 40 条查询结果。
- Produces: fixture 数组 `{query: string, expected: string[]}`；后续目录直出使用同一 fixture 与同一真实工具集。

- [ ] **Step 1: 恢复或重建基准**
  从既有 SDD 证据恢复 40 条查询及期望工具；不能完整恢复时基于同一真实工具集重建 40 条并在证据中明确“重建基准”，不得伪称恢复原数据。

- [ ] **Step 2: 写基线校验测试**
  校验 fixture 恰有 40 条、query 非空、expected 至少一个名字且无重复；该测试只验证数据完整性。

- [ ] **Step 3: 运行基线并保存证据**
  Run: `node --test tests/catalog-baseline.test.js`
  Expected: PASS。记录当前实现的 Top1/Top3、工具数和输出口径；真实模型选择流程使用隔离环境，不连接生产 3080。

- [ ] **Step 4: 全量回归**
  Run: `npm test && node --test --unhandled-rejections=strict tests/*.test.js`
  Expected: 原 131 项加新增数据校验全部通过。

### Task 2: 准入异常恢复与依赖清理

**Files:**
- Modify: `lib/shadow.js`
- Modify: `package.json`
- Modify: `index.js`
- Test: `tests/scope-conflict.test.js`

**Interfaces:**
- Consumes: `ShadowRegistry.sync(ctx)`、`activated`、`restrictableNames`。
- Produces: `sync(ctx)` 仍返回 `{allow: string[]}`；失败时恢复旧 allow，恢复失败则撤清本插件限制并抛出供网关回退。

- [ ] **Step 1: 写失败测试**
  模拟新 `restrict()` 抛错，断言旧 restriction 仍有效；再模拟恢复也抛错，断言本插件 effect 不残留且错误可观察。补 `@deepseek-ai/dsh-scope` 为直接 peer 的 manifest 断言。删除 `memoryEntries` 与 `CatalogStore.list()/has()` 前先以静态引用测试/搜索证明无消费者。

- [ ] **Step 2: 运行 RED**
  Run: `node --test tests/scope-conflict.test.js`
  Expected: 新增异常用例 FAIL，旧限制当前已被撤除。

- [ ] **Step 3: 最小实现**
  在 `sync()` 中先算 allow，再撤旧/下新；捕获失败并恢复旧 allow。恢复失败时按设计完整撤除本插件限制，禁止留下半残状态。补直接 peer，删除已证明无消费者的死代码，不做额外重构。

- [ ] **Step 4: 运行 GREEN 与全量回归**
  Run: `node --test tests/scope-conflict.test.js && npm test && node --test --unhandled-rejections=strict tests/*.test.js`
  Expected: 全绿；own 层豁免和双向注册测试保持通过。

### Task 3: executor 自动检测与 resume 激活恢复

**Files:**
- Create: `lib/executor.js`
- Create: `lib/activation-history.js`
- Modify: `index.js`
- Test: `tests/executor.test.js`
- Test: `tests/lifecycle.test.js`

**Interfaces:**
- Consumes: 当前 `NativeToolExecutor` delegate、`ctx.tools` executor 选择链、Agent session 可读历史。
- Produces: `installExecutor(ctx, logger)` 返回精确 disposer 或空操作；`restoreActivated(agent, activated, isManaged)` 同步/异步形态由 spike 决定，但只把仍存在且受管的名字加入集合。

- [ ] **Step 1: 做两个隔离 spike 并保存证据**
  确认无 delegate 时 native 与 PTC root executor 的实际行为；确认 resume 历史里工具调用名的可靠数据源。不得读生产会话做测试。owners 是否对应真实双实例场景也一并验证，无证据则保留。

- [ ] **Step 2: 写失败测试**
  覆盖：已有第三方 executor 时不安装 delegate且不改变其调用；无 executor 时按 spike 的最小必要路径保证目录工具执行；resume 恢复历史已用工具；已消失名字被忽略；历史读取失败只警告，不阻断创建。

- [ ] **Step 3: 运行 RED**
  Run: `node --test tests/executor.test.js tests/lifecycle.test.js`
  Expected: 新 executor/resume 用例按对应缺陷 FAIL。

- [ ] **Step 4: 最小实现**
  将 executor 安装移到 `lib/executor.js`，默认不接管第三方 executor。用 spike 证实的公开/稳定数据源恢复 activated，再执行准入 sync；任何恢复异常降级并记录，不让 resume 失败。

- [ ] **Step 5: 运行 GREEN 与全量回归**
  Run: `node --test tests/executor.test.js tests/lifecycle.test.js && npm test && node --test --unhandled-rejections=strict tests/*.test.js`
  Expected: 全绿，无未处理拒绝。

### Task 4: 纯本地目录、分页与删除在线翻译链

**Files:**
- Modify: `lib/catalog.js`
- Create: `lib/tool-catalog.js`
- Modify: `index.js`
- Delete after references are removed: `lib/translator.js`, `lib/catalog-store.js`, `lib/indexer.js`
- Test: `tests/integration.test.js`, `tests/gateway.test.js`, `tests/catalog-baseline.test.js`
- Conditional create: `lib/static-lexicon.js`

**Interfaces:**
- Consumes: `ShadowRegistry.catalogTools(): Map<string,string>`、Task 3 的 activated 恢复。
- Produces: `readConfig()` 最终返回 `{enabled:boolean}`；`catalogPage(live, activated, args)` 返回 `{hits,total,offset,nextOffset}`，hit 为 `{name,description,activated}`。

- [ ] **Step 1: 写本地目录失败测试**
  固定默认 `offset=0`、`limit=30`，limit 仅接受整数并夹到 1–50，offset 为非负整数；`nextOffset` 为下一页偏移或 null。描述换行归一并固定最多 160 字符；冷目录、动态新增工具、中文查询全程 LLM 调用数为 0。删除 `reindex/names/indexed/timeoutMs` 的契约断言。

- [ ] **Step 2: 运行 RED**
  Run: `node --test tests/integration.test.js tests/catalog-baseline.test.js`
  Expected: 新分页、纯本地和无缓存断言 FAIL。

- [ ] **Step 3: 实现目录直出**
  `tool_search` 每次从实时继承层构造条目。空查询按名称稳定排序分页；非空查询只做名称/英文描述的本地匹配，无命中时提示用空查询浏览目录。输出不再含 `indexed`、翻译 notice 或重建设置。删除 LLM 翻译、缓存、单飞、取消竞速、reindex 及相关 import/状态。

- [ ] **Step 4: 跑 40 条目录直出基准**
  用 Task 1 的同一隔离模型和真实工具集，让模型看紧凑目录并选择工具。目标 40/40 正确选择；保存实际结果。达不到才实现 `static-lexicon.js`：仅增强内置工具中文检索，动态工具保留英文兜底，然后重跑至达标。

- [ ] **Step 5: 运行 GREEN 与全量回归**
  Run: `npm test && node --test --unhandled-rejections=strict tests/*.test.js`
  Expected: 全绿；测试总数按删除无效机制后的真实数量更新，不追求沿用 131。

### Task 5: 设置页、文档与发布契约

**Files:**
- Modify: `client.js`
- Modify: `cordis.patch.yml`
- Modify: `README.md`
- Modify: `package.json`
- Modify: `docs/superpowers/specs/2026-11-14-llm-free-catalog-design.md`（仅记录实际实施偏差）

**Interfaces:**
- Consumes: Task 4 的 `{enabled}` 配置和最终工具 schema。
- Produces: 仅 enabled 的设置页；README 与最终行为、测试数量、own 层边界和部署方式一致。

- [ ] **Step 1: 更新设置页测试并验证 RED**
  断言只提交 enabled，不再出现 autoTranslate/summaryLength/defaultLimit 常量、字段或保存 op。

- [ ] **Step 2: 精简实现**
  删除无效设置字段和数值解析代码，保留现有 SettingsFormModel 保存/乐观锁模式；服务端配置兼容旧 YAML 中残留字段但不展示、不使用它们。

- [ ] **Step 3: 更新文档和版本**
  README 删除在线翻译、缓存、旧 limit/reindex 说明，记录新的分页、纯本地目录、executor/resume 和 own 层语义。最终代码冻结后将版本升为 0.2.0；不再在同版本打包后改包内文件。

- [ ] **Step 4: 全量验证**
  Run: `npm test && node --test --unhandled-rejections=strict tests/*.test.js`
  Expected: 全绿；`git status --short` 只包含本任务与此前预期改动。

### Task 6: 隔离端到端、独立审查与部署

**Files:**
- Create: `.superpowers/sdd/2026-11-14-llm-free-catalog/llm-free-final/`
- Modify: `.superpowers/sdd/2026-11-14-llm-free-catalog/progress.md`
- Deploy artifact: `/Users/leo/.dsh/packages/dsh-tool-registry-0.2.0.tgz`

**Interfaces:**
- Consumes: 0.2.0 冻结工作树及全部测试。
- Produces: 固定 tarball、三方一致性证据、隔离 E2E 和生产健康证据。

- [ ] **Step 1: 隔离 E2E**
  验证空查询浏览/翻页、模型选择、激活后执行、动态工具、own 层 Team 共存、双向注册、resume、HMR、dispose、executor/PTC 和零 LLM 目录调用。任何失败回到所属任务修复，不直接部署。

- [ ] **Step 2: 独立全量审查**
  审查 spec 覆盖、被删除机制无残留、测试真实性、目录质量基准、生命周期与 executor 回归；Critical/Important 修复后再交付。

- [ ] **Step 3: 主流程最终验证**
  Run: `npm test && node --test --unhandled-rejections=strict tests/*.test.js && git status --short`
  Expected: 全绿，工作树无测试垃圾文件。

- [ ] **Step 4: 打包与部署**
  确认 0.2.0 artifact 不存在后打包；核对仓库/tarball/生产副本全部包内文件 sha256 一致，再用 `dsh plugin --profile web add` 安装。保持 enabled=true 且本插件不在 HMR roots。

- [ ] **Step 5: 生产健康检查**
  仅在安装和一致性核对成功后一次受控重启；记录 PID、last exit、3080 HTTP 401 和开发目录句柄 0。不得在生产创建会话或调用工具。返回版本、hash、测试/基准数字及未做生产功能测试的边界。
