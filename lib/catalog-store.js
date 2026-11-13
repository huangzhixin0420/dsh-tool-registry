/**
 * 工具目录缓存：落盘保存 LLM 产出的中英关键词与中文摘要，并做增量比对。
 *
 * 落盘位置：`~/.dsh/storages/tool-registry/catalog.json`（DSH 其它插件的
 * 既有位置，如 `auto_vision_bridge/`、`session_projcache.json`）。
 *
 * 增量比对规则（实测覆盖全部四种变化）：
 * - 新增工具（在 live 不在缓存）→ 需要翻译；
 * - 工具退出（在缓存不在 live）→ 直接移除，不调 LLM；
 * - 描述变了（指纹不一致）→ 重新翻译；
 * - 没变 → 什么都不做，零 LLM 调用。
 *
 * 比对对象是 **root view**（`tools.view(undefined).visible`）：它只含全局
 * 注册的工具，不含 agent scope 上的影子代理与目录工具，所以不会把自己的
 * 产物算进去。
 *
 * @module dsh-tool-registry/catalog-store
 */

import fs from "node:fs";
import path from "node:path";

/** 缓存文件格式版本。 */
export const CACHE_VERSION = 1;

/**
 * 计算描述指纹：短、稳定、可比较。
 * @param {string} description - 工具描述。
 * @returns {string} 十六进制指纹。
 */
export function fingerprint(description) {
  let hash = 0;
  for (const char of String(description ?? "")) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return hash.toString(16);
}

/**
 * 工具目录缓存。
 */
export class CatalogStore {
  /**
   * @param {object} options - 选项。
   * @param {string} options.file - 缓存文件绝对路径。
   * @param {object} [options.logger] - 日志接口（可选）。
   */
  constructor({ file, logger }) {
    this.file = file;
    this.logger = logger;
    /** @type {Map<string, {fp: string, cnSummary: string, cnKeywords: string[], enKeywords: string[]}>} */
    this.entries = new Map();
    this.dirty = false;
    this.load();
  }

  /**
   * 从磁盘读取缓存；文件不存在或损坏时按空缓存处理。
   * @returns {void}
   */
  load() {
    try {
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed?.version !== CACHE_VERSION || typeof parsed.tools !== "object") return;
      for (const [name, value] of Object.entries(parsed.tools)) {
        if (typeof value?.fp !== "string") continue;
        this.entries.set(name, {
          fp: value.fp,
          cnSummary: typeof value.cnSummary === "string" ? value.cnSummary : "",
          cnKeywords: Array.isArray(value.cnKeywords) ? value.cnKeywords.filter((k) => typeof k === "string") : [],
          enKeywords: Array.isArray(value.enKeywords) ? value.enKeywords.filter((k) => typeof k === "string") : [],
        });
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.logger?.warn?.(`tool-registry: 缓存读取失败，按空缓存继续：${error?.message ?? error}`);
      }
    }
  }

  /**
   * 把缓存写回磁盘（原子替换）。
   * @returns {void}
   */
  save() {
    if (!this.dirty) return;
    const payload = {
      version: CACHE_VERSION,
      tools: Object.fromEntries(this.entries),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(temp, this.file);
    this.dirty = false;
  }

  /**
   * 与当前工具集做增量比对。
   * @param {Map<string, string>} live - 工具名 → 描述的映射。
   * @returns {{added: string[], removed: string[], changed: string[]}} 三类变化。
   */
  diff(live) {
    const added = [];
    const changed = [];
    for (const [name, description] of live) {
      const fp = fingerprint(description);
      const cached = this.entries.get(name);
      if (cached === undefined) added.push(name);
      else if (cached.fp !== fp) changed.push(name);
    }
    const removed = [];
    for (const name of this.entries.keys()) {
      if (!live.has(name)) removed.push(name);
    }
    return { added, removed, changed };
  }

  /**
   * 写入翻译结果。
   * @param {Array<{name: string, description: string, cnSummary: string, cnKeywords: string[], enKeywords: string[]}>} items - 翻译产物。
   * @returns {void}
   */
  applyTranslations(items) {
    for (const item of items) {
      this.entries.set(item.name, {
        fp: fingerprint(item.description),
        cnSummary: item.cnSummary ?? "",
        cnKeywords: Array.isArray(item.cnKeywords) ? item.cnKeywords : [],
        enKeywords: Array.isArray(item.enKeywords) ? item.enKeywords : [],
      });
      this.dirty = true;
    }
  }

  /**
   * 移除已退出的工具。
   * @param {string[]} names - 工具名列表。
   * @returns {void}
   */
  remove(names) {
    for (const name of names) {
      if (this.entries.delete(name)) this.dirty = true;
    }
  }

  /**
   * 取出全部缓存条目，作为检索目录。
   * @returns {Array<object>} 目录条目。
   */
  list() {
    const entries = [];
    for (const [name, value] of this.entries) {
      entries.push({
        name,
        enDesc: value.enDesc ?? "",
        cnSummary: value.cnSummary,
        cnKeywords: value.cnKeywords,
        enKeywords: value.enKeywords,
      });
    }
    return entries;
  }

  /**
   * 缓存里是否已有该工具的条目。
   * @param {string} name - 工具名。
   * @returns {boolean} 是否存在。
   */
  has(name) {
    return this.entries.has(name);
  }

  /**
   * 当前缓存条目数。
   * @returns {number} 条目数。
   */
  get size() {
    return this.entries.size;
  }
}
