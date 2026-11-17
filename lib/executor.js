/**
 * executor 自动检测：默认不接管第三方 executor，只在执行链断裂时补最小 delegate。
 *
 * ## 检测口径（隔离 spike 实证）
 *
 * - `tools.selectExecutor(scope)` 沿 scope 链（agent → preset → …）找最近的
 *   scoped executor，找不到回落 root，仍无则抛 `ToolExecutorUnavailableError`
 *   （`dsh-tools/lib/index.js:624-633`）。生产部署里 root 常驻 executor：
 *   dsh-base patch 固定挂 `@deepseek-ai/dsh-tool-executor-native`（PTC preset
 *   换成 `@deepseek-ai/dsh-tool-executor-ptc`）。
 * - **链上已有可用 executor（含 root 回落）→ 不接管**：装 delegate 会抢在
 *   scoped 选择之前（近者优先），改变第三方 executor 的调用路径，这是默认禁止的。
 * - **链上确实没有 executor → 目录工具自身连 schema 都渲染不出来**（
 *   `systemPrompt.tools()` 描述回调第一步就是 `selectExecutor().describe()`），
 *   原生执行链整体断裂。此时才创建最小 delegate 占住 agent scope 槽位。
 * - 同 scope 第二个 executor 抛 `Only one tool executor may be registered in
 *   each scope`（spike S1d 实证），所以检测必须发生在 `setExecutor` 之前。
 *
 * 为什么 delegate 是 native：本插件的准入层（`lib/shadow.js`）靠 `tools.resolve()`
 * 的 admitted 视图工作，native executor 的 `describe()`/`execute()` 原样投影
 * admitted 集——这与 root native executor 完全同型。若部署是 PTC root，本插件
 * 的链上检测会发现 PTC executor 存在而不接管，PTC 语义不受影响。
 *
 * @module dsh-tool-registry/executor
 */

/**
 * 在一个 scope 上安装工具执行 delegate（按需）。
 *
 * @param {object} options - 选项。
 * @param {import('@deepseek-ai/dsh-tools').ToolsService} options.tools - 工具注册表服务
 *   （须已声明 `tools` inject）。
 * @param {object} [options.logger] - 带可选 `warn` 的日志器。
 * @param {object} [options.scope] - executor 检测的 scope 键（agent scope；缺省 = global）。
 * @param {() => object} options.createDelegate - 创建 delegate 的工厂：返回
 *   `{ describe(tools), execute(input) }`。**只在确认链上没有 executor 后才会被调用**。
 * @returns {() => void} 精确 disposer（卸载本插件占用的 executor 槽位）；
 *   未安装时是无操作函数——两种形态调用方都可安全调用。
 */
export function installExecutor({ tools, logger, scope, createDelegate }) {
  // 检测：沿 scope 链（含 root 回落）找现有 executor。selectExecutor 找不到时抛
  // ToolExecutorUnavailableError——那正是「链上没有 executor」的信号。
  let existing;
  try {
    existing = tools.selectExecutor(scope);
  } catch {
    existing = undefined;
  }
  if (existing !== undefined) {
    // 默认不接管：第三方/部署 executor 已就位，装 delegate 反而会抢走它的调用。
    // 这是预期内的正常路径（生产 root 常驻 executor），不能是 warn：每次创建
    // 会话都会走到这里，warn 会在生产日志里刷屏；debug 级别留痕即可观察。
    logger?.debug?.(
      "dsh-tool-registry: 检测到作用域链上已有工具 executor，跳过 delegate 安装，"
      + "目录工具的执行沿用现有 executor",
    );
    return () => {};
  }

  const delegate = createDelegate();
  const disposer = tools.setExecutor({
    describe: (visible) => delegate.describe(visible),
    execute: (input) => delegate.execute(input),
  });
  // 链上无 executor 才会走到这里：罕见恢复路径（隔离 spike 实证的断裂形态），
  // 不是常规生产路径，一条明确的 warn 留痕可观察、不会刷屏。
  logger?.warn?.(
    "dsh-tool-registry: 作用域链上没有任何工具 executor，已安装最小 native delegate "
    + "以恢复目录工具与原生工具的执行链",
  );
  // setExecutor 的清理只把 record.executor 置空且不回退 root（dsh-tools 的
  // scoped record 留在 map 里），disposer 就是精确清理：调用一次即释放槽位。
  return () => disposer();
}
