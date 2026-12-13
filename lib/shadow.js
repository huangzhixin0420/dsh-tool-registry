/**
 * 按需加载的准入层：用 DSH 0.3.0 的 `tools.restrict({ allow, includeOwn: true })`
 * 统一掩蔽普通内置、MCP、Team 及其他 Agent own 层工具。
 *
 * ## 为什么不再用「同名影子代理」
 *
 * 旧实现把 Agent 作用域可见链里的每个工具复制成**同名代理**，再用
 * `ctx.tools.register()` 注册回**同一个 Agent 层**。DSH 的 `ToolLayer` 用
 * `NamedEntries` 去重，同一层同名二次 insert 直接抛
 * `tool "<name>" is already registered in this scope`。
 *
 * 生产事故（2026-11-14 07:34，web profile）：`dsh-experimental-tool-agent-team`
 * 在 Agent 层注册 `send_message`，与本插件的同名代理相撞；agent-team 的
 * `install()` 没有 try/catch，异常经 `agent/created` 冒泡成
 * `failed to create session`。
 *
 * **撞名与时序无关**：只要另一个插件在 Agent 层注册了某名字，代理就必然与它
 * 同层同名——无论对方先注册还是后注册。唯一能从构造上消除撞名的做法是
 * **根本不注册同名工具**。
 *
 * ## 现在的机制（DSH 0.3.0）
 *
 * - `tools.catalog(scope)` 返回近者覆盖后的注册全集，**在 restriction 之前**，
 *   不受限制或 `when` 条件影响；目录只读取名称、描述与参数 schema，
 *   **不授予执行权**。0.3.0 的 `catalog()` 投影出模型可见字段
 *   （`name`/`description`/`parameters`），parameters 是脱离副本。
 * - `tools.restrict({ allow, includeOwn: true })` 把同一 allow 作用于继承层和当前
 *   Agent own 层。allow 是「仍注册的两个目录工具 + 已激活且仍存在的受管工具」；
 *   动态新增的工具不在旧 allow 中，默认不可见、不可执行，但实时可检索。
 *   0.3.0 的 `includeOwn` 是 `ToolRestriction` 的可选字段（默认 `false`），
 *   开启后 allow 名单可以命名该 scope 自身注册的工具。
 * - 可见性与执行继续由核心决定：root registry 通过 `include()` 拿到每个 scope
 *   当前可见的注册，模型步骤用 `ToolStep.capture()` 抓一次声明，
 *   `ctx.tools.execute()` 只跑该步骤声明过的条目。本插件不访问
 *   `tools.layers`、私有 `visible()`/`names()` 或手工 scope 链。
 * - `run_code` 是保留传输名：不注册、不激活、不写入 restriction。
 *
 * ## 与 0.2.2 的差异
 *
 * 0.2.2 的 `restrict()` 只能门控**继承层**（own 层豁免），所以本插件必须靠
 * executor 的 admitted 视图来盖住 own 层的 Team/MCP 工具。0.3.0 的
 * `includeOwn` 直接把同一掩蔽集作用到 own 层，executor 层因此整体消失
 * （见 `lib/executor.js`）。
 *
 * @module dsh-tool-registry/shadow
 */


import { scopeOf } from "@deepseek-ai/dsh-scope";

import { extractSchemaSearch } from "./schema-search.js";

/**
 * 抽取工具定义的参数 schema 检索字段；`parameters` 读不出时整体降级为空。
 * `extractSchemaSearch` 自身永不抛错，这里的 try 只覆盖 `definition.parameters`
 * 这个属性读取（getter/Proxy 陷阱）。
 * @param {object} definition - 工具定义。
 * @returns {{schemaText: string, schemaAnchors: string[], schemaValueAnchors: string[]}}
 *   schema 检索字段：文本、合并锚点（属性名 + 关键字值）、值锚点（仅关键字值）。
 */
function schemaOf(definition) {
  try {
    const { text, anchors, valueAnchors } = extractSchemaSearch(definition.parameters);
    return { schemaText: text, schemaAnchors: anchors, schemaValueAnchors: valueAnchors };
  } catch {
    return { schemaText: "", schemaAnchors: [], schemaValueAnchors: [] };
  }
}

