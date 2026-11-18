/**
 * 内容签名与多版本中文/英文检索元数据缓存。
 *
 * ## 契约
 *
 * - `metadataSignature(name, description, schemaText = "")`：
 *   `SHA-256(METADATA_PROMPT_VERSION + "\0" + name + "\0" + normalizedDescription
 *   + "\0" + normalizedSchemaText)`。字段内出现的 `\0` / `\` 做无损转义，
 *   保证用 `\0` 作分隔符时输入域仍是单射（否则 `"a\0b","c"` 会和 `"a","b\0c"` 撞签名）。
 *   `schemaText` 是 `extractSchemaSearch()` 的 canonical 文本（键排序、空白规范化），
 *   因此参数键重排不改变签名，而语义变化（枚举值、类型、参数名、参数描述）会改变签名。
 * - 磁盘形状：`{ version: 1, tools: { [name]: { variants: { [signature]: {
 *   cnSummary, cnKeywords, enKeywords, lastSeen } } } } }`。同名工具的不同描述以不同
 *   签名共存；`enKeywords` 是该工具生成的有用英文同义词（英文查询专用）。
 * - **旧缓存可读**：Task 3 之前的变体没有 `enKeywords`，读出时归一为空数组；
 *   提示词版本已递增，旧签名只会经 `getLatest()` 临时兜底，当前签名仍需重新生成。
 * - `load()` 同步容错读取；`get/put/prune` 全内存；`save()` 串行读-合并-写，
 *   唯一临时文件 + 同目录原子 rename。
 * - 不对工具数或变体数设静默上限：所有通过字段校验的条目完整保留。
 *   唯一回收机制是 `prune()`（超过 30 天未见）。
 *
 * ## 30 天回收与磁盘合并（简化后的正确性规则）
 *
 * - `load()` 读入所有合法条目（包括已陈旧的）：陈旧元数据仍可用于检索增强，
 *   30 天只是磁盘/内存回收线，不是正确性开关。
 * - `get()` 只刷新「仍存活」（≤30 天）条目的 `lastSeen`；已过期条目保持原时间戳。
 *   否则新进程读取 40 天旧条目时一次 `get()` 就会把它刷新成 now，导致
 *   `prune()` 返回 0、`save()` 又持久化，过期变体永生。
 * - `save()` 在序列化前做两件事：重读磁盘时**跳过已过期版本**，并对当前内存
 *   快照执行 `prune()`。因此过期数据既不会从磁盘「复活」，也不会被写回磁盘。
 *   不需要墓碑：被 prune 的版本必然已过期，合并时按同一 30 天规则即可识别；
 *   另一实例在 prune 之前/之后确认的未过期新版本会被正常合并，绝不会被误删。
 * - `prune()` 惰性删除内存条目并返回数量，不立即写盘。
 *
 * `save()` 按**文件绝对路径**串行化（模块级队列 `{ tail, pending }`）：同一 root 下
 * 多个 store 实例/多个后台批次的保存依次执行，每次都重新读盘后再写，避免整文件覆盖
 * 丢条目。设计假定一个 DSH_HOME 只由一个进程写入，跨进程并发不在本期支持范围。
 *
 * `save()` 永不 reject：写盘失败只告警、内存快照继续可用，避免后台
 * fire-and-forget 调用产生未处理拒绝。
 *
 * @module dsh-tool-registry/search-metadata
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 生成契约版本：提示词/输出 schema 升级时递增，主动使旧签名失效。
 *  v2：METADATA_SYSTEM 补「原样回传小写 hex 签名 + 只输出裸 JSON 数组、无 markdown/
 *  代码块/前后缀文字」的硬要求（真实模型首轮曾因包装性输出整批失败）。
 *  v3：提示词改为双语（中文摘要/中文关键词 + 有用英文同义词），并把 canonical
 *  参数 schema 文本送进提示词；签名加入 schemaText 段。 */
export const METADATA_PROMPT_VERSION = "bilingual-schema-metadata-v3";

const CACHE_VERSION = 1;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_NAME_LENGTH = 200;
const MAX_SUMMARY_LENGTH = 500;
const MAX_KEYWORD_LENGTH = 40;
const MAX_KEYWORDS = 32;
const SIGNATURE_RE = /^[0-9a-f]{64}$/;

