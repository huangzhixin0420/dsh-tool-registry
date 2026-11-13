/**
 * 插件配置的解包与规范化。
 *
 * 为什么要解包：Config 的 `enabled` / `autoTranslate` 等字段带 `.volatile()`，
 * schemastery 在 `Schema.resolve` 里把每个 volatile 字段包成 cosmokit 的
 * volatile 引用（`schemastery/lib/index.mjs:265-276`），cordis 传给 `apply`
 * 的就是 `{ enabled: {get}, ... }` 这种普通对象。直接读 `config.enabled` 会拿到
 * 一个引用对象，插件会静默不工作。
 *
 * 同时兼容整份 Config 被顶层 `.volatile()` 包裹的形态（此时 `config.get()`
 * 才是真实配置）。两种形态都解包，调用方不需要关心。
 *
 * @module dsh-tool-registry/catalog
 */

/** 目录条目默认摘要长度。 */
export const DEFAULT_SUMMARY_LENGTH = 120;

/** 单次搜索默认返回条数。 */
export const DEFAULT_LIMIT = 10;

/** 单次搜索最大返回条数。 */
export const MAX_LIMIT = 30;

/**
 * 是否是 cosmokit 的 volatile 引用。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否带 `get()`。
 */
export function isVolatileRef(value) {
  return value !== null && typeof value === "object" && typeof value.get === "function";
}

/**
 * 解包配置：优先 `config.get()`，否则逐字段解包 volatile 引用。
 * @param {unknown} config - `apply` 收到的第二参数。
 * @returns {{enabled: boolean, summaryLength: number, defaultLimit: number, autoTranslate: boolean}} 解包后的普通配置。
 */
export function readConfig(config) {
  if (isVolatileRef(config)) {
    return normalizeConfig(config.get() ?? {});
  }
  if (config === null || config === undefined || typeof config !== "object") {
    return normalizeConfig({});
  }
  return normalizeConfig({
    enabled: isVolatileRef(config.enabled) ? config.enabled.get() : config.enabled,
    summaryLength: isVolatileRef(config.summaryLength) ? config.summaryLength.get() : config.summaryLength,
    defaultLimit: isVolatileRef(config.defaultLimit) ? config.defaultLimit.get() : config.defaultLimit,
    autoTranslate: isVolatileRef(config.autoTranslate) ? config.autoTranslate.get() : config.autoTranslate,
  });
}

/**
 * 规范化配置：补默认值、夹紧数值范围。
 * @param {Record<string, unknown>} raw - 原始配置。
 * @returns {{enabled: boolean, summaryLength: number, defaultLimit: number, autoTranslate: boolean}} 规范化结果。
 */
export function normalizeConfig(raw) {
  return {
    enabled: raw.enabled === true,
    summaryLength: Number.isInteger(raw.summaryLength) && raw.summaryLength > 0
      ? Math.min(raw.summaryLength, 500)
      : DEFAULT_SUMMARY_LENGTH,
    defaultLimit: Number.isInteger(raw.defaultLimit) && raw.defaultLimit > 0
      ? Math.min(raw.defaultLimit, MAX_LIMIT)
      : DEFAULT_LIMIT,
    autoTranslate: raw.autoTranslate !== false,
  };
}
