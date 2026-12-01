// 工具按需加载（tool-registry）—— Web GUI 主设置页「工具检索」（客户端半身）。
//
// 手写 ModuleLoader 客户端，契约同 dsh-main-model-pool：
// dsh.client.platform = "web" + exports.apply / exports.inject。
//
// 0.5.0 起配置入口从「插件组合包详情页」迁到 **主设置 → 工具检索**：
// 官方设置页的扩展位是 `settings.section`（list slot，注册选项带 id / order /
// label），宿主是 @deepseek-ai/dsh-client-ui-settings-general 的 SettingsRoot。
//
// 0.6.0 起纯本地向量模型：四个预设全部指向本机
// `http://127.0.0.1:18888/v1`，删除 OpenAI/Jina 云端卡片、API Key 与凭据引用
// 输入；旧 vectorApiKey/vectorApiKeyEnv schema 字段保留但隐藏，不破坏旧 patch。
// 本地服务必须按 `request.model` 路由；未知模型由服务端报错。
//
// 0.7.0 起卡片带真实下载状态：未安装 → 下载中（百分比/字节/速度）→ 已安装/
// 失败/已取消。下载由显式点击触发，服务端用同源 HTTP API（/tool-registry/models）
// 执行固定 manifest 下载；客户端只轮询状态，不在浏览器内存里假下载。
//
// 配置仍写回 cordis.patch.yml 的 tool-registry.config（同一套持久化，不新增
// 第二份设置）：
//   enabled: boolean          —— 按需加载开关
//   autoMetadata: boolean     —— 自动双语词表；默认 true
//   vectorSearch: boolean     —— 向量检索开关；默认 false（零向量请求）
//   vectorPreset: string      —— 上次点选的模型卡片 id（展示/兼容提示，非第二真相）
//   vectorBaseURL: string     —— 本机 OpenAI 兼容 embeddings 端点基址
//   vectorModel: string       —— embedding 模型名（同时是向量缓存隔离键）
//   vectorApiKeyEnv: string   —— 旧配置兼容字段：隐藏、不展示；预设恒为空串
//   vectorTimeoutMs: number   —— 单次请求超时（1..120000ms；高级区可改）
//   vectorApiKey: secret      —— 旧配置兼容字段：隐藏、不读不写
//
// 预设卡片只填一套**默认字段**，点击即暂存（不自动保存），保存仍是显式动作：
// baseURL / model / timeout 一次写好，并打开 vectorSearch。显示选中态按端点+模型
// 反推，手改高级字段后自动落回「自定义」，旧 0.4.0/0.5.0 配置照常显示。
(function () {
  var SETTINGS_NS = "tool-registry";

  /** 主设置 section 的 id/order：排在「模型」(10) 之后、「插件」(15) 之前。 */
  var SECTION_ID = "tool-registry";
  var SECTION_ORDER = 12;
  var SECTION_LABEL = "工具检索";

  /** 与服务端 schema 一致的缺省值（占位提示与回退显示用）。 */
  var DEFAULT_VECTOR_BASE_URL = "http://127.0.0.1:18888/v1";
  var DEFAULT_VECTOR_MODEL = "bge-small-zh-v1.5";
  var DEFAULT_VECTOR_TIMEOUT_MS = 30000;
  var DEFAULT_VECTOR_PRESET = "local-bge-small-zh";

  /** 超时允许范围（与服务端 vector-config 一致）。 */
  var MIN_VECTOR_TIMEOUT_MS = 1;
  var MAX_VECTOR_TIMEOUT_MS = 120000;

  /** 「自定义」卡片 id。 */
  var CUSTOM_PRESET_ID = "custom";

  /** 0.7.0 模型下载 API（与服务端 lib/model-api.js 一致）。 */
  var MODEL_API = {
    status: "/tool-registry/models",
    download: "/tool-registry/models/download",
    cancel: "/tool-registry/models/cancel",
    validate: "/tool-registry/models/validate"
  };

  /** 轮询间隔：只在有下载任务时轮询。 */
  var MODEL_POLL_MS = 1000;

  /**
   * 四个内置本地预设。必须与 lib/vector-presets.js 的 VECTOR_PRESETS 逐字段
   * 一致（client 是浏览器 IIFE，不能 import 服务端模块；client.test.js 会比对两边）。
   */
  var PRESETS = [
    {
      id: "local-minilm-multilingual",
      label: "MiniLM 多语言",
      description: "384 维 · 118M 参数 · 多语言轻量",
      baseURL: DEFAULT_VECTOR_BASE_URL,
      model: "paraphrase-multilingual-MiniLM-L12-v2",
      timeoutMs: 30000,
      dimensions: 384
    },
    {
      id: "local-bge-small-zh",
      label: "BGE-small 中文",
      description: "512 维 · 24M 参数 · 实测 95.8MB · 中文默认推荐",
      baseURL: DEFAULT_VECTOR_BASE_URL,
      model: "bge-small-zh-v1.5",
      timeoutMs: 30000,
      dimensions: 512
    },
    {
      id: "local-bge-base-zh",
      label: "BGE-base 中文",
      description: "768 维 · 102M 参数 · 中文均衡",
      baseURL: DEFAULT_VECTOR_BASE_URL,
      model: "bge-base-zh-v1.5",
      timeoutMs: 30000,
      dimensions: 768
    },
    {
      id: "local-bge-m3",
      label: "BGE-M3 多语言",
      description: "1024 维 · 568M 参数 · 多语言长文本",
      baseURL: DEFAULT_VECTOR_BASE_URL,
      model: "bge-m3",
      timeoutMs: 30000,
      dimensions: 1024
    }
  ];

  /**
   * 字段顺序：表单 spec 的注册顺序 = 待提交 op 的顺序。
   * 八个普通字段按同一批完整快照提交，顺序固定。
   */
  var FIELD_ORDER = [
    "enabled",
    "autoMetadata",
    "vectorSearch",
    "vectorPreset",
    "vectorBaseURL",
    "vectorModel",
    "vectorApiKeyEnv",
    "vectorTimeoutMs"
  ];

  /** 字节格式化：小文件显示 B/KB，模型显示 MB。 */
  function formatBytes(value) {
    var bytes = typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KB";
    return Math.round(bytes) + " B";
  }

  /** 速度格式化。 */
  function formatSpeed(value) {
    var speed = typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
    return speed > 0 ? formatBytes(speed) + "/s" : "—";
  }

  /** 卡片状态文本；错误保留真实短消息。 */
  function modelStateText(status) {
    if (!status || typeof status !== "object") return "状态未知";
    if (status.state === "downloading") {
      var percent = typeof status.percent === "number" ? status.percent : 0;
      return "下载中 " + percent + "% · " + formatBytes(status.downloadedBytes) + "/" + formatBytes(status.totalBytes) + " · " + formatSpeed(status.speedBytesPerSecond);
    }
    if (status.state === "installed" || status.installed === true) return "已安装";
    if (status.state === "failed") return "失败：" + String(status.error || "未知错误");
    if (status.state === "cancelled") return "已取消，可重试";
    if (status.state === "not-installed") return "未安装";
    return "状态未知";
  }

  /** 卡片主操作；下载中显示取消，已安装显示启用。 */
  function modelActionLabel(status) {
    if (!status || typeof status !== "object") return "下载并启用";
    if (status.state === "downloading") return "取消";
    if (status.state === "installed" || status.installed === true) return "启用";
    if (status.state === "failed" || status.state === "cancelled") return "重试下载";
    return "下载并启用";
  }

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
   * 文本归一：字符串去首尾空白；其他类型（含缺省）回落缺省值。
   * @param {unknown} value - 原始值。
   * @param {string} fallback - 缺省值。
   * @returns {string} 归一后的文本。
   */
  function normalizeText(value, fallback) {
    if (typeof value !== "string") return fallback;
    return value.trim();
  }

  /** 超时归一：有限正数取整并夹到允许范围；非法回落 fallback（空串）。 */
  function normalizeTimeoutText(value) {
    var numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric)) return "";
    var rounded = Math.round(numeric);
    if (rounded < MIN_VECTOR_TIMEOUT_MS) return String(MIN_VECTOR_TIMEOUT_MS);
    if (rounded > MAX_VECTOR_TIMEOUT_MS) return String(MAX_VECTOR_TIMEOUT_MS);
    return String(rounded);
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
   * 超时文本解析：只认 1..120000 的整数毫秒。
   * @param {string} text - 文本。
   * @returns {{kind: "set", value: number} | {kind: "clear"} | undefined} 写入意图；非法返回 undefined。
   */
  function parseTimeout(text) {
    var trimmed = String(text === undefined || text === null ? "" : text).trim();
    if (trimmed === "") return { kind: "clear" };
    if (!/^\d+$/.test(trimmed)) return undefined;
    var numeric = Number(trimmed);
    if (!Number.isSafeInteger(numeric) || numeric < MIN_VECTOR_TIMEOUT_MS || numeric > MAX_VECTOR_TIMEOUT_MS) return undefined;
    return { kind: "set", value: numeric };
  }

  // ---- 字段 spec ----
  //
  // SettingsFormModel 的 spec 是开放的 {field, format, parse}：布尔编码成
  // "true"/"false" 文本，文本编码成去空白字符串，超时编码成整数毫秒。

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

  var VECTOR_SEARCH_SPEC = {
    field: "vectorSearch",
    // 向量检索默认关闭：字段缺省/非法时显示 false。
    format: function (value) { return formatBoolean(value, false); },
    parse: function (text) { return parseBoolean(text); }
  };

  /**
   * 文本字段 spec 工厂：format 从已存值归一，parse 去空白后写 set/clear。
   * @param {string} field - 配置字段名。
   * @param {string} fallback - 缺省显示值（schema 默认值）。
   * @returns {{field: string, format: Function, parse: Function}} spec。
   */
  function textSpec(field, fallback) {
    return {
      field: field,
      format: function (value) { return normalizeText(value, fallback); },
      parse: function (text) {
        var trimmed = String(text === undefined || text === null ? "" : text).trim();
        if (trimmed === "") return { kind: "clear" };
        return { kind: "set", value: trimmed };
      }
    };
  }

  var VECTOR_PRESET_SPEC = {
    field: "vectorPreset",
    format: function (value) {
      return normalizeText(value, DEFAULT_VECTOR_PRESET);
    },
    parse: function (text) { return { kind: "set", value: normalizeText(text, DEFAULT_VECTOR_PRESET) }; }
  };

  var VECTOR_BASE_URL_SPEC = textSpec("vectorBaseURL", DEFAULT_VECTOR_BASE_URL);
  var VECTOR_MODEL_SPEC = textSpec("vectorModel", DEFAULT_VECTOR_MODEL);

  /**
   * 凭据引用名 spec：空文本**显式写空串**（= 不要引用，本机预设用），
   * 只有缺省未编辑时才保持 schema 里的默认引用名。显示回退为空串，占位提示
   * 里给出默认引用名。
   */
  var VECTOR_API_KEY_ENV_SPEC = {
    field: "vectorApiKeyEnv",
    format: function (value) { return normalizeText(value, ""); },
    parse: function (text) { return { kind: "set", value: normalizeText(text, "") }; }
  };

  var VECTOR_TIMEOUT_SPEC = {
    field: "vectorTimeoutMs",
    // 缺省/非法回退服务端默认 30000ms（与服务端 Config 默认一致），不是空串：
    // 页面显示的必须是实际生效值。
    format: function (value) { return normalizeTimeoutText(value) || String(DEFAULT_VECTOR_TIMEOUT_MS); },
    parse: function (text) { return parseTimeout(text); }
  };

  /** 同一张表单承载的字段；vectorApiKeyEnv 隐藏保留，仅用于旧 patch 兼容。 */
  var FORM_SPECS = [
    ENABLED_SPEC,
    AUTO_METADATA_SPEC,
    VECTOR_SEARCH_SPEC,
    VECTOR_PRESET_SPEC,
    VECTOR_BASE_URL_SPEC,
    VECTOR_MODEL_SPEC,
    VECTOR_API_KEY_ENV_SPEC,
    VECTOR_TIMEOUT_SPEC
  ];

  /** 按 id 取内置预设。 */
  function findPreset(id) {
    for (var index = 0; index < PRESETS.length; index += 1) {
      if (PRESETS[index].id === id) return PRESETS[index];
    }
    return null;
  }

  /** 端点归一：去空白与尾部斜杠（与服务端 inferVectorPreset 一致）。 */
  function normalizeBaseURL(value) {
    return String(value === undefined || value === null ? "" : value).trim().replace(/\/+$/u, "");
  }

  /**
   * 按端点 + 模型反推选中的预设 id。
   * @param {string} baseURL - 表单里的端点。
   * @param {string} model - 表单里的模型名。
   * @returns {string} 预设 id；未配置返回空串；都不命中返回 custom。
   */
  function inferPreset(baseURL, model) {
    var normalizedURL = normalizeBaseURL(baseURL);
    var normalizedModel = String(model === undefined || model === null ? "" : model).trim();
    // 端点为空 = 还没配置（模型名有 schema 占位值，不能因此把「自定义」点亮）。
    if (normalizedURL === "") return "";
    for (var index = 0; index < PRESETS.length; index += 1) {
      if (PRESETS[index].baseURL === normalizedURL && PRESETS[index].model === normalizedModel) {
        return PRESETS[index].id;
      }
    }
    return CUSTOM_PRESET_ID;
  }

  /** 一行摘要：说清当前生效状态。 */
  function buildSummary(state) {
    if (!state.enabled) return "已停用，配置保留";
    var retrieval = state.autoMetadata ? "自动双语词表" : "仅本地检索";
    if (state.vectorSearch !== true) return "已启用，" + retrieval;
    var preset = findPreset(state.selectedPreset);
    var name = preset ? preset.label : "自定义本地端点";
    var vector = state.vectorReady === true ? "向量检索（" + name + "）" : "向量检索待配置";
    return "已启用，" + retrieval + " + " + vector;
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

      // 视觉规格对齐官方主设置页（settings-models / settings-plugins）：
      // 内容列自身负责间距，页面不再套大卡片；模型卡片 2×2 紧凑网格；
      // 输入框 28 高；高级区默认折叠。颜色全部用主题变量（兼容明暗主题）。
      var CSS = [
        ".tr-section{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:100%;max-width:720px;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:20px}",
        ".tr-section *{box-sizing:border-box}",
        ".tr-title{margin:0;font-size:16px;font-weight:500;line-height:24px;color:var(--dsw-alias-label-primary)}",
        ".tr-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}",

        ".tr-row{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}",
        ".tr-rowText{min-width:0;flex:1 1 auto}",
        ".tr-rowTitle{font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary)}",
        ".tr-rowDesc{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",

        ".tr-divider{height:1px;margin:2px 0;background:var(--dsw-alias-border-l2)}",

        ".tr-switch{position:relative;flex:none;width:36px;height:20px;margin-top:2px;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-state-business-primary);cursor:pointer;transition:background .15s ease}",
        ".tr-switch::after{content:\"\";position:absolute;top:2px;left:18px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground);transition:left .15s ease}",
        ".tr-switch.off{background:var(--dsw-alias-border-l3)}",
        ".tr-switch.off::after{left:2px;background:var(--dsw-alias-label-secondary)}",
        ".tr-switch:disabled{cursor:not-allowed;opacity:.55}",
        ".tr-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",

        ".tr-presets{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:2px}",
        ".tr-preset{display:flex;flex-direction:column;gap:2px;align-items:flex-start;padding:8px 10px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;transition:border-color .15s ease,background .15s ease}",
        ".tr-preset[data-selected=true]{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-bg-module-platform)}",
        ".tr-preset:disabled{cursor:not-allowed;opacity:.6}",
        ".tr-preset:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
        ".tr-presetName{font-size:13px;font-weight:500;line-height:18px}",
        ".tr-presetDesc{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
        ".tr-presetTag{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
        ".tr-presetMain{display:flex;flex-direction:column;gap:2px;align-items:flex-start;width:100%;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}",
        ".tr-presetMain:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;border-radius:2px}",
        ".tr-presetStatus{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}",
        ".tr-presetStatus[data-error=true]{color:var(--dsw-alias-state-error-primary)}",
        ".tr-presetAction{display:inline-flex;align-items:center;justify-content:center;height:24px;margin-top:4px;padding:0 8px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:11px;line-height:16px;cursor:pointer}",
        ".tr-presetAction:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary)}",
        ".tr-presetAction[data-primary=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}",
        ".tr-presetAction:disabled{cursor:not-allowed;opacity:.5}",
        ".tr-progress{width:100%;height:3px;margin-top:3px;overflow:hidden;border-radius:999px;background:var(--dsw-alias-border-l2)}",
        ".tr-progressBar{height:100%;background:var(--dsw-alias-state-business-primary);transition:width .2s ease}",
        ".tr-modelError{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}",

        ".tr-field{display:flex;flex-direction:column;gap:4px;margin-top:8px}",
        ".tr-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
        ".tr-input{width:100%;height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;line-height:18px}",
        ".tr-input::placeholder{color:var(--dsw-alias-label-dimmed)}",
        ".tr-input:disabled{cursor:not-allowed;opacity:.5}",
        ".tr-input:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}",
        ".tr-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}",
        ".tr-hint{margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
        ".tr-hintError{color:var(--dsw-alias-state-error-primary)}",
        ".tr-hintOk{color:var(--dsw-alias-state-success-primary)}",

        ".tr-advanced{margin-top:2px}",
        ".tr-advancedToggle{display:inline-flex;align-items:center;gap:4px;padding:0;border:0;background:none;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}",
        ".tr-advancedToggle:hover{color:var(--dsw-alias-label-primary)}",
        ".tr-advancedToggle:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px;border-radius:2px}",
        ".tr-advancedBody{display:flex;flex-direction:column;gap:0;margin-top:6px;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg)}",

        ".tr-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px}",
        ".tr-summary{font-size:11px;letter-spacing:.2px;color:var(--dsw-alias-label-tertiary)}",
        ".tr-actions{display:flex;flex:none;align-items:center;gap:8px}",
        ".tr-ghost{display:inline-flex;align-items:center;height:28px;padding:0 10px;border:0;border-radius:var(--dsw-radius-md);background:none;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;cursor:pointer}",
        ".tr-ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
        ".tr-ghost:disabled{opacity:.4;cursor:not-allowed}",
        ".tr-primary{display:inline-flex;align-items:center;height:28px;padding:0 14px;border:0;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);font-family:inherit;font-size:12px;font-weight:500;cursor:pointer}",
        ".tr-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}",
        ".tr-primary:disabled{opacity:.45;cursor:not-allowed}",
        ".tr-failed{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}",
        ".tr-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}"
      ].join("");
      if (typeof document !== "undefined" && typeof document.querySelector === "function"
        && document.querySelector("style[data-tool-registry-css]") === null) {
        var style = document.createElement("style");
        style.setAttribute("data-tool-registry-css", "true");
        style.textContent = CSS;
        document.head.appendChild(style);
      }

      /**
       * 控制器：八个普通字段交给同一张 SettingsFormModel 的 staged/save 通道。
       * 0.6.0 纯本地：没有密钥/凭据写入；旧 vectorApiKeyEnv 字段仍在表单里但
       * 不渲染，只用于兼容旧 patch（预设会把它写成空串）。
       *
       * @param {object} scope - `ctx.configForms.get("tool-registry")`。
       * @param {object} [ctx] - 客户端插件上下文（保留签名以便宿主注入）。
       */
      function ToolRegistryController(scope, ctx, options) {
        var self = this;
        var opts = options || {};
        this.scope = scope;
        this.ctx = ctx || null;
        this.disposed = false;
        this.advancedOpen = false;
        this.form = new primitives.SettingsFormModel(scope, FORM_SPECS);
        this.actions = this.form.actions();
        this.store = this.form.bind(function () { return self.projection(); });
        // 0.7.0 下载状态：页面只读服务端快照，不在浏览器里伪造进度。
        this.modelStates = {};
        this.modelError = "";
        this.modelLoading = false;
        this.modelBusy = false;
        this.modelRequested = false;
        this.modelTimer = null;
        this.pendingEnable = null;
        this.fetchImpl = typeof opts.fetch === "function"
          ? opts.fetch
          : (typeof window !== "undefined" && typeof window.fetch === "function"
            ? function (url, init) { return window.fetch(url, init); }
            : undefined);
        // 浏览器原生 setTimeout/clearTimeout 必须在 Window/globalThis 上调用；
        // 不能把裸函数赋给实例后以 `this.setTimeoutFn(...)` 调用，否则 this 会变成
        // controller，Chrome 抛 "Can only call Window.setTimeout on instances of Window"。
        var timerHost = typeof window !== "undefined" && window !== null ? window : globalThis;
        this.setTimeoutFn = typeof opts.setTimeout === "function"
          ? opts.setTimeout
          : function (fn, ms) {
            if (typeof timerHost.setTimeout === "function") return timerHost.setTimeout(fn, ms);
            return setTimeout(fn, ms);
          };
        this.clearTimeoutFn = typeof opts.clearTimeout === "function"
          ? opts.clearTimeout
          : function (id) {
            if (typeof timerHost.clearTimeout === "function") return timerHost.clearTimeout(id);
            return clearTimeout(id);
          };
      }

      /** 表单字段文本（缺省空串）。 */
      ToolRegistryController.prototype.fieldText = function (field) {
        var text = this.form.field(field).text;
        return String(text === undefined || text === null ? "" : text);
      };

      /** 当前反推出的预设 id（空串 = 尚未配置端点）。 */
      ToolRegistryController.prototype.currentSelection = function () {
        return inferPreset(this.fieldText("vectorBaseURL"), this.fieldText("vectorModel"));
      };

      /**
       * 投影：表单外壳状态 + 普通字段 + 预设选中态。
       * @returns {object} 页面状态。
       */
      ToolRegistryController.prototype.projection = function () {
        var shell = this.form.shell();
        var enabled = this.form.field("enabled").text === "true";
        var autoMetadata = this.form.field("autoMetadata").text !== "false";
        var vectorSearch = this.form.field("vectorSearch").text === "true";
        var baseURL = this.fieldText("vectorBaseURL");
        var model = this.fieldText("vectorModel");
        var timeoutText = this.fieldText("vectorTimeoutMs");
        var selection = this.currentSelection();
        var timeoutValid = parseTimeout(timeoutText) !== undefined;
        var state = {
          available: shell.available === true,
          writable: shell.writable !== false,
          dirty: shell.dirty === true,
          invalid: shell.invalid === true,
          saving: shell.saving === true,
          failed: shell.failed === true,
          enabled: enabled,
          autoMetadata: autoMetadata,
          vectorSearch: vectorSearch,
          vectorPreset: this.fieldText("vectorPreset"),
          selectedPreset: selection,
          vectorBaseURL: baseURL.trim(),
          vectorModel: model.trim(),
          vectorTimeoutMs: timeoutText,
          timeoutValid: timeoutValid,
          advancedOpen: this.advancedOpen,
          vectorReady: baseURL.trim() !== "" && model.trim() !== "",
          // 非法值时禁保存；无改动时也不必保存。
          canSave: shell.writable !== false
            && shell.saving !== true
            && shell.invalid !== true
            && shell.dirty === true
            && timeoutValid === true
        };
        state.modelStates = this.modelStates;
        state.modelError = this.modelError;
        state.modelLoading = this.modelLoading;
        state.modelBusy = this.modelBusy;
        state.summary = buildSummary(state);
        return state;
      };

      /** 保存：一次提交普通字段的完整快照（表单单批 mutate）。 */
      ToolRegistryController.prototype.save = function () {
        return this.form.save();
      };

      /** 放弃更改：清掉暂存，回到已存值。 */
      ToolRegistryController.prototype.discard = function () {
        this.actions.discard();
      };

      /** 主动重投影（高级区开合等本地 UI 状态变化后刷新页面）。 */
      ToolRegistryController.prototype.publishNow = function () {
        if (this.store !== undefined && typeof this.store.set === "function") {
          this.store.set(this.projection());
        }
      };

      /** 同源 API 请求；客户端不带 token，依赖浏览器 Cookie。 */
      ToolRegistryController.prototype.requestModelApi = function (url, method, body) {
        var self = this;
        if (typeof this.fetchImpl !== "function") {
          return Promise.reject(new Error("当前页面没有 fetch，无法访问模型下载 API"));
        }
        var init = { method: method, credentials: "same-origin", headers: {} };
        if (body !== undefined) {
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        return this.fetchImpl(url, init).then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (payload) {
            if (!response.ok || payload.ok === false) {
              throw new Error(payload.error || ("模型 API 返回 HTTP " + response.status));
            }
            return payload;
          });
        });
      };

      /** 把服务端快照写进本地状态，并安排下一次轮询。 */
      ToolRegistryController.prototype.applyModelSnapshot = function (models, error) {
        var self = this;
        var next = {};
        if (Array.isArray(models)) {
          models.forEach(function (item) {
            if (item && typeof item.presetId === "string") next[item.presetId] = item;
          });
          this.modelStates = next;
        }
        if (error !== undefined) this.modelError = error ? String(error) : "";
        this.modelLoading = false;
        this.modelBusy = false;
        this.publishNow();
        this.scheduleModelPoll();
        var pending = this.pendingEnable;
        if (pending && this.modelStates[pending] && this.modelStates[pending].installed === true
          && this.pendingEnable !== null && !this.enabling) {
          // 下载完成且服务端维度自检通过后，自动执行“下载并启用”的最后一步。
          void this.enablePreset(pending);
        }
      };

      /** 有下载任务时轮询；空闲时停止，不消耗带宽。 */
      ToolRegistryController.prototype.scheduleModelPoll = function () {
        var self = this;
        if (this.disposed) return;
        var downloading = Object.keys(this.modelStates).some(function (id) {
          return self.modelStates[id] && self.modelStates[id].state === "downloading";
        });
        if (!downloading) {
          if (this.modelTimer !== null) {
            this.clearTimeoutFn(this.modelTimer);
            this.modelTimer = null;
          }
          return;
        }
        if (this.modelTimer !== null) return;
        this.modelTimer = this.setTimeoutFn(function () {
          self.modelTimer = null;
          void self.refreshModels();
        }, MODEL_POLL_MS);
      };

      /** 读取四个卡片的服务端真实状态。 */
      ToolRegistryController.prototype.refreshModels = function () {
        var self = this;
        if (this.disposed) return Promise.resolve();
        if (this.modelRequest !== undefined) return this.modelRequest;
        this.modelLoading = true;
        this.modelRequest = this.requestModelApi(MODEL_API.status, "GET").then(function (payload) {
          self.applyModelSnapshot(payload.models, "");
        }).catch(function (error) {
          self.modelError = String(error && error.message ? error.message : error);
          self.modelLoading = false;
          self.modelBusy = false;
          self.publishNow();
        }).finally(function () {
          self.modelRequest = undefined;
        });
        return this.modelRequest;
      };

      /** 显式点击「下载并启用」：启动服务端下载，完成后自动校验并保存。 */
      ToolRegistryController.prototype.startDownload = function (presetId) {
        var self = this;
        var preset = findPreset(presetId);
        if (preset === null || typeof this.fetchImpl !== "function") return Promise.resolve(false);
        this.modelError = "";
        this.pendingEnable = presetId;
        this.modelBusy = true;
        this.publishNow();
        return this.requestModelApi(MODEL_API.download, "POST", { presetId: presetId }).then(function (payload) {
          if (payload && payload.status) self.modelStates[presetId] = payload.status;
          self.modelBusy = false;
          self.publishNow();
          if (payload && payload.status && payload.status.installed === true) {
            return self.enablePreset(presetId);
          }
          self.scheduleModelPoll();
          return true;
        }).catch(function (error) {
          self.modelError = String(error && error.message ? error.message : error);
          self.modelBusy = false;
          self.pendingEnable = null;
          self.publishNow();
          return false;
        });
      };

      /** 取消下载：服务端保留 .part，客户端立即刷新状态。 */
      ToolRegistryController.prototype.cancelDownload = function (presetId) {
        var self = this;
        this.modelBusy = true;
        this.publishNow();
        return this.requestModelApi(MODEL_API.cancel, "POST", { presetId: presetId }).then(function (payload) {
          if (payload && payload.status) self.modelStates[presetId] = payload.status;
          self.pendingEnable = null;
          self.modelBusy = false;
          self.publishNow();
          self.scheduleModelPoll();
          return true;
        }).catch(function (error) {
          self.modelError = String(error && error.message ? error.message : error);
          self.modelBusy = false;
          self.publishNow();
          return false;
        });
      };

      /**
       * 「启用」：先让服务端对已安装模型发一次真实 embedding 做维度自检，通过后
       * 才用 SettingsFormModel 一次性保存 preset/baseURL/model/timeout/apiKeyEnv，
       * 并打开 vectorSearch。保存失败只报错，不假切换。
       */
      ToolRegistryController.prototype.enablePreset = function (presetId) {
        var self = this;
        var preset = findPreset(presetId);
        if (preset === null || typeof this.fetchImpl !== "function") return Promise.resolve(false);
        this.enabling = true;
        this.modelBusy = true;
        this.modelError = "";
        this.publishNow();
        return this.requestModelApi(MODEL_API.validate, "POST", { presetId: presetId }).then(function (payload) {
          if (!payload || payload.ok !== true) throw new Error(payload && payload.error ? payload.error : "维度自检未通过");
          self.actions.edit("vectorPreset", preset.id);
          self.actions.edit("vectorBaseURL", payload.baseURL || preset.baseURL);
          self.actions.edit("vectorModel", preset.model);
          self.actions.edit("vectorApiKeyEnv", "");
          self.actions.edit("vectorTimeoutMs", String(preset.timeoutMs));
          self.actions.edit("vectorSearch", "true");
          return self.form.save().then(function () {
            self.pendingEnable = null;
            self.enabling = false;
            self.modelBusy = false;
            self.modelError = "";
            self.publishNow();
            return true;
          });
        }).catch(function (error) {
          self.enabling = false;
          self.modelBusy = false;
          // 保存失败时保留模型文件，但不继续假装已切换；丢弃暂存表单值，
          // 页面继续显示已持久化的旧配置。
          try { self.actions.discard(); } catch { /* 丢弃失败不覆盖真实错误 */ }
          self.modelError = String(error && error.message ? error.message : error);
          self.publishNow();
          return false;
        });
      };

      /** 展开/收起高级区（不产生配置 op，仅本地 UI 状态）。 */
      ToolRegistryController.prototype.setAdvancedOpen = function (open) {
        this.advancedOpen = open === true;
        this.publishNow();
      };

      /**
       * 点选模型卡片：把预设的默认字段整体暂存，并打开向量检索。
       * `custom` 只标记自定义并展开高级区，**不改**现有端点/模型（旧配置原样保留）。
       * @param {string} id - 预设 id。
       */
      ToolRegistryController.prototype.applyPreset = function (id) {
        var self = this;
        if (id === CUSTOM_PRESET_ID) {
          this.actions.edit("vectorPreset", CUSTOM_PRESET_ID);
          this.actions.edit("vectorSearch", "true");
          this.advancedOpen = true;
          this.publishNow();
          return;
        }
        var preset = findPreset(id);
        if (preset === null) return;
        this.actions.edit("vectorPreset", preset.id);
        this.actions.edit("vectorBaseURL", preset.baseURL);
        this.actions.edit("vectorModel", preset.model);
        // 旧 patch 可能带凭据引用；点本地预设时清空（隐藏字段，不渲染）。
        this.actions.edit("vectorApiKeyEnv", "");
        this.actions.edit("vectorTimeoutMs", String(preset.timeoutMs));
        this.actions.edit("vectorSearch", "true");
      };

      /** 页面注入面：hooks 提供快照，actions 提供暂存/保存/放弃/选卡。 */
      ToolRegistryController.prototype.inject = function () {
        var self = this;
        if (!this.modelRequested && typeof this.fetchImpl === "function") {
          this.modelRequested = true;
          void this.refreshModels();
        }
        return Object.assign({}, this.actions, {
          hooks: { toolRegistry: this.store },
          setEnabled: function (enabled) {
            self.actions.edit("enabled", enabled ? "true" : "false");
          },
          setAutoMetadata: function (enabled) {
            self.actions.edit("autoMetadata", enabled ? "true" : "false");
          },
          setVectorSearch: function (enabled) {
            self.actions.edit("vectorSearch", enabled ? "true" : "false");
          },
          /** 点选内置模型卡片（或自定义）；同时打开向量检索。 */
          applyPreset: function (id) { self.applyPreset(id); },
          /** 编辑高级区文本字段（vectorBaseURL / vectorModel）。 */
          editVectorField: function (field, text) {
            if (FORM_SPECS.some(function (spec) { return spec.field === field; })) {
              self.actions.edit(field, String(text === undefined || text === null ? "" : text));
            }
          },
          /** 编辑超时（毫秒）；非法值由 spec 标记 invalid 并禁保存。 */
          setVectorTimeout: function (text) {
            self.actions.edit("vectorTimeoutMs", String(text === undefined || text === null ? "" : text));
          },
          /** 展开/收起高级区。 */
          setAdvancedOpen: function (open) { self.setAdvancedOpen(open); },
          /** 0.7.0 模型卡片状态/下载操作。 */
          refreshModels: function () { return self.refreshModels(); },
          startDownload: function (id) { return self.startDownload(id); },
          cancelDownload: function (id) { return self.cancelDownload(id); },
          enablePreset: function (id) { return self.enablePreset(id); },
          save: function () { return self.save(); },
          discard: function () { self.discard(); }
        });
      };

      ToolRegistryController.prototype.dispose = function () {
        this.disposed = true;
        if (this.modelTimer !== null) {
          this.clearTimeoutFn(this.modelTimer);
          this.modelTimer = null;
        }
        this.form.dispose();
      };

      /**
       * 高级区文本配置行：标签 + 单行输入框。
       * @param {object} props - id/label/value/placeholder/disabled/onEdit。
       * @returns {object} React 节点。
       */
      function TextField(props) {
        return jsxs("div", {
          className: "tr-field",
          children: [
            jsx("label", { className: "tr-label", htmlFor: props.id, children: props.label }),
            jsx("input", {
              id: props.id,
              className: "tr-input" + (props.mono ? " tr-mono" : ""),
              type: props.type || "text",
              value: props.value,
              placeholder: props.placeholder,
              disabled: props.disabled,
              spellCheck: false,
              autoComplete: "off",
              inputMode: props.inputMode,
              onChange: function (event) { props.onEdit(event.target.value); }
            })
          ]
        });
      }

      /**
       * 主设置 → 工具检索 页面。
       * @param {object} props - 宿主运行时（renderSlot/close）+ 注入面。
       * @returns {object} React 节点。
       */
      function ToolRegistrySection(props) {
        var state = props.useToolRegistry(function (snapshot) { return snapshot; });

        if (!state.available) {
          return jsx("section", {
            className: "tr-section",
            "data-tool-registry-settings": true,
            children: jsx("p", { className: "tr-note", children: "插件当前未运行，暂时无法配置。" })
          });
        }

        var formDisabled = !state.writable || state.saving;

        var presetCards = PRESETS.map(function (preset) {
          var selected = state.selectedPreset === preset.id;
          var modelStatus = state.modelStates && state.modelStates[preset.id] ? state.modelStates[preset.id] : null;
          var downloading = modelStatus && modelStatus.state === "downloading";
          var installed = modelStatus && (modelStatus.installed === true || modelStatus.state === "installed");
          var failed = modelStatus && modelStatus.state === "failed";
          var percent = modelStatus && typeof modelStatus.percent === "number" ? modelStatus.percent : 0;
          return jsxs("div", {
            key: preset.id,
            className: "tr-preset",
            "data-selected": selected ? "true" : "false",
            "data-tr-preset-card": preset.id,
            "data-tr-model-state": modelStatus ? modelStatus.state : "unknown",
            children: [
              jsxs("button", {
                type: "button",
                role: "radio",
                "aria-checked": selected ? "true" : "false",
                className: "tr-presetMain",
                disabled: formDisabled,
                "data-selected": selected ? "true" : "false",
                "data-tr-preset": preset.id,
                onClick: function () { props.applyPreset(preset.id); },
                children: [
                  jsx("span", { className: "tr-presetName", children: preset.label }, "name"),
                  jsx("span", { className: "tr-presetDesc", children: preset.description }, "desc")
                ]
              }, "main"),
              jsx("span", {
                className: "tr-presetStatus",
                "data-tr-model-status": preset.id,
                "data-error": failed ? "true" : "false",
                children: modelStateText(modelStatus)
              }, "status"),
              downloading ? jsx("div", {
                className: "tr-progress",
                "aria-hidden": "true",
                children: jsx("div", {
                  className: "tr-progressBar",
                  "data-tr-progress": preset.id,
                  style: { width: Math.max(0, Math.min(100, percent)) + "%" }
                })
              }, "progress") : null,
              jsx("button", {
                type: "button",
                className: "tr-presetAction",
                "data-tr-model-action": preset.id,
                "data-primary": installed ? "true" : "false",
                disabled: formDisabled || state.modelBusy,
                onClick: function () {
                  if (downloading) return props.cancelDownload(preset.id);
                  if (installed) return props.enablePreset(preset.id);
                  return props.startDownload(preset.id);
                },
                children: modelActionLabel(modelStatus)
              }, "action"),
              failed && modelStatus && modelStatus.error ? jsx("span", {
                className: "tr-modelError",
                "data-tr-model-error": preset.id,
                children: String(modelStatus.error)
              }, "error") : null
            ]
          });
        });

        var customSelected = state.selectedPreset === CUSTOM_PRESET_ID;
        var cards = presetCards.concat([
          jsxs("button", {
            key: CUSTOM_PRESET_ID,
            type: "button",
            role: "radio",
            "aria-checked": customSelected ? "true" : "false",
            "data-selected": customSelected ? "true" : "false",
            "data-tr-preset": CUSTOM_PRESET_ID,
            className: "tr-preset",
            disabled: formDisabled,
            onClick: function () { props.applyPreset(CUSTOM_PRESET_ID); },
            children: [
              jsx("span", { className: "tr-presetName", children: "自定义本地端点" }, "name"),
              jsx("span", { className: "tr-presetDesc", children: "保留现有端点/模型，手动填写本机服务" }, "desc")
            ]
          })
        ]);

        var advanced = state.advancedOpen
          ? jsxs("div", {
            className: "tr-advancedBody",
            children: [
              jsx(TextField, {
                id: "tr-vector-base-url",
                label: "Base URL",
                value: state.vectorBaseURL,
                placeholder: DEFAULT_VECTOR_BASE_URL,
                disabled: formDisabled,
                onEdit: function (text) { props.editVectorField("vectorBaseURL", text); }
              }, "baseURL"),
              jsx(TextField, {
                id: "tr-vector-model",
                label: "模型名",
                value: state.vectorModel,
                placeholder: DEFAULT_VECTOR_MODEL,
                disabled: formDisabled,
                onEdit: function (text) { props.editVectorField("vectorModel", text); }
              }, "model"),
              jsxs("div", {
                className: "tr-field",
                children: [
                  jsx("label", { className: "tr-label", htmlFor: "tr-vector-timeout", children: "超时（毫秒）" }),
                  jsx("input", {
                    id: "tr-vector-timeout",
                    className: "tr-input",
                    type: "text",
                    inputMode: "numeric",
                    value: state.vectorTimeoutMs,
                    placeholder: "5000",
                    disabled: formDisabled,
                    spellCheck: false,
                    autoComplete: "off",
                    "data-tr-timeout": true,
                    onChange: function (event) { props.setVectorTimeout(event.target.value); }
                  }),
                  jsx("div", {
                    className: "tr-hint" + (state.timeoutValid ? "" : " tr-hintError"),
                    children: state.timeoutValid
                      ? "1–120000；超时即降级为关键词检索。"
                      : "必须是 1–120000 的整数毫秒。"
                  })
                ]
              }, "timeout")
            ]
          })
          : null;

        return jsxs("section", {
          className: "tr-section",
          "data-tool-registry-settings": true,
          children: [
            jsx("h2", { className: "tr-title", children: SECTION_LABEL }, "title"),
            jsx("p", {
              className: "tr-intro",
              children: "控制工具是否进入模型上下文，以及检索方式：默认只做本地关键词检索；可开启本地向量检索并按模型卡片一键配置。"
            }, "intro"),

            // 按需加载开关
            jsxs("div", {
              className: "tr-row",
              children: [
                jsxs("div", {
                  className: "tr-rowText",
                  children: [
                    jsx("div", { className: "tr-rowTitle", children: "工具按需加载" }, "t"),
                    jsx("div", {
                      className: "tr-rowDesc",
                      children: "工具默认不进入模型上下文；模型用 tool_search 检索、tool_activate 激活后才可调。"
                    }, "d")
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
            }, "enabled"),

            // 自动双语词表开关
            jsxs("div", {
              className: "tr-row",
              children: [
                jsxs("div", {
                  className: "tr-rowText",
                  children: [
                    jsx("div", { className: "tr-rowTitle", children: "自动双语词表" }, "t"),
                    jsx("div", {
                      className: "tr-rowDesc",
                      children: "后台为新增工具生成中英文检索词；关闭后不读写缓存、不调用模型，只用本地目录与内置词表。"
                    }, "d")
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

            jsx("div", { className: "tr-divider" }, "divider"),

            // 向量检索开关
            jsxs("div", {
              className: "tr-row",
              children: [
                jsxs("div", {
                  className: "tr-rowText",
                  children: [
                    jsx("div", { className: "tr-rowTitle", children: "向量检索" }, "t"),
                    jsx("div", {
                      className: "tr-rowDesc",
                      children: "开启后按所选模型请求本机 embeddings 服务，与关键词结果确定性融合；失败自动降级为关键词检索。默认关闭，不发任何向量请求。"
                    }, "d")
                  ]
                }),
                jsx("button", {
                  type: "button",
                  role: "switch",
                  className: "tr-switch" + (state.vectorSearch ? "" : " off"),
                  "aria-checked": state.vectorSearch ? "true" : "false",
                  "aria-label": "启用向量检索",
                  "data-tr-vector-switch": state.vectorSearch ? "on" : "off",
                  disabled: formDisabled,
                  onClick: function () { props.setVectorSearch(!state.vectorSearch); }
                })
              ]
            }, "vectorHead"),

            // 模型卡片：四种本地内置 + 自定义本地端点。点击只暂存，保存才落盘。
            jsx("div", {
              className: "tr-presets",
              role: "radiogroup",
              "aria-label": "向量模型",
              children: cards
            }, "presets"),

            state.selectedPreset === "" ? jsx("div", {
              className: "tr-hint",
              children: "尚未选择模型：点一张卡片即可填好端点、模型、超时并开启向量检索。"
            }, "presetHint") : null,

            // 高级区：默认折叠。只保留本地端点/模型名/超时。
            jsxs("div", {
              className: "tr-advanced",
              children: [
                jsx("button", {
                  type: "button",
                  className: "tr-advancedToggle",
                  "aria-expanded": state.advancedOpen ? "true" : "false",
                  "data-tr-advanced-toggle": true,
                  onClick: function () { props.setAdvancedOpen(!state.advancedOpen); },
                  children: (state.advancedOpen ? "收起高级设置" : "高级设置")
                }),
                advanced
              ]
            }, "advanced"),

            state.modelError ? jsx("p", {
              className: "tr-modelError",
              "data-tr-model-global-error": true,
              children: state.modelError
            }, "modelError") : null,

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
       * 注册到主设置页的 `settings.section` 列表插槽。
       *
       * 契约来自 @deepseek-ai/dsh-client-ui-settings 的 SlotMap 声明
       * （kind: "list", scope: "root"）：注册选项携带 nav 身份 id / order /
       * label，内容渲染在设置面板内容列；宿主是
       * @deepseek-ai/dsh-client-ui-settings-general 的 SettingsRoot。
       * 官方 settings-models（id: "models", order: 10）与 settings-plugins
       * （id: "plugins", order: 15）走同一条路；本页排在两者之间。
       *
       * @param {object} ctx - cordis 插件上下文。
       */
      function registerSettings(ctx) {
        var scope = ctx.configForms.get(SETTINGS_NS);
        var controller = new ToolRegistryController(scope, ctx);
        ctx.effect(function () { return function () { controller.dispose(); }; }, "tool-registry: 配置表单");
        // 与官方 settings-models / settings-plugins 一致：直接向 settings.section
        // 注册（该 slot 的声明属于 @deepseek-ai/dsh-client-ui-settings 基座，
        // 宿主 SettingsRoot 总会渲染）；不包 whileServed，避免 served 状态抖动时
        // 重复注册出两个导航项。插件未运行时组件自己显示「暂时无法配置」。
        ctx.effect(function () {
          return ctx.slots.inject("settings.section", function () {
            return ctx.slots.register({
              name: "settings.section",
              id: SECTION_ID,
              order: SECTION_ORDER,
              label: function () { return SECTION_LABEL; },
              inject: function () { return controller.inject(); }
            }, ToolRegistrySection);
          });
        }, "tool-registry: 主设置入口");
      }

      /**
       * 插件入口。
       * @param {object} ctx - cordis 插件上下文。
       */
      function apply(ctx) {
        registerSettings(ctx);
      }

      exports.apply = apply;
      // 纯本地页面不读写凭据：只依赖设置页插槽与客户端配置表单。
      exports.inject = ["slots", "configForms"];

      // 无 DOM 依赖的测试出口。
      exports.__test = {
        SETTINGS_NS: SETTINGS_NS,
        SECTION_ID: SECTION_ID,
        SECTION_ORDER: SECTION_ORDER,
        SECTION_LABEL: SECTION_LABEL,
        FIELD_ORDER: FIELD_ORDER,
        PRESETS: PRESETS,
        CUSTOM_PRESET_ID: CUSTOM_PRESET_ID,
        DEFAULT_VECTOR_BASE_URL: DEFAULT_VECTOR_BASE_URL,
        DEFAULT_VECTOR_MODEL: DEFAULT_VECTOR_MODEL,
        DEFAULT_VECTOR_PRESET: DEFAULT_VECTOR_PRESET,
        DEFAULT_VECTOR_TIMEOUT_MS: DEFAULT_VECTOR_TIMEOUT_MS,
        MODEL_API: MODEL_API,
        formatBytes: formatBytes,
        formatSpeed: formatSpeed,
        modelStateText: modelStateText,
        modelActionLabel: modelActionLabel,
        MIN_VECTOR_TIMEOUT_MS: MIN_VECTOR_TIMEOUT_MS,
        MAX_VECTOR_TIMEOUT_MS: MAX_VECTOR_TIMEOUT_MS,
        FORM_SPECS: FORM_SPECS,
        normalizeBoolean: normalizeBoolean,
        normalizeText: normalizeText,
        normalizeTimeoutText: normalizeTimeoutText,
        parseBoolean: parseBoolean,
        formatBoolean: formatBoolean,
        parseTimeout: parseTimeout,
        findPreset: findPreset,
        inferPreset: inferPreset,
        buildSummary: buildSummary,
        ENABLED_SPEC: ENABLED_SPEC,
        AUTO_METADATA_SPEC: AUTO_METADATA_SPEC,
        VECTOR_SEARCH_SPEC: VECTOR_SEARCH_SPEC,
        VECTOR_PRESET_SPEC: VECTOR_PRESET_SPEC,
        VECTOR_BASE_URL_SPEC: VECTOR_BASE_URL_SPEC,
        VECTOR_MODEL_SPEC: VECTOR_MODEL_SPEC,
        VECTOR_API_KEY_ENV_SPEC: VECTOR_API_KEY_ENV_SPEC,
        VECTOR_TIMEOUT_SPEC: VECTOR_TIMEOUT_SPEC,
        ToolRegistryController: ToolRegistryController,
        ToolRegistrySection: ToolRegistrySection
      };
      return module.exports;
    }
  });
})();
