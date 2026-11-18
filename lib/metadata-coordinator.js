/**
 * 跨 Agent 后台双语元数据协调器。
 *
 * ## 契约
 *
 * - `resolveEntries(entries, {ctx, agent})` **同步**返回新数组：当前签名命中时附加
 *   `cnSummary/cnKeywords/enKeywords`（均为防御性拷贝），miss 时若同名旧变体存在则
 *   同步附加最近词表兜底（只影响召回；当前签名始终优先，兜底不替代当前签名的后台
 *   生成），否则保持原条目；同时把缺失的
 *   `name + signature` 排进后台队列（只有当前签名命中才跳过）。调用方绝不 await 模型或缓存写盘。
 * - 签名由 `name + description + schemaText` 决定：参数 schema 的语义变化会重新生成，
 *   仅键顺序不同（canonical 文本相同）不触发生成。缺少 `schemaText` 的旧调用点
 *   等价于空 schema。`enKeywords` 只附加缓存里真实存在的值，旧缓存/桩实现缺该字段时
 *   绝不伪造。
 * - 单飞按 `name + signature`：连续搜索、两个 Agent、两个模型路由都不重复生成。
 * - 每批最多 30 个工具，最多 2 个批次同时在途；后台完成后 `store.put()` 更新内存，
 *   `store.save()` 串行原子落盘（Task 1 保证 save 永不 reject）。
 * - 失败（流错误、路由/llm 缺失、非法模型输出、缓存异常）完整捕获、只记去重告警，
 *   绝不产生成功缓存或未处理拒绝；同一签名以有界指数退避重试。
 * - `dispose()` 同步取消在途 `AbortController`、清空队列与定时器、递增实例代次；
 *   旧代次迟到结果不得写入 store 或磁盘，也不得启动新任务。
 * - `idle()` 只用于测试：等待当前已在途的后台批次及其落盘；永不 resolve 的模型
 *   流由 `dispose()` 的 AbortSignal 使其 `readText()` Promise 立即 settle，因此
 *   idle / 搜索 / 卸载都不会挂在模型流上。
 *
 * 不读配置、不改 UI、不接搜索；`logger` 只提供 `warn(message)`。
 *
 * @module dsh-tool-registry/metadata-coordinator
 */

import { generateMetadata } from "./metadata-generator.js";
import { metadataSignature } from "./search-metadata.js";

/** 每批最多 30 个工具（沿用旧 translator 的 MAX_BATCH）。 */
export const MAX_BATCH = 30;
/** 同时在途的模型批次上限。 */
export const MAX_CONCURRENT_BATCHES = 2;
/** 失败退避：1s 起、最长 60s；超过 3 次自动重试后进入 stopped 冷却，
 * 只有成功、签名变化或新代次等明确条件才解除，避免连续搜索造成重试风暴。 */
const RETRY_BASE_MS = 1000;
export const RETRY_MAX_MS = 60_000;
const MAX_RETRIES = 3;
/** ctx 对象身份编号（跨实例递增，只用于分组字符串，不持久化）。 */
let ctxIdSeq = 0;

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

/** 只有非空字符串名称、字符串描述、合法签名的条目参与生成/装饰。
 *  `schemaText` 是 Task 3 的签名输入：它参与签名与提示词，缺省/非字符串按空串处理
 *  （Task 4 之前的调用点只传 name/description，签名照样稳定）。 */
function normalizeEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const name = raw.name;
  if (typeof name !== "string" || name.length === 0 || name.length > 200 || name.includes("\0")) return null;
  const description = raw.description;
  if (typeof description !== "string") return null;
  let schemaText = "";
  try {
    schemaText = typeof raw.schemaText === "string" ? raw.schemaText : "";
  } catch { /* 坏 getter 按无 schema 处理，不阻断该条目 */ }
  const signature = metadataSignature(name, description, schemaText);
  return { name, description, schemaText, signature };
}

/** 失败摘要：只保留错误类型/消息，不打印提示词、模型响应或配置。 */
function errorText(error) {
  let message = "";
  try {
    message = safeText(error?.message ?? error);
  } catch { /* 忽略 */ }
  return message.replace(/\s+/gu, " ").slice(0, 160);
}

