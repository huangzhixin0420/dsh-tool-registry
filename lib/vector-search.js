/**
 * 向量检索协调器：后台增量维护工具向量索引 + 搜索时的查询向量与融合排序。
 *
 * ## 热路径契约（与双语元数据协调器同一风格）
 *
 * - **目录向量后台维护**：`search(entries, query)` 先同步 `retain()` 当前目录，
 *   只对「新增或签名变化」的工具排进后台队列；单飞按 `name + signature`，
 *   每批最多 32 个工具、一次只跑一批，成功后先更新内存再原子落盘（`VectorStore.save()`）。
 *   连续搜索、多个 Agent、反复出现的相同目录都**不会**重复 embedding 全部工具。
 * - **查询向量同步等待（有界）**：查询向量必须拿到才能排本次结果，所以搜索会
 *   `await` 一次查询 embedding——受 `timeoutMs` 与熔断约束。查询向量进内存 LRU
 *   （64 条），同一查询串重复搜索只请求一次。
 * - **失败一律降级，绝不让 `tool_search` 失败**：未配置、无索引、熔断中、查询
 *   embedding 失败都返回 `candidates: []`，调用方原样回退关键词结果。失败同时
 *   记去重告警（可观测），并累计连续失败次数；达到阈值进入 60s 熔断，熔断期内
 *   **不再发起任何请求**（避免每次搜索重试造成风暴），冷却结束后半开放行一次，
 *   成功即恢复。
 * - **部分工具向量失败**：只影响这些工具的向量可用性；其余工具照常参与融合，
 *   失败的签名按有界指数退避（1s→60s，最多 3 次）重试，之后停在 stopped，
 *   直到签名变化或新代次才重新排队。
 * - `dispose()` 取消在途请求、清空队列、失效旧代次（迟到结果不得写缓存）。
 *   `idle()` 只给测试用，等待在途批次与落盘。
 *
 * ## 融合规则（确定性）
 *
 * 输入：关键词命中（`matchEntries` 的有序结果）与向量候选（按余弦相似度降序、
 * 已过滤阈值、已截断 Top-K）。两条通道用 **RRF（reciprocal rank fusion）** 合并：
 *
 * ```
 * score(tool) = (关键词名次 ? 1 / (K + 关键词名次) : 0)
 *             + (向量名次   ? 相似度 / (K + 向量名次) : 0)     K = 20
 * ```
 *
 * - 只在关键词结果里的工具只有第一项，只在向量候选里的工具只有第二项；
 *   同时出现的工具两项相加，因此「关键词命中 + 向量也相近」排最前。
 * - 关键词名次靠后但向量高度相似的工具可以超过关键词名次靠前但向量不相似的工具
 *   ——这是向量检索改变排序的唯一来源，规则固定、无随机。
 * - 排序键：总分降序 → 有关键词名次优先 → 关键词名次升序 → 向量名次升序 →
 *   名称升序（全序，结果与输入顺序无关）。
 * - 关键词零命中时融合结果就是向量候选（按相似度降序），补足「关键词搜不到、
 *   但语义相近」的能力；向量也没有候选时原样返回关键词结果（空数组）。
 * - 向量候选为空（未启用/未配置/无索引/失败降级）时**原样返回关键词数组**
 *   （同一引用），关闭向量检索的行为与旧版本逐字相同。
 *
 * @module dsh-tool-registry/vector-search
 */

import { EmbeddingError } from "./embeddings.js";
import { vectorDocument, vectorSignature } from "./vector-index.js";

/** 余弦相似度准入阈值：L2 归一后的点积，低于它就当噪声丢弃。 */
export const VECTOR_MIN_SIMILARITY = 0.3;

/** 单次检索最多使用的向量候选数（关键词结果不受此限制）。 */
export const VECTOR_TOP_K = 20;

/** RRF 平滑常数：越大越平缓，越小越偏向头部名次。 */
export const FUSION_RRF_K = 20;

/** 每个后台 embedding 批次的最大工具数。 */
export const INDEX_BATCH_SIZE = 32;

/** 连续失败达到该次数即熔断。 */
export const MAX_CONSECUTIVE_FAILURES = 2;

/** 熔断冷却时长（毫秒）。 */
export const CIRCUIT_COOLDOWN_MS = 60_000;

/** 失败退避：1s 起、最长 60s，最多 3 次，之后停在 stopped。 */
export const RETRY_BASE_MS = 1000;

