# dsh-tool-registry

DSH 工具按需加载：工具默认**不进入模型上下文**，模型通过 `tool_search` 检索目录、`tool_activate` 激活后才可调用。检索覆盖工具名称、描述、**参数 JSON Schema**（`pdf`/`csv`/`screenshot` 这类只写在参数里的能力）与**中英双语说法**（随包中文词条、内置英文别名、后台生成的双语同义词）。0.4.0 起可选启用**向量检索**（OpenAI 兼容 embeddings，**默认关闭**）；0.5.0 起入口移到主设置「工具检索」；0.6.0 起**只支持本地向量模型**：内置 384/512/768/1024 维四个本机预设、默认 512 维 BGE-small 中文，删除云端模型/API Key/凭据依赖；0.7.0 起在卡片上**显式一键下载**缺失的本地模型权重（固定 HF commit、断点续传、SHA-256、原子发布），下载/启用前做真实维度自检；保存配置仍触发**插件级热重载**（dispose+apply，3080 进程/PID 不变），语义相近的工具也能被召回并与关键词结果按确定性规则融合。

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

DSH 的工具可见性有两层，插件在**注册层**做准入，所以「未激活」是**看不见也调不到**，而不只是看不见。

**DSH 0.3.0**：

1. **声明层**：`ToolStep.capture(tools, agent)` 抓一次该 scope 当前可见的条目声明，
   `systemPrompt.assemble({ toolStep })` 用同一份声明渲染 prompt 的 `tools` 数组。
2. **执行层**：`tools.execute({ calls, agent, toolStep })` 只跑该步骤声明过的条目；
   模型按名字调用未声明的工具会失败为 `UNKNOWN_TOOL`。

执行入口由 **root tool registry** 承担（`ctx.tools.setRoot(registry)`）：默认是
`@deepseek-ai/dsh-tool-registry-native`，由 `dsh-base` 挂好。**本插件不接管 root**
——接管会抢占部署选择的执行模式（PTC root 与 native root 语义不同）。

插件用 DSH 的 `tools.restrict({ allow, includeOwn: true })` 做统一准入：

```
agent/created
  └─ agent scope 挂网关（inject: tools, systemPrompt）
       ├─ register tool_search / tool_activate（own scope，永久常驻）
       ├─ restoreActivated()：从会话历史恢复仍注册的已用工具
       └─ shadows.sync(ctx)：
            catalog(scope) → 注册全集（近者覆盖、**限制前**）
            allow = 仍注册的两个目录工具 + 已激活且仍存在的受管工具
            tools.restrict({ allow, includeOwn: true })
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

**搜索热路径零等待（向量检索关闭时）**：每次调用都从实时注册全集构造目录条目
（名称、描述与参数 schema），绝不 `await` 模型或缓存写盘；`autoMetadata=false`
时**完全本地**（不读缓存、不写缓存、不调 LLM），schema 词法检索照常工作。向量
检索开启后，非空查询会额外 `await` 一次**有界**查询 embedding（受超时与熔断约束，
详见「向量检索」一节），空查询与关闭开关时仍为零等待。默认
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

**向量检索（可选，默认关闭）**：`vectorSearch=true` 且配置了端点/模型后，工具向量
按 `name + 描述 + canonical 参数 schema + 模型名` 的签名**增量**维护并落盘；非空
查询再取一次查询向量，与关键词命中按确定性 RRF 规则融合（`lib/vector-search.js`）。
向量结果**只新增命中或确定性重排，绝不删除关键词命中**；未配置、无索引、熔断、
请求失败一律降级为关键词检索并记去重告警，`tool_search` 不会因此失败。公开返回
结构（`hits/total/offset/nextOffset`）与命中字段与 0.3.x 逐字相同。

按关键词检索工具目录，返回工具名 + 单行摘要：

**使用策略（写在工具描述里，不注入系统提示）**：只在当前任务缺能力时搜索；
只考虑任务必需的工具；激活**最小必要集**，不预激活、不为备用叠加重叠工具；
**bash 能完成的任务只激活 bash**，不激活其他专用工具。末页 footer 保留一句同义短提醒
（`Activate only the tools you need for this task.`），不重复完整规则。

| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | string（必填） | 空串、纯空白查询 = **浏览目录**（按名称稳定排序分页）；非空查询按语言分流：**含汉字**走名称/英文描述/参数 schema/内置工具中文词条/已生成中文元数据的确定性匹配；**不含汉字**走按词匹配（词形归一 + 相关性排序 + 参数 schema + 生成英文同义词，绝不读取中文字段，见「中英文检索的边界」） |
| `limit` | number | 页大小，合法范围 **1–20**，默认 8；非整数退回默认值。**命中多于页大小时优先细化查询，而不是翻页** |
| `offset` | number | 页起点（非负整数，默认 0）；负数/非整数退回 0。用上一页返回的 `nextOffset` 翻页 |

返回字段：

| 字段 | 说明 |
|---|---|
| `hits[]` | 条目数组，每条只含 `name`、`description`（单行、最多 160 字符）、`activated`；不含参数 schema |
| `total` | 本次查询命中的总条数（空查询 = 目录全量大小） |
| `offset` | 本页起点 |
| `nextOffset` | 下一页起点；末页/空命中显式为 `null`（键始终存在） |

分页语义是**明确、有限的**：`limit` 统一夹紧到 **1–20**，默认页 **8** 条；空查询按目录顺序分页，想看全目录就翻页。
**命中多于页大小时优先细化查询，而不是翻页**——非空查询被截断时 footer 会追加一句
`This result is truncated: refine the query with a more specific term; ...` 的提示。
默认页从 30 收到 8 的实测依据：44 条真实工具目录快照平均每行约 129 字符，
30 条正文约 3874 字符，8 条正文约 1033 字符（约 **-73%**；含 footer 的完整渲染
实测约 3993 → 1392 字符/页，约 -65%）；典型查询命中 0–9 条，生产目录更大时
会直接顶满旧默认页。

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

### 向量检索（默认关闭；0.7.2 起纯本地预设 + 一键下载）

0.4.0 之前 DSH 当前 checkout（`0.2.2-rc.5.unified.1`）**没有**可复用的 embedding /
向量能力：全仓搜不到 `v1/embeddings`、`createEmbedding`、`embeddingModel`、
`vectorSearch`、`cosineSimilarity` 之类的实现，`ctx.llm` 只做对话补全。因此本插件
按最小、清晰、可测试的 **OpenAI 兼容 embeddings 接口**自建：端点、模型、超时全部
来自配置。0.6.0 起**只接本机服务**，不访问云端、不需要 API Key；0.7.0 的缺失权重下载只读 Hugging Face 镜像的固定 commit 文件，不新增 npm 依赖。

```
tool_search(query)
  ├─ 关键词路径：matchEntries（0.3.x 行为，完全不变）
  ├─ 向量索引：retain(entries) 增量排队（只算新增/签名变化）
  │    └─ 后台批处理 → POST {vectorBaseURL}/embeddings（本机 18888）
  ├─ 查询向量：非空查询 → LRU 缓存 → 一次有界 embeddings 请求
  └─ 融合：关键词命中 + 相似度候选按 RRF 合并 → 分页
