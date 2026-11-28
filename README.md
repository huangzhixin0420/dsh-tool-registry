# dsh-tool-registry

DSH 工具按需加载：工具默认**不进入模型上下文**，模型通过 `tool_search` 检索目录、`tool_activate` 激活后才可调用。检索覆盖工具名称、描述、**参数 JSON Schema**（`pdf`/`csv`/`screenshot` 这类只写在参数里的能力）与**中英双语说法**（随包中文词条、内置英文别名、后台生成的双语同义词）。

## 为什么

DSH 默认把**全部可见工具**的 JSON Schema 逐条塞进每次模型请求的 `tools` 数组。本机实测（DSH 0.2.2-rc.1，profile `web`，c2a 路由）：

| 指标 | 实测值 |
|---|---|
| 每请求可见工具数 | 68 |
| tools 数组 JSON 长度 | 46,491 字符 |
| 常驻 token（DSH 官方 `estimateToolsTokens` 口径：JSON长度/4 + 4） | **11,627 tokens** |

这 11,627 tokens 在**每一次**模型请求里都要重付一遍，而绝大多数工具在一次会话里根本用不到。

启用本插件后实测：

| 场景 | 工具数 | tokens |
|---|---|---|
| 基线（全量下发） | 68 | 11,627 |
| 激活前（纯按需） | **2** | **225** |
| 激活 `read` + `write` 后 | 4 | 549 |

省 **98.1%**。激活两个工具只回 324 tokens。

## 工作机制

DSH 的工具可见性有两层，插件在**注册层**做准入，所以「未激活」是**看不见也调不到**，而不只是看不见：

1. **声明层**：`executor.describe(definitions(scope, toolSet))` 决定哪些 schema 进模型请求。
2. **执行层**：`tools.executable(name, scope, toolSet)` 决定模型按名字调用时能否真的执行。

插件用定制 DSH 的 `tools.restrict({ allow, includeOwn: true })` 做统一准入：

```
agent/created
  └─ agent scope 挂网关（inject: tools, systemPrompt）
       ├─ register tool_search / tool_activate（own scope，永久常驻）
       ├─ restoreActivated()：从会话历史恢复仍注册的已用工具
       ├─ shadows.sync(ctx)：
       │    catalog(scope) → 注册全集（近者覆盖、不受 restriction/when 影响）
       │    allow = 仍注册的两个目录工具 + 已激活且仍存在的受管工具
       │    tools.restrict({ allow, includeOwn: true })
       └─ installExecutor：链上无 executor 时才补最小 native delegate
            （在目录工具全部注册成功并完成首次 sync **之后**才安装——
             cordis 的 effect 工厂在 apply 同步栈立即执行，effect 的书写
             位置就是执行位置；`tests/gateway.test.js` 有源码顺序断言）
```

`catalog(scope)` 是注册全集，只用于目录和「工具是否仍存在」判断，不授予可见性或
执行权；`view(scope)` 仍是唯一准入源。`includeOwn: true` 把同一 allow 同时作用于
继承层和当前 Agent own 层，于是：

- 普通内置、MCP、Team 和其他 own 层工具默认都不在 `view().visible` 里 →
  `describe()` 拿不到 → 模型看不见；
- `tools.executable()` 返回 `undefined`（带不带 `toolSet` 都一样）→ 模型调用得到 `UNKNOWN_TOOL`；
- 同名时目录与执行都取近者（own）定义，目录每个名字只有一条，不注册同名代理；
- 动态新增工具不在既有 allow 中，默认隐藏，但即时出现在实时目录，激活后下一步放行；
- 只有 `tool_search`、`tool_activate` 常驻；`run_code` 是保留传输名，不注册、不激活、
  不进入 restriction。

准入集在**安装时、`tool_search` / `tool_activate` 执行时**刷新；DSH 的
`tools.resolve()` 每步按当前注册表重算 admitted 集，所以 `tool_activate`
之后工具在**下一步**进入模型可见集。

> `catalog(scope)` 覆盖 global → preset → … → Agent own 的完整注册链，因此生产 web
> profile 里注册在 preset 层的工具、按会话注册的 MCP 工具与 Team 工具都在同一目录。

### 为什么不是同名影子代理（历史方案，已废弃）

初版把可见链上的每个工具复制成**同名代理**、注册回 Agent 层，用 `when` 条件门控。
该方案与任何在 Agent 层注册同名工具的插件必然相撞：同一 layer 同名二次 insert 抛
`tool "<name>" is already registered in this scope`（`dsh-tools/lib/index.js:385`），
且撞名**与时序无关**——2026-11-14 生产 web profile 里与
`dsh-experimental-tool-agent-team` 的 `send_message` 相撞，导致新建会话失败
（`failed to create session`）。已废弃；restrict 准入不注册任何同名工具，
从构造上消除这类撞名。完整分析见 `lib/shadow.js` 模块注释。

## 工具

### `tool_search`

**搜索热路径零等待**：每次调用都从实时注册全集构造目录条目（名称、描述与
参数 schema），绝不 `await` 模型或缓存写盘；`autoMetadata=false` 时**完全本地**
（不读缓存、不写缓存、不调 LLM），schema 词法检索照常工作。默认
`autoMetadata=true` 时，后台协调器按 `name + SHA-256 签名`（签名含规范化参数
schema）为新增/变化工具生成中文 `cnSummary`/`cnKeywords` 与英文 `enKeywords`，
跨 Agent 单飞，随后原子写入
`$DSH_HOME/storages/tool-registry/search-metadata.json`；搜索热路径只同步读取
**当前查询语言需要**的字段并立即返回，模型/写盘故障均降级，不阻塞目录、激活或
会话。检索按查询语言分流：

- **含汉字的查询**：名称/英文描述整段子串匹配 + 参数 schema（稀有值锚点可独立
  准入，属性名只参与覆盖/低权重排序，见下）+ 内置工具的静态中文词条
  + 混合分词 token 覆盖召回（本地 `segmentit` 分词；强字段——名称/静态别名/
  动态关键词——至少命中一个查询 token，2–4 个有效 token 要求全覆盖，
  >4 个 token 要求覆盖率 ≥0.6；英文别名/英文与中文描述/摘要只参与覆盖统计、不能单独召回）
  + 当前实时目录条目上已生成、当前签名匹配的 `cnSummary` / `cnKeywords`
  （元数据未就绪时仍可用原有本地路径；中文冷启动窗口见下节）。
  当前签名 miss 时用同名最近变体的旧词表临时兜底（只增强召回，不改返回字段，
  当前签名始终优先，且兜底不阻止后台继续生成当前签名的新词表）。
