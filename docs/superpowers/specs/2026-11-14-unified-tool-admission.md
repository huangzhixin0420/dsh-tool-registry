# DSH 全工具统一准入设计

日期：2026-11-14
状态：用户已确认 fork 主仓并开工

## 目标

新会话只常驻 `tool_search`、`tool_activate`。普通内置工具、按会话注册的 MCP 工具、Team 工具及其他 Agent own 层工具都进入同一实时目录，检索并激活后才进入模型 schema 与执行准入。会话恢复时恢复仍存在的已用工具。

## 核心决策

在 fork `huangzhixin0420/deepseek-harness` 的 `packages/core/tools` 增加两个公共能力：

```ts
interface ToolRestriction {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
  readonly includeOwn?: boolean
}

ToolsService.catalog(scope?: ScopeKey): readonly ToolDefinition[]
ToolsService.restrict(filter: ToolRestriction): () => void
```

- `includeOwn` 省略或为 `false` 时完全保留上游语义：restriction 只过滤继承层，own 层始终可见，且 allow/deny 不得命名 own 工具。
- `includeOwn: true` 时，同一 allow/deny 同时过滤当前 Agent own 层与继承层；校验可命名当前视图中的任意已注册工具。
- `catalog()` 返回当前 scope 完成近者覆盖后的全部注册定义，不受 restriction 和条件 `when` 影响；它不是模型可见集，也不授予执行权。
- `view()` 继续作为可见性与执行的唯一准入源；`get()`、`definitions()`、`schemas()`、`executable()`、`resolve()` 和 `ResolvedToolSet.view()` 不得绕过它。
- `run_code` 仍是保留传输名，不得注册、激活或写入 restriction。

## 插件适配

`dsh-tool-registry` 删除对 `tools.layers`、`view().restrictableNames` 和手工 scope 链定义查询的依赖，改用 `catalog()`。`sync()` 使用 `restrict({ allow, includeOwn: true })`，allow 为“仍注册的目录工具自身 + 已激活且仍存在的受管工具”。

动态新增工具不在既有 allow 中，因此注册后默认不可见、不可执行，但会立即出现在实时目录；激活后下一次同步放行。同名时目录只保留最近 scope 的定义，与执行语义一致。不得恢复同名影子代理。

## 生命周期与失败语义

- 保留每个 Agent 独立的 `activated`、安装顺序、dispose、HMR 和失败完整回退。
- resume 从真实历史恢复仍存在且受管的工具；读取失败只警告，不阻断会话创建。
- restriction 刷新失败先恢复旧 allow；恢复也失败则撤清本插件限制并抛错。该插件是上下文与选择优化，不是权限安全边界。
- 不接管已有 native/PTC/第三方 executor，不改变 Team、MCP 或 Web 前端注册代码。

## 版本与上游维护

核心定制基于上游 `master` 的 `0.2.2-rc.3`，包版本向前标为 `0.2.2-rc.3.unified.1`；插件从 `0.2.3` 升为 `0.3.1`，并将 dsh-tools peer 下限设为带统一准入能力的版本。后续通过 `upstream` remote 合入上游更新，定制集中在公共 restriction/catalog 接口。

## 验证与发布边界

- 全程 TDD，每个新行为先取得 RED，再最小实现至 GREEN。
- 核心覆盖默认兼容、own allow/deny、执行拒绝、动态注册、同名覆盖、step admission、dispose 与保留名。
- 插件覆盖普通/MCP/Team 形态、搜索激活执行、双向安装顺序、动态增删、resume、HMR、executor/PTC 与卸载恢复。
- 使用隔离 DSH home/profile 和固定构建产物验收；不在生产创建会话或调用工具。
- 核心不得单独插入现有 rc1 安装树：rc3 定制核心必须与 CLI、官方 bundle 和 peer 依赖组成同 release train 的完整并行安装根；保留旧 rc1 根作为回退。
- 生产切换前独立复审。部署后只检查版本、hash、PID、last exit、3080 HTTP 和开发目录句柄。
- 保留所有现有未提交改动；不 reset、不 clean、不提交、不推送、不公开发布，除非用户另行明确要求。