/** 同一绝对路径的保存队列：{ tail: Promise, pending: number }。 */
const saveLocks = new Map();

/** `String()` 的安全版本：外部数据可能带抛错的 toString / Symbol。 */
function safeText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "";
  }
}

/** 无损转义字段内的反斜杠与 NUL，使 `\0` 分隔符不产生歧义。 */
function encodeField(text) {
  return text.replaceAll("\\", "\\\\").replaceAll("\0", "\\0");
}

/**
 * 计算工具内容的 SHA-256 签名。
 *
 * @param {string} name 工具名。
 * @param {string} description 工具描述（规范化空白；非字符串按空描述处理）。
 * @param {string} [schemaText] `extractSchemaSearch()` 的 canonical schema 文本；
 *   缺省/非字符串按空串处理。它已保证键排序与空白规范化，因此这里只再做一次
 *   幂等的空白归一，防止调用方传入非 canonical 文本造成无意义的新签名。
 *   注意它是**有界前缀**（≤1200 字符、≤400 文本节点）：只有这段前缀参与签名与
 *   提示词，超出前缀的尾部改动既不改变签名，也不会进入提示词。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function metadataSignature(name, description, schemaText = "") {
  const normalizedName = encodeField(safeText(name));
  const normalizedDescription = encodeField(safeText(description).replace(/\s+/gu, " ").trim());
  const normalizedSchema = encodeField(safeText(schemaText).replace(/\s+/gu, " ").trim());
  return createHash("sha256")
    .update(
      `${METADATA_PROMPT_VERSION}\0${normalizedName}\0${normalizedDescription}\0${normalizedSchema}`,
      "utf8",
    )
    .digest("hex");
}

function isValidName(name) {
  return typeof name === "string"
    && name.length > 0
    && name.length <= MAX_NAME_LENGTH
    && !name.includes("\0");
}

function isValidSignature(signature) {
  return typeof signature === "string" && SIGNATURE_RE.test(signature);
}

function isValidSummary(summary) {
  return typeof summary === "string"
    && summary.trim().length > 0
    && summary.length <= MAX_SUMMARY_LENGTH
    && !summary.includes("\0");
}

function isValidKeywords(keywords) {
  return isValidKeywordList(keywords);
}

/**
 * 关键词数组校验。`cnKeywords` 与 `enKeywords` 共用同一套逐项/数量/长度/NUL 规则；
 * 唯一差别是英文同义词允许空数组（表示本次没有生成可用英文说法，旧缓存也缺该字段）。
 * @param {unknown} keywords - 待校验值。
 * @param {{allowEmpty?: boolean}} [options] - 是否允许空数组。
 * @returns {boolean} 是否合法。
 */
function isValidKeywordList(keywords, { allowEmpty = false } = {}) {
  return Array.isArray(keywords)
    && (allowEmpty || keywords.length > 0)
    && keywords.length <= MAX_KEYWORDS
    && keywords.every((keyword) => typeof keyword === "string"
      && keyword.trim().length > 0
      && keyword.length <= MAX_KEYWORD_LENGTH
      && !keyword.includes("\0"));
}

function isValidEnglishKeywords(keywords) {
  return isValidKeywordList(keywords, { allowEmpty: true });
}

/** 时间必须是合法 ISO 字符串；未来时间（时钟漂移）钳制到 now，避免条目永久不回收。 */
function normalizeLastSeen(value, now) {
  if (typeof value !== "string" || value.length > 40) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(parsed, now);
}

/** 校验单个磁盘变体；任何字段非法即整条丢弃，不做部分修补。
 *  `enKeywords` 是 Task 3 新增字段：旧缓存没有它，按空数组归一（同一条目仍可用）；
 *  一旦提供就必须与 `cnKeywords` 同等合法（逐项字符串、非空、长度/数量上限、无 NUL）。 */