```

#### 检索消歧层（0.9.0）

中文工具检索里，**排序比召回更容易出问题**。实测（基准 40 条 + 独立 holdout 47 条）：
纯关键词 Top1 = 33/40 · 32/47；纯向量 Top1 = 23/40 · 28/47；两者 RRF 融合后
83/87（95.4%）。逐条定位发现：**失败全部不是召回失败**（期望工具都在 Top4 以内），
而是排序错——因为区分信息压根不在语义空间里：

```
「这张截图里写的是什么字」期望 inspect_image
  read_image    相似度 0.440
  inspect_image 相似度 0.440   ← 完全相同
```

两个工具的描述都是「Read images」，没有一句说「什么时候用哪个」。此时换更强的
模型**没用**：RRF 权重调参、交叉编码器（bge-reranker-v2-m3）、LLM 重排三种手段
全部卡在同一批样本上。

0.9.0 加了**消歧层**（`lib/disambiguation.js`）：

- **只注入独占词**：某词在静态词表里只属于一个工具才算独占。共享词（如
  `read_image` / `inspect_image` 共有的「图片」「截图」）不携带区分信息，
  注入只会把两者的相似度拉平。
- **对比说明写用户会说的话**：「这张截图写了什么」而不是「视觉理解」。
- **最长词即具体性**：`matchEntries` 的词表命中分从固定 10 改为
  `10 + 最长命中字数`。「整理进」（3 字，`memory_store` 独占）因此压过
  「记忆」（2 字，三个工具共享）。权重 1 分/字，不改变
  「名称 20 > 描述 20 > 词表 10+」的既有优先级契约。
- **消歧文本进向量文档也进签名**：签名变化触发磁盘缓存全量重算，
  否则会留下「没有消歧信息」的旧向量，检索静默失真。

实测结果（生产真实链路 `matchEntries` + RRF 融合）：

| 模型 | 0.8.x Top1 / Top3 | 0.9.0 Top1 / Top3 |
|---|---|---|
| MiniLM 多语言 384 | 83.9% / 98.9% | 94.3% / 100% |
| BGE-small 中文 512 | 79.3% / 100% | 98.9% / 100% |
| **BGE-base 中文 768** | 86.2% / 100% | **100% / 100%** |
| **BGE-M3 多语言 1024** | 96.6% / 100% | **100% / 100%** |

`bge-base` 用 404MB 权重拿到 100%，优于 `bge-m3` 的 2.1GB —— 消歧层把
「模型差距」抹平了。

#### 模型预设与主设置入口（0.7.2）

配置入口在 **DSH 主设置 → 工具检索**（官方 `settings.section` 插槽，排序在「模型」
与「插件」之间）。页面内置四个本地预设，点一张卡就把 baseURL/model/timeout/
vectorPreset 暂存好并打开 `vectorSearch`（保存仍是显式动作）：

| 卡片 | 模型 | 维度 | 参数 | 本机状态 | 可下载字节 | 超时/定位 |
|---|---|---:|---:|---|---:|---|
| MiniLM 多语言 | `paraphrase-multilingual-MiniLM-L12-v2` | 384 | 118M | **可下载**（固定 revision，点击才下载） | 484,794,173 | 30000ms · 多语言轻量 |
| BGE-small 中文 | `bge-small-zh-v1.5` | 512 | 24M | **已有权重**（实测 95,827,648 B），**默认推荐** | 96,378,296 | 30000ms · 中文、最小 |
| BGE-base 中文 | `bge-base-zh-v1.5` | 768 | 102M | **可下载**（固定 revision，点击才下载） | 409,689,857 | 30000ms · 中文均衡 |
| BGE-M3 多语言 | `bge-m3` | 1024 | 568M | **已有权重**（2.27GB fp32） | 2,295,419,991 | 30000ms · 多语言长文本 |

四个预设全部指向 `http://127.0.0.1:18888/v1`。**只加预设不够**：18888 的
`oai2anthropic_proxy.py` 旧版本固定加载 bge-m3 并忽略 `request.model`（实测用
`bge-small-zh-v1.5` / `embeddinggemma-300m` 请求仍返回 bge-m3 的 1024 维向量）。
本地服务必须按 `model` 路由到对应模型目录；**未知模型必须报错**，不能静默回
bge-m3。四张卡都可下载缺失权重；本机已有 512/1024 时按文件尺寸识别、不会重复下载。
下载后仍需把目标目录注册到本地服务对应别名：

| 预设 | 默认目标目录 |
|---|---|
| MiniLM 384 | `~/models/paraphrase-multilingual-MiniLM-L12-v2` |
| BGE-small 512 | `~/models/bge-small-zh-v1.5` |
| BGE-base 768 | `~/models/bge-base-zh-v1.5` |
| BGE-M3 1024 | `~/models/bge-m3` |

- **一键字段**：`vectorSearch: true`、`vectorPreset`、`vectorBaseURL`、
  `vectorModel`、`vectorTimeoutMs`；`vectorApiKeyEnv` 隐藏保留、预设写空串。
  `enabled` / `autoMetadata` 不动。
- **无密钥、无凭据**：页面没有 API Key 输入框，也不再依赖
  `@deepseek-ai/dsh-api-remotes` / `ctx.remote.credentials`。旧 patch 里的
  `vectorApiKey` / `vectorApiKeyEnv` 仍可解析（后端凭据代码保留）但默认空、
  不展示；本机服务不需要鉴权。
- **切换模型靠现有签名机制**：`vectorModel` 是缓存隔离键，换模型后旧缓存整份作废、
  后台重建；失败照旧降级为关键词检索。
- **自定义本地端点**：`custom` 卡只把 `vectorPreset` 标成 `custom` 并展开高级区，
  **不覆盖**手填的 baseURL/model/timeout；旧 0.4.0/0.5.0 配置原样显示、无需迁移。
  不强制 loopback（设计未拍板），自定义远端地址仍可手填，但 0.7.0 的预设全部本地。
- 高级区默认折叠，只放 **Base URL / 模型名 / 超时（1–120000ms）**；没有凭据字段。
- `vectorPreset` 只是「上次点了哪张卡」的提示字段，不是第二真相：页面选中态按
  「端点 + 模型」反推，手改高级字段后自动落回「自定义」。
- **默认 512**：新配置的 schema 默认 `vectorPreset=local-bge-small-zh`、
  `vectorBaseURL=http://127.0.0.1:18888/v1`、`vectorModel=bge-small-zh-v1.5`、
  `vectorTimeoutMs=30000`；`vectorSearch` 仍默认 `false`。旧生产
  `local-bge-m3` 配置字段不变，不会被自动改写。

