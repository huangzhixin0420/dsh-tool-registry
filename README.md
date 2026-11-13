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
| `query` | string（必填） | 匹配工具名与描述，大小写不敏感；空字符串返回全部 |
| `limit` | number | 最大返回条数，默认 10，上限 30 |

返回条目含 `activated` 标记，模型能看出哪些已经激活。

### `tool_activate`

激活工具，使其在下一步进入模型可见集且可调用。

| 参数 | 类型 | 说明 |
|---|---|---|
| `names` | string[]（必填） | 要激活的工具名，须与 `tool_search` 返回的完全一致 |

未知名字被忽略并在 `unknown` 里回报，不会静默失败。

## 配置

```yaml
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
    summaryLength: 120
    defaultLimit: 10
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 是否启用按需加载 |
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