/** 按需加载的准入层。 */
export class ShadowRegistry {
  /**
   * @param {object} options - 选项。
   * @param {import('@deepseek-ai/dsh-tools').ToolsService} options.tools - 工具注册表服务。
   * @param {Set<string>} options.activated - 已激活工具名集合。
   * @param {Set<string>} options.reserved - 不参与准入的工具名（两个目录工具）。
   * @param {object} [options.ctx] - 网关所在上下文，用于取 scope 键；可带 `logger` 记录恢复告警。
   * @param {object} [options.scope] - Agent 实例（`ctx` 取不到 scope 时的兜底）。
   */
  constructor({ tools, activated, reserved, ctx, scope }) {
    this.tools = tools;
    this.activated = activated;
    this.reserved = reserved;
    this.scope = scope;
    this.scopeKey = ctx === undefined ? scope : scopeOf(ctx);
    /** 当前生效的 `restrict()` 卸载函数。 */
    this.lift = undefined;
    /** 上一次成功下新的 allow 集（刷新失败时用它恢复旧限制）。 */
    this.appliedAllow = [];
    this.syncing = false;
  }

  /**
   * 用来计算视图的 scope 键（`undefined` = global 视图）。
   * @returns {object|undefined} scope 键。
   */
  viewKey() {
    return this.scopeKey ?? this.scope;
  }

  /**
   * 当前注册的完整目录：名称 → 描述 + 参数 schema 检索文本/锚点。
   *
   * `catalog()` 是近者覆盖后的注册全集，同名只保留实际会执行的那份定义；
   * 它不受 restriction 与条件 `when` 影响，也不是模型可见集。
   *
   * 值从早期的描述字符串升级为
   * `{ description, schemaText, schemaAnchors, schemaValueAnchors }`
   * （design「数据与接口」）：许多能力（`pdf`/`csv`/`screenshot`）只写在参数
   * schema 里，检索必须能看见。`schemaAnchors` 是属性名 + 关键字值的合并集，
   * 只有 `schemaValueAnchors`（仅关键字值）可用于独立准入——`path`/`offset`
   * 这类通用参数名在小目录里频率也很低，不能当成专指能力词。
   * **名称键、reserved 过滤、`run_code` 排除与准入语义完全不变**——只迭代名字
   * 的消费者（`managedNames()`、`sync()`）不需要任何 schema 认知。
   *
   * `parameters` 本身读不出（抛错 getter/Proxy）时整体降级为空 schema，
   * 绝不让目录搜索失败。
   *
   * @returns {Map<string, {description: string, schemaText: string, schemaAnchors: string[], schemaValueAnchors: string[]}>}
   *   除 reserved 外的工具名 → 描述与 schema 检索字段。
   */
  catalogTools() {
    const catalog = new Map();
    for (const definition of this.tools.catalog(this.viewKey())) {
      const name = definition.name;
      if (this.reserved.has(name) || name === "run_code") continue;
      catalog.set(name, {
        description: String(definition.description ?? ""),
        ...schemaOf(definition),
      });
    }
    return catalog;
  }

  /**
   * 当前可被激活的工具名（`tool_activate` 的合法名字集合）。
   * @returns {string[]} 工具名列表。
   */
  managedNames() {
    return [...this.catalogTools().keys()];
  }