export class MetadataCoordinator {
  #store;
  #logger;
  #now;
  #setTimeout;
  #clearTimeout;
  #generation = 0;
  #disposed = false;
  /** Map<key, {name, signature, description, ctx, agent, generation}> */
  #pending = new Map();
  /** Map<key, {name, signature, description, ctx, agent, generation}> */
  #running = new Map();
  /** 当前在途的模型批次数（与 Map 里的工具条目数分开计数）。 */
  #activeBatches = 0;
  /** Map<key, timerId>：同一签名只允许一个退避定时器。 */
  #retryTimers = new Map();
  /** Set<Promise>：当前已启动且可完成的后台批次；idle() 等待它们。 */
  #tracked = new Set();
  /** Set<Promise>：后台落盘；idle() 也等待它们，保证「idle 后结果可回读」。 */
  #saves = new Set();
  /** Set<string>：同类告警只记一次。 */
  #warned = new Set();
  #controller = new AbortController();

  /**
   * @param {object} options
   * @param {object} options.store Task 1 的 MetadataStore。
   * @param {object} [options.logger] 可选 { warn(message) }。
   * @param {() => number} [options.now] 注入时钟（测试用）。
   * @param {(fn: Function, ms: number) => any} [options.setTimeout] 注入定时器。
   * @param {(id: any) => void} [options.clearTimeout] 注入定时器清理。
   */
  constructor({ store, logger, now, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn } = {}) {
    if (!store || typeof store.get !== "function" || typeof store.put !== "function"
      || typeof store.save !== "function") {
      throw new TypeError("MetadataCoordinator 需要 MetadataStore");
    }
    this.#store = store;
    this.#logger = logger ?? null;
    this.#now = typeof now === "function" ? now : Date.now;
    this.#setTimeout = typeof setTimeoutFn === "function" ? setTimeoutFn : globalThis.setTimeout;
    this.#clearTimeout = typeof clearTimeoutFn === "function" ? clearTimeoutFn : globalThis.clearTimeout;
  }

  #time() {
    try {
      const value = this.#now();
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  }

