/**
 * resume 激活恢复：从会话历史里读出模型用过的工具名，交回准入层。
 *
 * ## 数据源（隔离 spike 实证）
 *
 * `agent.session` 的事件日志里，`tool/call` 事件的 `data.name` 是模型实际调用的
 * 工具名——这是 DSH 工具执行管线自己落账的事件
 * （`dsh-tools/lib/pipeline.js:188`：`agent.session.append("tool/call", { turn,
 * step, callId, name, arguments })`）。与解析 `assistant/message` 的 `tool-call`
 * 块相比，`tool/call` 只在管线真正派发调用时 append，不含「模型想调但被掩蔽
 * 拒绝」的噪音，是更可靠的历史调用记录（见
 * `.superpowers/sdd/2026-11-14-llm-free-catalog/llm-free-evidence/spike-executor-resume-output.txt`
 * 的 S2a/S2b 对照）。
 *
 * 恢复语义（设计既定）：
 * - **只恢复仍存在且受管的名字**：历史名字先过 `isManaged` 过滤（调用方 =
 *   网关，用目录准入层的受管名集合判定），已下线的工具不进 activated；
 * - **历史/目录读取或过滤失败只警告，不阻断创建**：恢复是体验增强，不是正确性
 *   前提——session 读取抛错（存储不可用、种子损坏等）或 `isManaged` 抛错
 *   （catalog 遍历期间 description getter 异常）时 activated 保持为空，模型仍可
 *   经 tool_search 重新激活，绝不能让 resume 失败，也绝不能以未处理拒绝的形式逃逸。
 *
 * @module dsh-tool-registry/activation-history
 */

/**
 * 从 Agent 的会话历史恢复已用工具名。
 *
 * 同步收集 + 可等待返回：监听器（`agent/created`）可以 await 它，也可以忽略。
 * 任何异常都在内部消化成警告——本函数**永不 reject**。
 *
 * @param {object} agent - Agent 实例（`agent.session` 是可读历史）。
 * @param {Set<string>} activated - 已激活集合（就地并入恢复的名字）。
 * @param {(name: string) => boolean} isManaged - 名字是否受管（仍存在且参与准入）。
 * @param {object} [logger] - 带可选 `warn` 的日志器。
 * @returns {Promise<string[]>} 本次恢复的名字（已过滤、去重）。
 */
export async function restoreActivated(agent, activated, isManaged, logger) {
  const restored = new Set();
  /** 降级警告：warn 自身抛错（logger 故障、transport 异常）也绝不逃逸。
   * 本函数对调用方的契约是**永不 reject**，warn 也不例外。 */
  const warnSafely = (message) => {
    try {
      logger?.warn?.(message);
    } catch {
      // 日志通道故障：降级为静默。抛出去会变成未处理拒绝（index.js 的
      // fire-and-forget 调用点没人 await），违反 strict unhandled-rejections。
    }
  };
  try {
    const events = agent?.session?.snapshotEvents?.();
    if (events !== undefined) {
      for (const event of events) {
        if (event?.type !== "tool/call") continue;
        const name = event.data?.name;
        if (typeof name === "string" && name.length > 0 && !restored.has(name)) restored.add(name);
      }
    }
    // 过滤与并入也在 try 内：isManaged 由调用方实现（生产是
    // shadows.managedNames().includes(name)，遍历 tools.catalog(scope) 的近者
    // 覆盖后注册全集；目录工具 description 可能是 getter），抛错同样只警告、
    // 降级为空集——本函数对调用方（index.js 的 fire-and-forget 调用点）的契约
    // 是**永不 reject**，任何阶段的异常都不允许变成未处理拒绝。
    const names = [...restored].filter(isManaged);
    for (const name of names) activated.add(name);
    return names;
  } catch (error) {
    // 历史/目录读取或过滤失败只警告：恢复是增强，不是 resume 的前提。
    warnSafely(
      `dsh-tool-registry: Agent ${agent?.id ?? "<unknown>"} 读取历史工具调用失败，`
      + `本次不恢复激活状态，模型可用 tool_search 重新激活：${error?.message ?? String(error)}`,
    );
    return [];
  }
}
