# dsh-tool-registry

DSH 工具按需加载：工具默认**不进入模型上下文**，模型通过 `tool_search` 检索目录、`tool_activate` 激活后才可调用。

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

只裁剪第 1 层，模型看不见工具但仍能凭历史按名调用。插件用第 2 层的 `when` 条件做真准入：

```
agent/created
  └─ agent scope 挂网关（inject: tools, systemPrompt）
       ├─ setExecutor：原样委托 NativeToolExecutor，不做额外裁剪
       ├─ register tool_search / tool_activate（own scope，无 when → 永久常驻）
       └─ 为每个 global 工具建同名影子代理：
            register(proxy, { when: () => activated.has(name) })
```

`when` 条件在步首 `tools.resolve()` 里逐工具求值，未通过的进不了 admitted 集合，于是：

- `toolSet.view(agent)` 不含它 → `describe()` 拿不到 → 模型看不见
- `tools.executable()` 返回 `undefined` → 模型调用得到 `UNKNOWN_TOOL`

准入在**步首**解析，所以 `tool_activate` 之后，工具在**下一步**才进入模型可见集。

### 影子代理

代理在 agent scope 上与原工具**同名注册**（shadow），`when` 条件挂在代理上。代理的属性用 **getter** 直接读当前 root view：

```js
get description() { return live()?.description ?? definition.description; }
```

不能缓存——MCP 服务器重连时是「注销旧代 → 注册新代」，definition 对象整个换掉；代理若持有旧引用，模型看到的就是重连前的旧描述。

## 工具

### `tool_search`

按关键词检索工具目录，返回工具名 + 一行摘要。

| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | string（必填） | 匹配工具名与中英关键词；空字符串返回全部 |
| `limit` | number | 最大返回条数，默认 10，上限 30 |
| `reindex` | boolean | 用当前模型重建检索索引（模型搜不到时用） |
| `names` | string[] | `reindex=true` 时指定要重建哪些工具；留空表示全部 |

返回条目含 `activated` 标记，模型能看出哪些已经激活。

### `tool_activate`

激活工具，使其在下一步进入模型可见集且可调用。

| 参数 | 类型 | 说明 |
|---|---|---|
| `names` | string[]（必填） | 要激活的工具名，须与 `tool_search` 返回的完全一致 |

未知名字被忽略并在 `unknown` 里回报，不会静默失败。

## 检索为什么需要翻译

DSH 内置工具的 description 是**规范英文**，模型却用**中文**检索。纯字形匹配跨不过中英鸿沟——实测 68 个真实工具、18 个中文查询词，`includes` 子串匹配的**零命中率是 14/18**（「读文件」「写文件」「运行命令」「发布微博」全部搜不到）。

插件的做法是：调用**会话当前使用的模型**，把每个工具的描述译成中英双关键词，缓存到 `~/.dsh/storages/tool-registry/catalog.json`，检索时按五个域分别加权：

| 命中位置 | 权重 |
|---|---|
| 工具名整段 / 词段 | 14 / 11 |
| LLM 中文关键词 | 10 |
| LLM 英文关键词 | 9 |
| 中文摘要 | 7 |
| 英文原描述 | 5 |

外加**词组匹配**（含宽松词组：查询实词按顺序出现在同一关键词里即可，中间可跳过其它词）。

### 实测命中率

真实 c2a 模型翻译 47 个工具后的检索结果（40 条查询词，只统计工具真实存在的项）：

| 指标 | 数值 |
|---|---|
| 零命中 | **0 / 40** |
| Top1 命中 | **34 / 40（85.0%）** |
| Top3 命中 | **40 / 40（100%）** |

对照（同一份真实翻译结果，只改检索打分）：

| 方案 | 零命中 | Top1 | Top3 |
|---|---|---|---|
| 纯 `includes` 子串（未翻译） | 14/18 | — | 2/18 |
| 翻译后，基础打分 | 0/40 | 31/40（77.5%） | 38/40（95.0%） |
| 翻译后 + 宽松词组 | **0/40** | **34/40（85.0%）** | **40/40（100%）** |

### 翻译提示词的要求

