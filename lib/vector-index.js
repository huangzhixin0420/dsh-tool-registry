/**
 * 工具向量索引的磁盘缓存与增量签名。
 *
 * ## 为什么要缓存
 *
 * 目录里每个工具都要一次 embedding 才有向量。若每次 `tool_search` 都重算全目录，
 * 请求数与延迟都随目录规模线性增长；因此这里像双语元数据缓存一样做**持久化 +
 * 增量维护**：内容签名（工具名 + 描述 + canonical 参数 schema + 模型名）不变就
 * 复用磁盘上的向量，只对新增/变化的工具发请求。
 *
 * ## 签名与文本
 *
 * - `vectorSignature(model, name, description, schemaText)`：
 *   `SHA-256(model + "\0" + name + "\0" + 归一化描述 + "\0" + 归一化 schemaText)`。
 *   模型名进签名：换模型后旧向量与新向量不可比，必须全部重算；参数 schema 进签名：
 *   参数语义变化会重算（与双语元数据的签名口径一致，但**不复用**它的提示词版本，
 *   避免升级元数据提示词时连带清空向量缓存）。
 * - `vectorDocument(entry)`：真正送进 embedding 的文本 =
 *   `名称 + 单行描述 + schema 值锚点（title/enum/const/examples 的值）`，按固定顺序
 *   拼接、截断到 1200 字符。schema 值锚点对应「能力只写在参数里」的工具
 *   （`pdf`/`csv`/`screenshot` 这类），名称与描述对应自然语言说法，两者都进向量。
 *
 * ## 磁盘形状
 *
 * `{ version: 1, model, dim, tools: { [name]: { signature, vector, lastSeen } } }`。
 * 同名工具只保留**当前签名**的一条向量：向量是纯派生数据，旧描述的向量没有任何
 * 兜底价值（不像中文词表可以临时增强召回），留着只会让缓存无限膨胀。
 *
 * ## `model` 字段是完整隔离键（必须含后端）
 *
 * 同一个模型名在不同后端下**向量不同**：
 * - `http` 后端走外部 sentence-transformers 服务（英文分词带 `▁` 前缀标记）；
 * - `local-onnx` 后端走 transformers.js（不带该标记）。
 *
 * 实测（2026-12-01）：同一句英文，两侧分词 ids 相差 `12323`（`▁Inspect`）与
 * `100`（`Inspect`），向量余弦只有 **0.94**——**不在同一语义空间**。若缓存只按
 * 模型名隔离，切换后端会复用另一后端的向量，检索结果静默失真。
 *
 * 因此 `model` 字段必须写成 `<后端>:<模型名>` 这样的复合键，
 * 跨后端/跨模型都不会互相污染。
 *
 * ## 容错与回收
 *
 * - `load()` 同步容错：文件缺失/损坏/版本不符/模型不符/维度不符都按空索引启动并
 *   告警，不抛错。模型不符直接整体作废（不是逐条挑），因为跨模型相似度没有意义。
 * - `get()` 只刷新 30 天内存活条目的 `lastSeen`；过期条目不续命，`prune()` 可回收。
 * - `save()` 按文件绝对路径串行「读-合并-原子写」：临时文件 + 同目录 rename；
 *   合并时跳过过期与模型不符的磁盘条目。`save()` **永不 reject**，写盘失败只告警，
 *   内存索引继续可用（与 `MetadataStore` 同一契约）。
 *
 * @module dsh-tool-registry/vector-index
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { disambiguationText } from "./disambiguation.js";

/** 磁盘缓存版本：结构变化时递增，旧文件整体作废。 */
export const VECTOR_CACHE_VERSION = 1;

/** 超过 30 天未见的向量回收（与双语元数据缓存同一口径）。 */
export const VECTOR_PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** `vectorDocument()` 的最大字符数（名称 + 描述 + 锚点合计）。 */
export const MAX_VECTOR_DOCUMENT_LENGTH = 1600;

/** 单个向量的维度上限：挡住损坏文件里的超大数组。 */
export const MAX_VECTOR_DIMENSION = 8192;

/** 工具名长度上限（与元数据缓存一致）。 */
const MAX_NAME_LENGTH = 200;

/** 签名文法。 */
const SIGNATURE_RE = /^[0-9a-f]{64}$/;

/** 同一绝对路径的保存队列：{ tail: Promise, pending: number }。 */
const saveLocks = new Map();

/** `String()` 的安全版本。 */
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

function isValidName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= MAX_NAME_LENGTH && !name.includes("\0");
}