- **不含汉字的查询（0.2.2 起）**：**按词匹配**，容忍插入词与换序，带轻量词形归一
  （复数 / `-ing` / `-ed`）与确定性相关性排序（`lib/english-lexicon.js`），并消费
  参数 schema 与生成英文同义词 `enKeywords`；**绝不读取 `cnSummary` / `cnKeywords`**，
  中文元数据接入前后命中集与顺序逐字不变，`enKeywords` 只做召回增强（可新增命中、
  可确定性重排，但不删除任何本地命中）。
  0.2.1 对英文只做整段子串匹配，实测 50 条英文自然语言查询仅召回 5 条
  （`natural` 组 0/18）——`read file` 都搜不到 `read`；0.2.2 起 50/50
  （Top1 49、Top3 50）。详见 `report.md` §10/§11。

> **口径更正（0.2.1）**：README 曾写「40 条真实模型基准 40/40 正确选择」，那是
> **隔离模型看完整目录后选工具**的结果，不是 `tool_search` 的检索命中率，不能拿来
> 证明中文检索可用。按真实检索路径实测（同一 44 条真实目录条目 + 同一 40 条中文
> 查询）：0.2.0 的 `matchEntries` 只做英文子串匹配，`withHits=0/40`、
> `expectedHits=0/40`——中文 `tool_search` 几乎搜不到任何工具。0.2.1 加入静态词表后
> 同一口径 `withHits=40/40`、`expectedHits=40/40`（Top1=33/40、Top3=38/40）。
>
> **但这 40 条与词表部分同源**：其中 24 条 verbatim 逐字取自旧翻译缓存的
> `cnKeywords`，词表约 65% 词条也来自同一份缓存。所以 40/40 只说明「词表覆盖了
> 自己见过的说法」，**不代表泛化率**。泛化由独立 holdout 度量：47 条未参与词表
> 设计的说法，修复前 27/47（同一 44 条快照口径；review round 1 审查者独立实测 42 条得 28/42，同一
> 量级），修复后 47/47（Top1=32、Top3=43）。

**参数 schema 检索**：`pdf`/`csv`/`screenshot` 这类能力常常只写在参数 JSON Schema
里（`format` 的 `enum`、`title`、`const`、`examples`），工具描述里一个字都没有。
目录因此携带 `schemaText`（规范化 schema 文本）与 `schemaValueAnchors`（只取
`title`/`enum`/`const`/`examples` 的**值**）：

- **稀有值锚点可独立准入**：锚点在实时目录里只出现在少数工具时才算专指能力词，
  中英文查询都能靠它召回（中文混合查询里动作词未命中也能补召回）。
- **属性名与 `schemaText` 只做覆盖/低权重排序**：`path`/`offset`/`limit` 这类通用
  参数名在小目录里频率也很低，若准入就会被误判成专指词；`title` 与属性名同名
  （真实 MCP schema 常见写法 `format: { title: "Format" }`）也不进独立准入。
- **能力只写在布尔属性名里**（`screenshot: { type: "boolean" }`）没有值可锚定，
  这类漏召回是**已接受的边界**，不引入手工词表（见「已知边界」）。
- schema 字段绝不拼进公开 `description`，命中的仍是实时条目的原始描述。

**双语生成同义词**：后台模型对 `name + 签名` 同时产出中文 `cnSummary`/`cnKeywords`
与英文 `enKeywords`。中文查询只消费 `cn*`，英文查询只消费 `enKeywords`，空查询
不装饰任何生成字段——三条路径互不读取对方的缓存字段，生成元数据只增强召回，
不决定工具存在、可见性、执行权或输出描述。

按关键词检索工具目录，返回工具名 + 单行摘要：

**使用策略（写在工具描述里，不注入系统提示）**：只在当前任务缺能力时搜索；
只考虑任务必需的工具；激活**最小必要集**，不预激活、不为备用叠加重叠工具；
**bash 能完成的任务只激活 bash**，不激活其他专用工具。末页 footer 保留一句同义短提醒
（`Activate only the tools you need for this task.`），不重复完整规则。

| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | string（必填） | 空串、纯空白查询 = **浏览目录**（按名称稳定排序分页）；非空查询按语言分流：**含汉字**走名称/英文描述/参数 schema/内置工具中文词条/已生成中文元数据的确定性匹配；**不含汉字**走按词匹配（词形归一 + 相关性排序 + 参数 schema + 生成英文同义词，绝不读取中文字段，见「中英文检索的边界」） |
| `limit` | number | 页大小，合法范围 **1–50**，默认 30；非整数退回默认值 |
| `offset` | number | 页起点（非负整数，默认 0）；负数/非整数退回 0。用上一页返回的 `nextOffset` 翻页 |

返回字段：

| 字段 | 说明 |
|---|---|
| `hits[]` | 条目数组，每条只含 `name`、`description`（单行、最多 160 字符）、`activated`；不含参数 schema |
| `total` | 本次查询命中的总条数（空查询 = 目录全量大小） |
| `offset` | 本页起点 |
| `nextOffset` | 下一页起点；末页/空命中显式为 `null`（键始终存在） |

分页语义是**明确、有限的**：`limit` 统一夹紧到 1–50，不存在「配置夹 30 而单次调用无上限」的旧矛盾；空查询按目录顺序分页，想看全目录就翻页。

非空查询无命中时，返回文本提示改用空查询浏览整个目录；**空查询分页越界**
（offset 超过目录末尾）返回的文本不同——提示页面已越过目录末尾、应从第一页
重新开始，与「无匹配」（匹配问题）明确区分。返回条目带 `activated` 标记，
模型能看出哪些已经激活。

### `tool_activate`

激活工具，使其在下一步进入模型可见集且可调用。

**使用策略**：只激活**马上要调用的最小集合**；不要批量激活，也不要投机地为后续
步骤预激活。**bash 足够时只激活 bash**。

| 参数 | 类型 | 说明 |
|---|---|---|
| `names` | string[]（必填） | 要激活的工具名，须与 `tool_search` 返回的完全一致 |

未知名字被忽略并在 `unknown` 里回报，不会静默失败。

### 自动双语元数据与冷启动窗口

默认 `autoMetadata=true` 时，目录仍是**实时注册全集**；缓存只增强中英文召回，
不决定工具是否存在、可见或可执行：

- **缓存路径**：`$DSH_HOME/storages/tool-registry/search-metadata.json`，由
  `dshHomePath()` 解析；隔离环境可用临时 `DSH_HOME`，不复用旧 `catalog.json`。
