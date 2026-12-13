/**
 * 执行根（root tool registry）/ executor 适配层。
 *
 * ## 两个 DSH 代际，两种执行模型
 *
 * ### 0.3.0：root tool registry（executor 概念已删除）
 *
 * 0.2.2 的 `tools.setExecutor({ describe, execute })` 把「模型可见的工具集」与
 * 「实际执行入口」耦在一起。0.3.0 把它拆成两半：
 *
 * - **执行入口**由 root registry 承担。`ctx.tools.setRoot(registry)` 装一个 root，
 *   root 通过 `include()` 拿到每个 scope 当前可见的注册；模型步骤用
 *   `ToolStep.capture(tools, agent)` 抓一次声明，之后 `ctx.tools.execute()` 只跑
 *   该步骤声明过的条目。`@deepseek-ai/dsh-tool-registry-native` 是默认 root，
 *   `dsh-base` 已经挂好它。
 * - **可见性**由 `ctx.tools` 的 scope 层模型承担（`visible()`/`names()`/
 *   `registered()`），restriction 在 scope 层求值，不在 executor 里。
 *
 * 因此 0.3.0 上旧实现里「检测链上有没有 executor、没有就补一个 delegate」的
 * 全部复杂度都不再成立：
 *
 * - 没有 `selectExecutor()`，也就没有「链上已有 executor → 不接管」的判断；
 * - 没有 `setExecutor()`，也就没有「同 scope 第二个 executor 抛
 *   `Only one tool executor may be registered in each scope`」的槽位竞争；
 * - `dsh-base` 默认挂 native root，缺 root 时 0.3.0 自己抛
 *   `ToolRegistryUnavailableError`（"Load a native or PTC tool registry in this
 *   composition before running the agent."），这是**部署配置错误**，不是插件该
 *   兜底的运行时故障。
 *
 * 0.3.0 上本插件**不装 root**：装 root 会抢占部署选择的执行模式（PTC root 与
 * native root 语义不同），那是部署的决定，不是按需加载插件的决定。
 *
 * ### 0.2.2：executor（需要本插件自己补 delegate）
 *
 * 0.2.2 上 `tools.selectExecutor(scope)` 沿 scope 链（含 root 回落）找最近的
 * scoped executor，找不到就回落 root，仍无则抛 `ToolExecutorUnavailableError`。
 * 生产部署里 root 常驻 executor（`dsh-base` patch 挂 native executor），所以
 * 默认**不接管**；只有链上确实没有 executor（目录工具连 schema 都渲染不出来）
 * 时才补一个最小 delegate。
 *
 * ## 本插件真正的准入层（两代通用）
 *
 * 准入载体是 scope restriction，不是 executor：
 * `ctx.tools.restrict({ allow, includeOwn: true })` 在 agent scope 上掩蔽未激活
 * 工具（含该 scope 自身注册的工具），保留目录工具与已激活工具。见 `lib/shadow.js`。
 *
 * @module dsh-tool-registry/executor
 */

/**
 * 运行时是否提供 0.3.0 的 root registry 形态。
 *
 * 判据是**能力面**而不是版本号：`setRoot` 与 `getAll` 同时存在才按 0.3.0 处理。
 *
 * @param {object} [tools] - `ctx.tools` 服务。
 * @returns {boolean} 是否为 root registry 形态。
 */
export function hasRootRegistry(tools) {
  return typeof tools?.setRoot === "function" && typeof tools?.getAll === "function";
}

/**
 * 探测运行时的工具根（root registry）是否可用。
 *
 * 0.3.0 的 root 由部署选择并挂载（`dsh-base` 默认挂 native root）。插件**只读**
 * 它、不接管它：探测结果只用于给可读的启动痕迹，不用于安装任何东西。
 *
 * @param {object} options - 选项。
 * @param {object} [options.tools] - `ctx.tools` 服务（root 未挂时 `ctx.tools` 本身
 *   仍存在，但 `getAll()` 会抛 `ToolRegistryUnavailableError`）。
 * @param {object} [options.logger] - 带可选 `debug` 的日志器。
 * @returns {boolean} root 是否可用（能列出条目）。
 */
export function detectRootAvailable({ tools, logger } = {}) {
  if (!hasRootRegistry(tools)) return false;
  try {
    tools.getAll();
    return true;
  } catch (error) {
    // root 缺失是部署配置问题（dsh-base 未挂 native/PTC root），不是插件故障。
    // 这里只留痕不抛：插件停用时保持完全惰性，也让网关先装上、错误留给首个会话。
    logger?.debug?.(
      `dsh-tool-registry: 当前组合没有可用的工具根（root tool registry），`
      + `目录工具的执行会失败：${error?.message ?? String(error)}`,
    );
    return false;
  }
}

/**
 * 在一个 scope 上安装工具执行 delegate（**仅 0.2.2 代际需要**）。
 *
 * 0.3.0 上没有 executor 概念，本函数不做任何事——root 由部署挂载，插件不接管。
 *
 * @param {object} options - 选项。
 * @param {object} options.tools - 工具注册表服务（须已声明 `tools` inject）。
 * @param {object} [options.logger] - 带可选 `warn` 的日志器。
 * @param {object} [options.scope] - executor 检测的 scope 键（agent scope；缺省 = global）。
 * @param {() => object | Promise<object>} options.createDelegate - 创建 delegate 的
 *   工厂：返回 `{ describe(tools), execute(input) }`。**只在确认链上没有 executor
 *   后才会被调用**。可以是异步的（动态 import 0.2.2 专有的 executor 包）。
 * @returns {Promise<() => void>} 精确 disposer（卸载本插件占用的 executor 槽位）；
 *   未安装时是无操作函数——两种形态调用方都可安全调用。
 */
export async function installExecutor({ tools, logger, scope, createDelegate }) {
  // 0.3.0：root registry 形态，没有 executor 槽位，也不该接管 root。
  if (hasRootRegistry(tools)) {
    logger?.debug?.(
      "dsh-tool-registry: 当前 core 使用 root tool registry 形态，"
      + "执行根由部署挂载，本插件不接管",
    );
    return () => {};
  }

  // 0.2.2：检测链上（含 root 回落）是否已有 executor。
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

  // 委托工厂可能是异步的（0.2.2 的 `NativeToolExecutor` 需要**动态 import**：
  // 该包在 0.3.0 下不存在，静态 import 会让插件连加载都做不到）。core 的
  // `setExecutor()` 接受同步对象，因此这里同步等待工厂完成——
  // executor 安装是安装期的同步步骤，等一个已 resolve 的 import 不引入竞态。
  const delegate = await createDelegate();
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