function isValidSignature(signature) {
  return typeof signature === "string" && SIGNATURE_RE.test(signature);
}

/**
 * 计算工具向量的内容签名。
 * @param {string} model embedding 模型名。
 * @param {string} name 工具名。
 * @param {string} description 工具描述（空白归一）。
 * @param {string} [schemaText] canonical 参数 schema 文本。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function vectorSignature(model, name, description, schemaText = "") {
  const fields = [
    safeText(model).trim(),
    safeText(name),
    safeText(description).replace(/\s+/gu, " ").trim(),
    safeText(schemaText).replace(/\s+/gu, " ").trim(),
    // 消歧文本进签名：它进了向量文档，变了就必须重算，否则磁盘上留的是
    // 「没有消歧信息」的旧向量——签名相同 ⇒ 复用旧向量 ⇒ 检索静默失真。
    disambiguationText(name).replace(/\s+/gu, " ").trim(),
  ].map(encodeField);
  return createHash("sha256").update(fields.join("\0"), "utf8").digest("hex");
}

/**
 * 生成送进 embedding 的文本。
 *
 * 顺序固定为「名称 → 描述 → schema 值锚点」，锚点去重后按原顺序拼接；
 * 空字段跳过。截断按字符数（代理对不切开）执行，超出部分丢弃。
 *
 * **截断只影响送进 embedding 的文本，不影响签名**：`vectorSignature()` 覆盖完整
 * 的名称、描述与 canonical `schemaText`（不只前缀）。因此截断后的文本变了、
 * 但签名不变时不会触发重算——这是刻意的：签名负责「是否需要重算」，文本负责
 * 「实际 embedding 什么」，两者不必逐字节等价。
 *
 * @param {{name?: unknown, description?: unknown, schemaValueAnchors?: unknown}} entry 目录条目。
 * @returns {string} 待 embedding 文本（可能为空串）。
 */
export function vectorDocument(entry) {
  const parts = [];
  const name = safeText(entry?.name).trim();
  if (name.length > 0) parts.push(name);
  // 消歧文本放在**描述之前**：它是最短的区分信息，也是最容易被截断的。
  // 放在前面保证「专有说法 + 易混工具的对比说明 + 用户会用的说法」一定进得去。
  // 实测（2026-12-02）：没有它时 read_image 与 inspect_image 的相似度完全
  // 相同（0.440），「这张截图里写的是什么字」永远排不对。
  const disambiguation = disambiguationText(name);
  if (disambiguation.length > 0) parts.push(disambiguation);
  const description = safeText(entry?.description).replace(/\s+/gu, " ").trim();
  if (description.length > 0) parts.push(description);
  const anchors = Array.isArray(entry?.schemaValueAnchors) ? entry.schemaValueAnchors : [];
  const seen = new Set();
  const anchorText = [];
  for (const anchor of anchors) {
    const text = safeText(anchor).replace(/\s+/gu, " ").trim();
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    anchorText.push(text);
  }
  if (anchorText.length > 0) parts.push(anchorText.join(", "));
  return truncate(parts.join("\n"), MAX_VECTOR_DOCUMENT_LENGTH);
}

/**
 * 按字符数截断文本；截断点落在代理对中间时把低位代理一起保留。
 * @param {string} text 原文。
 * @param {number} limit 上限。
 * @returns {string} 截断结果。
 */
function truncate(text, limit) {
  if (text.length <= limit) return text;
  let cut = text.slice(0, limit);
  const last = cut.codePointAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = text.slice(0, limit + 1);
  return cut;
}

/** 时间必须是合法 ISO 字符串；未来时间钳制到 now，避免条目永不回收。 */
function normalizeLastSeen(value, now) {
  if (typeof value !== "string" || value.length > 40) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(parsed, now);
}

/**
 * 校验一个向量：非空数组、全有限数字、维度合法。返回防御性拷贝或 null。
 * @param {unknown} raw 原始向量。
 * @returns {number[] | null} 合法向量副本。
 */
function parseVector(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_VECTOR_DIMENSION) return null;
  const vector = new Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    vector[index] = value;
  }
  return vector;
}

/**
 * 解析磁盘 JSON；解析失败、版本不符、模型不符都返回 null（调用方按空索引处理）。
 * @param {string} text 文件内容。
 * @param {string} model 期望模型名。
 * @param {number} now 当前时间。
 * @returns {{tools: Map<string, {signature: string, vector: number[], lastSeen: number}>, dim: number} | null} 解析结果。
 */