- **后台生成**：root 协调器对当前目录按 `name + SHA-256(内容签名)` 识别新增/
  描述变化——签名与提示词只覆盖规范化参数 schema 的**有界前缀**（≤1200 字符、
  ≤400 文本节点）：键顺序/空白变化不触发，前缀内的参数语义变化触发；超出前缀的
  尾部改动不改变签名、也不会进入提示词。随后复用当前会话已配置的真实模型小批量
  生成中文 `cnSummary` / `cnKeywords` 与英文 `enKeywords`；严格校验后先更新内存、
  再原子写盘。`tool_search` 只同步读取当前
  查询语言需要的字段并立即返回，不 `await` 模型或写盘。
- **跨 Agent 单飞**：相同 `name + signature` 在多个 Agent、连续搜索或不同模型
  路由下只生成一次；失败有界退避，卸载/HMR 取消在途请求并失效旧代次。
- **路径隔离**：英文与纯 ASCII 查询绝不读取 `cn*` 字段；中文元数据接入前后英文
  命中集、排序和分页逐字相同，已有英文基准/伪随机 ASCII 性质测试守住。
  反向同理：中文查询绝不读取 `enKeywords`，空查询两条路径都不读。
- **`enKeywords` 只做召回增强**：当前签名的英文同义词可新增命中、可确定性重排，
  但绝不删除任何本地命中；字段缺失/非法/抛错等价于没有该字段。
- **中文冷启动窗口**：新工具首次出现或描述刚变化时，首次搜索可能仍只命中
  名称/英文描述/静态内置别名，后台模型完成后**后续**中文查询才命中生成词表；
  这扇窗口不阻塞搜索、激活或会话，也不改写工具描述与准入。
- **完全本地开关**：`autoMetadata=false` 时连 `dshHomePath()` 都不调用，不读缓存、
  不写缓存、不调 LLM；静态中文别名、英文检索与参数 schema 检索仍照常工作。

### 中英文检索的边界

目录条目只有英文原描述（固定 160 字符单行）。中文查询除工具名/英文描述子串外，
还靠**随包的静态词表**（`lib/static-lexicon.js`）、**混合分词 token 覆盖召回**
（本地 `segmentit` 分词 + 覆盖准入规则，见「含汉字的查询」一节）、**参数 schema
的稀有值锚点**与**自动生成、当前签名匹配的中文元数据**召回：静态词表按内置工具名
维护复用别名/关键词，动态元数据覆盖内置、MCP、Team 等实时目录新增工具；当前签名
miss 时用同名最近变体的旧词表临时兜底（当前签名始终优先）。英文查询对称地使用
名称/描述分词、内置英文别名（`lib/english-lexicon.js`）、参数 schema 与生成
`enKeywords`。以上都只决定「是否命中」和确定性排序，不进入返回的 `hit`、不改
`description`、不参与准入或激活。

边界如实记录：

- **静态中文词表只覆盖内置工具名**；MCP、第三方命名空间和动态工具在生成
  元数据就绪前仍只按实时名称与英文描述匹配，不会猜测语义。生成词表就绪后
  只增强中文召回，不隐藏、改名或删任何工具。
- **词表缺项 = 该工具在冷启动窗口内只能英文检索**；不会隐藏、改名或删任何工具；
  补词只需改静态数据，或等后台生成完成。
- **静态词表不改变工具输出**：不进入返回的 `hit`、不改 `description`；生成的中文
  元数据与 token 覆盖召回只参与中文候选的确定性排序与准入，英文路径与分页契约
  （`offset`/`limit`/`nextOffset`）保持既有行为。
- **英文检索（0.2.2 起改为按词匹配）**：词表里的每条词条都含汉字，因此不含 CJK
  的查询**绝不会因为中文词表而多出命中**——测试用「词表无关性探针」直接验证：
  同一查询在有/无中文词表下命中集逐字相同（审查给出的 6 个反例 + 批量英文/大小写/
  标点 + 400 条确定性伪随机 ASCII）。纯 ASCII 词条（`patch`、`shell`、`url`、`cd`、
  `skill`、`mcp`）曾被放入并造成英文漂移——`dispatch` 命中 `apply_patch`、`abcd`
  命中 `working_directory`、`shellshock` 命中 `bash`、`urlencode` 命中 `web_fetch`、
  `skillful` 命中 `skill`——已全部删除，并由测试从结构上禁掉。
  英文召回本身走另一套机制：分词 + 词形归一 + 相关性排序，外加**内置工具的英文
  别名**（`lib/english-lexicon.js`，与中文词表分开，补齐 `google`→`web_search`
  这类词汇差异）。0.2.1 那条「英文命中集合必须与旧整段子串算法逐条相同」的断言
  已作废——它与修复后的设计直接冲突，现在断言的是「词表不增项」这一更强性质。
- **schema 值锚点只认能力值**：独立准入只来自 `title`/`enum`/`const`/`examples`
  的**值**，且在实时目录里必须稀有；属性名（`path`/`offset`/`limit`）与
  `schemaText` 只参与覆盖/低权重排序。与属性名同名的 `title` 值
  （`format: { title: "Format" }`）同样不独立准入，否则通用参数名会借 title
  重新打开泛词通道。
- **布尔属性名没有值锚点 = 已接受的漏召回**：`screenshot: { type: "boolean" }`
  这类只把能力写在属性名里的 schema 没有可锚定的值，`screenshot` 搜不到该工具；
  为避免泛词通道不引入手工词表。工具仍可按名称/描述/其它 schema 值检索到。
- **`enKeywords` 只增强英文召回**：当前签名的生成英文同义词可新增命中或确定性
  重排，但不删除任何本地命中；字段缺失/非法/抛错等价于没有该字段。中文与空查询
  绝不读取它。
- **单字（1 个汉字）查询不参与词条/生成元数据/token 覆盖召回**：一个汉字太
  容易撞上任何工具，宁可不召回；此时仍可用空查询浏览目录，或用英文工具名
  片段检索。
- **匹配不做完整词干化、不做热路径语义理解**：中文走单向子串 + 混合分词
  token 覆盖 + 已生成的中文词表 + schema 词法锚点，
  英文只做**轻量**屈折还原（`files`≡`file`、`reading`≡`read`），不引入 Porter
  stemmer，也不在搜索里调用语义模型；schema 只做词法抽取（枚举/标题/常量/示例），
  不从参数结构推断语义。本地匹配无索引；增强词表只读缓存元数据，
  由后台模型生成（见上节）。召回的是**候选集**，最终选哪一个由调用方模型读描述决定。
- **宽召回受控**：英文路径用文档频率加权（泛词 `file` 权重低于专指词 `ripgrep`）
  与准入规则（要求名称命中 / 短语命中 / **别名命中** / 多词覆盖过半）限制膨胀。
  在**参与调参的那 50 条英文 fixture** 上实测：命中集最小 1 条、**中位 5 条**、
  **最大 11 条**。
  > 这两个数字（中位 5 / 最大 11）**只描述那 50 条 fixture**，不是通用产品性质：
  > 换一批查询分布就会变。它们的作用是「宽度没有失控」的回归护栏，不能被当成
  > 「任何英文查询都最多返回 11 条」的承诺。作为对照：C1 修（别名准入）之前是
  > 中位 3 / 最大 8；放行别名命中后宽度上升，属预期代价。