#### 0.7.2 一键下载与安装

四个卡片都有真实状态，**只有用户显式点击才会消耗带宽**：

- **未安装 / 失败 / 已取消**：主操作「下载并启用」或「重试下载」
- **下载中**：显示百分比、已下载/总字节、实时速度，可「取消」
- **已安装**：主操作「启用」
- 下载失败/取消保留临时 `.part`，重启后重试会从临时文件续传；目标已存在时
  不覆盖、不删除，合法模型直接识别，非法目录明确报错

下载源固定在 [lib/model-manifest.js](/Users/leo/Development/dsh-tool-registry/lib/model-manifest.js)：

| 预设 | Hugging Face 仓库 | 固定 revision | 权重文件/大小 | 总下载字节 |
|---|---|---|---:|---:|
| MiniLM 384 | `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` | `e8f8c211226b894fcb81acc59f3b34ba3efd5f42` | `model.safetensors` 470,641,600 B | 484,794,173 |
| BGE-small 512 | `BAAI/bge-small-zh-v1.5` | `7999e1d3359715c523056ef9478215996d62a620` | `model.safetensors` 95,827,648 B | 96,378,296 |
| BGE-base 768 | `BAAI/bge-base-zh-v1.5` | `f03589ceff5aac7111bd60cfc7d497ca17ecac65` | `pytorch_model.bin` 409,138,989 B | 409,689,857 |
| BGE-M3 1024 | `BAAI/bge-m3` | `5617a9f61b028005a4858fdac845db406aefb181` | `pytorch_model.bin` 2,271,145,830 B | 2,295,419,991 |

- **manifest 来源**：仓库固定 revision 的 metadata 提供文件列表与 LFS `sha256`；
  小配置/tokenizer 文件在实现时从同一 revision 实际下载并计算 SHA-256。所有
  哈希都来自真实文件，不编造；四个模型的大权重本轮**都没有实际下载**（512/1024
  本机已有权重只做尺寸识别）。
- **下载协议**：Node 内置 `fetch`/`fs`；每个文件 `.part`，`Range` 续传并带
  `If-Range: ETag`；服务端返回 200 忽略 Range 时安全重下该临时文件；完成后校验
  大小 + SHA-256；所有文件成功后才把同级临时目录原子 `rename` 到目标目录。
- **任务串行**：同一模型单飞；全局一次只跑一个下载任务，第二个请求返回 409。
- **路径安全**：API 只接受内置 preset id，不接受 URL/路径；manifest 内文件路径
  统一拒绝绝对路径/`..`，目标根目录可用 `TOOL_REGISTRY_MODEL_ROOT` 覆盖（测试/部署）。
- **API**：同源 HTTP，用 DSH 0.3.0 的 `webServer.register({ auth: "required" })`
  做**路由级鉴权**——未准入的请求在派发前就被挡掉，不会进入 handler；浏览器侧只带
  同源 Cookie，不接受客户端 token。
  - `GET /tool-registry/models`：四卡片状态快照
  - `POST /tool-registry/models/download` `{presetId}`
  - `POST /tool-registry/models/cancel` `{presetId}`
  - `POST /tool-registry/models/validate` `{presetId}`：最小真实 embedding 维度自检

**启用顺序**：下载完成（或本机已有模型）→ 服务端对当前 `vectorBaseURL` 发一条
最小 embedding，校验响应 `model` 与预设维度（384/512/768/1024）→ 通过后客户端
才用同一张 `SettingsFormModel` 一次性保存 `vectorPreset` / `vectorBaseURL` /
`vectorModel` / `vectorTimeoutMs` / `vectorApiKeyEnv=""` 并打开 `vectorSearch`。
保存失败只报错，模型文件保留但不假切换；任何失败不影响当前生效模型。

**自动重建索引**：0.7.0 在安装/配置热重载后主动把当前目录交给新 coordinator
`retain()`，不必等下一次 `tool_search`；模型名变化仍按现有缓存隔离规则整份作废
重建。`vectorSearch=false` 时协调器根本不构造，仍零向量网络请求；索引失败
fail-open 且日志去重，不阻塞 `apply`。

**边界**：本轮没有下载任何大权重，也没有把 mock HTTP 下载当成真实模型安装；
真实联网只验证了 metadata 与必要小文件可达。实际点击下载大文件仍需操作者确认。

#### 0.7.1 同源 API 与静态服务注入

0.7.0 的真实部署暴露了路由缺失事故：`apply()` 用 `ctx.get("webServer")` /
`ctx.get("connection")` 猜测服务，未声明依赖时返回 undefined，API 被静默跳过；
单测直接调用 `registerModelApi` 并注入 fake 服务，绕过了这次失败。

0.7.1 改为 rc.5 官方静态依赖：

```js
export const inject = ["agents", "tools", "systemPrompt", "webServer"];
```

apply 直接使用 `ctx.webServer.register({ kind:"exact", path, auth:"required",
handler })`，不再 `ctx.get`。缺服务时由 Cordis 依赖解析阻止 apply，不会静默丢
API。API 路径与官方 `open-in-app` 同源绝对路径一致：`/tool-registry/models` 等，
不带 `/api` 前缀；浏览器只带同源 Cookie。

0.3.0 变化：**不再需要 `connection` 服务**。0.2.2 的
`ctx.connection.requestRejection()` 已移除，鉴权改由 web server 的路由级
`auth` 承担，所以 `inject` 里去掉了 `connection`。

本插件兼容声明仍只列 web profile；`webServer` 由 web 宿主提供。不提供该服务的
非 web 宿主不会装载 0.7.1 的下载 API（框架依赖显式等待/失败，而不是静默降级）。

#### 0.7.2 浏览器定时器绑定修复

0.7.1 生产 GUI 暴露：`ToolRegistryController` 把裸 `setTimeout`/`clearTimeout`
赋给 `this.setTimeoutFn`/`this.clearTimeoutFn`，再以
`this.setTimeoutFn(...)` 调用，浏览器里 `this` 变成 controller，Chrome 抛
`Can only call Window.setTimeout on instances of Window`，轮询/取消 timer 失败。

0.7.2 默认实现改为在 `window`（无 window 时 `globalThis`）上发起的绑定包装：

```js
var timerHost = typeof window !== "undefined" && window !== null ? window : globalThis;
this.setTimeoutFn = function (fn, ms) { return timerHost.setTimeout(fn, ms); };
this.clearTimeoutFn = function (id) { return timerHost.clearTimeout(id); };
```

`opts.setTimeout` / `opts.clearTimeout` 注入能力保留。客户端回归测试用严格
`this === window` 的 timer 桩完整跑 startDownload→持续 poll→validate/save、
取消清理、dispose 清理，旧实现会真实变红，不再被 Node 宽松 timer 假绿。