function parseDiskPayload(text, model, now) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.version !== VECTOR_CACHE_VERSION) return null;
  if (parsed.model !== model) return null;
  if (!parsed.tools || typeof parsed.tools !== "object" || Array.isArray(parsed.tools)) return null;
  let dim = Number.isInteger(parsed.dim) && parsed.dim > 0 && parsed.dim <= MAX_VECTOR_DIMENSION
    ? parsed.dim
    : 0;
  const tools = new Map();
  for (const [name, raw] of Object.entries(parsed.tools)) {
    if (!isValidName(name)) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    if (!isValidSignature(raw.signature)) continue;
    const vector = parseVector(raw.vector);
    if (vector === null) continue;
    if (dim === 0) dim = vector.length;
    if (vector.length !== dim) continue;
    const lastSeen = normalizeLastSeen(raw.lastSeen, now);
    if (lastSeen === null) continue;
    tools.set(name, { signature: raw.signature, vector, lastSeen });
  }
  return { tools, dim };
}

/**
 * 工具向量索引缓存。
 */
export class VectorStore {
  #file;
  #model;
  #logger;
  #nowSource;
  /** Map<string, {signature: string, vector: number[], lastSeen: number}> */
  #tools = new Map();
  #dim = 0;

  /**
   * @param {object} options
   * @param {string} options.file 缓存文件绝对路径（调用方用 `dshHomePath()` 得到）。
   * @param {string} options.model embedding 模型名（模型是缓存的一部分）。
   * @param {{warn?: (message: string) => void}} [options.logger] 插件日志。
   * @param {(() => number) | number} [options.now] 注入时钟（回收测试用）。
   */
  constructor({ file, model, logger, now } = {}) {
    if (typeof file !== "string" || file.length === 0) throw new TypeError("VectorStore 需要 file 路径");
    if (typeof model !== "string" || model.length === 0) throw new TypeError("VectorStore 需要 model 名");
    this.#file = path.resolve(file);
    this.#model = model;
    this.#logger = logger ?? null;
    this.#nowSource = now ?? Date.now;
  }

  /** 缓存文件绝对路径。 */
  get file() {
    return this.#file;
  }

  /** 本 store 的模型名。 */
  get model() {
    return this.#model;
  }

  /** 当前向量维度；空索引为 0。 */
  get dimension() {
    return this.#dim;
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

  /** 日志通道故障也绝不逃逸。 */
  #warn(message) {
    try {
      this.#logger?.warn?.(`dsh-tool-registry: ${message}`);
    } catch {
      // 降级为静默。
    }
  }