- **准入仍可能让查询归零**：命中只来自**描述**、且覆盖率跌破 0.5、又不构成任何
  结构性强信号（名称 / 短语 / 别名）时，该工具仍会被丢弃；若整条查询的所有候选都
  如此，结果为空。实测 `forecast weather tomorrow` → 空。这是「宁可少召回也不塞
  无关工具」的取舍，不是 bug（见 report §11.7 / §12）。
- **泛词会扩大召回面**：像「查看」「列出」「结果」这类词在多个工具间共享，会让命中
  数变多、Top1 下降。这是「宁可多召回、交给模型选」的取舍，不是缺陷；但也意味着
  单个短查询的命中列表可能包含 2–4 个工具（本次实测：40 条基准平均 1.65 个，47 条 holdout 平均 2.15 个）。
- **中文结果允许新增命中与重排**：生成词表就绪后，中文查询可因 `cnKeywords` /
  `cnSummary` 增加候选并按确定性分数排序；既有 40 条基准与 47 条 holdout 的期望
  工具仍命中，但不再要求完整命中集或顺序与旧版逐字相同。与静态词表同源的
  40 条基准 40/40（Top1 33/40、Top3 38/40），独立 holdout 补词之后 47/47
  （Top1 32/47、Top3 43/47；补词前 27/47）。动态注册的工具在冷启动窗口内仍以
  英文原描述兜底，模型只参与后台元数据生成。

### 静态中文词表的维护

`lib/static-lexicon.js` 是纯常量 + 纯函数模块（无 import、不读文件、不调 LLM、
不写缓存、无计时器）。它只负责内置工具的静态别名；动态工具的中文元数据由后台
协调器写入独立缓存（见「自动双语元数据与冷启动窗口」）。三条硬约束由测试守住：

1. **每条词条必须含汉字**——纯 ASCII 词条对中文检索零收益，却会污染英文检索
   （见上节）。
2. **词条是短词义单元**（「读取」「终端」「磁盘」「停下」），**不是**基准或 holdout
   的完整查询——`tests/static-lexicon.test.js` 与 `tests/search-holdout.test.js`
   都会逐条断言任何词条都不等于完整查询，防止把答案抄进检索器。
3. **键集与真实工具面双向一致**——多一个死键或少一个真实工具都会变红
   （`tests/fixtures/catalog-toolset.json` 从已安装实现自动提取，并与生产目录的
   44 个非 `mcp__` 工具名交叉核对）。

补词条时按同样粒度补；补完请同时跑 `tests/search-holdout.test.js`——它用的
47 条说法不参与词表设计，能看出是否只是把基准记住了。

## resume 恢复

激活状态本来只存在内存里，随 agent scope 销毁清空。现在 resume 时会从**会话历史**
恢复已用过的工具：

- 数据源是 `agent.session` 事件日志里的 `tool/call` 事件（DSH 工具执行管线自己落账的
  记录，`dsh-tools/lib/pipeline.js:188`），不是模型自述；
- **只恢复仍存在且受管的名字**：历史名字先过 `managedNames()` 的注册全集过滤，
  已下线的工具不恢复；目录工具自身不参与恢复，own 层工具与继承层工具按同一口径恢复；
- **恢复是体验增强，不是正确性前提**：历史读取或过滤失败只警告、不阻断会话创建，
  activated 保持为空，模型仍可经 `tool_search` 重新激活。恢复路径永不 reject。

## executor 自动检测

插件**默认不接管**已有的工具 executor：

- 安装网关时沿 scope 链检测（`tools.selectExecutor(scope)`，含 root 回落）：
  **链上已有可用 executor → 不安装 delegate**，目录工具的执行沿用现有 executor。
  这是生产常态（dsh-base patch 在 root 常驻 native executor），只记 debug 日志。
- **链上确实没有 executor → 补最小 native delegate**：此时 `systemPrompt.tools()`
  第一步就要 `selectExecutor().describe()`，原生执行链整体断裂，目录工具连 schema
  都渲染不出来。delegate 是 native，`describe()`/`execute()` 原样投影 admitted 集。
  这是**罕见恢复路径**（不在常规生产出现），安装时记一条明确 warn 留痕。
- **PTC 兼容**：PTC preset 在 root 挂的是 `@deepseek-ai/dsh-tool-executor-ptc`，
  链上检测会发现它存在而不接管，PTC 语义不受影响，`run_code` 照常可用。
- 同 scope 第二个 executor 会抛 `Only one tool executor may be registered in each
  scope`，所以检测发生在 `setExecutor` 之前；delegate 只在目录工具全部注册成功
  并完成首次准入 sync 之后安装，卸载精确释放槽位（见 `tests/executor.test.js`
  与 `tests/gateway.test.js` 的顺序断言）。

## 配置