#### 配置热重载（0.5.1 起，0.7.2 沿用）

0.5.0 的坑：行为字段都是 `.volatile()`，设置页保存后 DSH Loader 只做
「原地更新 ref」，**不会重启插件**——`apply()` 不重跑，`vectorCoordinator` 永远
是启动时的 `undefined`，所以设置页把向量检索从关改到开，实际不生效（生产事故）。

0.5.1 的修法：

- 10 个行为字段（`enabled` / `autoMetadata` / `vectorSearch` / `vectorBackend` /
  `vectorModelMirror` / `vectorBaseURL` / `vectorModel` / `vectorApiKey` /
  `vectorApiKeyEnv` / `vectorTimeoutMs`）**保持
  `.volatile()`**——这是设置页可写的前置条件（DSH `dsh-settings` 对非 volatile
  路径直接抛 `Config field "..." is not volatile`，删掉会弄坏保存）。
- 插件在 `apply()` 里监听 `loader/volatile-update`：只要变化的路径命中行为字段，
  就 `ctx.fiber.restart()`，把「原地更新」升级为一次真正的 **dispose + apply**：
  旧向量/元数据 runtime 释放、旧 `agent/created` 监听与网关回收，新 apply 用当前
  配置重建 runtime，并给已有 Agent 补装新网关。效果等价于「插件级重载」，
  **3080 进程与 PID 不变**。
- 只改 `vectorPreset`（纯 UI 状态）不触发重启：Loader 的 volatile 快路径照常更新
  展示字段，运行时不动。
- 代价：保存行为配置时插件会短暂重载（网关与后台任务重建）；这是「改完立刻生效」
  的必要代价，已在 `tests/hot-reload.test.js` 与 `tests/vector-lifecycle.test.js`
  用真实 Loader + 真实插件固定。

**开关与默认值**：`vectorSearch` 默认 `false`。关闭时插件不解析向量缓存路径、不构造
向量客户端、不发任何请求，检索行为与 0.3.x 逐字相同。开启但没配全端点/模型时：
构造期只告警一次，保持关键词检索，**零请求**。

**缓存与增量**：向量缓存落在
`$DSH_HOME/storages/tool-registry/tool-vectors.json`，结构
`{version, model, dim, tools:{name:{signature, vector, lastSeen}}}`。签名 =
`SHA-256(模型名 + 名称 + 归一化描述 + 归一化参数 schema)`：

- 描述或参数 schema 语义变化 → 签名变化 → 只重算该工具；
- 键顺序/空白变化 → canonical 文本不变 → 不重算；
- 换 `vectorModel` → 整个缓存作废（跨模型相似度没有意义），全部重算；
- 超过 30 天未见的条目惰性回收；落盘串行「读-合并-原子写」，写盘失败只告警，
  内存索引继续可用；
- 查询向量进内存 LRU（64 条）：同一查询串重复搜索只请求一次。

**融合规则（确定性，无随机）**：

```
score(tool) = (关键词名次 ? 1 / (K + 关键词名次) : 0)
            + (向量名次   ? 相似度 / (K + 向量名次) : 0)      K = 20
```

- 向量候选先过滤余弦相似度 < 0.3（L2 归一后点积）并截断 Top-20；
- 排序键：总分降序 → 有关键词名次优先 → 关键词名次升序 → 向量名次升序 → 名称升序；
- 关键词零命中时，融合结果就是向量候选（语义补足）；两路都空则返回空；
- 关键词名次靠后但向量高度相似的工具可以反超——这是向量改变排序的唯一来源；
- 向量候选为空（未启用/未配置/无索引/降级）时**原样返回**关键词数组。

**降级与可观测性**：

| 情形 | 行为 |
|---|---|
| 开关关闭 | 完全不触碰向量链路，零请求、零日志 |
| 开启但 `vectorBaseURL`/`vectorModel` 缺失 | 构造期告警一次，关键词检索，零请求 |
| 索引还没建好（冷启动） | 本次按关键词返回，后台继续构建（正常状态，不告警） |
| 查询 embedding 失败 | 本次降级为关键词结果，告警去重；结果与纯关键词逐字相同 |
| 连续失败 ≥ 2 次 | 熔断 60s：期间**零向量请求**，只记一条告警；冷却后半开放行一次，成功即恢复 |
| 单批索引失败 | 旧索引不受影响，失败签名按 1s→60s 退避重试，最多 3 次后停在 stopped |
| 部分工具失败 | 只影响这些工具的向量可用性，其余工具照常参与融合 |
| 关闭/重载（dispose） | 取消在途请求、清队列、失效旧代次，迟到结果不写缓存 |

公开输出结构完全不变：`hits` 每条仍只有 `name` / `description` / `activated`，
顶层仍是 `hits/total/offset/nextOffset`；降级信息只进插件日志（`warn`），不改变
模型看到的返回形状。

**无密钥、无凭据**：0.6.0 预设全部指向本机服务，页面没有 API Key 输入框，插件
也不再读写 DSH 凭据库。后端仍保留旧字段解析（`vectorApiKey` /
`vectorApiKeyEnv`）以兼容旧 patch，但默认空、不展示；请求不带 `Authorization`
头。若自定义远端服务需要鉴权，只能继续用旧配置字段（隐藏，不在 UI 展示）。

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

## 执行根（root tool registry）

DSH 0.3.0 删除了 executor 概念，执行由 **root tool registry** 承担：

- root 由**部署**选择并挂载：`ctx.tools.setRoot(registry)`。`dsh-base` 默认挂
  `@deepseek-ai/dsh-tool-registry-native`；PTC 部署挂 `@deepseek-ai/dsh-tool-registry-ptc`。
- root 通过 `include()` 拿到每个 scope 当前可见的注册，模型步骤用
  `ToolStep.capture(tools, agent)` 抓一次声明，`ctx.tools.execute()` 只跑该步骤
  声明过的条目。
- **本插件不装 root**：装 root 会抢占部署选择的执行模式。core 对同一 scope 只接受
  一个 root（`Only one root tool registry may be installed in each scope`），
  所以插件能装上就证明它没有接管。
- 缺 root 是**部署配置错误**，core 自己会抛 `ToolRegistryUnavailableError`
  （"Load a native or PTC tool registry in this composition before running the
  agent."）。插件只在 `lib/executor.js` 里做一次**只读探测**
  （`detectRootAvailable()`），缺 root 时记一条 debug 痕迹，不装任何东西。

准入层因此从 executor 换成了 scope restriction：`ctx.tools.restrict({ allow,
includeOwn: true })` 在 agent scope 上掩蔽未激活工具（**含该 scope 自身注册的
工具**），保留目录工具与已激活工具。

## 配置