关键词必须覆盖**用户会用的不同说法**，不是单一表述。文件列举类工具需要 `列出文件 / 查找文件 / 文件列表 / find files / list files`，而不是只有 `文件搜索`——这一点实测决定了 Top1 能否命中（改提示词后 Top1 从 27/42 升到 31/42）。

### 增量维护

缓存里存每个工具的**描述指纹**。每次检索时与当前工具集比对：

| 变化 | 处理 | LLM 调用 |
|---|---|---|
| 新增工具 | 翻译并加入索引 | 1 次（批量） |
| 工具退出 | 直接移除 | **0** |
| 描述变了（MCP 重连） | 重新翻译 | 1 次 |
| 没变 | 什么都不做 | **0** |

新增一个工具约 80 token；首次 47 个工具约 4,000 token（一次性，之后走缓存）。

比对对象是 **root view**（`tools.view(undefined).visible`）——它只含全局注册的工具，不含 agent scope 上的影子代理与目录工具，所以不会把自己的产物算进去。

## 配置

```yaml
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
    autoTranslate: true
    summaryLength: 120
    defaultLimit: 10
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用按需加载 |
| `autoTranslate` | `true` | 是否自动调模型翻译工具目录。关闭后零 LLM 成本，但中文检索失效 |
| `summaryLength` | `120` | 目录条目里工具描述的截断长度（上限 500） |
| `defaultLimit` | `10` | `tool_search` 默认返回条数（上限 30） |

配置项带字段级 `.volatile()`，设置页可直接编辑，改完热生效。

## 安装

> **安装会改变该 profile 的工具可见性**（模型只看到目录工具，直到逐个激活）。
> 请在**隔离实例**上先验证；装到生产 profile 前先确认。

```bash
# 1. 装进 profile
cd ~/.dsh/profiles/<profile>
pnpm add link:/path/to/dsh-tool-registry

# 2. 在 package.json 的 dsh.profile.bundles 里加一行
#    "dsh-tool-registry"

# 3. 在 cordis.patch.yml 里启用（顶层 id 必须带 name）
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
```

## 兼容性与限制

- **DSH 版本**：`>=0.2.2-rc.1 <0.3.0`。依赖 `when` 条件、`agent.ctx`、`NativeToolExecutor` 导出。
- **执行模式**：native 与 PTC 都生效。PTC 下 SDK 绑定走 `tools.schemas(agent, toolSet)`，与 native 共用同一个 `toolSet`，所以 `when` 过滤同样生效——但 PTC 里模型只能直接调 `run_code`，其余工具要在程序里调 `tools.xxx()`。
- **root 视图不受影响**：插件只在 agent scope 上装网关，root 的工具可见性不变。其它插件读 `ctx.tools.view(undefined)` 拿到的是全量。
- **子代理**：每个 agent 各自装一份网关，子代理同样按需加载。
- **激活是会话级**：激活状态存在内存里，随 agent scope 销毁而清空；新会话要重新激活。

### 实现上踩过的坑

- 影子代理**必须建在 agent scope**。建在 root 会与原工具同层同名，抛 `tool "X" is already registered (for a per-agent variant, register through that agent's \`agent.ctx\` instead)`。
- **不能挂在 `tools/change` 回调里同步代理**。`register` 成功后会同步触发 `tools/change`，在回调里再 `register` 就是无限递归（实测 `RangeError: Maximum call stack size exceeded`）。插件改为在目录工具执行时惰性同步。
- **资源清理要注册进 `agent.ctx.effect(...)`**。`agent/disposed` 触发时 scope 已 dispose，此时再注册会抛 `cannot create effect on inactive context`。
- **不能用 `tools.restrict()` 做这件事**。它只能作用于 global 工具，且不能限制本 scope 自己注册的工具（实测报 `tools.restrict() names unknown global tool "tool_search"`）。
- **executor 无需裁剪**。`when` 过滤后的 `toolSet` 直接决定 `describe()` 的入参，`assembly.tools` 天然只含已激活工具。

## 测试

```bash
npm test
```

25 项测试：目录逻辑单元测试（14）+ 网关集成测试（11），集成测试直接加载真实的 `@deepseek-ai/dsh-tools` / `dsh-system-prompt` / `dsh-scope`，覆盖门控、激活时序、MCP 重连、代理撤除。

## License

MIT