```yaml
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
    autoMetadata: true
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用按需加载 |
| `autoMetadata` | `true` | 是否后台生成并缓存中文检索元数据；`false` = 完全本地（不读/写缓存、不调 LLM） |

配置只有这两个布尔字段（0.1.x 的 `autoTranslate` / `summaryLength` /
`defaultLimit` 已随在线翻译链删除；目录分页由模型在 `tool_search` 参数里按需指定，
摘要长度固定 160 字符，都不是配置）。

**旧配置兼容**：若 0.1.x/0.3.1 之前的 YAML 里残留旧字段，或没有
`autoMetadata`，插件不会崩——旧字段被忽略，`autoMetadata` 按缺省 `true` 生效。
不需要手工清理，但建议顺手删掉旧字段。

两个字段都带 `.volatile()`，设置页可直接编辑，改完点保存热生效。设置页把
`enabled` 与 `autoMetadata` 作为同一份 SettingsFormModel 的两个布尔字段，
单次提交完整快照（单批 mutate + baseline revision 乐观锁），开关不会自动提交。

## 安装

> **安装会改变该 profile 的工具可见性**（模型只看到目录工具，直到逐个激活）。
> 先在**隔离实例**上验证，再装到长期使用的 profile。

### 生产：装打包产物

生产 profile 必须装**打包产物**（tarball），不要 `link:` 到源码目录——`link:` 会让
profile 直接 import 开发目录，源码一保存就通过 HMR 作用于线上进程。打包安装的路径
固定在 profile 的 `node_modules` 下，开发目录的改动不再影响它。

**版本纪律**：打包后不得再改包内文件。要改就改源码、升版本号（patch 递增）、重新
`npm pack`，再重装 tarball——不允许在同版本号下替换已打包的内容。本次发布版本为
**0.3.5**（参数 schema 检索 + 中英双语生成同义词，与 rc.5 定制 core 适配、官方
core 启动能力守卫合流；旧 `0.2.1`、`0.3.0`、`0.3.1`、`0.3.2`、`0.3.3`、`0.3.4`
tarball 不得覆盖。`0.3.4` 曾于 2026-11-18 以双语检索形态单独实装到 web profile，
与 main 上的同名 tarball 内容不同；`0.3.5` 起两条线合一）。

**运行根前提**：本插件要求同 release train 的完整 DSH 运行根，0.3.5 起支持两条：

| 运行根 | CLI / 官方 bundle / 全部 peer | 定制 core `@deepseek-ai/dsh-tools` | 装 0.3.5 是否需要 `allow-version` |
|---|---|---|---|
| rc.3 线 | `0.2.2-rc.3` | `0.2.2-rc.3.unified.1` / `.unified.2`（schema 检索验证基线为 `.unified.2`） | **需要**（CLI 版本号低于兼容下限） |
| rc.5 线 | `0.2.2-rc.5` | `0.2.2-rc.5.unified.1` | **不需要** |

禁止把定制 core 单独塞进旧 `0.2.2-rc.1` 安装树，也不要把 rc.5 的 core 混进 rc.3
运行根（反之亦然）。插件 `dsh.compatibility.dsh` 区间保持
`>=0.2.2-rc.3.unified.1 <0.3.0`（本轮不扩大，`.unified.1` 宿主仍可安装）：

- **rc.5 运行根**：CLI `0.2.2-rc.5` 本身落在区间内，安装 `dsh-tool-registry@0.3.5`
  **免豁免**直装；
- **rc.3 运行根**：CLI 版本号仍是 `0.2.2-rc.3`，低于下限，安装固定 tarball 前
  **必须**对 `dsh-tool-registry@0.3.5` + CLI `0.2.2-rc.3` 使用官方 exact
  `allow-version` 豁免。

不得放宽 peer、伪造 `engines.dsh` 或全局关闭兼容门。

**rc.5 运行根安装**（无需豁免）：

```bash
# 1. 打包（在仓库根目录）。文件名里的版本取自 package.json 的 version 字段
npm pack                      # 产出 dsh-tool-registry-0.3.5.tgz

# 2. 装进 profile（tarball 路径用绝对路径）；运行根为 CLI 0.2.2-rc.5 +
#    定制 core 0.2.2-rc.5.unified.1，版本区间已满足，不需要 allow-version
dsh plugin --profile <profile> add /abs/path/dsh-tool-registry-0.3.5.tgz

#   `dsh plugin add` 会把包名追加进 package.json 的 dsh.profile.bundles；
#   若没自动追加，手工在 bundles 里加一行 "dsh-tool-registry"。

# 3. 在 cordis.patch.yml 里启用（顶层 id 必须带 name）
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
```

**rc.3 运行根安装**（仍需豁免）：

```bash
# 1. 打包（同上）
npm pack                      # 产出 dsh-tool-registry-0.3.5.tgz

# 2. 在隔离 profile 先登记 exact exemption；生产由主代理审查后同样执行
dsh plugin --profile <profile> allow-version dsh-tool-registry@0.3.5 \
  --dsh-version 0.2.2-rc.3 --accept-risk

# 3. 装进 profile（tarball 路径用绝对路径）
dsh plugin --profile <profile> add /abs/path/dsh-tool-registry-0.3.5.tgz

# 4. 在 cordis.patch.yml 里启用（顶层 id 必须带 name）
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
```

装完用下面几条确认生产不再指向源码目录（把 `<profile>` 换成实际值）：

```bash
P=~/.dsh/profiles/<profile>

# 1) 依赖必须是 file: 指向 tarball，不能是 link:
node -p "require('$P/package.json').dependencies['dsh-tool-registry']"
# 期望：file:/abs/path/dsh-tool-registry-0.3.5.tgz
# 反面：link:/Users/<you>/Development/dsh-tool-registry

# 2) 实际安装路径必须在 profile 的 node_modules 里
readlink -f "$P/node_modules/dsh-tool-registry"
# 期望：/Users/<you>/.dsh/profiles/<profile>/node_modules/dsh-tool-registry
# 反面：/Users/<you>/Development/dsh-tool-registry（说明还是 link:）

# 3) 装进去的版本应与 tarball 文件名一致
node -p "require('$P/node_modules/dsh-tool-registry/package.json').version"
# 期望：0.3.5
```

装好 tarball 后**不要再 `pnpm add link:...`**：那会把依赖改回 `link:`，等于撤销本次部署。

### 只在隔离开发环境用 `link:` + HMR

```bash
dsh plugin --profile <lab-profile> add link:/abs/path/dsh-tool-registry
```

配合 `cordis.patch.yml` 的 HMR 只监听该目录：

```yaml
- id: hmr
  name: '@deepseek-ai/dsh-hmr'
  config:
    base: /abs/path/to/parent      # root 是相对 base 的路径
    root:
      - dsh-tool-registry