```yaml
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
    autoMetadata: true
    # 向量检索默认关闭；开启后才按下面的端点/模型产生请求
    vectorSearch: false
    # 上次点选的本地模型卡片；仅展示提示，后端以 baseURL/model 为准
    vectorPreset: "local-bge-small-zh"
    vectorBaseURL: "http://127.0.0.1:18888/v1"
    vectorModel: "bge-small-zh-v1.5"
    # 模型源：空串 = 默认 HF 逐文件下载；填 http(s) 镜像根则整包 tar.gz（内网用）
    vectorModelMirror: ""
    # vectorApiKeyEnv: ""    # 旧配置兼容字段：隐藏、默认空；本地服务不需要
    # vectorApiKey: "..."    # 旧配置兼容字段：隐藏、不读不写
    vectorTimeoutMs: 30000
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用按需加载 |
| `autoMetadata` | `true` | 是否后台生成并缓存中文检索元数据；`false` = 完全本地（不读/写缓存、不调 LLM） |
| `vectorSearch` | `false` | 是否启用向量检索；`false` = 零向量请求、零缓存访问，行为与 0.3.x 逐字相同 |
| `vectorPreset` | `local-bge-small-zh` | 上次点选的本地模型卡片 id（`local-minilm-multilingual` / `local-bge-small-zh` / `local-bge-base-zh` / `local-bge-m3` / `custom`）。**只是提示字段**：后端仍以解析后的 `vectorBaseURL` / `vectorModel` 为准，手改字段后设置页显示「自定义」 |
| `vectorBaseURL` | `http://127.0.0.1:18888/v1` | 本机 OpenAI 兼容 embeddings 端点基址；实际请求 `{vectorBaseURL}/embeddings`；只接受 `http(s)://` |
| `vectorModel` | `bge-small-zh-v1.5` | 本地 embedding 模型名；同时是向量缓存的隔离键（换模型即整份重算） |
| `vectorModelMirror` | 官方分发仓 | **模型源**（只影响 `vectorBackend=local-onnx` 的权重获取）：缺省 = 官方分发仓 `https://github.com/huangzhixin0420/dsh-onnx-models/releases/download/v0.8.0`，下整包 `<镜像根>/<presetId>.tar.gz`，解包后**仍逐文件核对清单 SHA-256**（内网机器走这条）；**显式空串 = 回退 hf-mirror 逐文件下载**（旧行为逃生通道）；填其他 `http(s)` 镜像根则改用它。非 http(s) 归一为空串 |
| `vectorApiKey` | 未设置 | 旧配置兼容字段（`role('secret')`）：隐藏、默认空、不展示；本地无鉴权时不使用 |
| `vectorApiKeyEnv` | 空串 | 旧配置兼容字段（`role('credential-ref')`）：隐藏、默认空；后端凭据解析保留但不触发 |
| `vectorTimeoutMs` | `30000` | 单次向量请求超时（1–120000 毫秒）；超时即降级为关键词检索。高级区可改 |

`enabled` / `autoMetadata` 两个布尔字段是 0.3.x 的老契约（0.1.x 的 `autoTranslate` /
`summaryLength` / `defaultLimit` 已删除；目录分页由模型在 `tool_search` 参数里按需
指定，摘要长度固定 160 字符，都不是配置）。向量检索字段由独立的
`readVectorConfig()` 解析（`lib/vector-config.js`）：`readConfig()` 的输出仍**只有**
`enabled` 与 `autoMetadata`，老配置字段继续被忽略，历史基准逐字不变。

**旧配置兼容**：若 0.1.x/0.3.1 之前的 YAML 里残留旧字段，或没有
`autoMetadata`，插件不会崩——旧字段被忽略，`autoMetadata` 按缺省 `true` 生效。
不需要手工清理，但建议顺手删掉旧字段。0.5.0 的本地配置 `local-bge-m3` 原样
兼容；旧云端 preset id（`openai-small` / `openai-large` / `jina-v3`）不再匹配
预设，页面显示「自定义本地端点」，配置字段**不会被自动改写**。

十个 schema 字段都带 `.volatile()`（设置页可写的前提）。0.5.1 起行为字段变化会让
插件**自我重载**（dispose+apply，3080 PID 不变），`vectorPreset` 单独变化只更新
展示；详见「配置热重载」。设置页（主设置 → 工具检索）的可见编辑面是七个字段
（`enabled` / `autoMetadata` / `vectorSearch` / `vectorPreset` / `vectorBaseURL` /
`vectorModel` / `vectorTimeoutMs`，`vectorBackend=local-onnx` 时高级区另有
`vectorModelMirror`），同属一张 SettingsFormModel，单次提交完整快照
（单批 mutate + baseline revision 乐观锁），开关与选卡都不会自动提交。
`vectorApiKeyEnv` 仍在表单里但**不渲染**，仅用于兼容旧 patch；`vectorApiKey` 不读
不写。页面不再有 API Key/凭据引用输入，`package.json` 的 `dsh.client.inject`
只预载 `@deepseek-ai/dsh-client-ui-settings`（主设置宿主），不再依赖
`@deepseek-ai/dsh-api-remotes`。

## 安装

> **安装会改变该 profile 的工具可见性**（模型只看到目录工具，直到逐个激活）。
> 先在**隔离实例**上验证，再装到长期使用的 profile。

### 生产：装打包产物

生产 profile 必须装**打包产物**（tarball），不要 `link:` 到源码目录——`link:` 会让
profile 直接 import 开发目录，源码一保存就通过 HMR 作用于线上进程。打包安装的路径
固定在 profile 的 `node_modules` 下，开发目录的改动不再影响它。

**版本纪律**：打包后不得再改包内文件。要改就改源码、升版本号（patch 递增）、重新
`npm pack`，再重装 tarball——不允许在同版本号下替换已打包的内容。本次发布版本为
**0.11.1**（适配 DSH 0.4.0-rc.1：dsh peer 与 `compatibility.dsh` 上界放宽到 `<0.5.0`（`dsh-tools` 下界保留 `>=0.2.2-rc.3.unified.1`），动态 `import("@deepseek-ai/dsh-tool-executor-native")` 探测加一次性缓存；核心 ToolRegistry 与 includeOwn 逻辑不变，802 项测试全绿）。

**0.11.0**（适配 DSH 0.3.0-rc.1 的 ToolRegistry 架构：`includeOwn` 准入在新 `restrict({ allow, includeOwn })` 上重写，
不再依赖 executor 槽位与影子代理；新增 `lib/core-capabilities.js` 在运行时**实测**探测 core 能力——0.3.0 的
`ToolRestriction` 是结构类型、运行时不校验未知键，传 `includeOwn` 给不认它的 core 不会报错，只会静默漏出 own 层，
因此守卫用一个一次性 scope 实测「own 层注册的工具真的被掩蔽」而不是相信调用方声明的键名；移除 0.3.0 已废弃的
`@deepseek-ai/dsh-tool-executor-native` peer，`dsh` 兼容上限从 `<0.3.0` 放宽到 `<0.4.0`。802 项测试在真实
0.3.0 组合上全绿）