/** 退避上限。 */
export const RETRY_MAX_MS = 60_000;

/** 单个签名最多自动重试次数。 */
const MAX_RETRIES = 3;

/** 查询向量 LRU 容量。 */
const QUERY_CACHE_LIMIT = 64;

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

/** 错误摘要：只保留类型/消息，不打印请求体、向量或配置。 */
function errorText(error) {
  let message = "";
  try {
    message = safeText(error?.message ?? error);
  } catch {
    // 忽略取不到的 message。
  }
  return message.replace(/\s+/gu, " ").slice(0, 160);
}

/** 计算两个 L2 归一化向量的余弦相似度（点积），夹紧到 [-1, 1]。 */
function cosine(left, right) {
  const length = Math.min(left.length, right.length);
  let sum = 0;
  for (let index = 0; index < length; index += 1) sum += left[index] * right[index];
  if (!Number.isFinite(sum)) return 0;
  return Math.max(-1, Math.min(1, sum));
}

/**
 * 对已就绪的向量做相似度排序，过滤阈值并截断 Top-K。
 *
 * @param {Array<{name: string, vector: number[]}>} usable 当前签名匹配的向量。
 * @param {number[]} queryVector L2 归一化的查询向量。
 * @param {{minSimilarity?: number, topK?: number}} [options] 覆盖阈值与 Top-K（测试用）。
 * @returns {Array<{name: string, similarity: number}>} 相似度降序、同分按名称升序。
 */
export function rankVectorCandidates(usable, queryVector, options = {}) {
  const minSimilarity = Number.isFinite(options.minSimilarity) ? options.minSimilarity : VECTOR_MIN_SIMILARITY;
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : VECTOR_TOP_K;
  if (!Array.isArray(usable) || usable.length === 0) return [];
  if (!Array.isArray(queryVector) || queryVector.length === 0) return [];
  const scored = [];
  for (const entry of usable) {
    if (!entry || typeof entry.name !== "string" || !Array.isArray(entry.vector)) continue;
    // 维度不一致说明缓存与当前查询向量来自不同模型/服务，直接跳过（不猜）。
    if (entry.vector.length !== queryVector.length) continue;
    const similarity = cosine(entry.vector, queryVector);
    if (!(similarity >= minSimilarity)) continue;
    scored.push({ name: entry.name, similarity });
  }
  scored.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return scored.slice(0, topK);
}

/**
 * 把关键词命中与向量候选按 RRF 融合。
 *
 * @param {Array<{name: string}>} keywordHits 关键词命中（有序）。
 * @param {Array<{name: string, similarity: number}>} candidates 向量候选。
 * @param {Map<string, object>} entriesByName 名称 → 实时条目（补足向量独有的工具）。
 * @returns {Array<object>} 融合后的结果；`candidates` 为空时**原样返回** `keywordHits`。
 */
