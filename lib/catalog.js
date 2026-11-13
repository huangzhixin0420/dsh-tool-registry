/**
 * 工具目录索引：把已注册工具整理成可检索的目录条目，并提供关键词搜索。
 *
 * 设计要点：
 * - 目录是**快照式**的纯数据，不持有任何工具引用，避免与注册表生命周期耦合。
 * - 搜索同时匹配工具名与描述（大小写不敏感），空 query 返回全量。
 * - 摘要按固定长度截断，保证单次搜索返回体量可控。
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
 * @returns {{enabled: boolean, summaryLength: number, defaultLimit: number}} 解包后的普通配置。
 */
export function readConfig(config) {
  const defaults = { enabled: false, summaryLength: DEFAULT_SUMMARY_LENGTH, defaultLimit: DEFAULT_LIMIT };
  if (isVolatileRef(config)) {
    const whole = config.get() ?? {};
    return normalizeConfig(whole);
  }
  if (config === null || config === undefined || typeof config !== "object") return defaults;
  return normalizeConfig({
    enabled: isVolatileRef(config.enabled) ? config.enabled.get() : config.enabled,
    summaryLength: isVolatileRef(config.summaryLength) ? config.summaryLength.get() : config.summaryLength,
    defaultLimit: isVolatileRef(config.defaultLimit) ? config.defaultLimit.get() : config.defaultLimit,
  });
}

/**
 * 规范化配置：补默认值、夹紧数值范围。
 * @param {Record<string, unknown>} raw - 原始配置。
 * @returns {{enabled: boolean, summaryLength: number, defaultLimit: number}} 规范化结果。
 */
export function normalizeConfig(raw) {
  const enabled = raw.enabled === true;
  const summaryLength = Number.isInteger(raw.summaryLength) && raw.summaryLength > 0
    ? Math.min(raw.summaryLength, 500)
    : DEFAULT_SUMMARY_LENGTH;
  const defaultLimit = Number.isInteger(raw.defaultLimit) && raw.defaultLimit > 0
    ? Math.min(raw.defaultLimit, MAX_LIMIT)
    : DEFAULT_LIMIT;
  return { enabled, summaryLength, defaultLimit };
}

/**
 * 把单个工具 definition 转成目录条目。
 * @param {string} name - 工具名。
 * @param {{description?: string}} definition - 工具定义。
 * @param {number} summaryLength - 摘要截断长度。
 * @returns {{name: string, description: string}} 目录条目。
 */
export function toEntry(name, definition, summaryLength) {
  const description = String(definition?.description ?? "");
  return {
    name,
    description: description.length > summaryLength ? `${description.slice(0, summaryLength)}…` : description,
  };
}

/**
 * 判断条目是否命中关键词。
 * @param {{name: string, description: string}} entry - 目录条目。
 * @param {string} query - 已小写的查询词。
 * @returns {boolean} 是否命中。
 */
export function matches(entry, query) {
  if (query === "") return true;
  return entry.name.toLowerCase().includes(query) || entry.description.toLowerCase().includes(query);
}

/**
 * 在目录中搜索。
 * @param {Array<{name: string, description: string}>} entries - 目录条目。
 * @param {string} rawQuery - 原始查询词。
 * @param {number} limit - 最大返回条数。
 * @returns {{hits: Array<{name: string, description: string}>, total: number, truncated: boolean}} 搜索结果。
 */
export function search(entries, rawQuery, limit) {
  const query = String(rawQuery ?? "").trim().toLowerCase();
  const matched = entries.filter((entry) => matches(entry, query));
  const capped = Math.min(limit, MAX_LIMIT);
  return {
    hits: matched.slice(0, capped),
    total: matched.length,
    truncated: matched.length > capped,
  };
}