function parseVariant(raw, signature, now) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (!isValidSignature(signature)) return null;
  if (!isValidSummary(raw.cnSummary) || !isValidKeywords(raw.cnKeywords)) return null;
  // 只有「字段整个缺失」（旧缓存）按空数组归一；显式 null/字符串/混项都是非法数据。
  const enKeywords = raw.enKeywords === undefined
    ? []
    : isValidEnglishKeywords(raw.enKeywords) ? [...raw.enKeywords] : null;
  if (enKeywords === null) return null;
  const lastSeen = normalizeLastSeen(raw.lastSeen, now);
  if (lastSeen === null) return null;
  return {
    cnSummary: raw.cnSummary,
    cnKeywords: [...raw.cnKeywords],
    enKeywords,
    lastSeen,
  };
}

/** 解析磁盘 JSON；解析失败或版本不支持返回 null（调用方按空缓存处理并告警）。 */
function parseDiskPayload(text, now) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.version !== CACHE_VERSION) return null;
  if (!parsed.tools || typeof parsed.tools !== "object" || Array.isArray(parsed.tools)) return null;

  const tools = new Map();
  for (const [name, tool] of Object.entries(parsed.tools)) {
    if (!isValidName(name)) continue;
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) continue;
    if (!tool.variants || typeof tool.variants !== "object" || Array.isArray(tool.variants)) continue;

    const variants = new Map();
    for (const [signature, raw] of Object.entries(tool.variants)) {
      const parsedVariant = parseVariant(raw, signature, now);
      if (!parsedVariant) continue;
      // 同名同签名只保留较新版本；不同签名全部共存，无数量上限。
      const current = variants.get(signature);
      if (!current || parsedVariant.lastSeen > current.lastSeen) variants.set(signature, parsedVariant);
    }
    if (variants.size > 0) tools.set(name, { variants });
  }
  return { tools };
}

/**
 * 多版本元数据缓存。所有外部数据都经校验；内部一律用 Map，避免 `__proto__` /
 * `constructor` 之类工具名污染对象原型。
 */
export class MetadataStore {
  #file;
  #logger;
  #nowSource;
  #tools = new Map();

  /**
   * @param {object} options
   * @param {string} options.file 缓存文件绝对路径（由调用方用 dshHomePath 得到）。
   * @param {object} [options.logger] 可选的 { warn(message) }。
   * @param {(() => number) | number} [options.now] 注入时钟，便于回收测试。
   */
  constructor({ file, logger, now } = {}) {
    if (typeof file !== "string" || file.length === 0) {
      throw new TypeError("MetadataStore 需要 file 路径");
    }
    this.#file = path.resolve(file);
    this.#logger = logger ?? null;
    this.#nowSource = now ?? Date.now;
  }

