/**
 * 按需加载的影子代理：为已注册工具建立一层「按激活状态准入」的同名代理。
 *
 * 为什么用代理而不是直接裁剪：
 * - `tools.executable()` 查的是注册表，与 executor 的 `describe()` 裁剪解耦；
 *   只裁剪声明的话，模型看不见但仍能按名字调到工具。
 * - 用 `when` 条件做**注册层**准入，才能让「未激活」既看不见也调不到。
 *
 * 为什么代理的属性要用 getter：
 * - MCP 服务器重连时是「注销旧代 → 注册新代」，definition 对象会整个换掉；
 *   若代理把 description/parameters/output 快照下来，重连后模型看到的就是旧描述。
 * - getter 让代理始终读到当前 root view 里的最新 definition。
 *
 * @module dsh-tool-registry/shadow
 */

/** 影子代理持有的可变状态。 */
export class ShadowRegistry {
  /**
   * @param {object} options - 选项。
   * @param {import('@deepseek-ai/dsh-tools').ToolsService} options.tools - 工具注册表服务。
   * @param {Set<string>} options.activated - 已激活工具名集合。
   * @param {Set<string>} options.reserved - 不做代理的工具名（如目录工具自身）。
   */
  constructor({ tools, activated, reserved }) {
    this.tools = tools;
    this.activated = activated;
    this.reserved = reserved;
    /** @type {Map<string, {dispose: () => void, holder: {live: object|undefined}}>} */
    this.entries = new Map();
    this.syncing = false;
  }

  /**
   * 当前 root 视图里所有应当被代理的工具名。
   * @returns {string[]} 工具名列表。
   */
  managedNames() {
    const names = [];
    for (const name of this.tools.view(undefined).visible.keys()) {
      if (this.reserved.has(name)) continue;
      names.push(name);
    }
    return names;
  }

  /**
   * 同步影子代理：新增缺失的代理、移除已消失的代理、刷新存活 definition。
   *
   * 必须在**步首**或**目录工具执行时**调用，不能挂在 `tools/change` 事件回调里：
   * `tools/change` 在 register 成功后同步触发，而这里的 register 会再次触发
   * `tools/change`，形成无限递归（实测 `RangeError: Maximum call stack size exceeded`）。
   *
   * @param {object} ctx - agent scope 的插件上下文（用于 `ctx.tools.register`）。
   * @returns {{added: string[], removed: string[]}} 本次同步的增删。
   */
  sync(ctx) {
    if (this.syncing) return { added: [], removed: [] };
    this.syncing = true;
    const added = [];
    const removed = [];
    try {
      const live = this.tools.view(undefined).visible;
      const names = new Set();
      for (const [name, definition] of live) {
        if (this.reserved.has(name)) continue;
        names.add(name);
        const existing = this.entries.get(name);
        if (existing !== undefined) continue;
        const holder = { live: definition };
        const dispose = ctx.tools.register(this.buildProxy(name, definition, holder), {
          when: () => this.activated.has(name),
        });
        this.entries.set(name, { dispose, holder });
        added.push(name);
      }
      for (const [name, entry] of [...this.entries]) {
        if (names.has(name)) continue;
        entry.dispose();
        this.entries.delete(name);
        removed.push(name);
      }
    } finally {
      this.syncing = false;
    }
    return { added, removed };
  }

  /**
   * 构造一个工具代理定义。
   * @param {string} name - 工具名。
   * @param {object} definition - 当前 root 侧的定义（作为 getter 的兜底）。
   * @param {{live: object|undefined}} holder - 存活 definition 的持有者。
   * @returns {object} 代理定义。
   */
  buildProxy(name, definition, holder) {
    const registry = this;
    /**
     * 取当前 root 侧的存活 definition。
     *
     * 不能缓存：MCP 服务器重连时是「注销旧代 → 注册新代」，definition 对象
     * 整个换掉；若代理持有旧引用，模型看到的描述/参数就是旧的。
     * 直接查 root view 才能永远读到最新一代。
     * @returns {object|undefined} 存活定义。
     */
    const live = () => registry.tools.view(undefined).visible.get(name) ?? holder.live;
    return {
      name,
      get description() { return live()?.description ?? definition.description; },
      get parameters() { return live()?.parameters ?? definition.parameters; },
      get output() { return live()?.output ?? definition.output; },
      get timeoutMs() { return live()?.timeoutMs; },
      isConcurrencySafe(args) {
        const current = live();
        return current?.isConcurrencySafe?.(args) ?? definition.isConcurrencySafe?.(args);
      },
      presentCall(args) {
        const current = live();
        return current?.presentCall?.(args) ?? definition.presentCall?.(args);
      },
      presentResult(args, result) {
        const current = live();
        return current?.presentResult?.(args, result) ?? definition.presentResult?.(args, result);
      },
      projectContent(exec, result) {
        const current = live();
        return current?.projectContent?.(exec, result) ?? definition.projectContent?.(exec, result);
      },
      finalizeContent(exec, result) {
        const current = live();
        return current?.finalizeContent?.(exec, result) ?? definition.finalizeContent?.(exec, result);
      },
      async execute(args, exec) {
        if (!registry.activated.has(name)) {
          throw new Error(
            `tool "${name}" is not activated. Search it with tool_search, then enable it with tool_activate.`,
          );
        }
        const current = live();
        if (current === undefined) throw new Error(`tool "${name}" is no longer available`);
        return current.execute(args, exec);
      },
    };
  }

  /**
   * 释放全部代理。
   * @returns {void}
   */
  dispose() {
    for (const entry of this.entries.values()) entry.dispose();
    this.entries.clear();
  }
}