  #isStale(entry, now) {
    return now - entry.lastSeen > VECTOR_PRUNE_AFTER_MS;
  }

  /**
   * 容错同步读取。文件不存在、损坏、版本/模型不符都按空索引启动并告警。
   * 已有内存状态不会被空缓存清空。
   * @returns {VectorStore} this。
   */
  load() {
    let text;
    try {
      text = fs.readFileSync(this.#file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.#warn(`读取向量索引失败，按空索引启动（${error?.code ?? "IO"}）：${path.basename(this.#file)}`);
      }
      return this;
    }
    const snapshot = parseDiskPayload(text, this.#model, this.#now());
    if (!snapshot) {
      this.#warn(`向量索引损坏、版本或模型不符，按空索引启动：${path.basename(this.#file)}`);
      return this;
    }
    this.#dim = snapshot.dim;
    for (const [name, entry] of snapshot.tools) this.#tools.set(name, entry);
    return this;
  }

  /**
   * 取当前签名的向量（防御性拷贝）；签名不符返回 `undefined`（描述已变，需要重算）。
   * 只刷新存活条目的 `lastSeen`。
   * @param {string} name 工具名。
   * @param {string} signature 当前内容签名。
   * @returns {number[] | undefined} 向量副本。
   */
  get(name, signature) {
    if (!isValidName(name) || !isValidSignature(signature)) return undefined;
    const entry = this.#tools.get(name);
    if (!entry || entry.signature !== signature) return undefined;
    const now = this.#now();
    if (!this.#isStale(entry, now)) entry.lastSeen = Math.max(entry.lastSeen, now);
    return [...entry.vector];
  }

  /**
   * 当前签名是否已有向量（不刷新时间，供增量判定用）。
   * @param {string} name 工具名。
   * @param {string} signature 内容签名。
   * @returns {boolean} 是否就绪。
   */
  has(name, signature) {
    if (!isValidName(name) || !isValidSignature(signature)) return false;
    const entry = this.#tools.get(name);
    return Boolean(entry && entry.signature === signature);
  }

  /**
   * 只更新内存（热路径不写盘）。非法条目整条拒绝。
   * 维度必须与已有向量一致，否则拒绝并告警——混维度相似度没有意义。
   * @param {{name: string, signature: string, vector: number[]}} entry 结果。
   * @returns {boolean} 是否写入。
   */
  put({ name, signature, vector } = {}) {
    if (!isValidName(name) || !isValidSignature(signature)) return false;
    const parsed = parseVector(vector);
    if (parsed === null) {
      this.#warn(`拒绝写入非法向量：${safeText(name)}`);
      return false;
    }
    if (this.#dim === 0) this.#dim = parsed.length;
    if (parsed.length !== this.#dim) {
      this.#warn(`拒绝写入维度不一致的向量（期望 ${this.#dim}，实际 ${parsed.length}）：${safeText(name)}`);
      return false;
    }
    this.#tools.set(name, { signature, vector: parsed, lastSeen: this.#now() });
    return true;
  }

  /**
   * 当前索引里的全部条目（防御性拷贝），按名称升序，供测试与观测使用。
   * @returns {Array<{name: string, signature: string, vector: number[]}>} 条目列表。
   */
  values() {
    return [...this.#tools.entries()]
      .map(([name, entry]) => ({ name, signature: entry.signature, vector: [...entry.vector] }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** 当前缓存的向量条数。 */
  size() {
    return this.#tools.size;
  }

  /** 清空内存索引（不动磁盘，下一次 `save()` 会写空结构）。 */
  clear() {
    this.#tools.clear();
    this.#dim = 0;
    return this;
  }

  /**
   * 惰性回收超过 30 天未见的条目，返回删除数量。只改内存，不立即写盘。
   * @returns {number} 删除条数。
   */
  prune() {
    const now = this.#now();
    let removed = 0;
    for (const [name, entry] of this.#tools) {
      if (!this.#isStale(entry, now)) continue;
      this.#tools.delete(name);
      removed += 1;
    }
    return removed;
  }

  /** 保存前重读磁盘：只合并模型一致、未过期的条目。 */
  #mergeFromDisk() {
    let text;
    try {
      text = fs.readFileSync(this.#file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.#warn(`保存前重读向量索引失败，按内存快照写入：${error?.message ?? String(error)}`);
      }
      return;
    }
    const snapshot = parseDiskPayload(text, this.#model, this.#now());
    if (!snapshot) {
      this.#warn(`保存前发现向量索引损坏或模型不符，按内存快照覆盖：${path.basename(this.#file)}`);
      return;
    }
    if (this.#dim === 0) this.#dim = snapshot.dim;
    if (snapshot.dim !== this.#dim) return;
    const now = this.#now();
    for (const [name, entry] of snapshot.tools) {
      if (this.#isStale(entry, now)) continue;
      const current = this.#tools.get(name);
      if (!current || entry.lastSeen > current.lastSeen) {
        this.#tools.set(name, { signature: entry.signature, vector: [...entry.vector], lastSeen: entry.lastSeen });
      }
    }
  }

  #serialize() {
    const tools = Object.create(null);
    for (const [name, entry] of this.#tools) {
      tools[name] = {
        signature: entry.signature,
        vector: [...entry.vector],
        lastSeen: new Date(entry.lastSeen).toISOString(),
      };
    }
    return `${JSON.stringify({ version: VECTOR_CACHE_VERSION, model: this.#model, dim: this.#dim, tools }, null, 2)}\n`;
  }

  /** 单次读-合并-回收-写；所有异常内部消化。 */
  async #saveOnce() {
    let tmp = null;
    try {
      const dir = path.dirname(this.#file);
      fs.mkdirSync(dir, { recursive: true });
      this.#mergeFromDisk();
      this.prune();
      const payload = this.#serialize();
      tmp = path.join(dir, `${path.basename(this.#file)}.${process.pid}.${randomUUID()}.tmp`);
      await fs.promises.writeFile(tmp, payload, { flag: "wx" });
      await fs.promises.rename(tmp, this.#file);
      tmp = null;
    } catch (error) {
      this.#warn(`写入向量索引失败，内存结果仍可用：${error?.message ?? String(error)}`);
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
   * 串行「读-合并-写」。永不 reject（失败已告警），调用方可安全 fire-and-forget。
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
      if (root.pending === 0 && saveLocks.get(this.#file) === root) saveLocks.delete(this.#file);
    };
    task.then(done, done);
    return task;
  }
}