**0.10.0**（`tool_search` 分页收紧：默认页 30 → **8**、上限 50 → **20**。44 条真实
工具目录快照实测：每页上下文占用从约 3874 字符降到约 1033 字符（约 **-73%**）。
非空查询被截断时 footer 追加「优先细化查询、确实要翻页再用 offset」的提示；空查询
浏览文案不变；`limit` 参数描述改为按 `MAX_LIMIT` 动态拼接 `Page size (1-20, default 8)`
并提示「命中比页大小多通常说明查询太宽」。`MAX_DESCRIPTION_LENGTH`（160）、
`paginate`、`oneLineSummary` 均未改动）

**0.9.1**（默认模型源改为官方分发仓 `dsh-onnx-models` 的 GitHub Release 整包，
内网机器不再需要访问 hf-mirror；显式把「模型源」清空仍可回退 hf-mirror 逐文件）

**0.9.0**（新增检索消歧层与最长词加权：中文工具检索 Top1 从 96.6% 提升到 **100%**
（基准 40 + holdout 47 共 87 条）；消歧文本进入向量文档并纳入签名，签名变化触发
向量缓存全量重算。0.8.x 的本地 ONNX 后端、镜像源、下载重试、进度口径修复、
UI 两义性修复与 validate 真推理自检全部保留）。

**0.8.0–0.8.8**（本地 ONNX 自包含向量后端路线）：`local-onnx` 后端不依赖外部嵌入
服务，transformers.js 在插件子进程内直接算向量；模型可从镜像源一键下载安装
（镜像 404 自动回退 Hugging Face 官方源）；大文件下载自带自动重试与断点续传；
修正进度百分比与字节数的量纲口径；修复设置页「启用」点了没反应与模型卡两义性；
`validate` 端点改为做**真实推理自检**（加载权重跑一次核对输出维度），不再只查
文件在位。

**0.7.2**（修复生产 GUI 浏览器 timer 非法调用：默认 setTimeout/clearTimeout 改为 window/globalThis 绑定包装，保留 opts 注入；新增严格 this===window 的 startDownload→poll→validate/save/取消/dispose 回归。0.7.1 静态 inject 与 0.7.0 下载能力不变）。

**0.7.1**（修复 0.7.0 真实部署事故：把 webServer/connection 改成 rc.5 官方静态 inject，apply 直接用注入服务注册同源 API；不再 ctx.get 静默跳过。新增真实 Cordis Context 装载测试，证明四路由注册且匿名 401/认证 200。0.7.0 的一键下载/四模型 manifest/主动索引保持不变）。
旧 `0.2.1`、`0.3.0`、`0.3.1`、`0.3.2`、`0.3.3`、`0.3.4`、`0.3.5`、`0.4.0`、
`0.5.0`、`0.5.1`、`0.6.0`、`0.7.0`、`0.7.1`、`0.7.2`、`0.8.0`–`0.8.8`
tarball 不得覆盖。`0.3.4` 曾于 2026-11-18 以双语检索形态单独实装
到 web profile，与 main 上的同名 tarball 内容不同；`0.3.5` 起两条线合一。

**运行根前提**：本插件要求同 release train 的完整 DSH 运行根，支持三条：

| 运行根 | CLI / 官方 bundle / 全部 peer | core `@deepseek-ai/dsh-tools` | 需要 `allow-version` |
|---|---|---|---|
| rc.3 线 | `0.2.2-rc.3` | `0.2.2-rc.3.unified.1` / `.unified.2`（schema 检索验证基线为 `.unified.2`） | **需要**（CLI 版本号低于兼容下限） |
| rc.5 线 | `0.2.2-rc.5` | `0.2.2-rc.5.unified.1` | **不需要** |
| **0.3.0 线** | `0.3.0-rc.1` | `0.3.0-rc.1`（**需带 `catalog(scope)` + `restrict({ includeOwn })`** 的定制 core） | 见下 |
| **0.4.0 线** | `0.4.0-rc.1` | `0.4.0-rc.1`（**需带 `catalog(scope)` + `restrict({ includeOwn })`** 的定制 core，当前产物 `0.4.0-rc.1.unified.1`） | **不需要**（区间覆盖） |

禁止把定制 core 单独塞进旧 `0.2.2-rc.1` 安装树，也不要把不同线的 core 混进
同一运行根（反之亦然）。

**0.3.0 / 0.4.0 线的额外要求**（0.11.0 起）：

- 官方 `0.3.0-rc.1` / `0.4.0-rc.1` 发布包的 `dsh-tools` **没有** `catalog(scope)`，`restrict()`
  也不认 `includeOwn`——那会让 own 层工具静默漏出准入。插件在 `apply()` 里
  **实测**这两个能力（见 `lib/core-capabilities.js`），不满足就**启动即报错**，
  给出可读提示，绝不静默放行。
- 插件 `dsh.compatibility.dsh` 区间放宽到 `>=0.2.2-rc.3.unified.1 <0.5.0`：
  - **rc.5 运行根**：CLI `0.2.2-rc.5` 本身落在区间内，**免豁免**直装；
  - **0.3.0 运行根**：CLI `0.3.0-rc.1` 落在区间内，**免豁免**直装（前提是 core
    带上述两个扩展）；
  - **0.4.0 运行根**：CLI `0.4.0-rc.1`（含 `0.4.0-rc.1.unified.1` 定制 core）落在
    区间内，**免豁免**直装（前提是 core 带上述两个扩展）；
  - **rc.3 运行根**：CLI 版本号仍是 `0.2.2-rc.3`，低于下限，安装固定 tarball 前
    **必须**对插件 + CLI `0.2.2-rc.3` 使用官方 exact `allow-version` 豁免。

不得伪造 `engines.dsh` 或全局关闭兼容门。

**rc.5 运行根安装**（无需豁免）：

