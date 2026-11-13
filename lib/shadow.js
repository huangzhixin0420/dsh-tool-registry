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
 * - getter 让代理始终读到当前视图里的最新 definition。
 *
 * **作用域是关键坑**：工具不一定注册在 global 层。
 * DSH 的 scope 链是「agent → preset → preset generation → … → global」，
 * 生产 web profile 里大部分内置工具注册在 **preset 层**（`dsh-agent-preset-registry`
 * 把 preset 绑成 agent 的父 scope，见 `dsh-scope/lib/index.js:256` 的
 * `bindScopeParent`），MCP 工具则可能注册在 agent 层。
 * `tools.view(undefined)` 只返回 **global 层**——本插件初版用它遍历工具，
 * 结果漏掉 preset 层的全部工具，那些工具从未被代理覆盖，在生产实测里始终可见
 * （68 个工具里只屏蔽了 global 层的少数几个）。
 * 正确做法是 `tools.view(agent)`：走 `chainLayers(agent)`，拿到 agent → preset →
 * global 全链上的全部工具。
 *
 * @module dsh-tool-registry/shadow
 */

import { scopeChainOf } from "@deepseek-ai/dsh-scope";

/** 影子代理持有的可变状态。 */
export class ShadowRegistry {
  /**
   * @param {object} options - 选项。
   * @param {import('@deepseek-ai/dsh-tools').ToolsService} options.tools - 工具注册表服务。
   * @param {Set<string>} options.activated - 已激活工具名集合。
   * @param {Set<string>} options.reserved - 不做代理的工具名（如目录工具自身）。
   * @param {object} [options.scope] - 观察作用域（Agent 实例）。给了就用它算全链视图。
   */
  constructor({ tools, activated, reserved, scope }) {
    this.tools = tools;
    this.activated = activated;
    this.reserved = reserved;
    this.scope = scope;
    /** @type {Map<string, {dispose: () => void, holder: {live: object|undefined}}>} */
    this.entries = new Map();
    this.syncing = false;
  }

  /**
   * 当前作用域视图（agent → preset → global 全链）。
   *
   * 没有 scope 时退回 global 视图（单测与无 agent 上下文的场景）。
   * @returns {Map<string, object>} 工具名 → definition。
   */
  visibleTools() {
    return this.scope === undefined
      ? this.tools.view(undefined).visible
      : this.tools.view(this.scope).visible;
  }

  /**
   * 精确查一个工具的**原始** definition（不含自己的影子代理）。
   *
   * **不能用 `tools.view(scope).visible.get(name)`**：那会构建合并视图并遍历
   * 所有条目，而遍历会读取每个 definition 的属性——代理的 description/parameters
   * 都是 getter，getter 又回调这里，于是无限递归（实测
   * `RangeError: Maximum call stack size exceeded`）。
   *
   * 正确做法是沿 scope 链**逐层精确查**（`layer.tools.get(name)` 是 Map 查表，
   * 不触发任何 getter），并且**跳过代理自己所在的层**（agent layer），
   * 否则查到的是代理自己。
   *
   * @param {string} name - 工具名。
   * @returns {object|undefined} 原始 definition。
   */
  originalDefinition(name) {
    if (this.scope === undefined) {
      const global = this.tools.layers.global.tools.get(name);
      return global?.definition;
    }
    const layers = this.tools.layers;
    // scopeChainOf 返回「近 → 远」，反转成「远 → 近」，近的层最后覆盖远的。
    const chain = scopeChainOf(this.scope).reverse();
    for (const key of chain) {
      if (key === this.scope) continue; // 跳过 agent 自己的层（代理注册在这里）
      const layer = layers.scoped.get(key);
      if (layer === undefined) continue;
      const registration = layer.tools.get(name);
      if (registration !== undefined) return registration.definition;
    }
    const global = layers.global.tools.get(name);
    return global?.definition;
  }

  /**
   * 当前作用域视图里所有应当被代理的工具名。
   * @returns {string[]} 工具名列表。
   */
  managedNames() {
    const names = [];
    for (const name of this.visibleTools().keys()) {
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
      const live = this.visibleTools();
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
   * @param {object} definition - 当前存活 definition（作为 getter 的兜底）。
   * @param {{live: object|undefined}} holder - 存活 definition 的持有者。
   * @returns {object} 代理定义。
   */
  buildProxy(name, definition, holder) {
    const registry = this;
    /**
     * 取当前存活 definition。
     *
     * 不能缓存：MCP 服务器重连时是「注销旧代 → 注册新代」，definition 对象
     * 整个换掉；若代理持有旧引用，模型看到的描述/参数就是旧的。
     * 直接查当前视图才能永远读到最新一代。
     * @returns {object|undefined} 存活 definition。
     */
    const live = () => registry.originalDefinition(name) ?? holder.live;
    return {
      name,
      get description() { return live()?.description ?? definition.description; },
      get parameters() { return live()?.parameters ?? definition.parameters; },
      get output() { return live()?.output ?? definition.output; },
      get timeoutMs() { return live()?.timeoutMs ?? definition.timeoutMs; },
      get isConcurrencySafe() { return live()?.isConcurrencySafe ?? definition.isConcurrencySafe; },
      get presentCall() { return live()?.presentCall ?? definition.presentCall; },
      get presentResult() { return live()?.presentResult ?? definition.presentResult; },
      get projectContent() { return live()?.projectContent ?? definition.projectContent; },
      get finalizeContent() { return live()?.finalizeContent ?? definition.finalizeContent; },
      async execute(args, exec) {
        if (!registry.activated.has(name)) {
          throw new Error(`tool "${name}" is not activated. Search it with tool_search, then enable it with tool_activate.`);
        }
        const current = live();
        if (current === undefined) throw new Error(`tool "${name}" is no longer available`);
        return current.execute(args, exec);
      },
    };
  }

  /**
   * 卸掉全部影子代理。
   * @returns {void}
   */
  dispose() {
    for (const entry of this.entries.values()) {
      try {
        entry.dispose();
      } catch {
        // scope 已销毁时 disposer 可能抛错；清理阶段忽略即可。
      }
    }
    this.entries.clear();
  }
}
