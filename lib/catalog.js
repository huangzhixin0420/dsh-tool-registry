/**
 * 插件配置的解包与规范化。
 *
 * 为什么要解包：Config 的 `enabled` 字段带 `.volatile()`，schemastery 在
 * `Schema.resolve` 里把每个 volatile 字段包成 cosmokit 的 volatile 引用
 * （`schemastery/lib/index.mjs:265-276`），cordis 传给 `apply` 的就是
 * `{ enabled: {get}, ... }` 这种普通对象。直接读 `config.enabled` 会拿到
 * 一个引用对象，插件会静默不工作。
 *
 * 同时兼容整份 Config 被顶层 `.volatile()` 包裹的形态（此时 `config.get()`
 * 才是真实配置）。两种形态都解包，调用方不需要关心。
 *
 * `readConfig()` 只负责两个布尔字段：`enabled`（默认 false）与自动双语元数据
 * 开关 `autoMetadata`（默认 true）。目录分页（limit/offset）由模型按需指定并由
 * `lib/tool-catalog.js` 夹紧，摘要长度固定 160 字符（`MAX_DESCRIPTION_LENGTH`）；
 * 不恢复 autoTranslate / summaryLength / defaultLimit。
 *
 * 向量检索（0.4.0）的配置**不经过本函数**：它有自己的 `readVectorConfig()` 与
 * 独立的输出契约（见 `lib/vector-config.js`），这样老配置字段仍然被这里忽略、
 * `readConfig()` 的键集与历史基准逐字不变。
 *
 * @module dsh-tool-registry/catalog
 */

/**
 * 是否是 cosmokit 的 volatile 引用。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否带 `get()`。
 */
export function isVolatileRef(value) {
  return value !== null && typeof value === "object" && typeof value.get === "function";
}

/** 解包一个布尔字段：只有严格 true 才为 true；autoMetadata 缺省/非法为 true。 */
function readBoolean(value, fallback) {
  const resolved = isVolatileRef(value) ? value.get() : value;
  if (resolved === true) return true;
  if (resolved === false) return false;
  return fallback;
}

/**
 * 解包配置：返回当前的两个普通布尔字段。
 * @param {unknown} config - `apply` 收到的第二参数。
 * @returns {{enabled: boolean, autoMetadata: boolean}} 解包后的普通配置。
 */
export function readConfig(config) {
  const source = isVolatileRef(config) ? config.get() : config;
  if (source === null || source === undefined || typeof source !== "object") {
    return { enabled: false, autoMetadata: true };
  }
  return {
    enabled: readBoolean(source.enabled, false),
    // 老配置没有该字段时按设计默认开启；显式 false 完整保留。
    autoMetadata: readBoolean(source.autoMetadata, true),
  };
}
