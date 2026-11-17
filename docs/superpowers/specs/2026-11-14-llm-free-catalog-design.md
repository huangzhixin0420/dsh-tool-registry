# dsh-tool-registry 纯本地目录改造设计

日期：2026-11-14  
状态：**历史设计（已由 2026-11-16 自动多语言检索设计取代口径；本文保留决策档案）**  
当前口径：搜索热路径零等待；`autoMetadata=false` 完全本地。默认后台生成中文检索
元数据，缓存于 `$DSH_HOME/storages/tool-registry/search-metadata.json`，跨 Agent
按 `name + signature` 单飞，英文检索逐字不变，中文存在首次搜索到后续搜索的冷启动
窗口；详见 `2026-11-16-automatic-multilingual-tool-search-design.md`。

## 意图

保留工具按需加载带来的 token 与工具选择干扰优化，消除 `tool_search` 热路径中的 LLM 调用及其翻译、缓存、单飞、超时和取消复杂度。插件不是权限安全边界。

## 目标

- 保留 `restrict` 准入、两个目录工具和现有 Agent 生命周期契约。
- `tool_search` 在搜索热路径不等待 LLM、不调用模型翻译、不写缓存；当时的纯本地
  目录实现不创建计时器或共享任务。
  > 历史口径：这是 0.2.x 删除在线翻译链后的目标。0.3.1 的自动多语言检索把
  > 「不写缓存/不调用 LLM」收窄为搜索热路径零等待 + `autoMetadata=false` 完全本地；
  > 默认开启时模型与缓存只存在于后台增强链路，见新设计与本文顶部的当前口径。
- 优先让调用方模型从紧凑目录直接做语义选择；检索质量不足时才增加静态双语词表。
- 修复 executor/PTC 隐性冲突、resume 激活状态缺失、准入刷新 fail-open 和直接依赖声明。
- 保持生产与开发目录解耦，不在生产环境做功能测试。

## 非目标与反目标

- 不修改 DSH 核心或其他插件。
- 不恢复同名影子代理，不调整全局工具权限模型。
- 不追求把 Agent own 层工具纳入门控；DSH 原生语义明确豁免该层。
  > 历史边界：这是 0.2.x 纯本地目录改造的范围，按当时上游 DSH 的 restriction 语义成立。0.3.0 的统一准入已由 Task 1 定制核心 `catalog(scope)` 与 `includeOwn: true` 解除；当前行为以 `2026-11-14-unified-tool-admission.md` 为准。
- 不用另一套复杂同步检索服务替换被删除的 LLM 流水线。
  > 历史边界：0.3.1 增加了可选的**后台**异步生成与独立缓存，但搜索热路径仍不等待；
  > `autoMetadata=false` 时整条增强链（含路径解析与缓存读写）零访问。
- 不在本次提交、推送或公开发布。

## 已确认约束

- DSH `when` 无法补挂到第三方已注册工具；`deferLoading` 不减少初始工具声明，因此插件仍需提供目录和激活能力。
- `restrict` 只掩蔽继承层；own 层工具始终可见可调，同名时 own 层近者覆盖。
  > 历史约束：仅适用于 0.2.x 上游 `restrict()`。0.3.0 起定制核心的 `includeOwn: true` 已统一门控 own 层。
- `tools/change` 会同步触发，restriction 回调中不得再次 `restrict`。
- 生产 profile 使用固定 tarball，不允许恢复开发目录 HMR 直链。
- 本次改造开工时的完整测试基线为 131/131（历史口径，仅作对照）。

## 已考虑路线

- A：保留在线翻译并继续加固。改动较小，但保留主要事故面，拒绝。
- B：检索完全去 LLM。保留必要准入与生命周期，删除在线翻译链，采用纯本地目录，选用。
- C：退役插件并等待上游。当前原生机制覆盖不了目标，不可行。

## 目标结构

### 准入

保留当前 `lib/shadow.js` 的原生 restriction 方案。刷新前计算合法 allow 集；异常时不得留下“旧限制已撤、新限制未下”的半残状态。卸载只撤本实例 effect，不影响其他插件。

### 生命周期

保留 Agent 补装、去重、closed/releasing、HMR/resume 和失败完整回退。若 spike 证明同一 root 双实例不可能，可删除 owners；否则保留并记录证据。

### 目录与检索

目录始终从当前**继承层**（Agent 的父 scope → preset → … → global）枚举，
缓存或词表只能增强，不能决定工具是否存在。**own 层（Agent 自己那层）的工具
常驻可见可调、无需激活，也不进目录**——DSH 原生语义豁免该层，本插件不门控、
不管理它们。首选输出紧凑目录，让调用方模型直接理解英文名称和描述并选择工具。

> 历史边界（0.3.0 更正）：上面的 own 层豁免仅描述 0.2.x 行为。统一准入后目录来自
> `tools.catalog(scope)` 注册全集（含 own 层），own 工具同样检索、激活后才可用，
> 见 `2026-11-14-unified-tool-admission.md`。