```bash
# 1. 打包（在仓库根目录）。文件名里的版本取自 package.json 的 version 字段
npm pack                      # 产出 dsh-tool-registry-0.9.0.tgz

# 2. 装进 profile（tarball 路径用绝对路径）；运行根为 CLI 0.2.2-rc.5 +
#    定制 core 0.2.2-rc.5.unified.1，版本区间已满足，不需要 allow-version
dsh plugin --profile <profile> add /abs/path/dsh-tool-registry-0.9.0.tgz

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
npm pack                      # 产出 dsh-tool-registry-0.9.0.tgz

# 2. 在隔离 profile 先登记 exact exemption；生产由主代理审查后同样执行
dsh plugin --profile <profile> allow-version dsh-tool-registry@0.9.0 \
  --dsh-version 0.2.2-rc.3 --accept-risk

# 3. 装进 profile（tarball 路径用绝对路径）
dsh plugin --profile <profile> add /abs/path/dsh-tool-registry-0.9.0.tgz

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
# 期望：file:/abs/path/dsh-tool-registry-0.7.2.tgz
# 反面：link:/Users/<you>/Development/dsh-tool-registry

# 2) 实际安装路径必须在 profile 的 node_modules 里
readlink -f "$P/node_modules/dsh-tool-registry"
# 期望：/Users/<you>/.dsh/profiles/<profile>/node_modules/dsh-tool-registry
# 反面：/Users/<you>/Development/dsh-tool-registry（说明还是 link:）

# 3) 装进去的版本应与 tarball 文件名一致
node -p "require('$P/node_modules/dsh-tool-registry/package.json').version"
# 期望：0.7.2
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

- **DSH 版本**：支持四条完整运行根——CLI/官方 bundle/全部 peer 为 `0.2.2-rc.3` +
  定制 core `0.2.2-rc.3.unified.1` / `.unified.2`（schema 检索验证基线为
  `.unified.2`），或 `0.2.2-rc.5` + `0.2.2-rc.5.unified.1`，或 **`0.3.0-rc.1` /
  `0.4.0-rc.1` + 带 `catalog(scope)` + `restrict({ includeOwn })` 的定制 core**。
  插件兼容声明为 `>=0.2.2-rc.3.unified.1 <0.5.0`：rc.5、0.3.0 与 0.4.0 运行根
  直接满足、免豁免；rc.3 运行根需官方 exact `allow-version`。依赖
  `tools.catalog(scope)`、`tools.restrict({ includeOwn: true })`、`agent.ctx`。
- **core 能力守卫（启动即报错）**：`apply()` 在 `enabled` 判定后**实测** core 的
  `catalog(scope)` 与 `restrict({ includeOwn: true })`。不认这两个扩展的 core 上，
  插件直接抛出可读错误——不会拖到首个会话才 `TypeError`，也不会让 own 层
  Team/MCP 工具静默漏出准入。之所以必须实测而不是读源码：0.3.0 的 `restrict()`
  对未知键**不报错**，不认 `includeOwn` 的 core 会静默只门控继承层。
  插件停用（`enabled: false`）时保持惰性，不探测、不报错。
- **PTC 可共存**：插件**不接管 root**（执行根由部署选择并挂载），所以 root 是 PTC
  时插件不干预，`run_code` 照常出现；core 对同一 scope 只接受一个 root
  （`Only one root tool registry may be installed in each scope`），插件能装上就
  证明它没有接管。
- **向量检索不依赖定制 core 扩展**：它只用全局 `fetch`、`node:crypto` 与
  `$DSH_HOME` 下的一个 JSON 缓存；0.7.2 不再需要凭据服务（旧字段解析保留）。
  因此向量检索在官方 core 上同样可用，只是插件的目录/准入主体仍要求 unified
  定制 core。
- **配置热重载依赖 Loader 事件**：0.5.1 监听 `loader/volatile-update` 触发
  `ctx.fiber.restart()`；要求 DSH Loader 在 0.2.2-rc.3/rc.5 两条运行根上提供该
  事件（两条线的 `cordis-plugin-loader` 同源，已用真实 Loader 测试覆盖）。
- **主设置页宿主**：0.5.0 的入口注册 `settings.section`，要求 web 端装载官方
  `@deepseek-ai/dsh-client-ui-settings-general`（rc.5 的 web bundle 自带）；缺它时
  页面不出现，插件本身仍照常工作，只是没有 UI 入口。插件管理页不再承载配置。
- **模型预设是静态表**：四条预设的模型名/维度/参数来自官方模型卡，本机实测只
  覆盖 bge-m3（1024）与 bge-small-zh-v1.5（512）。预设只负责填字段，不改变后端
  检索路径、缓存隔离或降级规则。
- **18888 必须按 model 路由**：旧版 `oai2anthropic_proxy.py` 固定 bge-m3 并忽略
  `request.model`；只加预设不会真正切换模型。未知模型必须由本地服务报错，不得
  静默回 bge-m3。
- **四模型都可下载，但当前本机只有 512/1024 权重**：MiniLM 384、BGE-base 768
  需要用户显式点击下载；下载完成并通过维度自检前不会启用，也不会影响当前模型。
  当前真正可工作的是 512（bge-small）与 1024（bge-m3）两档。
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
- **目录实时性不受元数据缓存影响**：准入掩蔽后的可见集直接决定
  `assembly.tools` 的内容，它只含两个目录工具与已激活工具；目录每次从
  `catalog(scope)` 的注册全集直出，新增/注销工具即时反映。缓存只保存中文检索
  增强词表，不回灌幽灵工具、不决定工具存在或准入。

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
- **向量检索的边界**：
  - 相似度阈值固定 `0.3`、Top-K 固定 `20`、RRF 常数固定 `20`，都不开放配置：
    不同 embedding 模型的分数尺度差异很大，先按「一个确定性默认」发布，避免
    用户在不了解尺度时把阈值调成永久降级。阈值偏低只会多召回噪声（融合排序仍
    由 RRF 决定），偏高只会少召回——两者都不会删掉关键词命中。
  - 冷启动窗口：新工具/描述变化后的**第一次**搜索仍只按关键词返回，后台补完
    向量后的后续查询才参与融合；`dispose()` 后未落盘的向量的确不会保留。
  - 查询 embedding 是同步等待（有界）：`vectorTimeoutMs` 内没返回就降级；因此
    向量检索会**增加**非空查询的最坏延迟（上限 = 超时时间），空查询不受影响。
  - 向量索引只用于排序/补召回，不决定工具存在、可见性、执行权或输出描述；缓存
    里的幽灵名称即使有向量也不会进入结果（融合只按实时目录条目取对象）。
  - 换模型或直改 `tool-vectors.json` 不保证兼容：版本/模型不符时整份缓存作废并
    重新 embedding，不会混合使用。
- **主设置页未在真实 GUI 点击验收**：0.7.2 用假 jsx 树覆盖注册/渲染/交互逻辑，
  真实浏览器里的视觉密度与 `SettingsFormModel` 落盘仍待 GUI 手测。
- **保存行为配置会短暂重载插件**：插件级 restart 期间（毫秒级）网关与后台任务会
  重建，已激活工具的会话可能看到一次极短的准入重算；这是热重载的已知代价，未在
  真实长会话上压测。
- **元数据后台任务的重载未单独压测**：`autoMetadata=true` 时重启会重建
  `MetadataCoordinator`（旧任务 dispose、新任务由新签名驱动）；测试只覆盖了
  `autoMetadata=false` 的向量 runtime 重载路径。
- **本机服务是唯一后端**：四个预设都指向 `http://127.0.0.1:18888/v1`；服务缺席
  或没有按 model 路由时，请求会失败并降级为关键词检索。`GET /v1/models` 不保证
  列 embedding 模型；模型名同时是缓存签名键。