```

**不要把 `link:` + HMR 组合用在生产 profile**：那等于让开发目录的每次保存都直接
替换线上插件实例。生产用 tarball，并且 HMR 的 `root` 里不要出现本插件。

## 兼容性与限制

- **DSH 版本**：支持两条完整运行根——CLI/官方 bundle/全部 peer 为 `0.2.2-rc.3` +
  定制 core `0.2.2-rc.3.unified.1` / `.unified.2`（schema 检索验证基线为
  `.unified.2`），或 `0.2.2-rc.5` + `0.2.2-rc.5.unified.1`。插件兼容声明仍为
  `>=0.2.2-rc.3.unified.1 <0.3.0`（未扩大）：rc.5 运行根直接满足、装 `0.3.5`
  免豁免；rc.3 运行根需官方 exact `allow-version`。依赖 `tools.catalog(scope)`
  （unified.2 起投影模型可见字段）、`tools.restrict({ includeOwn: true })`、
  `agent.ctx`、`NativeToolExecutor` 导出。
- **官方 core 启动即报错（0.3.5 起的能力守卫）**：`apply()` 在 `enabled` 判定后
  立刻探测 `ctx.tools.catalog` 与 `ctx.tools.restrict`。官方 core 上两者不具备
  （没有 `catalog()`；`restrict()` 不认 `includeOwn`，会静默只门控继承层），
  插件直接抛出可读错误，说明需要 unified 定制 core
  ≥`0.2.2-rc.3.unified.1`——不会拖到首个会话才 `TypeError`，也不会让 own 层
  Team/MCP 工具静默漏出准入。插件停用（`enabled: false`）时保持惰性，不探测、
  不报错。
- **PTC 可共存**：executor 自动检测保证插件不覆盖任何已有 executor（含 PTC）。
  root 是 PTC 时插件不接管，`run_code` 照常出现；root 没有任何 executor 时插件才
  补 native delegate。
- **root 视图不受影响**：插件只在 agent scope 上装网关，root 的工具可见性不变。其它插件读 `ctx.tools.view(undefined)` 拿到的是全量。
- **子代理**：每个 agent 各自装一份网关，子代理同样按需加载。
- **激活是会话级 + 历史恢复**：激活状态存在内存里，随 agent scope 销毁而清空；
  resume 时从会话历史恢复已用过的受管工具（见「resume 恢复」）。恢复失败不阻断
  会话，模型可重新激活。

### 实现上踩过的坑

- **准入必须用 `tools.restrict({ allow, includeOwn: true })`，不能注册同名工具**。
  历史方案（同名影子代理 + `when` 门控）与 Agent 层注册同名工具的插件必然相撞——
  同一 layer 同名二次 insert 抛 `tool "<name>" is already registered in this scope`
  （`dsh-tools/lib/index.js:385`），且撞名与时序无关：先注册还是后注册都撞。
  定制核心的 `includeOwn` 让 restriction 无需代理即可统一门控 own 与继承层。
- **准入刷新不能挂在 `tools/change` 回调里**。`restrict` 会同步触发
  `tools/change`，在回调里再 `restrict` 就是无限递归（实测
  `RangeError: Maximum call stack size exceeded`）。刷新点固定在：安装时、
  `tool_search` 执行头、`tool_activate` 执行尾。
- **准入刷新失败不许 fail-open 半残**。刷新前先算好合法 allow 集；下新失败先
  尝试恢复刷新前的状态，恢复也失败就撤除本插件限制并记录错误（可用性插件，
  不做可能卡死会话的 fail-closed），契约由 `tests/scope-conflict.test.js` 固定。
- **`tool_activate` 必须先改状态、后刷新准入**。DSH 的 `resolve()` 每步都会
  重算 view，激活不生效的问题从来不在 resolve，而在 sync 时机——旧版本在改动
  前 sync，激活后没有刷新点，掩蔽集要等下一次 `tool_search` 才更新。
- **资源清理要注册进 `agent.ctx.effect(...)`**。`agent/disposed` 触发时 scope 已
  dispose，此时再注册会抛 `cannot create effect on inactive context`。
- **executor 检测必须在 `setExecutor` 之前、绑定必须在所有注册成功之后**。
  `setExecutor` 的清理只把 `record.executor` 置空，而 `selectExecutor` 沿 scope 链
  遇到该 record 就 break、**不会回退到 root**（`dsh-tools/lib/index.js:626-634`，
  隔离探针实测释放后 `TOOL_EXECUTOR_UNAVAILABLE` 且 scoped record 仍留在 map 里）。
  半途失败先占槽位会让该会话永久不可用。
- **目录实时性不受元数据缓存影响**：准入掩蔽后的 `toolSet` 直接决定 `describe()`
  的入参，`assembly.tools` 只含两个目录工具与已激活工具；目录每次从 `catalog(scope)`
  的注册全集直出，新增/注销工具即时反映。缓存只保存中文检索增强词表，不回灌
  幽灵工具、不决定工具存在或准入。

### 已知边界

- **own 层工具与其他插件同样被门控**：0.3.1 起 Agent own 层注册的工具（Team 工具、
  按会话注册的 MCP 工具等）经 `includeOwn: true` 与继承层工具使用同一 allow；同名
  时目录与执行都取近者定义，不再出现「own 层常驻可见」的旧豁免。动态新增的 own
  工具默认隐藏，激活后下一步放行。
- **schema 召回只认值、不全认属性名**：能力只写在布尔属性名里
  （`screenshot: { type: "boolean" }`）时没有值锚点，召不回来是**已接受**的
  漏召回边界；为不打开泛词通道，不引入手工词表。属性名与 `schemaText` 只参与
  覆盖/低权重排序，`title` 与属性名同名的值也不独立准入。
- **英文生成同义词有冷启动窗口**：新工具或参数 schema 变化后的第一次英文搜索
  仍只按本地名称/描述/schema 匹配，后台生成 `enKeywords` 完成后（后续查询）
  才增强召回；失败或模型不可用只退化为本地匹配，不写成功缓存、不阻断搜索。
- **动态中文召回有冷启动窗口**：内置工具名有随包静态中文词条
  （`lib/static-lexicon.js`）；MCP/第三方/运行时新增工具在后台模型生成并落盘
  词表前，中文查询仍只按实时英文名称与描述匹配，可改用英文名片段或空查询浏览。
  `autoMetadata=false` 时永远保持这条本地边界。历史口径更正：0.2.0 的「40/40」
  是隔离模型看目录后选工具的结果，真实中文检索命中率是 0/40。
- **`sync` 的 lift→restrict 瞬态窗口**：`sync()` 先撤旧 restriction 再下新的，
  两步之间是同步执行、没有 await，事件循环不会在窗口中间切换；但「撤旧 → 下新」
  期间发出的同步 `tools/change` 观察者可能读到短暂的全放行状态。窗口极窄且
  仅影响观察者视角，不改实现，记录为已知边界。
- **安装失败 = 完整回退**：网关安装失败（如目录工具名被占用）时该 Agent 回到
  原生全可见，等价于本插件未装；不会出现「目录工具在、但工具已被掩蔽却无法
  激活」的半残死局。`tests/scope-conflict.test.js` 固定此契约。

## 测试

### 前置：装开发依赖

本包**声明**了 8 个 peer 依赖，它们不会随本包安装：

| 声明的 peer | 谁用 |
|---|---|
| `@deepseek-ai/dsh-tools` | 生产代码（`index.js`）与测试 |
| `@deepseek-ai/dsh-tool-executor-native` | 生产代码（`index.js` 的 delegate 工厂） |
| `@deepseek-ai/dsh-scope` | **生产代码**（`lib/shadow.js`，`scopeOf`） |
| `@deepseek-ai/dsh-client-ui-primitives` | 插件自带的设置页（`client.js`，浏览器侧） |
| `@deepseek-ai/cordis` | 宿主运行时 |
| `@deepseek-ai/schemastery` | 配置 schema |
| `@deepseek-ai/dsh-llm` | 后台双语元数据生成（`lib/metadata-generator.js`） |
| `@deepseek-ai/dsh-home-paths` | 解析 `$DSH_HOME/storages/tool-registry/search-metadata.json` |

测试还会用到三个**经 `dsh-tools` 及其下游传递而来**的包（不声明为本包 peer，
npm 自动安装并提升到顶层），以及 UI 原语/React 的宿主提供版本：

| 传递依赖 | 谁用 |
|---|---|
| `@deepseek-ai/dsh-system-prompt` | 只用测试（`gateway` / `integration` / `lifecycle`） |
| `@deepseek-ai/dsh-agent`、`@deepseek-ai/dsh-session-projection` | 只用测试（`tests/lifecycle.test.js`，构造真实 Agent 注册表） |

全新克隆后先装依赖，否则 `npm test` 会在 import 阶段失败：

```bash
git clone <repo> && cd dsh-tool-registry
npm install          # 按 peerDependencies 装齐
npm test
```

`npm install` 会自动解析上面 8 个声明 peer，并连带装上它们自己的 peer。
也可以用 pnpm —— 但要确保 `autoInstallPeers` 没被关掉，否则 peer 依赖不会被
装上，测试同样会在 import 阶段失败。

> 不要把开发目录的 `node_modules` 指向 DSH 安装目录来「借」依赖：那样能跑起来，
> 但测试结果就依赖一个不受版本控制、随时会被换依赖操作移走的本机软链接。
>
> 注意 `dsh-scope` 这条：它已声明为本包直接 peer（生产代码 `lib/shadow.js`
> 直接 import，`tests/scope-conflict.test.js` 有 manifest 断言固定）。

### 跑测试

```bash
npm test
node --unhandled-rejections=strict --test tests/*.test.js   # 严格未处理拒绝模式
```

实测（0.3.5 定稿，23 个文件）：`npm test` 与
`node --unhandled-rejections=strict --test tests/*.test.js` 均为 **574/574 通过**。
实际总数以命令输出为准；下表按测试文件概括覆盖（项数随新增回归会变化，不作为
固定版本承诺）：

| 文件 | 项数 | 覆盖 |
|---|---|---|
| `tests/catalog.test.js` | 25 | 配置解包（`enabled` / `autoMetadata`、volatile/普通/缺省/显式 false）、分页参数规范化、本地匹配（含生成中文元数据/英文 getter 零读取/确定性排序）、单行摘要 |
| `tests/client.test.js` | 14 | 设置页双布尔字段：旧数值/翻译字段全删、两个 spec 同一张 SettingsFormModel、一次保存提交完整快照、摘要区分自动词表/仅本地检索 |
| `tests/schema-search.test.js` | 25 | **schema 抽取器**：键序规范文本、节点/深度/字符/锚点扫描上限、环/坏 getter/原型键降级、合并锚点与值锚点分类、**`title` 与属性名同名不进入值锚点**、**大量 examples 不挤掉 enum/const 能力值**、**超大 examples 按预算短路**、`catalogTools()` 四字段传输与名称集不变 |
| `tests/search-schema.test.js` | 17 | **schema 召回与误召回控制（真实 matcher）**：`office_convert` 仅 enum 声明 pdf/csv 时可被中英文查询召回、泛词 `path`/`format`/`content` 不独立召回、**同名 `title` 不重开泛词通道**、**enum 与兄弟属性名同名仍召回**、**大量 examples 不挤掉 pdf/csv**、布尔属性名漏召回边界、稀有锚点排序低于名称/别名、坏 schema 不抛错 |
| `tests/chinese-lexicon.test.js` | 14 | 本地 `segmentit` 混合分词与内容 token 过滤：停用词、单字符、纯标点、空输入，分词结果确定性 |
| `tests/search-chinese-tokenized.test.js` | 16 | 中文混合分词 token 覆盖规则：强字段准入、2–4 token 全覆盖、>4 token 覆盖率下限、单字过滤、生成关键词优先级 |
| `tests/metadata-generator.test.js` | 39 | 真实模型流式块组装、严格 JSON 解析、双语字段（`cnSummary`/`cnKeywords`/`enKeywords`）校验、提示词含规范化 schemaText、**工具描述/schema 声明为不可信数据**、**中文关键词动作动词+名词约束**、当前会话路由/低温/内容块数组/AbortSignal、非法输出整批丢弃 |
| `tests/metadata-coordinator.test.js` | 36 | 同步非阻塞、跨 Agent 按 `name + 签名`（含 schemaText）单飞、30/批与 2 批并发、失败退避/日志去重、卸载取消/旧代次迟到结果、`enKeywords` 防御性拷贝、真实 BlockAssembler 流 |
| `tests/search-metadata.test.js` | 38 | 内容签名含 schemaText（语义变化变签名、键重排不变）、多版本缓存、损坏/非法磁盘数据、串行读-合并-原子写、30 天惰性回收、写盘失败不 reject |
| `tests/search-dynamic-metadata.test.js` | 22 | 微博动态 MCP 中文元数据 RED/GREEN、实时目录装饰（含 schema 检索字段）、英文/空查询 getter 零读取、CJK 装饰异常降级、**真实协调器英文同义词召回**、**模型失败降级不写缓存**、CJK/空查询零读取 `enKeywords`、分页与幽灵工具防护 |
| `tests/lifecycle.test.js` | 18 | 补装/重复 apply/HMR/安装失败回退；`autoMetadata=false` 缓存/路径/LLM 抛错桩零访问；true 路径协调器接线、dispose、fail-open、缺 llm 启动 |
| `tests/gen-toolset.test.js` | 10 | **目录快照提取器**：模板字面量按 ES 语义反转义、分支按 web profile 实际配置选、**快照与运行时 `definition.description` 逐字一致**、无转义残留、无未替换插值残留、glob 采样分支按 profile 选定 |
| `tests/catalog-baseline.test.js` | 56 | 40 条中文查询**逐条走真实 `matchEntries`** 断言 expected 命中（40 条逐条 + 汇总命中率）+ fixture/目录快照数据完整性 + **中文词表对英文查询贡献恒为 0** |
| `tests/search-english.test.js` | 72 | **英文召回基准**：50 条英文自然语言查询逐条断言召回 + 50/50 汇总 + Top3 ≥ 45 + 四组各自满分 + 插入词/换序/词形容忍 + 宽召回受控 + 确定性（重复调用一致、逆序输入同结果）+ 动态工具按实时描述召回 + **C1 回归（别名准入：`run the test suite` 不空、`stop/halt the assistant` 长句不空）** + CJK 与 0.2.1 旧算法逐条逐字等价 |
| `tests/search-english-invariance.test.js` | 13 | **词表无关性（性质测试）**：词条必须含汉字；含 CJK 查询靠词表召回（探针有效性对照）；审查反例 + 批量英文/大小写/标点 + 400 条确定性伪随机 ASCII 在有/无中文词表下命中集逐字相同；名称精确查询不连坐；无命中串恒空；**`enKeywords` 只增不减且结果确定**；**中文路径绝不读取 `enKeywords`** |
| `tests/search-holdout.test.js` | 52 | **独立 holdout 泛化**：47 条未参与词表设计的说法逐条断言命中 + 汇总下界 + holdout 不复用 40 条基准 + 词条 ≠ 任何 holdout 整句 |
| `tests/static-lexicon.test.js` | 14 | 静态词表边界：每条词条必须含汉字、词条不等于任何完整查询、只覆盖内置名、**键集与真实工具面双向一致（缺键/多键都变红）**、**原型链安全**、运行时纯净（无 fs/LLM/缓存/计时器/import）、动态工具不被误召、不改 description |
| `tests/executor.test.js` | 8 | executor 自动检测：不接管已有 executor（debug）、链上无 executor 补 delegate（warn）、精确卸载、resume 恢复（含降级警告自身抛错不 reject） |
| `tests/gateway.test.js` | 20 | 门控、激活时序、executor 安装顺序（源码断言 + 注册失败重试）、旧 YAML 残留字段忽略、准入撤除、**提示词契约（最小必要集 / 不预激活 / 不叠加重叠 / Bash 足够时仅 Bash / 末页短提醒）** |
| `tests/integration.test.js` | 32 | 分页（limit 1–50/offset/nextOffset）、无协调器直装网关的完全本地检索（llm 抛错桩零调用、无缓存落盘）、**schema 独有能力（pdf/csv + 混合中文）走真实 `tool_search`**、**hits 形状/描述/激活执行不变**、泛词不刷目录、越界与无匹配提示区分、中文 query → tool_search → tool_activate → mock 执行、动态工具不被静态词表污染 |
| `tests/scope-conflict.test.js` | 17 | Agent 层工具与网关的作用域冲突：双向安装顺序、同名覆盖、反复 sync 幂等、准入刷新失败不 fail-open、安装失败完整回退、`sync(ctx)` 仅一份的防复发断言、manifest 死代码断言 |
| `tests/own-admission.test.js` | 11 | 统一准入：own Team/MCP 检索激活执行、reserved/run_code、动态增删、同名覆盖、resume、双向安装（2 项）、dispose/HMR、旧 allow 含 reserved、PTC/executor 不接管、定制 core 版本（rc.3/rc.5 unified）与 realpath |
| `tests/core-guard.test.js` | 5 | **启动能力守卫（0.3.5 新增）**：官方 core（无 `catalog` / 不认 `includeOwn`）启用即抛错且信息指明 unified 定制 core ≥`0.2.2-rc.3.unified.1`、`catalog` 或 `restrict` 缺一都拒绝、`tools` 缺失时信息仍可读、停用时保持惰性不探测、定制 core 上放行 |

集成测试直接加载真实的 `@deepseek-ai/dsh-tools` / `dsh-system-prompt` / `dsh-scope`，
进程内运行。无协调器直装网关的集成测试保持完全本地：不联网、llm 抛错桩被调用
即失败；后台生成与缓存链路的测试用可控模型流和临时 `DSH_HOME`，也不调用真实
外部服务。**不写**你的真实 `~/.dsh`：测试用 `DSH_HOME` 都指向临时目录；真实模型
隔离验收另用临时 home 和 mock 工具执行（见 Task 5 报告）。

> **读 `~/.dsh` 的明确例外（唯一一处）**：`tests/gen-toolset.test.js` 按设计**读取**
> 本机 web profile 的已安装实现做「运行时真值比对」——
> - `~/.dsh/profiles/web/node_modules/dsh-honcho-memory/honcho-memory.js`、
>   `.../dsh-auto-vision-bridge/lib/inspect-image.js`；
> - 以及 `~/.dsh/storages/tool-registry/catalog.json`（**只读工具名清单**，用于与
>   快照的 44 个非 `mcp__` 工具名双向核对；描述一律不从该缓存取值）。
>
> 这是刻意的：快照必须等于模型真正看到的描述，只有真实注册后的
> `definition.description` 才是权威真值。因此**这些包缺失时该测试会直接报错失败，
> 不会静默 skip**——用 skip 掩盖缺依赖，等于让「快照与运行时一致」这条保护静默消失。
> 在没装这些插件的机器上跑全套，请先按本文件「安装」一节把 web profile 依赖装好。

### 测试不能代替端到端验收

单元与集成测试跑在进程内，**不能**证明真实 DSH 会话里的行为。发布前在隔离
环境（临时 `DSH_HOME`、独立 profile、非生产端口、真实模型）逐条核对：

| 验收点 | 环境（profile / 安装方式） | 判定依据 |
|---|---|---|
| 首轮只有目录工具 | 隔离 profile / **装 tarball** | 会话日志里 `reason=initial` 的 `request/header`，其 `tools` 恰为 `tool_search` + `tool_activate` |
| 空查询浏览 + 检索激活 | 隔离 profile / **装 tarball** | `tool_search` 返回分页字段；`tool_activate` 回报「next step」 |
| 激活后下一步可调用 | 隔离 profile / **装 tarball** | 同一会话后续 `reason=change` 的 `request/header` 多出该工具，随后真实调用成功 |
| 搜索热路径零等待 | 隔离 profile / **装 tarball** | 首次中文搜索同步返回（实测耗时），后台元数据生成请求独立于搜索完成 |
| 自动双语元数据 | 隔离 profile / **临时 `DSH_HOME` + mock 微博工具** | 真实模型生成合法中文词表与英文同义词并落临时缓存；后续「发微博」与英文同义说法命中、激活与 mock 执行成功；`autoMetadata=false` 完全本地、schema 检索照常由回归测试覆盖 |
| PTC 不被接管 | 隔离 profile / **装 tarball** | root 挂 PTC executor 时 `run_code` 仍在、目录工具执行走 PTC |
| resume 激活恢复 | 隔离 profile / **装 tarball** | 重载会话后历史用过的工具自动回到激活集 |
| HMR 重载老会话仍生效 | 隔离 profile / **`link:`** | 改写插件源码触发 HMR 重载后，同一会话的后续轮次目录工具仍在、可重新激活并调用 |

前三条在**装 tarball** 的隔离 profile 里验证，即验证的是发布产物本身。自动双语
元数据链路按 Task 5 约束在临时 `DSH_HOME`、隔离副本与 mock 工具上验收：不调用
真实微博 MCP、不创建生产测试会话。HMR 重载必须在 `link:` 的隔离 profile 上验证，
因为 HMR 要监听源码目录才能触发重载——验证时的源码与最终 tarball 内的代码逐字节
相同（打包自同一份工作区），结论对发布产物成立。生产环境只做部署与健康检查，不跑功能测试。

## License

MIT