实施先用既有 40 条查询基准和隔离真实模型流程比较目录直出与当前实现。目录直出达不到正确选择要求时，增加随包静态双语词表和精简本地排序；动态工具仍保留英文原描述兜底。不得重新引入运行时 LLM 调用。

> **0.2.1 补充**：上述「隔离模型比较」只能证明**模型看目录后能选对工具**，不能证明
> `tool_search` 的中文检索命中——两者口径不同，实施时曾把前者当作后者的验收依据，
> 导致中文检索 0/40 仍被判为达标。0.2.1 起检索质量必须用**真实匹配路径**
> （`matchEntries` + 真实目录条目 + 40 条查询逐条断言）度量，隔离模型流程只作为
> 附加的端到端证据。

`reindex`、`names` 和翻译相关配置随在线翻译链删除。`limit` 统一为明确、有限的分页语义，不再保留配置值夹 30 而单次调用无上限的矛盾。

### 激活与恢复

`activated` 仍是每个 Agent 的核心可变状态。resume 时优先从可读取的会话历史恢复已使用工具；先 spike 验证 DSH 数据源，不能可靠读取时采用明确、可测试的降级，不伪造恢复成功。

### executor

不再无条件覆盖执行器。检测当前 root/scope 执行路径：原生执行已可用时不安装 delegate；确需 native delegate 时保持显式。检测 PTC 或其他执行器冲突并给出可观察警告，不静默改变语义。

### 配置与界面

最终只保留真实有效的配置。删除 `autoTranslate`、`summaryLength`、`defaultLimit` 及其设置页代码；`enabled` 保留。executor 若确实需要用户选择，再增加一个语义明确的配置，否则自动检测。

## 错误处理与降级

- 目录检索应为同步本地操作，不再存在翻译超时、取消或 LLM 503。
- 未知名称激活继续返回 `unknown`。
- 词表缺失（若采用）只降级英文，不得隐藏工具。
- 网关安装失败完整回退，不留半残限制或 executor。
- 记录无法可靠恢复 resume 激活状态等剩余边界。

## 验证

- 每个行为变更先写回归测试并取得 RED，再最小实现至 GREEN。
- 保留 gateway、scope-conflict、lifecycle 核心覆盖；删除只验证被移除机制的测试。
- 完整运行 `npm test` 与严格未处理拒绝模式。
- 隔离验证目录选择、激活、执行、own 层豁免、双向注册顺序、HMR、dispose、resume 和 executor/PTC。
- 用既有 40 条查询基准记录目录直出的实际效果；不达标才使用静态词表。
- 打包后核对仓库、tarball、生产副本一致；生产仅做健康检查。

## 分阶段交付

1. 硬化：死代码、peer 声明、准入异常、executor 检测、resume spike 与恢复。
2. 纯本地目录：目录直出基准、删除在线翻译链与无效配置、精简设置页、文档更新。
3. 隔离验收、独立审查、向前升版、固定 tarball 部署。

## 实施者可决定事项

- 在不改变上述行为契约的前提下拆分或重命名内部模块。
- 根据 spike 证据决定 owners 去留、resume 可用数据源、目录直出或静态词表。
- 按最终代码规模调整内部测试组织，但不得削弱既有生命周期和冲突覆盖。

## 设计检查后的实施裁决

以下是主流程决定的默认值，不归为用户额外决策：

1. **检索基准**：先从既有 SDD 证据恢复 40 条查询及期望工具；无法完整恢复时，基于同一真实工具集重建版本化 fixture，并明确它是新基准而非原数据。目录直出用同一隔离模型做工具选择验收，目标为 40/40 正确选择；达不到才实现静态词表。禁止用生产会话跑基准。
2. **executor/PTC**：`auto` 默认不接管已有第三方 executor。只有隔离测试证明缺失 delegate 会破坏原生工具执行时才安装必要 delegate，并输出明确警告；不得为了维持现状而静默覆盖 PTC。
3. **准入刷新异常**：先尝试恢复刷新前的合法 allow；恢复也失败则按网关完整回退契约撤除本插件限制并记录错误。它是可用性插件而非安全边界，不采用可能卡死会话的 fail-closed。
4. **分页**：保留 `query`，新增可选 `offset`（默认 0）；`limit` 默认 30、合法范围 1–50。返回 `total`、`offset` 和下一页所需信息；空查询按目录顺序分页，不再存在单次无上限。
5. **紧凑条目**：每条只含 `name`、单行英文原描述、`activated`；不含参数 schema。描述固定最多 160 个字符并做换行归一，不再提供长度配置。`tool_search` 仍是目录承载工具，空查询用于浏览全目录。
6. **条件性静态词表**：只覆盖兼容 DSH 版本的内置工具，可把经过校验的现有缓存当生成种子，但产物必须是随包静态数据；动态/MCP 工具始终英文兜底。词表缺失不报错、不隐藏工具，不要求用户维护缓存。

## 实施偏差记录

以下只记录**实际实施与上述设计的差异**，不重述历史：