export function fuseVectorCandidates(keywordHits, candidates, entriesByName) {
  if (!Array.isArray(candidates) || candidates.length === 0) return keywordHits;
  if (!Array.isArray(keywordHits)) return [];
  const getEntry = typeof entriesByName?.get === "function" ? (name) => entriesByName.get(name) : () => undefined;

  // 向量侧名次由本函数自己排定：相似度降序、同分按名称升序，与输入顺序无关。
  const vectorOrder = [...candidates]
    .filter((item) => item && typeof item.name === "string" && Number.isFinite(item.similarity))
    .sort((a, b) => {
      if (b.similarity !== a.similarity) return b.similarity - a.similarity;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  if (vectorOrder.length === 0) return keywordHits;
  const vectorRank = new Map();
  const vectorSimilarity = new Map();
  vectorOrder.forEach((item, index) => {
    if (vectorRank.has(item.name)) return;
    vectorRank.set(item.name, index + 1);
    vectorSimilarity.set(item.name, item.similarity);
  });

  const keywordRank = new Map();
  keywordHits.forEach((entry, index) => {
    const name = safeText(entry?.name);
    if (name.length === 0 || keywordRank.has(name)) return;
    keywordRank.set(name, index + 1);
  });

  const rows = [];
  const placed = new Set();
  for (const entry of keywordHits) {
    const name = safeText(entry?.name);
    if (name.length === 0 || placed.has(name)) continue;
    placed.add(name);
    rows.push({ entry, name, keywordRank: keywordRank.get(name) ?? 0, vectorRank: vectorRank.get(name) ?? 0 });
  }
  for (const name of vectorRank.keys()) {
    if (placed.has(name)) continue;
    const entry = getEntry(name);
    if (entry === undefined || entry === null) continue;
    placed.add(name);
    rows.push({ entry, name, keywordRank: 0, vectorRank: vectorRank.get(name) });
  }

  const scored = rows.map((row) => {
    const keywordTerm = row.keywordRank > 0 ? 1 / (FUSION_RRF_K + row.keywordRank) : 0;
    const similarity = vectorSimilarity.get(row.name) ?? 0;
    const vectorTerm = row.vectorRank > 0 ? similarity / (FUSION_RRF_K + row.vectorRank) : 0;
    return { ...row, score: keywordTerm + vectorTerm };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // 同分时优先关键词命中（向量只做增强，不能把纯向量命中抬到关键词命中之前）。
    const aKeyword = a.keywordRank > 0 ? 0 : 1;
    const bKeyword = b.keywordRank > 0 ? 0 : 1;
    if (aKeyword !== bKeyword) return aKeyword - bKeyword;
    if (a.keywordRank !== b.keywordRank) {
      if (a.keywordRank === 0) return 1;
      if (b.keywordRank === 0) return -1;
      return a.keywordRank - b.keywordRank;
    }
    if (a.vectorRank !== b.vectorRank) {
      if (a.vectorRank === 0) return 1;
      if (b.vectorRank === 0) return -1;
      return a.vectorRank - b.vectorRank;
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return scored.map((row) => row.entry);
}

/**
 * 跨 Agent 共享的工具向量索引协调器（每个插件实例一个，root 上构造）。
 */
export class VectorSearchCoordinator {
  #store;
  #client;
  #logger;
  #now;
  #setTimeout;
  #clearTimeout;
  #generation = 0;
  #disposed = false;
  /** Map<key, {name, signature, document, generation}> */
  #pending = new Map();
  /** Map<key, {name, signature, document, generation}> */
  #running = new Map();
  /** Map<key, timerId> */
  #retryTimers = new Map();
  /** Map<key, {failures: number, stopped: boolean, retryAt: number}> */
  #failures = new Map();
  /** Set<Promise>：在途批次 */
  #tracked = new Set();
  /** Set<Promise>：在途落盘 */
  #saves = new Set();
  /** Set<string>：去重告警 */
  #warned = new Set();
  /** Map<string, number[]>：查询向量 LRU */
  #queryCache = new Map();
  #consecutiveFailures = 0;
  #circuitUntil = 0;
  #lastError = "";
  #controller = new AbortController();

  /**
   * @param {object} options
   * @param {import("./vector-index.js").VectorStore} options.store 向量缓存。
   * @param {import("./embeddings.js").EmbeddingClient} options.client embedding 客户端。
   * @param {{warn?: (message: string) => void}} [options.logger] 插件日志。
   * @param {() => number} [options.now] 注入时钟（熔断/退避测试用）。
   * @param {(fn: Function, ms: number) => any} [options.setTimeout] 注入定时器。
   * @param {(id: any) => void} [options.clearTimeout] 注入定时器清理。
   */
  constructor({ store, client, logger, now, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn } = {}) {
    if (!store || typeof store.get !== "function" || typeof store.has !== "function"
      || typeof store.put !== "function" || typeof store.save !== "function") {
      throw new TypeError("VectorSearchCoordinator 需要 VectorStore");
    }
    if (!client || typeof client.embed !== "function" || typeof client.model !== "string") {
      throw new TypeError("VectorSearchCoordinator 需要 EmbeddingClient");
    }
    this.#store = store;
    this.#client = client;
    this.#logger = logger ?? null;
    this.#now = typeof now === "function" ? now : Date.now;
    this.#setTimeout = typeof setTimeoutFn === "function" ? setTimeoutFn : globalThis.setTimeout;
    this.#clearTimeout = typeof clearTimeoutFn === "function" ? clearTimeoutFn : globalThis.clearTimeout;
  }

  /** embedding 模型名（缓存按模型隔离）。 */
  get model() {
    return this.#client.model;
  }

  #time() {
    try {
      const value = this.#now();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  }

  /** 日志通道故障也绝不逃逸；同类告警只记一次。 */
  #warn(kind, detail) {
    const key = `${kind}\0${detail}`;
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    try {
      this.#logger?.warn?.(`dsh-tool-registry: ${kind}：${detail}`);
    } catch {
      // 降级为静默。
    }
  }

  #key(name, signature) {
    return `${name}\0${signature}`;
  }

  /** 把实时条目归一成 {name, signature, document}；非法条目返回 null。 */
  #normalize(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const name = raw.name;
    if (typeof name !== "string" || name.length === 0 || name.length > 200 || name.includes("\0")) return null;
    let description = "";
    try {
      description = typeof raw.description === "string" ? raw.description : "";
    } catch {
      description = "";
    }
    let schemaText = "";
    try {
      schemaText = typeof raw.schemaText === "string" ? raw.schemaText : "";
    } catch {
      schemaText = "";
    }
    let schemaValueAnchors;
    try {
      schemaValueAnchors = raw.schemaValueAnchors;
    } catch {
      schemaValueAnchors = undefined;
    }
    const document = vectorDocument({ name, description, schemaValueAnchors });
    if (document.length === 0) return null;
    return {
      name,
      document,
      signature: vectorSignature(this.#client.model, name, description, schemaText),
    };
  }

  /** 熔断是否打开（非变更查询）。 */
  #circuitPeek() {
    return this.#circuitUntil !== 0 && this.#time() < this.#circuitUntil;
  }

  /**
   * 熔断判定并处理冷却到期：冷却结束后放行一次（半开）。若这次仍失败，因为
   * 次数已在阈值上，会立即重新打开熔断。
   * @returns {boolean} 当前是否仍应跳过向量请求。
   */
  #circuitOpen() {
    if (this.#circuitUntil === 0) return false;
    if (this.#time() < this.#circuitUntil) return true;
    this.#circuitUntil = 0;
    this.#consecutiveFailures = MAX_CONSECUTIVE_FAILURES - 1;
    return false;
  }

  #onEmbeddingSuccess() {
    this.#consecutiveFailures = 0;
    this.#circuitUntil = 0;
  }

  #onEmbeddingFailure(error) {
    this.#consecutiveFailures += 1;
    this.#lastError = errorText(error);
    if (this.#consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.#circuitUntil = this.#time() + CIRCUIT_COOLDOWN_MS;
      this.#warn(
        "向量服务连续失败，已熔断",
        `${this.#consecutiveFailures} 次失败后 ${CIRCUIT_COOLDOWN_MS}ms 内跳过向量检索并降级为关键词：${this.#lastError}`,
      );
      return;
    }
    this.#warn("向量请求失败，本次降级为关键词检索", this.#lastError.length > 0 ? this.#lastError : "未知错误");
  }

  /** 唯一的 embedding 出口：统一维护熔断与告警。 */
  async #embed(texts) {
    if (this.#disposed) throw new EmbeddingError("向量检索已卸载");
    try {
      const vectors = await this.#client.embed(texts, { signal: this.#controller.signal });
      this.#onEmbeddingSuccess();
      return vectors;
    } catch (error) {
      this.#onEmbeddingFailure(error);
      throw error;
    }
  }

  /**
   * 同步把当前目录排进后台索引队列（只排缺失/签名变化的工具，不等待网络）。
   * 客户端未配置时直接返回：不会产生任何请求，也不会访问磁盘。
   * @param {Array<object>} entries 实时目录条目。
   * @returns {void}
   */
  retain(entries) {
    if (this.#disposed || !Array.isArray(entries) || entries.length === 0) return;
    if (!this.#client.configured) return;
    let needsPump = false;
    for (const raw of entries) {
      const tool = this.#normalize(raw);
      if (!tool) continue;
      if (this.#store.has(tool.name, tool.signature)) continue;
      const key = this.#key(tool.name, tool.signature);
      if (this.#pending.has(key) || this.#running.has(key) || this.#retryTimers.has(key)) continue;
      const failure = this.#failures.get(key);
      if (failure?.stopped) continue;
      if ((failure?.retryAt ?? 0) > this.#time()) continue;
      this.#pending.set(key, { ...tool, generation: this.#generation });
      needsPump = true;
    }
    if (needsPump) this.#pump();
  }

  /** 当前签名匹配的就绪向量（缺向量/签名过期/维度不符的工具自动排除）。 */
  #usableVectors(entries) {
    const usable = [];
    for (const raw of entries) {
      const tool = this.#normalize(raw);
      if (!tool) continue;
      const vector = this.#store.get(tool.name, tool.signature);
      if (vector === undefined) continue;
      usable.push({ name: tool.name, vector });
    }
    return usable;
  }

  /**
   * 取查询向量：LRU 命中直接复用，否则发一次 embedding（受超时/熔断约束）。
   * @param {string} query 查询串。
   * @returns {Promise<number[]>} 归一化查询向量。
   */
  async #queryVector(query) {
    const cached = this.#queryCache.get(query);
    if (cached !== undefined) {
      // LRU：命中后移到队尾。
      this.#queryCache.delete(query);
      this.#queryCache.set(query, cached);
      return cached;
    }
    const vectors = await this.#embed([query]);
    const vector = vectors[0];
    this.#queryCache.set(query, vector);
    while (this.#queryCache.size > QUERY_CACHE_LIMIT) {
      const oldest = this.#queryCache.keys().next();
      if (oldest.done === true) break;
      this.#queryCache.delete(oldest.value);
    }
    return vector;
  }

  /**
   * 搜索：同步维护索引 + 取查询向量 + 相似度排序。
   *
   * 返回值 `candidates` 为空表示「本次没有可用的向量结果」，调用方必须原样使用
   * 关键词结果；`status` 只用于观测/测试，不进 `tool_search` 的公开输出。
   *
   * @param {Array<object>} entries 实时目录条目。
   * @param {string} query 查询串。
   * @returns {Promise<{status: string, reason?: string, candidates: Array<{name: string, similarity: number}>}>} 结果。
   */
  async search(entries, query) {
    if (this.#disposed) return { status: "disabled", candidates: [] };
    if (!this.#client.configured) {
      this.#warn("向量检索已开启但未配置", "缺少 baseURL 或 model，保持关键词检索；不会发起任何向量请求");
      return { status: "unconfigured", candidates: [] };
    }
    const text = safeText(query).trim();
    // 空查询 = 浏览目录：不维护索引、不取查询向量，浏览路径零向量请求。
    if (text.length === 0) return { status: "empty-query", candidates: [] };
    try {
      this.retain(entries);
      // 队列里可能还压着上次熔断/退避期间没跑完的索引条目：这里补一次调度。
      // 熔断中 `#pump` 会自行返回，不会产生请求。
      this.#pump();
    } catch (error) {
      this.#warn("向量索引维护失败", errorText(error));
    }
    const usable = this.#usableVectors(entries);
    if (usable.length === 0) {
      // 冷启动：索引还在后台构建，本次按关键词检索返回，不告警（正常状态）。
      return { status: "index-empty", candidates: [] };
    }
    if (this.#circuitOpen()) {
      this.#warn(
        "向量服务处于熔断冷却期",
        `${Math.max(0, this.#circuitUntil - this.#time())}ms 内跳过向量请求，继续关键词检索`,
      );
      return { status: "degraded", reason: "circuit-open", candidates: [] };
    }
    let queryVector;
    try {
      queryVector = await this.#queryVector(text);
    } catch {
      // 失败已由 #embed 记过告警与熔断状态；本次降级。
      return { status: "degraded", reason: "query-embedding-failed", candidates: [] };
    }
    // 查询成功说明熔断已恢复：把此前被熔断挡住的索引队列重新调度起来。
    this.#pump();
    return { status: "ok", candidates: rankVectorCandidates(usable, queryVector) };
  }

  /** 后台调度下一批：熔断中不发起，一次只有一批在途。 */
  #pump() {
    if (this.#disposed) return;
    if (this.#circuitOpen()) return;
    if (this.#running.size > 0) return;
    const batch = [];
    for (const [key, tool] of this.#pending) {
      if (batch.length >= INDEX_BATCH_SIZE) break;
      this.#pending.delete(key);
      if (tool.generation !== this.#generation) continue;
      this.#running.set(key, tool);
      batch.push({ key, tool });
    }
    if (batch.length === 0) return;
    const task = this.#runBatch(batch);
    this.#tracked.add(task);
    task.then(() => {}, () => {}).finally(() => {
      this.#tracked.delete(task);
      this.#pump();
    });
  }

  /** 有界指数退避；达到上限后 stopped，直到签名变化或新代次。 */
  #scheduleRetry(key, tool) {
    if (this.#disposed || tool.generation !== this.#generation) return;
    const state = this.#failures.get(key) ?? { failures: 0, stopped: false, retryAt: 0 };
    state.failures += 1;
    if (state.failures > MAX_RETRIES) {
      state.stopped = true;
      state.retryAt = Number.POSITIVE_INFINITY;
      this.#failures.set(key, state);
      this.#warn("向量索引重试已达上限", `${tool.name} 停止自动重试，等待目录变化后重新排队`);
      return;
    }
    const delay = Math.min(RETRY_BASE_MS * 2 ** (state.failures - 1), RETRY_MAX_MS);
    state.retryAt = this.#time() + delay;
    this.#failures.set(key, state);
    if (this.#retryTimers.has(key)) return;
    const timer = this.#setTimeout(() => {
      this.#retryTimers.delete(key);
      if (this.#disposed || tool.generation !== this.#generation) return;
      const current = this.#failures.get(key);
      if (!current || current.stopped || this.#time() < current.retryAt) return;
      if (this.#pending.has(key) || this.#running.has(key)) return;
      this.#pending.set(key, { ...tool, generation: this.#generation });
      this.#pump();
    }, delay);
    this.#retryTimers.set(key, timer);
  }

  /** 清理失败状态（成功或签名变化时）。 */
  #clearFailure(key) {
    this.#failures.delete(key);
    const timer = this.#retryTimers.get(key);
    if (timer !== undefined) {
      this.#retryTimers.delete(key);
      try {
        this.#clearTimeout(timer);
      } catch {
        // 忽略。
      }
    }
  }

  /** 跑一批 embedding；绝不抛到调用栈外。 */
  async #runBatch(batch) {
    const { generation } = batch[0].tool;
    const signal = this.#controller.signal;
    let vectors;
    try {
      vectors = await this.#embed(batch.map(({ tool }) => tool.document));
    } catch {
      for (const { key, tool } of batch) {
        this.#running.delete(key);
        if (tool.generation === generation && !this.#disposed && generation === this.#generation) {
          this.#scheduleRetry(key, tool);
        }
      }
      return;
    }
    // 旧代次/已卸载：即使拿到合法向量也不得写内存或磁盘。
    if (this.#disposed || generation !== this.#generation || signal.aborted) {
      for (const { key } of batch) this.#running.delete(key);
      return;
    }
    let wrote = false;
    for (let index = 0; index < batch.length; index += 1) {
      const { key, tool } = batch[index];
      this.#running.delete(key);
      const vector = vectors?.[index];
      if (!Array.isArray(vector) || vector.length === 0) {
        this.#scheduleRetry(key, tool);
        continue;
      }
      if (this.#store.put({ name: tool.name, signature: tool.signature, vector })) {
        this.#clearFailure(key);
        wrote = true;
        continue;
      }
      this.#scheduleRetry(key, tool);
    }
    if (!wrote) return;
    try {
      const saved = Promise.resolve(this.#store.save()).catch((error) => {
        this.#warn("向量索引保存失败", errorText(error));
      });
      this.#saves.add(saved);
      saved.then(() => {}, () => {}).finally(() => {
        this.#saves.delete(saved);
      });
    } catch (error) {
      this.#warn("向量索引保存失败", errorText(error));
    }
  }

  /**
   * 观测快照：索引规模、队列、熔断状态与最近错误（测试与排障用，不进模型输出）。
   * @returns {object} 状态快照。
   */
  indexStatus() {
    return {
      configured: this.#client.configured,
      model: this.#client.model,
      indexed: this.#store.size(),
      dimension: this.#store.dimension,
      pending: this.#pending.size,
      running: this.#running.size,
      circuit: this.#circuitPeek() ? "open" : "closed",
      consecutiveFailures: this.#consecutiveFailures,
      lastError: this.#lastError,
      cachedQueries: this.#queryCache.size,
    };
  }

  /**
   * 仅供测试：等待当前可完成的后台批次与落盘。
   * @returns {Promise<void>}
   */
  async idle() {
    if (this.#disposed) return;
    await Promise.resolve();
    for (let guard = 0; guard < 100 && !this.#disposed; guard += 1) {
      const work = [...this.#tracked, ...this.#saves];
      if (work.length === 0) return;
      await Promise.allSettled(work);
    }
  }

  /** 同步取消、清队列、失效旧代次；可重复调用。 */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#generation += 1;
    try {
      this.#controller.abort();
    } catch {
      // 忽略。
    }
    for (const timer of this.#retryTimers.values()) {
      try {
        this.#clearTimeout(timer);
      } catch {
        // 忽略。
      }
    }
    this.#retryTimers.clear();
    this.#failures.clear();
    this.#pending.clear();
    this.#running.clear();
    this.#queryCache.clear();
  }
}