  #now() {
    let value;
    try {
      value = typeof this.#nowSource === "function" ? this.#nowSource() : this.#nowSource;
    } catch {
      return Date.now();
    }
    return Number.isFinite(value) ? value : Date.now();
  }

  /** 日志通道故障也绝不逃逸（后台调用点不会 await）。 */
  #warn(message) {
    try {
      this.#logger?.warn?.(`dsh-tool-registry: ${message}`);
    } catch {
      // 降级为静默。
    }
  }

  /** 「超过 30 天未见」：恰好 30 天仍算存活。 */
  #isStale(variant, now) {
    return now - variant.lastSeen > PRUNE_AFTER_MS;
  }

  /**
   * 把磁盘快照合并进内存。
   * `skipStale=true` 用于保存前重读：已过期版本不得从磁盘回到内存/写回磁盘。
   * `skipStale=false` 用于启动读取：陈旧元数据仍可用于检索，等待 prune 回收。
   */
  #applySnapshot(snapshot, { skipStale }) {
    const now = this.#now();
    for (const [name, diskTool] of snapshot.tools) {
      let tool = this.#tools.get(name);
      if (!tool) {
        tool = { variants: new Map() };
        this.#tools.set(name, tool);
      }
      for (const [signature, diskVariant] of diskTool.variants) {
        if (skipStale && this.#isStale(diskVariant, now)) continue;
        const current = tool.variants.get(signature);
        if (!current || diskVariant.lastSeen > current.lastSeen) {
          tool.variants.set(signature, {
            cnSummary: diskVariant.cnSummary,
            cnKeywords: [...diskVariant.cnKeywords],
            enKeywords: [...diskVariant.enKeywords],
            lastSeen: diskVariant.lastSeen,
          });
        }
      }
      if (tool.variants.size === 0) this.#tools.delete(name);
    }
  }

  /**
   * 容错同步读取。文件不存在、损坏、版本不支持均按空缓存处理并告警；
   * 已有内存状态不会被空缓存清空。读盘期间所有失败（含 logger 故障）都不逃逸。
   * @returns {MetadataStore} this，便于链式调用。
   */
  load() {
    let text;
    try {
      text = fs.readFileSync(this.#file, "utf8");
    } catch (error) {
      this.#warn(`读取元数据缓存失败，按空缓存启动（${error?.code ?? "IO"}）：${path.basename(this.#file)}`);
      return this;
    }
    const snapshot = parseDiskPayload(text, this.#now());
    if (!snapshot) {
      this.#warn(`元数据缓存损坏或版本不支持，按空缓存启动：${path.basename(this.#file)}`);
      return this;
    }
    this.#applySnapshot(snapshot, { skipStale: false });
    return this;
  }

  /**
   * 取得当前签名的元数据；其他签名（描述已变）经本方法**绝不返回**——严格
   * 「当前签名始终优先」。同名旧变体的召回兜底走 {@link MetadataStore.getLatest}
   * （由协调器在当前签名 miss 时调用），本方法只服务当前签名。
   * 只刷新未过期条目的 `lastSeen`（返回防御性拷贝）；过期条目保持原时间戳，
   * 使 `prune()` 能回收它，且不会被 `save()` 刷新后重新写盘。
   * @returns {{cnSummary: string, cnKeywords: string[], enKeywords: string[]} | undefined}
   */
  get(name, signature) {
    if (!isValidName(name) || !isValidSignature(signature)) return undefined;
    const variant = this.#tools.get(name)?.variants.get(signature);
    if (!variant) return undefined;
    const now = this.#now();
    if (!this.#isStale(variant, now)) variant.lastSeen = Math.max(variant.lastSeen, now);
    return {
      cnSummary: variant.cnSummary,
      cnKeywords: [...variant.cnKeywords],
      enKeywords: [...variant.enKeywords],
    };
  }

  /**
   * 同名「最近词表」临时兜底：返回该工具 `lastSeen` 最新的变体（防御性拷贝）。
   *
   * 与 `get()` 不同，本方法**不刷新任何时间**——兜底命中只是旧描述的召回增强，
   * 绝不能让 30 天回收线（`prune()` / `save()` 跳过陈旧条目）被兜底命中无限续命。
   * 按 `lastSeen` 数值比较选最新；并列（`lastSeen` 相同）时按签名十六进制字典序
   * 取较大者决胜，保证确定性（与变体插入顺序无关）。缺失/非法名字返回 `undefined`；
   * 变体的 lastSeen 在 load/parse 阶段已统一校验为合法数值，这里不需要再容错。
   *
   * @param {string} name 工具名。
   * @returns {{cnSummary: string, cnKeywords: string[], enKeywords: string[]} | undefined}
   */
  getLatest(name) {
    if (!isValidName(name)) return undefined;
    const tool = this.#tools.get(name);
    if (!tool) return undefined;
    let best = null;
    for (const [signature, variant] of tool.variants) {
      if (!best
        || variant.lastSeen > best.variant.lastSeen
        || (variant.lastSeen === best.variant.lastSeen && signature > best.signature)) {
        best = { signature, variant };
      }
    }
    if (!best) return undefined;
    return {
      cnSummary: best.variant.cnSummary,
      cnKeywords: [...best.variant.cnKeywords],
      enKeywords: [...best.variant.enKeywords],
    };
  }

  /**
   * 只更新内存（搜索热路径不写盘）。非法条目整条拒绝，不覆盖已有合法条目。
   * `enKeywords` 是可选字段：缺省（旧调用方/旧缓存）按空数组存；一旦提供就必须
   * 与 `cnKeywords` 同等合法（逐项字符串、长度/数量上限、无 NUL），空数组允许。
   * @returns {MetadataStore} this。
   */
  put({ name, signature, cnSummary, cnKeywords, enKeywords } = {}) {
    if (!isValidName(name) || !isValidSignature(signature)
      || !isValidSummary(cnSummary) || !isValidKeywords(cnKeywords)) return this;
    const english = enKeywords === undefined
      ? []
      : isValidEnglishKeywords(enKeywords) ? [...enKeywords] : null;
    if (english === null) return this;
    let tool = this.#tools.get(name);
    if (!tool) {
      tool = { variants: new Map() };
      this.#tools.set(name, tool);
    }
    tool.variants.set(signature, {
      cnSummary,
      cnKeywords: [...cnKeywords],
      enKeywords: english,
      lastSeen: this.#now(),
    });
    return this;
  }

  /**
   * 惰性回收超过 30 天未见的变体，返回删除数量。只改内存，不立即写盘；
   * 无墓碑：后续 `save()` 重读磁盘时按同一过期规则跳过这些版本即可。
   */
  prune() {
    const now = this.#now();
    let removed = 0;
    for (const [name, tool] of this.#tools) {
      for (const [signature, variant] of tool.variants) {
        if (!this.#isStale(variant, now)) continue;
        tool.variants.delete(signature);
        removed += 1;
      }
      if (tool.variants.size === 0) this.#tools.delete(name);
    }
    return removed;
  }

  /** 保存前重读磁盘：只合并有效、未过期的条目。损坏或读失败只告警。 */
  #mergeFromDisk() {
    let text;
    try {
      text = fs.readFileSync(this.#file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.#warn(`保存前重读元数据缓存失败，按内存快照写入：${error?.message ?? String(error)}`);
      }
      return;
    }
    const snapshot = parseDiskPayload(text, this.#now());
    if (!snapshot) {
      this.#warn(`保存前发现元数据缓存损坏，按内存快照覆盖：${path.basename(this.#file)}`);
      return;
    }
    this.#applySnapshot(snapshot, { skipStale: true });
  }

  #serialize() {
    const tools = Object.create(null);
    for (const [name, tool] of this.#tools) {
      if (tool.variants.size === 0) continue;
      // null 原型：工具名可以是 "__proto__" / "constructor" 而不污染输出。
      const variants = Object.create(null);
      for (const [signature, variant] of tool.variants) {
        variants[signature] = {
          cnSummary: variant.cnSummary,
          cnKeywords: [...variant.cnKeywords],
          enKeywords: [...variant.enKeywords],
          lastSeen: new Date(variant.lastSeen).toISOString(),
        };
      }
      tools[name] = { variants };
    }
    return `${JSON.stringify({ version: CACHE_VERSION, tools }, null, 2)}\n`;
  }

  /** 单次读-合并-回收-写；所有异常内部消化，写盘失败不影响内存检索能力。 */
  async #saveOnce() {
    let tmp = null;
    try {
      const dir = path.dirname(this.#file);
      fs.mkdirSync(dir, { recursive: true });
      this.#mergeFromDisk();
      // 内存中已过期但尚未显式 prune 的条目也不得写回磁盘。
      this.prune();
      const payload = this.#serialize();
      tmp = path.join(dir, `${path.basename(this.#file)}.${process.pid}.${randomUUID()}.tmp`);
      await fs.promises.writeFile(tmp, payload, { flag: "wx" });
      await fs.promises.rename(tmp, this.#file);
      tmp = null;
    } catch (error) {
      this.#warn(`写入元数据缓存失败，内存结果仍可用：${error?.message ?? String(error)}`);
    } finally {
      if (tmp) {
        try {
          await fs.promises.unlink(tmp);
        } catch {
          // 临时文件已不存在或不可删：不影响主流程。
        }
      }
    }
  }

  /**
   * 串行「读-合并-写」。按同一文件排队：前一个 rename 完成后下一个才重读磁盘。
   * 永不 reject（失败已告警），调用方可安全 fire-and-forget。
   * @returns {Promise<void>}
   */
  save() {
    const root = saveLocks.get(this.#file) ?? { tail: Promise.resolve(), pending: 0 };
    const previous = root.tail;
    root.pending += 1;
    const task = previous.then(() => this.#saveOnce());
    root.tail = task.then(() => {}, () => {});
    saveLocks.set(this.#file, root);
    const done = () => {
      root.pending -= 1;
      // 只删除仍属于本次 save 且已无排队的锁：期间新 save 会递增 pending，
      // 不能把它连带清理（否则新保存会另起一条并行链）。
      if (root.pending === 0 && saveLocks.get(this.#file) === root) saveLocks.delete(this.#file);
    };
    task.then(done, done);
    return task;
  }
}
