# Schema 与双语同义词检索设计

日期：2026-11-18
状态：用户已审阅方案并明确开工。

## 意图

`tool_search` 当前只消费工具名称和描述，导致格式、动作等只写在参数 JSON Schema 中的能力无法召回；中文生成词表也不能改善纯英文查询。本次让 `pdf`、`csv`、`screenshot` 等已存在于工具定义中的能力可被中英文查询发现，新工具无需人工添加别名或修改插件代码。

## 目标

- 从实时 `tools.catalog(scope)` 保留并索引参数 schema，不依赖工具级描述重复能力词。
- 大模型从名称、完整描述和 schema 生成中英文同义词；英文查询可以使用英文生成词表。
- schema 的确定性本地检索在 `autoMetadata=false`、模型缺失或生成失败时仍有效。
- 参数语义变化使元数据签名变化；仅键顺序或空白变化不触发生成。
- 不修改 DSH core、准入/激活语义、向量模型依赖或 `tool_search` 的 hits 字段。

## 非目标

- 不新增手工维护的通用同义词表或按工具名配置的同义词。
- 不让通用参数词把大量无关工具单独召回。
- 不把完整 schema 暴露给搜索结果，也不在搜索热路径等待 LLM。
- 不在本次自动部署生产或发布 GitHub；完成后另行确认。

## 方案与取舍

采用「确定性 schema 词法 + LLM 双语元数据」。纯词法能离线闭合 schema 漏召回，但不能从没有任何相关文本的定义推断语义；LLM 同义词补跨语言表达，仍复用当前会话模型且异步执行。静态同义词表需要持续维护，不满足零维护目标；向量模型要求用户具备额外运行时，本期不引入。

## 数据与接口

新增 `lib/schema-search.js`，导出 `extractSchemaSearch(parameters)`，返回 `{ text, anchors, valueAnchors }`：`text` 是键排序、空白规范化且有节点/深度/字符上限的检索文本；`anchors` 是属性名、title、enum、const、examples 中的高精度词；`valueAnchors` 只保留 title/enum/const/examples 的**值**，供独立准入使用。与同一 schema 中任意属性名同名的 **title 值**不进入 `valueAnchors`（真实 MCP schema 常写 `format: { title: "Format" }`，这种标签不具专指性）；`enum` / `const` / `examples` 的值是真实能力值，即使与兄弟属性名同名也必须保留并可独立召回（布尔 flag 与 `format` enum 并存是常见 MCP 写法）。递归遍历使用环检测，只读取本地数据，不解析远程引用；非法或超限内容截断/降级，不让目录搜索失败。参数 description 进入 `text`，但不直接进入 `anchors`。

`ShadowRegistry.catalogTools()` 的 Map 值由描述字符串升级为 `{ description, schemaText, schemaAnchors, schemaValueAnchors }`；名称键、reserved 过滤和 `managedNames()` 不变。`tool_search.execute` 把四个字段带进内部条目，并按查询语言只装饰对应生成字段（中文 `cnSummary/cnKeywords`、非 CJK 非空 `enKeywords`、空查询不装饰），输出 hits 仍只有 `name/description/activated`。

`metadataSignature(name, description, schemaText = "")` 将 schemaText 加入签名，并递增提示词版本。缓存变体新增 `enKeywords`；旧缓存继续可读，旧签名只按既有 getLatest 规则临时兜底，当前签名仍需重新生成。

## 检索与误召回控制

英文和中文路径都消费 schema 文本；中英文生成关键词分别进入对应语言路径。schema 分低于名称和静态别名。通过实时目录文档频率区分专指词与泛词：稀有 **值锚点**可独立锚定召回，泛化参数词和参数描述只参与覆盖/排序，不能独立召回；与属性名同名的 title 值同样不独立准入。多词查询仍需满足覆盖率；专指 schema anchor 可解决中文混合查询中的动作词未命中，但不能绕过实时目录或激活限制。能力只写在布尔属性名里（`screenshot: { type: "boolean" }`）时没有值可锚定，这类漏召回是已接受的边界，不加手工词表。

## 验证

严格 TDD 覆盖：office_convert 仅在 format 枚举声明 pdf/csv 时可被对应中英文查询命中；screenshot 由 schema 命中且 read_image 的既有强别名排名不下降；生成英文同义词可被纯英文查询使用；关闭元数据时 schema 检索仍工作；参数变化改变签名而键重排不变；泛词不大面积召回；坏 schema 不使搜索失败；hits 结构、实时目录、激活和既有基准不回退。集成层还要验证真实 `tool_search`：`autoMetadata=false` 等价路径下 schema 独有能力可被中英文查询命中、hits 形状与描述不变、命中后激活执行照旧、泛词不刷目录；真实协调器下英文生成同义词可召回、模型失败不写成功缓存也不阻断搜索、中文与空查询绝不读取 `enKeywords`。最后运行全部 Node 测试、严格 unhandled-rejections 模式，并在隔离副本安装 `dsh-tools-0.2.2-rc.3.unified.2.tgz` 后重跑两种模式。
