// 工具按需加载（tool-registry）—— Web GUI 设置页（客户端半身）。
//
// 手写 ModuleLoader 客户端，与 dsh-main-model-pool 同一套契约：
// dsh.client.platform = "web" + exports.apply / exports.inject。
//
// 配置落在 cordis.patch.yml 的 tool-registry.config：
//   enabled: boolean          —— 标量，走 SettingsFormModel 的 staged/save
//   autoTranslate: boolean    —— 标量，同一表单通道提交
//   summaryLength: number     —— 标量，同一表单通道提交
//   defaultLimit: number      —— 标量，同一表单通道提交
//
// 四个字段**全是标量**，没有数组，因此不需要 scope.mutate：
// 一张 SettingsFormModel 承载四个 spec，保存时 plan() 汇总成一批 op，
// 走**一次** scope.mutate(ops, baseline.revision) 原子提交。
//
// 提交顺序的坑（主模型池踩过）：
// SettingsFormModel.save() 显式携带 baseline.revision 作为乐观锁提交 mutate。
// baseline 是在**首次 stage()（用户第一次编辑）时**捕获的快照 revision——
// 主模型池的注释写「form 在创建时捕获」，与实现有出入，以实现为准。
// 若在同一次保存里先 scope.mutate 再 form.save，namespace revision 已递增，
// form.save 必撞 settings/conflict。
// 本插件只有一段提交，天然没有这个顺序问题——四个字段在同一批 op 里
// 一起提交，彼此之间不存在先后。
//
// 常量与服务端 lib/catalog.js 保持一致（客户端 bundle 不能 import 服务端
// 模块，纯度门禁禁止跨包导入），改动时两边都要同步。
(function () {
  var SETTINGS_NS = "tool-registry";

  /** 目录条目默认摘要长度（与服务端 DEFAULT_SUMMARY_LENGTH 一致）。 */
  var DEFAULT_SUMMARY_LENGTH = 120;
  /** 单次搜索默认返回条数（与服务端 DEFAULT_LIMIT 一致）。 */
  var DEFAULT_LIMIT = 10;
  /** 摘要长度上限（与服务端 normalizeConfig 的 500 一致）。 */
  var MAX_SUMMARY_LENGTH = 500;
  /** 单次搜索条数上限（与服务端 MAX_LIMIT 的 30 一致）。 */
  var MAX_LIMIT = 30;

  /**
   * 字段顺序：表单 spec 的注册顺序 = 待提交 op 的顺序。
   * 一张表单一次性提交四个字段，顺序固定，避免同一批保存里字段次序漂移。
   */
  var FIELD_ORDER = ["enabled", "autoTranslate", "summaryLength", "defaultLimit"];

  /**
   * 布尔归一。
   * @param {unknown} value - 原始值。
   * @param {boolean} fallback - 缺省/非法时的回落值。
   * @returns {boolean} 归一后的布尔。
   */
  function normalizeBoolean(value, fallback) {
    if (value === true) return true;
    if (value === false) return false;
    return fallback;
  }

  /**
   * 布尔字段的文本解析：只认 "true" / "false"。
   * @param {string} text - 文本。
   * @returns {{kind: "set", value: boolean} | undefined} 写入意图；非法返回 undefined。
   */
  function parseBoolean(text) {
    if (text === "true") return { kind: "set", value: true };
    if (text === "false") return { kind: "set", value: false };
    return undefined;
  }

  /**
   * 布尔字段的格式化。
   * @param {unknown} value - 已存值。
   * @param {boolean} fallback - 缺省值。
   * @returns {string} "true" 或 "false"。
   */
  function formatBoolean(value, fallback) {
    return normalizeBoolean(value, fallback) ? "true" : "false";
  }

  /**
   * 数值字段的格式化：显示已存的原值，缺省时显示默认值。
   * @param {unknown} value - 已存值。
   * @param {number} fallback - 缺省值。
   * @returns {string} 十进制文本。
   */
  function formatNumber(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) ? String(value) : String(fallback);
  }

  /**
   * 解析「纯十进制整数」。
   *
   * 只认 `/^\d+$/`：空串、负数、小数、科学计数法、带空格（首尾或中间）、
   * 其它字符一律返回 undefined。0 是合法的十进制整数（随后由 clamp 夹到下界）。
   *
   * 与主模型池的同名函数有一处刻意差异：那边会 trim，这里不 trim——
   * 「带空格的输入」在本页算非法，不做宽容修正。
   * @param {unknown} text - 用户输入。
   * @returns {number | undefined} 解析出的整数；非法返回 undefined。
   */
  function parseDecimalInt(text) {
    if (typeof text !== "string") return undefined;
    if (!/^\d+$/.test(text)) return undefined;
    var value = Number(text);
    if (!Number.isSafeInteger(value)) return undefined;
    return value;
  }

  /**
   * 解析「纯十进制正整数」（≥1）。
   *
   * 与主模型池的 parsePositiveInt 同语义：0 不是正整数，判为非法。
   * @param {unknown} text - 用户输入。
   * @returns {number | undefined} 解析出的正整数；非法返回 undefined。
   */
  function parsePositiveInt(text) {
    var value = parseDecimalInt(text);
    if (value === undefined || value < 1) return undefined;
    return value;
  }

  /**
   * 摘要长度夹紧到 1..500。
   * @param {number} value - 已解析的正整数。
   * @returns {number} 夹紧后的值。
   */
  function clampSummaryLength(value) {
    if (value < 1) return 1;
    if (value > MAX_SUMMARY_LENGTH) return MAX_SUMMARY_LENGTH;
    return value;
  }

  /**
   * 单次返回条数夹紧到 1..30。
   * @param {number} value - 已解析的正整数。
   * @returns {number} 夹紧后的值。
   */
  function clampDefaultLimit(value) {
    if (value < 1) return 1;
    if (value > MAX_LIMIT) return MAX_LIMIT;
    return value;
  }

  // ---- 四个字段的 spec ----
  //
  // SettingsFormModel 的 spec 是开放的 {field, format, parse}，布尔字段
  // 编码成 "true"/"false" 文本，同样走 staged → plan → mutate 这条正路。
  //
  // 数值字段的 parse 返回 undefined 时，SettingsFormModel 会：
  //   - field(name).invalid = true  → 页面据此标红；
  //   - plan() 里塞一个没有 op 的条目 → shell.invalid = true → 保存按钮禁用。

  var ENABLED_SPEC = {
    field: "enabled",
    format: function (value) { return formatBoolean(value, false); },
    parse: function (text) { return parseBoolean(text); }
  };

  var AUTO_TRANSLATE_SPEC = {
    field: "autoTranslate",
    format: function (value) { return formatBoolean(value, true); },
    parse: function (text) { return parseBoolean(text); }
  };

  var SUMMARY_LENGTH_SPEC = {
    field: "summaryLength",
    format: function (value) { return formatNumber(value, DEFAULT_SUMMARY_LENGTH); },
    parse: function (text) {
      var parsed = parseDecimalInt(text);
      if (parsed === undefined) return undefined;
      return { kind: "set", value: clampSummaryLength(parsed) };
    }
  };

  var DEFAULT_LIMIT_SPEC = {
    field: "defaultLimit",
    format: function (value) { return formatNumber(value, DEFAULT_LIMIT); },
    parse: function (text) {
      var parsed = parseDecimalInt(text);
      if (parsed === undefined) return undefined;
      return { kind: "set", value: clampDefaultLimit(parsed) };
    }
  };

  /**
   * 底部摘要：一行说清当前生效状态。
   * @param {object} state - 投影状态。
   * @returns {string} 摘要文本。
   */
  function buildSummary(state) {
    if (!state.enabled) return "已停用，配置保留";
    var parts = ["已启用"];
    parts.push(state.autoTranslate ? "自动翻译开启" : "自动翻译关闭");
    parts.push("摘要 " + state.summaryLength.text + " 字");
    parts.push("默认 " + state.defaultLimit.text + " 条");
    return parts.join(" · ");
  }

  window.__ModuleLoader__.load({
    id: "dsh-tool-registry",
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;
      Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
      var jsxRuntime = require("react/jsx-runtime");
      var primitives = require("@deepseek-ai/dsh-client-ui-primitives");
      var jsx = jsxRuntime.jsx;
      var jsxs = jsxRuntime.jsxs;

      // 视觉规格照 dsh-main-model-pool：固定深色值、紧凑行高（32）、控件 24 高。
      // 用户对 UI 密度敏感——大块留白与过大间距算缺陷，这里按主模型池的实测值。
      var CSS = [
        ".tr-panel{box-sizing:border-box;width:100%;max-width:640px;padding:22px 24px 18px;border:1px solid rgba(255,255,255,.08);border-radius:20px;background:#1B1B1C;color:#F9FAFB;font-family:inherit;font-size:13px}",
        ".tr-panel *{box-sizing:border-box}",

        // 标题区
        ".tr-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}",
        ".tr-headText{min-width:0;max-width:470px}",
        ".tr-title{font-size:15px;font-weight:600;line-height:20px;letter-spacing:.2px;color:#F9FAFB}",
        ".tr-sub{margin-top:5px;font-size:12px;line-height:18px;color:#ADB2B8}",

        // 开关 36×20
        ".tr-switch{position:relative;flex:none;width:36px;height:20px;margin-top:2px;padding:0;border:0;border-radius:999px;background:#7AAAFF;cursor:pointer;transition:background .15s ease}",
        ".tr-switch::after{content:\"\";position:absolute;top:2px;left:18px;width:16px;height:16px;border-radius:50%;background:#151517;transition:left .15s ease,background .15s ease}",
        ".tr-switch.off{background:rgba(255,255,255,.16)}",
        ".tr-switch.off::after{left:2px;background:#8E9298}",
        ".tr-switch:disabled{cursor:not-allowed;opacity:.55}",
        ".tr-switch:focus-visible{outline:2px solid rgba(122,170,255,.5);outline-offset:2px}",

        ".tr-divider{height:1px;margin:16px 0 14px;background:rgba(255,255,255,.08)}",

        // 字段：行高 32，控件 24 高，说明小字跟在行下
        ".tr-field{margin:0 0 10px}",
        ".tr-fieldRow{display:flex;align-items:center;height:32px;padding:0 8px;border-radius:8px}",
        ".tr-label{flex:1 1 auto;min-width:0;font-size:13px;letter-spacing:.1px;color:#F9FAFB}",
        ".tr-range{flex:none;margin-right:8px;font-size:11px;letter-spacing:.2px;color:#81858C;white-space:nowrap}",
        ".tr-hint{margin:2px 8px 0;font-size:11px;line-height:16px;letter-spacing:.2px;color:#81858C}",

        // 数字输入 56×24
        ".tr-num{flex:none;width:56px;height:24px;padding:0;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:rgba(255,255,255,.06);color:#F9FAFB;font-family:inherit;font-size:12px;text-align:center;outline:none}",
        ".tr-num:focus{border-color:rgba(122,170,255,.8);box-shadow:0 0 0 2px rgba(122,170,255,.16)}",
        ".tr-num:disabled{color:#81858C;border-color:rgba(255,255,255,.08);background:transparent;cursor:not-allowed}",
        ".tr-num.bad{border-color:#FF6E6E;color:#FF9C9C;background:rgba(255,110,110,.06)}",
        ".tr-err{margin:2px 8px 0;font-size:11px;line-height:16px;letter-spacing:.2px;color:#FF8A8A}",

        // 底部一行：左汇总、右按钮
        ".tr-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:16px}",
        ".tr-summary{font-size:11px;letter-spacing:.2px;color:#81858C}",
        ".tr-actions{display:flex;flex:none;align-items:center;gap:8px}",
        ".tr-ghost{display:inline-flex;align-items:center;height:28px;padding:0 10px;border:0;border-radius:8px;background:none;color:#CFD3D6;font-family:inherit;font-size:12px;cursor:pointer}",
        ".tr-ghost:disabled{opacity:.4;cursor:not-allowed}",
        ".tr-primary{display:inline-flex;align-items:center;height:28px;padding:0 14px;border:0;border-radius:8px;background:#F9FAFB;color:#151717;font-family:inherit;font-size:12px;font-weight:500;cursor:pointer}",
        ".tr-primary:disabled{background:rgba(249,250,251,.28);color:rgba(21,21,23,.55);cursor:not-allowed}",

        ".tr-failed{margin:0 0 12px;font-size:12px;line-height:18px;color:#FF8A8A}",
        ".tr-note{margin:0;font-size:12px;line-height:18px;color:#ADB2B8}"
      ].join("");
      if (typeof document !== "undefined" && typeof document.querySelector === "function"
        && document.querySelector("style[data-tool-registry-css]") === null) {
        var style = document.createElement("style");
        style.setAttribute("data-tool-registry-css", "true");
        style.textContent = CSS;
        document.head.appendChild(style);
      }

      /**
       * 控制器：四个标量字段全部交给 SettingsFormModel 的 staged/save 通道。
       *
       * 没有数组，因此没有第二段提交；保存、放弃、字段暂存都由表单自己管，
       * 控制器只负责把表单状态投影成页面要的形状。
       */
      function ToolRegistryController(scope) {
        var self = this;
        this.scope = scope;
        this.form = new primitives.SettingsFormModel(scope, [
          ENABLED_SPEC,
          AUTO_TRANSLATE_SPEC,
          SUMMARY_LENGTH_SPEC,
          DEFAULT_LIMIT_SPEC
        ]);
        this.actions = this.form.actions();
        this.store = this.form.bind(function () { return self.projection(); });
      }

      /** 投影：表单外壳状态 + 四个字段的编辑态。 */
      ToolRegistryController.prototype.projection = function () {
        var shell = this.form.shell();
        var enabled = this.form.field("enabled").text === "true";
        var autoTranslate = this.form.field("autoTranslate").text === "true";
        var summaryLength = this.form.field("summaryLength");
        var defaultLimit = this.form.field("defaultLimit");
        var state = {
          available: shell.available === true,
          writable: shell.writable !== false,
          dirty: shell.dirty === true,
          invalid: shell.invalid === true,
          saving: shell.saving === true,
          failed: shell.failed === true,
          enabled: enabled,
          autoTranslate: autoTranslate,
          summaryLength: summaryLength,
          defaultLimit: defaultLimit,
          // 非法值（红边）时一律禁保存；无改动时也不必保存。
          canSave: shell.writable !== false
            && shell.saving !== true
            && shell.invalid !== true
            && shell.dirty === true
        };
        state.summary = buildSummary(state);
        return state;
      };

      /**
       * 保存：一次提交四个字段（表单单批 mutate，自带乐观锁）。
       *
       * SettingsFormModel.save() 内部会等 mutate 结算再清暂存并更新 shell；
       * 这里直接透传它的 Promise，失败由 shell.failed 呈现。
       */
      ToolRegistryController.prototype.save = function () {
        return this.form.save();
      };

      /** 放弃更改：清掉暂存，回到已存值。 */
      ToolRegistryController.prototype.discard = function () {
        this.actions.discard();
      };

      /** 页面注入面：hooks 提供快照，actions 提供暂存/保存/放弃。 */
      ToolRegistryController.prototype.inject = function () {
        var self = this;
        return Object.assign({}, this.actions, {
          hooks: { toolRegistry: this.store },
          setEnabled: function (enabled) {
            self.actions.edit("enabled", enabled ? "true" : "false");
          },
          setAutoTranslate: function (enabled) {
            self.actions.edit("autoTranslate", enabled ? "true" : "false");
          },
          save: function () { return self.save(); },
          discard: function () { self.discard(); }
        });
      };

      ToolRegistryController.prototype.dispose = function () {
        this.form.dispose();
      };

      /**
       * 数字字段：标签在左、范围提示与输入框在右，说明或错误提示跟在行下。
       *
       * 非法值红边（tr-num.bad）并由表单层禁掉保存按钮；错误提示替换说明，
       * 不额外占一行，保持紧凑。
       */
      function numberField(state, props, name, label, range, hint, errorText, disabled) {
        var field = state[name];
        var invalid = field.invalid === true;
        return jsxs("div", {
          className: "tr-field",
          children: [
            jsxs("div", {
              className: "tr-fieldRow",
              children: [
                jsx("span", { className: "tr-label", children: label }),
                jsx("span", { className: "tr-range", children: range }),
                jsx("input", {
                  type: "text",
                  inputMode: "numeric",
                  autoComplete: "off",
                  className: "tr-num" + (invalid ? " bad" : ""),
                  value: field.text,
                  disabled: disabled,
                  "aria-label": label,
                  "aria-invalid": invalid ? "true" : undefined,
                  "data-tr-field": name,
                  onChange: function (event) { props.edit(name, event.currentTarget.value); }
                })
              ]
            }, name),
            invalid
              ? jsx("p", { className: "tr-err", children: errorText }, name + "-err")
              : jsx("p", { className: "tr-hint", children: hint }, name + "-hint")
          ]
        }, name);
      }

      function ToolRegistrySettings(props) {
        var state = props.useToolRegistry(function (snapshot) { return snapshot; });

        if (!state.available) {
          return jsx("section", {
            className: "tr-panel",
            "data-tool-registry-settings": true,
            children: jsx("p", { className: "tr-note", children: "插件当前未运行，暂时无法配置。" })
          });
        }

        var formDisabled = !state.writable || state.saving;
        // 未启用时其余配置项置灰但保留值（与主模型池「停用后配置保留」一致）。
        var fieldsDisabled = formDisabled || !state.enabled;

        var children = [];

        // 标题 + 启用开关
        children.push(jsxs("div", {
          className: "tr-head",
          children: [
            jsxs("div", {
              className: "tr-headText",
              children: [
                jsx("div", { className: "tr-title", children: "工具按需加载" }),
                jsx("div", {
                  className: "tr-sub",
                  children: "工具默认不进入模型上下文，模型用 tool_search 检索、tool_activate 激活后才可调。"
                })
              ]
            }),
            jsx("button", {
              type: "button",
              role: "switch",
              className: "tr-switch" + (state.enabled ? "" : " off"),
              "aria-checked": state.enabled ? "true" : "false",
              "aria-label": "启用工具按需加载",
              "data-tr-switch": state.enabled ? "on" : "off",
              disabled: formDisabled,
              onClick: function () { props.setEnabled(!state.enabled); }
            })
          ]
        }, "head"));

        children.push(jsx("div", { className: "tr-divider" }, "divider"));

        // 自动翻译目录
        children.push(jsxs("div", {
          className: "tr-field",
          children: [
            jsxs("div", {
              className: "tr-fieldRow",
              children: [
                jsx("span", { className: "tr-label", children: "自动翻译目录" }),
                jsx("button", {
                  type: "button",
                  role: "switch",
                  className: "tr-switch" + (state.autoTranslate ? "" : " off"),
                  "aria-checked": state.autoTranslate ? "true" : "false",
                  "aria-label": "自动翻译工具目录",
                  "data-tr-translate-switch": state.autoTranslate ? "on" : "off",
                  disabled: fieldsDisabled,
                  onClick: function () { props.setAutoTranslate(!state.autoTranslate); }
                })
              ]
            }),
            jsx("p", {
              className: "tr-hint",
              children: "自动用当前会话的模型翻译工具目录，生成中英双检索关键词（关闭后零 LLM 成本，但中文搜不到工具）。开启后首次检索会产生一次 LLM 请求（用会话当前模型），结果缓存到 ~/.dsh/storages/tool-registry/catalog.json。"
            })
          ]
        }, "autoTranslate"));

        // 摘要长度
        children.push(numberField(
          state, props, "summaryLength",
          "描述截断长度", "1–500",
          "目录条目里工具描述的截断长度。",
          "请输入 1–500 的整数。",
          fieldsDisabled
        ));

        // 默认返回条数
        children.push(numberField(
          state, props, "defaultLimit",
          "默认返回条数", "1–30",
          "单次 tool_search 默认返回条数（上限 30）。",
          "请输入 1–30 的整数。",
          fieldsDisabled
        ));

        if (state.failed) {
          children.push(jsx("p", {
            className: "tr-failed",
            children: "保存失败，请检查填写内容后重试。"
          }, "failed"));
        }

        // 底部：左汇总、右按钮
        children.push(jsxs("div", {
          className: "tr-foot",
          children: [
            jsx("div", {
              className: "tr-summary",
              "data-tr-summary": true,
              children: state.summary
            }),
            jsxs("div", {
              className: "tr-actions",
              children: [
                jsx("button", {
                  type: "button",
                  className: "tr-ghost",
                  "data-tr-discard": true,
                  disabled: state.saving || !state.dirty,
                  onClick: props.discard,
                  children: "放弃更改"
                }),
                jsx("button", {
                  type: "button",
                  className: "tr-primary",
                  "data-tr-save": true,
                  disabled: !state.canSave,
                  onClick: props.save,
                  children: state.saving ? "保存中…" : "保存"
                })
              ]
            })
          ]
        }, "foot"));

        return jsxs("section", {
          className: "tr-panel",
          "data-tool-registry-settings": true,
          children: children
        });
      }

      /**
       * 注册设置页。
       * @param {object} ctx - cordis 插件上下文。
       */
      function registerSettings(ctx) {
        var scope = ctx.configForms.get(SETTINGS_NS);
        var controller = new ToolRegistryController(scope);
        ctx.effect(function () { return function () { controller.dispose(); }; }, "tool-registry: 配置表单");
        ctx.effect(function () {
          return ctx.configForms.whileServed([SETTINGS_NS], function () {
            return ctx.slots.inject("settings.section", function () {
              return ctx.slots.register({
                name: "settings.section",
                id: SETTINGS_NS,
                order: 84,
                label: "工具按需加载",
                inject: function () { return controller.inject(); }
              }, ToolRegistrySettings);
            });
          });
        }, "tool-registry: 设置页入口");
      }

      /**
       * 插件入口。
       * @param {object} ctx - cordis 插件上下文。
       */
      function apply(ctx) {
        registerSettings(ctx);
      }

      exports.apply = apply;
      // 本页不读 ctx.remote（没有模型目录、没有远程会话），因此不需要声明
      // "remote" / "remote.session"；若日后要读远程目录，必须补上这两个，
      // 否则会抛 cannot get property "remote" without inject，整个条目 boot 失败。
      exports.inject = ["slots", "configForms"];

      // 无 DOM 依赖的测试出口。
      exports.__test = {
        SETTINGS_NS: SETTINGS_NS,
        FIELD_ORDER: FIELD_ORDER,
        DEFAULT_SUMMARY_LENGTH: DEFAULT_SUMMARY_LENGTH,
        DEFAULT_LIMIT: DEFAULT_LIMIT,
        MAX_SUMMARY_LENGTH: MAX_SUMMARY_LENGTH,
        MAX_LIMIT: MAX_LIMIT,
        normalizeBoolean: normalizeBoolean,
        parseBoolean: parseBoolean,
        formatBoolean: formatBoolean,
        formatNumber: formatNumber,
        parseDecimalInt: parseDecimalInt,
        parsePositiveInt: parsePositiveInt,
        clampSummaryLength: clampSummaryLength,
        clampDefaultLimit: clampDefaultLimit,
        buildSummary: buildSummary,
        ENABLED_SPEC: ENABLED_SPEC,
        AUTO_TRANSLATE_SPEC: AUTO_TRANSLATE_SPEC,
        SUMMARY_LENGTH_SPEC: SUMMARY_LENGTH_SPEC,
        DEFAULT_LIMIT_SPEC: DEFAULT_LIMIT_SPEC,
        ToolRegistryController: ToolRegistryController,
        ToolRegistrySettings: ToolRegistrySettings
      };
      return module.exports;
    }
  });
})();
