// 工具按需加载（tool-registry）—— Web GUI 设置页（客户端半身）。
//
// 手写 ModuleLoader 客户端，与 dsh-main-model-pool 同一套契约：
// dsh.client.platform = "web" + exports.apply / exports.inject。
//
// 表单注册到组合包详情页的 plugins.bundle.config 插槽（keyed slot，key 用
// 组合包包名 dsh-tool-registry；宿主是 @deepseek-ai/dsh-client-ui-plugin-manager
// 的 PackageDetail，其 package.json 的 dsh.client.inject 必须同时声明 settings
// 与 plugin-manager，保证两个宿主模块先装载）。
//
// 配置落在 cordis.patch.yml 的 tool-registry.config：
//   enabled: boolean          —— 标量，走 SettingsFormModel 的 staged/save
//   autoMetadata: boolean     —— 同上；默认 true，关闭后完全本地检索
//
// Task 4 配置只有这两个布尔字段：旧字段已随在线翻译链一起删除，设置页
// 不再有数值输入与翻译开关。目录分页（limit/offset）由模型在 tool_search
// 参数里按需指定（1–50），摘要长度固定 160 字符，都不是配置。
//
// 两个标量没有数组，因此不需要 scope.mutate：
// 一张 SettingsFormModel 承载两个 spec，保存时 plan() 汇总成一批 op，
// 走**一次** scope.mutate(ops, baseline.revision) 原子提交完整快照。
//
// 提交顺序的坑（主模型池踩过）：
// SettingsFormModel.save() 显式携带 baseline.revision 作为乐观锁提交 mutate。
// baseline 是在**首次 stage()（用户第一次编辑）时**捕获的快照 revision——
// 主模型池的注释写「form 在创建时捕获」，与实现有出入，以实现为准。
// 若在同一次保存里先 scope.mutate 再 form.save，namespace revision 已递增，
// form.save 必撞 settings/conflict。
// 本插件只有一段提交，天然没有这个顺序问题。
(function () {
  var SETTINGS_NS = "tool-registry";

  /**
   * 组合包详情页 keyed slot 的 key：必须等于组合包包名（宿主按
   * entryKey=pkg.name 过滤）。包名是 dsh-tool-registry，配置 namespace
   * 是 tool-registry，两者不同，不能混用。
   */
  var BUNDLE_KEY = "dsh-tool-registry";

  /**
   * 字段顺序：表单 spec 的注册顺序 = 待提交 op 的顺序。
   * 两个布尔字段按同一批完整快照提交，顺序固定。
   */
  var FIELD_ORDER = ["enabled", "autoMetadata"];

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

  // ---- 两个布尔字段 spec ----
  //
  // SettingsFormModel 的 spec 是开放的 {field, format, parse}，布尔字段
  // 编码成 "true"/"false" 文本，同样走 staged → plan → mutate 这条正路。

  var ENABLED_SPEC = {
    field: "enabled",
    format: function (value) { return formatBoolean(value, false); },
    parse: function (text) { return parseBoolean(text); }
  };

  var AUTO_METADATA_SPEC = {
    field: "autoMetadata",
    // 兼容旧配置：字段缺省/非法时按设计默认开启自动双语元数据。
    format: function (value) { return formatBoolean(value, true); },
    parse: function (text) { return parseBoolean(text); }
  };

  /**
   * 底部摘要：一行说清当前生效状态。
   * @param {object} state - 投影状态。
   * @returns {string} 摘要文本。
   */
  function buildSummary(state) {
    if (!state.enabled) return "已停用，配置保留";
    return state.autoMetadata ? "已启用，自动双语词表" : "已启用，仅本地检索";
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

        // 说明小字跟在开关行下
        ".tr-hint{margin:2px 8px 0;font-size:11px;line-height:16px;letter-spacing:.2px;color:#81858C}",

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
       * 控制器：两个标量字段交给同一张 SettingsFormModel 的 staged/save 通道。
       *
       * 没有数组，因此没有第二段提交；保存、放弃、字段暂存都由表单自己管，
       * 控制器只负责把表单状态投影成页面要的形状。
       */
      function ToolRegistryController(scope) {
        var self = this;
        this.scope = scope;
        this.form = new primitives.SettingsFormModel(scope, [ENABLED_SPEC, AUTO_METADATA_SPEC]);
        this.actions = this.form.actions();
        this.store = this.form.bind(function () { return self.projection(); });
      }

      /** 投影：表单外壳状态 + 两个布尔字段的编辑态。 */
      ToolRegistryController.prototype.projection = function () {
        var shell = this.form.shell();
        var enabled = this.form.field("enabled").text === "true";
        var autoMetadata = this.form.field("autoMetadata").text !== "false";
        var state = {
          available: shell.available === true,
          writable: shell.writable !== false,
          dirty: shell.dirty === true,
          invalid: shell.invalid === true,
          saving: shell.saving === true,
          failed: shell.failed === true,
          enabled: enabled,
          autoMetadata: autoMetadata,
          // 非法值时禁保存；无改动时也不必保存。
          canSave: shell.writable !== false
            && shell.saving !== true
            && shell.invalid !== true
            && shell.dirty === true
        };
        state.summary = buildSummary(state);
        return state;
      };

      /**
       * 保存：一次提交两个字段的完整快照（表单单批 mutate，自带乐观锁）。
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
          setAutoMetadata: function (enabled) {
            self.actions.edit("autoMetadata", enabled ? "true" : "false");
          },
          save: function () { return self.save(); },
          discard: function () { self.discard(); }
        });
      };

      ToolRegistryController.prototype.dispose = function () {
        this.form.dispose();
      };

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

        return jsxs("section", {
          className: "tr-panel",
          "data-tool-registry-settings": true,
          children: [
            // 标题 + 启用开关（显式保存动作，不自动提交）
            jsxs("div", {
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
            }, "head"),

            jsx("div", { className: "tr-divider" }, "divider"),

            // 开关行的说明：跟随在字段行下，与开关同行内联
            jsx("div", {
              className: "tr-fieldRow",
              children: jsx("span", {
                className: "tr-label",
                children: "启用后模型先检索再激活工具，未激活的工具（含 MCP、Team 等 own 层注册）不进上下文也不可调用。"
              })
            }, "hintRow"),

            // 自动双语词表开关：与启用开关共用同一批 staged 编辑，显式保存。
            jsxs("div", {
              className: "tr-head",
              children: [
                jsxs("div", {
                  className: "tr-headText",
                  children: [
                    jsx("div", { className: "tr-title", children: "自动双语词表" }),
                    jsx("div", {
                      className: "tr-sub",
                      children: "后台为新增工具生成中英文检索词；关闭后不读写缓存、不调用模型，仅用本地目录、内置词表与参数 schema。"
                    })
                  ]
                }),
                jsx("button", {
                  type: "button",
                  role: "switch",
                  className: "tr-switch" + (state.autoMetadata ? "" : " off"),
                  "aria-checked": state.autoMetadata ? "true" : "false",
                  "aria-label": "自动生成中英文检索元数据",
                  "data-tr-auto-metadata": state.autoMetadata ? "on" : "off",
                  disabled: formDisabled,
                  onClick: function () { props.setAutoMetadata(!state.autoMetadata); }
                })
              ]
            }, "autoMetadata"),

            state.failed ? jsx("p", {
              className: "tr-failed",
              children: "保存失败，请检查填写内容后重试。"
            }, "failed") : null,

            // 底部：左汇总、右按钮
            jsxs("div", {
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
            }, "foot")
          ]
        });
      }

      /**
       * 注册组合包详情页设置表单。
       *
       * 3918 隔离 DOM 验收（两轮）：本包以已安装组合包身份出现在插件管理页，
       * 详情页是 PackageDetail，配置区按
       * renderSlot("plugins.bundle.config", { view: "page" }, { entryKey: pkg.name })
       * 渲染——keyed slot，条目必须携带 key: 组合包包名（宿主 ledger 用
       * entry.options.key 收集可配置组合包）。settings.section 从不渲染；
       * plugins.item 是官方内置插件卡片的 list slot（要求 id/label），同样不适用。
       * key 用 SETTINGS_NS（= 包名 dsh-tool-registry），keyed 契约不需要 id/order/label。
       * @param {object} ctx - cordis 插件上下文。
       */
      function registerSettings(ctx) {
        var scope = ctx.configForms.get(SETTINGS_NS);
        var controller = new ToolRegistryController(scope);
        ctx.effect(function () { return function () { controller.dispose(); }; }, "tool-registry: 配置表单");
        ctx.effect(function () {
          return ctx.configForms.whileServed([SETTINGS_NS], function (served) {
            return ctx.slots.inject("plugins.bundle.config", function () {
              return ctx.slots.register({
                name: "plugins.bundle.config",
                key: BUNDLE_KEY,
                inject: function () { return controller.inject(); }
              }, ToolRegistrySettings);
            });
          });
        }, "tool-registry: 组合包详情页入口");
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
        normalizeBoolean: normalizeBoolean,
        parseBoolean: parseBoolean,
        formatBoolean: formatBoolean,
        buildSummary: buildSummary,
        ENABLED_SPEC: ENABLED_SPEC,
        AUTO_METADATA_SPEC: AUTO_METADATA_SPEC,
        ToolRegistryController: ToolRegistryController,
        ToolRegistrySettings: ToolRegistrySettings
      };
      return module.exports;
    }
  });
})();