- **四模型真实可用性**：本机只有 bge-small（512）与 bge-m3（1024）权重；
  MiniLM 384 / BGE-base 768 的 manifest 已生成但未实际下载，测试不声称它们真实可用，
  也不发起真实 embedding 大请求。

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
| `@deepseek-ai/dsh-home-paths` | 解析 `$DSH_HOME/storages/tool-registry/` 下的双语元数据缓存与向量索引缓存 |

向量检索（`lib/embeddings.js` / `lib/vector-index.js` / `lib/vector-search.js` /
`lib/vector-config.js`）**没有新增任何依赖**：HTTP 用全局 `fetch`，向量与签名用
`node:crypto` / `node:fs` / `node:path`，凭据通过可选的 `ctx.get("credentials")` 读取。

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

实测（0.7.2 定稿，34 个文件）：在**隔离测试副本**（core 与 DSH_HOME 都指向副本/
临时目录，`tests/own-admission.test.js` 的 realpath 契约要求）里，`npm test` 与
`node --unhandled-rejections=strict --test tests/*.test.js` 均为 **699/699 通过**；
在交付仓直接 `npm test` 为 **698/699**，唯一失败是那条要求「cwd 是副本」的
realpath 守卫（环境断言，不是功能失败），本仓恒不满足该断言、无需修代码。
实际总数以命令输出为准；下表按测试文件概括覆盖（项数随新增回归会变化，不作为
固定版本承诺）：

| 文件 | 项数 | 覆盖 |
|---|---|---|
| `tests/catalog.test.js` | 25 | 配置解包（`enabled` / `autoMetadata`、volatile/普通/缺省/显式 false）、分页参数规范化、本地匹配（含生成中文元数据/英文 getter 零读取/确定性排序）、单行摘要 |
| `tests/client.test.js` | 27 | 主设置「工具检索」页（0.7.2）：四张本地卡片 + 自定义本地端点、真实下载状态渲染（百分比/字节/速度/取消/失败重试）、下载中按钮与自动启用、下载后自动保存到 SettingsFormModel、维度自检失败不保存、默认 512、无 API Key/凭据输入、高级区只留 baseURL/model/timeout、`settings.section` 注册与 `dsh.client.inject` 精确声明 |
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
| `tests/integration.test.js` | 32 | 分页（limit 1–20、默认页 8/offset/nextOffset/截断 refine 提示）、无协调器直装网关的完全本地检索（llm 抛错桩零调用、无缓存落盘）、**schema 独有能力（pdf/csv + 混合中文）走真实 `tool_search`**、**hits 形状/描述/激活执行不变**、泛词不刷目录、越界与无匹配提示区分、中文 query → tool_search → tool_activate → mock 执行、动态工具不被静态词表污染 |
| `tests/scope-conflict.test.js` | 17 | Agent 层工具与网关的作用域冲突：双向安装顺序、同名覆盖、反复 sync 幂等、准入刷新失败不 fail-open、安装失败完整回退、`sync(ctx)` 仅一份的防复发断言、manifest 死代码断言 |
| `tests/own-admission.test.js` | 11 | 统一准入：own Team/MCP 检索激活执行、reserved/run_code、动态增删、同名覆盖、resume、双向安装（2 项）、dispose/HMR、旧 allow 含 reserved、PTC/executor 不接管、定制 core 版本（rc.3/rc.5 unified）与 realpath |
| `tests/vector-config.test.js` | 15 | 向量配置解析（0.6.0 纯本地）：缺省即 512 本地预设/30s/空凭据、baseURL/model/timeout 归一、旧 local-bge-m3 原样兼容、旧云端配置回落 custom、volatile 解包、非法回落、`readConfig()` 键集不变、`Config` 默认值与旧 secret 字段隐藏保留 |
| `tests/vector-presets.test.js` | 10 | **纯本地预设契约（0.6.0）**：四个本地模型 384/512/768/1024、全部 18888、无 kind/云端、默认 512、只有实测 bge-small 写体积、字段结构一致、反推/兼容 local-bge-m3、空配置默认 512 |
| `tests/model-downloader.test.js` | 10 | 0.7.0 下载器：固定 manifest/哈希来源、本地 mock HTTP 下载、Range 续传、坏包 SHA-256、取消重试、并发单飞、原子发布、目标不覆盖、路径/任意 preset 拒绝、快照可序列化 |
| `tests/model-api.test.js` | 4 | 0.7.0 模型 API：固定路径、同源鉴权 401、仅内置 preset id、URL/路径/额外字段拒绝、404/405/415/400、状态与维度自检响应 |
| `tests/model-api-apply.test.js` | 3 | **0.7.1 事故回归**：真实 Cordis Context 静态注入 webServer/connection，apply 注册四条同源路由；匿名 401、认证 200、未知 preset 400；缺 webServer 显式失败 |
| `tests/vector-embeddings.test.js` | 16 | OpenAI 兼容 embeddings 客户端：请求形状/鉴权头、密钥来源优先级、按 index 对齐、L2 归一、条数/下标/维度/零向量校验、超时与取消、错误消息不含密钥 |
| `tests/vector-index.test.js` | 16 | 向量索引缓存：内容签名、文档文本拼接与截断、put/get 拷贝、维度守卫、save/load 往返、换模型整份作废、坏数据逐条丢弃、30 天回收、并发合并写、写盘失败不 reject |
| `tests/vector-search.test.js` | 21 | 协调器 + RRF 融合：增量索引（只算新增/变化/批上限）、查询缓存、未配置/空查询/无索引边界、失败降级、连续失败熔断与冷却恢复、部分工具失败退避、dispose 迟到结果不写缓存、融合确定性与不丢关键词命中 |
| `tests/vector-integration.test.js` | 9 | 真实 `tool_search` 端到端：关闭零请求、未配置零请求、首次搜索后台建索引不阻塞、向量补足关键词零命中、确定性重排、空查询零请求、失败降级与关键词基线逐字相同、目录新增只算新工具 |
| `tests/vector-lifecycle.test.js` | 4 | root 生命周期（ESM mock）：关闭时 store/client/协调器/home 路径零访问；开启但缺配置不构造任何组件且告警；开启后只构造一次并共享给多个 Agent、卸载 dispose；**真实 Loader + 真实插件：行为字段变化触发 dispose+apply、旧 runtime 释放、新旧 Agent 都用新 coordinator、preset-only 不重建、关闭向量释放 runtime** |
| `tests/hot-reload.test.js` | 4 | **真实 Loader 机制（0.5.1 起热重载，0.7.0 沿用）**：真实 `cordis-plugin-loader` 挂全 volatile 夹具证明 0.5.0 的 volatile-only 变化不 dispose/不重跑 apply；行为字段清单与 `touchesBehaviorFields` 边界；断言 8 个行为字段必须保持 volatile（否则设置页保存被 dsh-settings 拒绝） |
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