1. **静态词表未实施（后在 0.2.1 hotfix 实施）**：裁决 6 的条件当时被判为未触发——
   Task 4 的隔离模型基准达「40/40 正确选择」，于是按「达标就不建」跳过
   `static-lexicon.js`。
   **该判定有误**：Task 4 的 40/40 是**隔离模型看完整目录后选择工具**，不是
   `tool_search` 的检索命中率，两者不是同一口径。2026-11-14 hotfix 用同一真实目录
   条目 + 同一 40 条中文查询直接调用 `matchEntries` 实测：
   `withHits=0/40`、`expectedHits=0/40`——中文检索在生产上等于搜不到工具。
   0.2.1 已按裁决 6 实施 `lib/static-lexicon.js`（随包静态数据、只覆盖内置工具、
   动态/MCP 工具仍英文兜底、缺项不隐藏工具）。
   教训固化进测试：`tests/catalog-baseline.test.js` 现在逐条断言真实检索命中，
   不再允许用「模型看目录选择」替代检索验收。

2. **词表补充词条的边界（0.2.1 review round 1）**：首版词表混入了纯 ASCII 词条
   （`patch`/`shell`/`url`/`cd`/`skill`/`mcp`），对中文检索零收益却改变了英文
   检索（`dispatch` → `apply_patch`、`abcd` → `working_directory`、`shellshock` →
   `bash`、`urlencode` → `web_fetch`、`skillful` → `skill`）。修订版规定：**每条
   词条必须含汉字**，并由 `tests/search-english-invariance.test.js` 用性质对照
   （一批英文查询 + 400 条伪随机 ASCII）保证「不含 CJK 的查询命中集合与原算法
   完全一致」。同时查表改为 null 原型 + `Object.hasOwn`——`constructor` /
   `__proto__` 这类工具名曾让 `matchEntries` 抛 TypeError（工具名来自实时注册表，
   MCP 可注册任意名字）。

3. **40 条基准与词表的同源限制（不得省略）**：40 条基准里 24 条 verbatim 逐字取自
   旧翻译缓存 `cnKeywords`，词表约 65% 词条也来自同一份缓存。因此「40/40」只证明
   「词表覆盖了自己见过的说法」，**不代表泛化率**。泛化改由独立 holdout 度量：
   `tests/fixtures/catalog-holdout.json`（47 条，未参与词表设计、不复用基准查询、
   词条不得等于任何 holdout 整句），`tests/search-holdout.test.js` 逐条断言命中并
   设下界。review round 1 审查者独立 42 条实测 28/42，修复前本 holdout 27/47（同一 44 条快照口径），
   修复后 47/47。
4. **executor 检测的日志级别**：裁决 2 说「安装必要 delegate 时输出明确警告」。
   最终实现（`lib/executor.js`）：**不接管**已有 executor 时记 debug（生产常态，
   warn 会刷屏）；**链上确实没有 executor 才补 delegate** 时记一条明确 warn——
   那是罕见恢复路径，不在常规生产刷屏。两个方向都已由 `tests/executor.test.js`
   断言固定。
5. **设置页比设计更进一步**：设计只说「删除旧配置及设置页代码、保留 `enabled`」。
   实施同步删除了客户端全部旧常量（`DEFAULT_SUMMARY_LENGTH`/`DEFAULT_LIMIT`/
   `MAX_SUMMARY_LENGTH`/`MAX_LIMIT`）与数值解析函数（`formatNumber`/
   `parseDecimalInt`/`parsePositiveInt`/`clamp*`），`FIELD_ORDER` 只剩
   `["enabled"]`；`tests/client.test.js` 以源码级断言固定「源码不得再出现旧字段名」，
   防止旧行为复活。
6. **测试基数**：删除只验证被移除机制的测试后净减一批；随后各修复波按
   RED→GREEN 补充回归。0.2.1（含 review round 1）后为 **233 项**（见 README
   「跑测试」一节的分文件数字）：
   - `catalog-baseline` 9 → 54（40 条逐条真实检索 + 汇总 + 英文逐条对照）；
   - `static-lexicon` 14（含「词条必须含汉字」「键集双向一致」「原型链安全」）；
   - 新增 `search-english-invariance` 5（英文检索不变性的性质对照）；
   - 新增 `search-holdout` 51（47 条独立 holdout 逐条 + 汇总下界 + 独立性断言）；
   - `integration` 20 → 26（含中文/基准 paraphrase/holdout 三条链路 → 真实执行）。
   生命周期、冲突、executor、resume 覆盖全部保留并加强。
7. **README 的「验收点」表重排**：原验收表围绕翻译降级与 HMR 两条 `link:` 路径
   组织；实施后的验收矩阵改为以 tarball 环境为主（当时的零 LLM 目录口径、PTC 不接管、resume
   恢复均为新增验收点）。0.3.1 的当前口径已改为搜索热路径零等待 + `autoMetadata=false`
   完全本地；后台生成只走隔离真实模型 + mock 工具链路，不影响该表其余 PTC/resume 项。