  /** 日志通道故障也绝不逃逸；同一原因只告警一次，避免每次搜索刷屏。 */
  #warn(kind, detail) {
    const key = `${kind}\0${detail}`;
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    try {
      this.#logger?.warn?.(`dsh-tool-registry: ${kind}：${detail}`);
    } catch { /* 降级为静默 */ }
  }

  #key(name, signature) {
    return `${name}\0${signature}`;
  }

  /**
   * 同步装饰实时条目并调度后台生成。
   *
   * @param {Array<{name: string, description: string}>} entries 实时目录条目。
   * @param {{ctx?: object, agent?: object}} [context] 触发任务的运行上下文。
   * @returns {Array<object>} 新数组；绝不修改入参。
   */
  resolveEntries(entries, { ctx, agent } = {}) {
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const decorated = [];
    let needsPump = false;

    for (const raw of entries) {
      const tool = normalizeEntry(raw);
      // 非法或运行时才装饰的条目保持原样返回（浅拷贝），绝不丢弃实时目录项。
      if (!tool) {
        decorated.push(raw && typeof raw === "object" ? { ...raw } : raw);
        continue;
      }
      let metadata;
      let fallback = false;
      try {
        metadata = this.#store.get(tool.name, tool.signature);
      } catch {
        metadata = undefined;
      }
      if (!metadata && typeof this.#store.getLatest === "function") {
        // 同名最近词表临时兜底：当前签名 miss 时用旧变体词表增强召回。
        // 兜底只影响召回；失败（桩实现缺失/异常）按 fail-open 处理。
        try {
          metadata = this.#store.getLatest(tool.name);
          fallback = metadata !== undefined;
        } catch {
          metadata = undefined;
        }
      }
      const copy = { ...raw };
      if (metadata && typeof metadata.cnSummary === "string" && Array.isArray(metadata.cnKeywords)) {
        copy.cnSummary = metadata.cnSummary;
        copy.cnKeywords = [...metadata.cnKeywords];
      } else {
        delete copy.cnSummary;
        delete copy.cnKeywords;
      }
      // 英文同义词是 Task 3 新增字段：旧缓存/桩实现可能没有它，缺失时不得伪造；
      // 存在时同样返回防御性拷贝（英文路径只读这个字段做召回增强）。
      if (metadata && Array.isArray(metadata.enKeywords)) {
        copy.enKeywords = [...metadata.enKeywords];
      } else {
        delete copy.enKeywords;
      }
      decorated.push(copy);

      // 只有当前签名命中才跳过生成；旧变体兜底（或全 miss）仍按现有
      // pending/running/retry 单飞逻辑调度当前签名的后台生成。
      if (!fallback && (metadata || this.#disposed)) continue;
      const key = this.#key(tool.name, tool.signature);
      if (this.#pending.has(key) || this.#running.has(key) || this.#retryTimers.has(key)) continue;
      const failure = this.#failures.get(key);
      if (failure?.stopped) continue; // 上限后保留冷却，只有明确条件才清除。
      if ((failure?.retryAt ?? 0) > this.#time()) continue;
      this.#pending.set(key, {
        ...tool, ctx, agent, generation: this.#generation, group: this.#groupKey(ctx, agent),
      });
      needsPump = true;
    }
    if (needsPump) this.#pump();
    return decorated;
  }

  /** Map<key, {retryAt, failures, stopped}>：失败退避/冷却状态。 */
  #failures = new Map();

  /**
   * 批次分组键：同一批工具只能共用同一个 ctx 与同一条模型路由。
   * ctx 按对象身份区分（不同 Agent 的 llm 服务不可互换）；provider/model/sessionId
   * 取自 `agent.session.requestHeader().config`，保证 sessionId 与路由一致。
   */
  #groupKey(ctx, agent) {
    let config;
    try {
      config = agent?.session?.requestHeader?.()?.config;
    } catch { /* 按无路由处理 */ }
    const provider = safeText(config?.provider);
    const model = safeText(config?.model);
    const sessionId = safeText(agent?.session?.id);
    const ctxId = this.#identity(ctx);
    return `${ctxId}\0${provider}\0${model}\0${sessionId}`;
  }

  /** 给 ctx 稳定身份：对象用 WeakMap 编号，非对象用 module 级 Map 兜底。 */
  #identity(ctx) {
    if (ctx !== null && (typeof ctx === "object" || typeof ctx === "function")) {
      let id = this.#ctxIds.get(ctx);
      if (id === undefined) {
        id = ++ctxIdSeq;
        this.#ctxIds.set(ctx, id);
      }
      return `o${id}`;
    }
    return `p${safeText(ctx)}`;
  }

  /** WeakMap<object, number>：给 ctx 对象稳定的身份编号，不读取其内部状态。 */
  #ctxIds = new WeakMap();

  /** 有界指数退避；达到上限后写入 stopped=true，保留冷却直到成功或新代次。 */
  #scheduleRetry(key, tool) {
    if (this.#disposed || tool.generation !== this.#generation) return;
    const state = this.#failures.get(key) ?? { failures: 0, stopped: false };
    state.failures += 1;
    if (state.failures > MAX_RETRIES) {
      state.stopped = true;
      state.retryAt = Number.POSITIVE_INFINITY;
      this.#failures.set(key, state);
      this.#warn("元数据生成重试已达上限", `${tool.name} 停止自动重试，等待后续目录变化`);
      return;
    }
    const delay = Math.min(RETRY_BASE_MS * 2 ** (state.failures - 1), RETRY_MAX_MS);
    state.retryAt = this.#time() + delay;
    this.#failures.set(key, state);
    if (this.#retryTimers.has(key)) return;
    const timer = this.#setTimeout(() => {
      this.#retryTimers.delete(key);
      if (this.#disposed || tool.generation !== this.#generation) return;
      const state = this.#failures.get(key);
      if (!state || state.stopped || this.#time() < state.retryAt) return;
      if (!this.#pending.has(key) && !this.#running.has(key)) {
        this.#pending.set(key, {
          ...tool, generation: this.#generation,
          group: tool.group ?? this.#groupKey(tool.ctx, tool.agent),
        });
        this.#pump();
      }
    }, delay);
    this.#retryTimers.set(key, timer);
  }

  /** 清理一个失败签名状态（成功、签名变化或新代次覆盖时调用）。 */
  #clearFailure(key) {
    this.#failures.delete(key);
    const timer = this.#retryTimers.get(key);
    if (timer !== undefined) {
      this.#retryTimers.delete(key);
      try { this.#clearTimeout(timer); } catch { /* 忽略 */ }
    }
  }

  /** 从 pending 队列切批：同批只含相同 group（ctx+路由+sessionId），
   * 每批最多 MAX_BATCH 个工具、MAX_CONCURRENT_BATCHES 个在途。 */
  #pump() {
    if (this.#disposed) return;
    while (this.#activeBatches < MAX_CONCURRENT_BATCHES && this.#pending.size > 0) {
      const batch = [];
      let group = null;
      for (const [key, tool] of this.#pending) {
        if (batch.length === MAX_BATCH) break;
        if (group === null) group = tool.group;
        // 不同 ctx / provider / model / sessionId 不得共用一次模型请求；
        // 留在队列里由下一批（或下一轮 #pump）处理。
        if (tool.group !== group) continue;
        this.#pending.delete(key);
        if (tool.generation !== this.#generation) continue;
        if (this.#running.has(key)) continue;
        this.#running.set(key, tool);
        batch.push({ key, tool });
      }
      if (batch.length === 0) return;
      this.#activeBatches += 1;
      const task = this.#runBatch(batch);
      this.#tracked.add(task);
      // 完整捕获：runBatch 内部已消费所有异常，这里再加防护避免任何 unhandledRejection。
      task.then(() => {}, () => {})
        .finally(() => {
          this.#tracked.delete(task);
          this.#activeBatches = Math.max(0, this.#activeBatches - 1);
          this.#pump();
        });
    }
  }

  /** 启动一批模型调用；绝不抛到调用栈外。 */
  async #runBatch(batch) {
    const { generation } = batch[0].tool;
    const signal = this.#controller.signal;
    let results = [];
    try {
      results = await generateMetadata({
        ctx: batch[0].tool.ctx,
        agent: batch[0].tool.agent,
        tools: batch.map(({ tool }) => ({
          name: tool.name,
          signature: tool.signature,
          description: tool.description,
          schemaText: tool.schemaText,
        })),
        signal,
      });
    } catch (error) {
      for (const { key, tool } of batch) {
        this.#running.delete(key);
        if (tool.generation === generation && !this.#disposed && tool.generation === this.#generation) {
          this.#warn("元数据生成失败", errorText(error));
          this.#scheduleRetry(key, tool);
        }
      }
      // 批次计数由 #pump 的 finally 统一释放，不在此重复调度。
      return;
    }

    // 旧代次/已卸载：即便模型返回合法 JSON 也不得写内存或磁盘。
    if (this.#disposed || generation !== this.#generation || signal.aborted) {
      for (const { key } of batch) this.#running.delete(key);
      return;
    }

    let wrote = false;
    for (const { key, tool } of batch) {
      this.#running.delete(key);
      const produced = results.find((item) => item && item.name === tool.name && item.signature === tool.signature);
      if (!produced) {
        this.#warn("元数据生成失败", `${tool.name} 模型输出不完整或非法`);
        this.#scheduleRetry(key, tool);
        continue;
      }
      try {
        this.#store.put({
          name: tool.name,
          signature: tool.signature,
          cnSummary: produced.cnSummary,
          cnKeywords: produced.cnKeywords,
          enKeywords: produced.enKeywords,
        });
        this.#clearFailure(key);
        wrote = true;
      } catch (error) {
        this.#warn("元数据写入失败", errorText(error));
        this.#scheduleRetry(key, tool);
      }
    }
    if (wrote) {
      try {
        const saved = this.#store.save();
        // save() 永不 reject；仍完整捕获防御实现差异。
        const settled = Promise.resolve(saved).catch((error) => {
          this.#warn("元数据保存失败", errorText(error));
        });
        this.#saves.add(settled);
        settled.then(() => {}, () => {}).finally(() => { this.#saves.delete(settled); });
      } catch (error) {
        this.#warn("元数据保存失败", errorText(error));
      }
    }
    // 下一批由 #pump 的 finally 统一释放计数后调度，避免同步重入。
  }

  /**
   * 仅供测试：等待当前可完成的后台批次。永不 resolve 的模型流不会被登记为
   * 「可完成」，因此 idle() 不会挂起搜索或卸载路径。
   * @returns {Promise<void>}
   */
  async idle() {
    if (this.#disposed) return;
    // 等一轮微任务让 pump 启动批次，再等待所有已完成的批次与落盘。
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
    try { this.#controller.abort(); } catch { /* 忽略 */ }
    for (const timer of this.#retryTimers.values()) {
      try { this.#clearTimeout(timer); } catch { /* 忽略 */ }
    }
    this.#retryTimers.clear();
    this.#failures.clear();
    this.#pending.clear();
    this.#running.clear();
    // 不清理 #tracked：在途批次的 Promise 已经在 #pump 里完整捕获并自行结束。
  }
}
