/**
 * 运行时 core 能力探测：按需加载准入层依赖的两个扩展。
 *
 * ## 为什么必须**实测**而不是读源码
 *
 * 0.3.0 的 `ToolRestriction` 是 TypeScript 结构类型，运行时**不校验未知键**：
 * `restrict({ allow, includeOwn: true })` 在不认 `includeOwn` 的 core 上
 * **不报错**，只是静默只门控继承层——own 层注册的工具（Team 的
 * `send_message`、MCP 工具、其他 Agent 的 own 注册）直接漏出准入。
 *
 * 这是**最危险**的一种不兼容：没有异常、没有日志、准入形同虚设。因此守卫
 * 必须用一个一次性 scope **实测**「own 层注册的工具真的被掩蔽」，而不是
 * 相信调用方声明的键名。
 *
 * ## 两个 core 的可见集 API 不同
 *
 * - 0.3.0：`ctx.tools.getAll(scope)` 列出 root 当前提供的条目；
 * - 0.2.2-rc.5：`ctx.tools.getAll` 不存在，可见集在 `ctx.tools.view(scope)`
 *   的 `.visible` map 里。
 *
 * 探测用 `visibleNames()` 统一这两种形态，插件因此能同时跑在 0.2.2-rc.5
 * 与 0.3.0 上。
 *
 * ## 探测的副作用边界
 *
 * 探测在**独立的临时 scope** 上进行：
 *
 * - scope 键是一个临时对象，与任何生产 Agent 无关；
 * - own 层注册的是探测专用工具名（`__dsh_tool_registry_probe__`），不与任何
 *   真实工具撞名；
 * - 探测结束后立即释放 scope 与注册，restriction 的 disposer 一并执行；
 * - 探测**不读**任何生产注册表状态，只用 core 自己的 API 造一个最小场景。
 *
 * 探测失败（core 抛错、API 形状不符）一律按「不支持」处理并抛出可读错误，
 * 绝不静默放行。
 *
 * @module dsh-tool-registry/core-capabilities
 */

/** 探测用的临时工具名；带前缀是为了极低概率地与真实工具撞名。 */
const PROBE_TOOL_NAME = "__dsh_tool_registry_probe__";

/** 造一个最小工具定义（只需名字与可执行的 execute）。 */
function probeTool() {
  return {
    name: PROBE_TOOL_NAME,
    description: "dsh-tool-registry 能力探测用的临时工具",
    parameters: { type: "object", properties: {} },
    output: {
      schema: { type: "object" },
      render: () => [{ type: "text", text: "probe" }],
    },
    execute: async () => ({ ok: true }),
  };
}

/**
 * 读一个 scope 当前可见的工具名。
 *
 * 兼容两种 core 形态：0.3.0 的 `getAll(scope)` 与 0.2.2-rc.5 的
 * `view(scope).visible`。
 *
 * @param {object} tools - `ctx.tools` 服务。
 * @param {object} scopeKey - 查看的 scope 键。
 * @returns {string[]} 可见的工具名。
 */
function visibleNames(tools, scopeKey) {
  if (typeof tools.getAll === "function") {
    return tools.getAll(scopeKey).map((definition) => definition.name);
  }
  if (typeof tools.view === "function") {
    const view = tools.view(scopeKey);
    return [...view.visible.keys()];
  }
  return [];
}

/**
 * 探测 core 的 `restrict({ includeOwn: true })` 是否真的掩蔽 own 层注册。
 *
 * 判据：在探测 scope 上注册一个工具，再用 `restrict({ allow: [], includeOwn:
 * true })` 掩蔽——如果 own 层的探测工具从可见集里消失，说明 `includeOwn`
 * 生效；如果仍在，说明 core 不认这个键（准入会漏出 own 层工具）。
 *
 * @param {object} options - 选项。
 * @param {object} options.scopeCtx - 探测 scope 的上下文（须带 scope 标签）。
 * @param {object} options.scopeKey - 探测 scope 的键（查询可见集时必须用它）。
 * @returns {boolean} core 是否支持 `includeOwn`。
 */
export function supportsIncludeOwn({ scopeCtx, scopeKey }) {
  if (scopeCtx === undefined || scopeCtx === null) return false;
  const tools = scopeCtx.tools;
  if (tools === undefined || tools === null) return false;
  if (typeof tools.restrict !== "function") return false;
  let disposeRegistration;
  let lift;
  try {
    disposeRegistration = tools.register(probeTool());
    const visible = visibleNames(tools, scopeKey);
    if (!visible.includes(PROBE_TOOL_NAME)) {
      // 探测工具根本不可见（core 形状不同或 register 失败）：无法判定，
      // 按不支持处理——保守失败胜过静默漏出准入。
      return false;
    }
    lift = tools.restrict({ allow: [], includeOwn: true });
    const after = visibleNames(tools, scopeKey);
    return !after.includes(PROBE_TOOL_NAME);
  } catch {
    return false;
  } finally {
    try { lift?.(); } catch { /* 探测清理失败不阻塞启动判定 */ }
    try { disposeRegistration?.(); } catch { /* 同上 */ }
  }
}

/**
 * 探测 core 的 `catalog(scope)` 是否返回**限制前**的注册全集。
 *
 * 判据：掩蔽一个 own 层工具后，`catalog()` 仍应列出它——目录必须与准入
 * 视图分离，否则 `tool_search` 只能搜到已激活的工具，按需加载就失去意义。
 *
 * @param {object} options - 选项。
 * @param {object} options.scopeCtx - 探测 scope 的上下文。
 * @param {object} options.scopeKey - 探测 scope 的键。
 * @returns {boolean} core 是否提供「限制前」的目录。
 */
export function supportsPreRestrictionCatalog({ scopeCtx, scopeKey }) {
  if (scopeCtx === undefined || scopeCtx === null) return false;
  const tools = scopeCtx.tools;
  if (tools === undefined || tools === null) return false;
  if (typeof tools.catalog !== "function") return false;
  if (typeof tools.restrict !== "function") return false;
  let disposeRegistration;
  let lift;
  try {
    disposeRegistration = tools.register(probeTool());
    lift = tools.restrict({ allow: [], includeOwn: true });
    const names = tools.catalog(scopeKey).map((definition) => definition.name);
    return names.includes(PROBE_TOOL_NAME);
  } catch {
    return false;
  } finally {
    try { lift?.(); } catch { /* 探测清理失败不阻塞启动判定 */ }
    try { disposeRegistration?.(); } catch { /* 同上 */ }
  }
}

export { PROBE_TOOL_NAME };