  /**
   * 同步准入：把当前注册全集中未激活的工具掩蔽掉。
   *
   * 每次都先撤掉上一道 restriction 再按当前状态重下，因此：
   * - 新增工具（MCP 重连、后加载插件）会立刻被纳入掩蔽；
   * - 已消失的工具从 `activated` 中失效，不会留下过期名字；同名重注册是新定义，
   *   必须重新激活，resume 仍能恢复当前 catalog 中存在的历史名字。
   *
   * **异常恢复**（刷新不是安全控制，优先可用性）：
   * - 下新失败：撤下的旧 restriction 可能还没来得及重建——按当前仍注册的
   *   工具过滤 {@link appliedAllow} 得到 restoreAllow 并重新下发；恢复成功则
   *   restoreAllow 成为新的实际限制与返回值；
   * - 恢复也失败：{@link clear()} 撤清本插件全部限制（fail-open 到原生
   *   全可见）并抛出，供网关完整回退；绝不留在半残状态或卡死会话。
   *
   * 不在 `tools/change` 回调里同步：那里 register/restrict 会再次触发
   * `tools/change`，形成无限递归。
   *
   * @param {object} ctx - 网关上下文（需带 `tools`）。
   * @returns {{allow: string[]}} 本次实际放行的名字（失败恢复时是旧集）。
   */
  sync(ctx) {
    if (this.syncing) return { allow: [...this.appliedAllow] };
    this.syncing = true;
    try {
      const key = this.viewKey();
      if (key === undefined) {
        // 没有 scope 就只能看 global 视图，`restrict()` 在一个全局上下文里会拒绝
        // 工作（限制会掩蔽所有 Agent）。这种部署形态下按需加载不可用，保持原样。
        return { allow: [] };
      }
      const catalogNames = new Set(this.tools.catalog(key).map((definition) => definition.name));
      // 注销的名字立即失效：以同名注册第二代 definition 时，旧激活记录不能
      // 让新注册自动获得准入。仍存在的名字（含 resume 恢复的名字）保留。
      for (const name of this.activated) {
        if (!catalogNames.has(name)) this.activated.delete(name);
      }
      const stillRegisteredReserved = [...this.reserved].filter((name) => catalogNames.has(name));
      const allow = [
        ...stillRegisteredReserved,
        ...[...this.activated].filter((name) => catalogNames.has(name) && !this.reserved.has(name) && name !== "run_code"),
      ];
      const previous = this.appliedAllow;
      this.lift?.();
      this.lift = undefined;
      try {
        this.lift = ctx.tools.restrict({ allow, includeOwn: true });
        this.appliedAllow = allow;
        return { allow };
      } catch (error) {
        // 下新失败：优先恢复刷新前的旧限制（它是上一个已验证可下新的集合）。
        const restoreAllow = previous.filter((name) => catalogNames.has(name) && name !== "run_code");
        try {
          this.lift = ctx.tools.restrict({ allow: restoreAllow, includeOwn: true });
          // 记录与返回值必须等于**实际下发**的 restoreAllow，而不是未过滤的
          // previous：catalog 已注销的名字不会出现在重建的限制里，若沿用
          // previous，下一次 sync 会基于一个与真实生效限制不一致的快照前进。
          this.appliedAllow = restoreAllow;
          ctx.logger?.warn?.(
            `dsh-tool-registry: 准入刷新失败，已恢复旧限制（${error?.message ?? error}）`,
          );
          return { allow: [...restoreAllow] };
        } catch (restoreError) {
          // 恢复也失败：完整撤清本插件限制并抛出，让网关完整回退。
          this.clear();
          const wrapped = new Error(
            `dsh-tool-registry: 工具准入刷新失败，且恢复旧限制也失败，已撤除本插件全部准入限制：`
            + ` ${restoreError?.message ?? restoreError}（原始错误：${error?.message ?? error}）`,
          );
          wrapped.cause = error;
          throw wrapped;
        }
      }
    } finally {
      this.syncing = false;
    }
  }

  /**
   * 撤掉准入限制（网关卸载时调用），让全部工具恢复原样。
   * @returns {void}
   */
  dispose() {
    const lift = this.lift;
    this.lift = undefined;
    lift?.();
  }

  /**
   * 撤清本插件的全部限制并重置状态（恢复也失败时的最后手段）。
   *
   * 本插件不是权限安全边界：留在「旧限制已撤、新限制未下」的半残状态，或
   * fail-closed 让会话永久卡死，都比完整回退到原生全可见更糟。撤清后重置
   * `lift` 与 `appliedAllow`，调用方（网关）可以完整回退，后续 sync 也能
   * 从干净状态重新开始。
   * @returns {void}
   */
  clear() {
    const lift = this.lift;
    this.lift = undefined;
    this.appliedAllow = [];
    try {
      lift?.();
    } catch {
      // 撤不清也只能到这里：抛错会把「完整回退」变成二次故障。
    }
  }
}
