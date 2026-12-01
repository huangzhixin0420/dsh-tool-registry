/**
 * OpenAI 兼容 embeddings 客户端（`POST {baseURL}/embeddings`）。
 *
 * DSH 当前 checkout（0.2.2-rc.5.unified.1）**没有**可复用的 embedding / 向量
 * 能力：全仓搜不到 `v1/embeddings`、`createEmbedding`、`embeddingModel`、
 * `vectorSearch`、`cosineSimilarity` 之类的实现，`ctx.llm` 只做对话补全。
 * 因此这里按最小、清晰、可测试的 **OpenAI 兼容 embeddings 接口**实现，端点、
 * 模型与密钥全部来自配置；不绑定任何具体厂商。
 *
 * ## 契约
 *
 * - 只在 `configured`（baseURL 与 model 非空）时才可能发请求；缺配置直接抛
 *   `EmbeddingError`，由上层降级，不产生网络请求。
 * - 密钥解析顺序（每次请求现取，不缓存对象，配置改完下一请求生效）：
 *   1. 配置里的字面 `apiKey`（`role('secret')`，不进日志）；
 *   2. `credentials` 服务按 `apiKeyEnv` 解析出的值（DSH 凭据库 / 环境 / `.env`）；
 *   3. 进程环境变量 `env[apiKeyEnv]`。
 *   全部缺失时**不带** Authorization 头——本机 OpenAI 兼容服务常无需鉴权。
 * - 返回的向量做 **L2 归一**：后续余弦相似度退化为点积，比较更快且无额外分支。
 * - 响应校验严格：`data` 条数必须等于输入条数，`index`（若有）必须是互不重复的
 *   合法下标，向量必须是非空、全有限数字、维度一致的数组，零向量拒绝。
 * - 错误消息只带状态码/错误类型与截断后的短消息，**绝不包含密钥、请求体、
 *   响应体**——错误会进插件日志。
 * - 超时由注入的定时器驱动（默认 `setTimeout`）：超时/调用方取消都通过同一个
 *   `AbortController` 打断 `fetch`，错误归类为「向量请求超时」/「向量请求已取消」。
 *
 * @module dsh-tool-registry/embeddings
 */

/** 错误消息里保留的最大字符数（不写请求体/响应体）。 */
const MAX_ERROR_TEXT = 160;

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

/**
 * 向量请求失败的专用错误类型。
 *
 * 上层用 `instanceof EmbeddingError` 区分「向量链路故障」与宿主/参数错误，
 * 前者一律降级为关键词检索，后者同样不得让 `tool_search` 整体失败。
 */
export class EmbeddingError extends Error {
  /**
   * @param {string} message 不含敏感信息的短消息。
   * @param {{cause?: unknown}} [options] 原始错误（不打印）。
   */
  constructor(message, options = {}) {
    super(message, options);
    this.name = "EmbeddingError";
  }
}

/**
 * 把一个向量归一化为单位向量（L2）。
 * @param {unknown} raw 服务返回的向量。
 * @returns {number[]} 归一化后的普通数组（可直接 JSON 序列化）。
 * @throws {EmbeddingError} 向量非法（非数组/空/含非有限数字/零向量）。
 */
function normalizeVector(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new EmbeddingError("向量服务返回空向量");
  const values = new Array(raw.length);
  let sum = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new EmbeddingError("向量服务返回非数字向量分量");
    }
    values[index] = value;
    sum += value * value;
  }
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) throw new EmbeddingError("向量服务返回零向量");
  for (let index = 0; index < values.length; index += 1) values[index] /= norm;
  return values;
}

/**
 * 校验并归一化服务响应，按请求顺序返回。
 * @param {number} expected 输入条数。
 * @param {unknown} payload 已解析的响应 JSON。
 * @returns {number[][]} 与输入等长、顺序一致的单位向量数组。
 * @throws {EmbeddingError} 条数/下标/维度/分量非法。
 */
function normalizeResponse(expected, payload) {
  const data = payload?.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new EmbeddingError("向量服务返回条数与请求不一致");
  }
  const vectors = new Array(expected);
  const seen = new Set();
  for (let position = 0; position < data.length; position += 1) {
    const item = data[position];
    const index = Number.isInteger(item?.index) ? item.index : position;
    if (index < 0 || index >= expected || seen.has(index)) {
      throw new EmbeddingError("向量服务返回条目下标非法");
    }
    seen.add(index);
    vectors[index] = normalizeVector(item?.embedding);
  }
  if (seen.size !== expected) throw new EmbeddingError("向量服务返回条目缺失");
  const dimension = vectors[0].length;
  for (const vector of vectors) {
    if (vector.length !== dimension) throw new EmbeddingError("向量服务返回维度不一致");
  }
  return vectors;
}

/**
 * 把底层异常归类成不含敏感信息的 `EmbeddingError`。
 * @param {unknown} error 底层异常。
 * @param {AbortSignal} signal 本次请求的 signal。
 * @returns {EmbeddingError} 归类后的错误。
 */
function toEmbeddingError(error, signal) {
  if (error instanceof EmbeddingError) return error;
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof EmbeddingError) return reason;
    return new EmbeddingError("向量请求已取消", { cause: error });
  }
  const detail = safeText(error?.message ?? error).replace(/\s+/gu, " ").slice(0, MAX_ERROR_TEXT);
  return new EmbeddingError(detail.length > 0 ? `向量请求失败：${detail}` : "向量请求失败", { cause: error });
}

/**
 * OpenAI 兼容 embeddings 客户端。
 */
export class EmbeddingClient {
  #baseURL;
  #model;
  #apiKey;
  #apiKeyEnv;
  #credentials;
  #env;
  #fetch;
  #timeoutMs;
  #setTimeout;
  #clearTimeout;

  /**
   * @param {object} options
   * @param {string} options.baseURL 端点基址（不含尾部 `/`，实际请求追加 `/embeddings`）。
   * @param {string} options.model 模型名。
   * @param {string} [options.apiKey] 字面密钥（最高优先级，绝不进日志）。
   * @param {string} [options.apiKeyEnv] 凭据引用名。
   * @param {{resolve?: (ref: string) => Promise<{value?: string} | undefined>}} [options.credentials] DSH 凭据服务。
   * @param {Record<string, string | undefined>} [options.env] 环境变量来源（测试可注入）。
   * @param {typeof fetch} [options.fetch] fetch 实现（测试可注入）。
   * @param {number} [options.timeoutMs] 单次请求超时。
   * @param {typeof setTimeout} [options.setTimeout] 注入定时器（测试用）。
   * @param {typeof clearTimeout} [options.clearTimeout] 注入定时器清理（测试用）。
   */
  constructor({
    baseURL = "",
    model = "",
    apiKey = "",
    apiKeyEnv = "",
    credentials,
    env,
    fetch: fetchImpl,
    timeoutMs = 5000,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
  } = {}) {
    this.#baseURL = typeof baseURL === "string" ? baseURL.replace(/\/+$/u, "") : "";
    this.#model = typeof model === "string" ? model.trim() : "";
    this.#apiKey = typeof apiKey === "string" ? apiKey : "";
    this.#apiKeyEnv = typeof apiKeyEnv === "string" ? apiKeyEnv : "";
    this.#credentials = credentials ?? null;
    this.#env = env ?? null;
    this.#fetch = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
    this.#timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : 5000;
    this.#setTimeout = typeof setTimeoutFn === "function" ? setTimeoutFn : globalThis.setTimeout;
    this.#clearTimeout = typeof clearTimeoutFn === "function" ? clearTimeoutFn : globalThis.clearTimeout;
  }

  /** 模型名（向量索引按模型隔离缓存）。 */
  get model() {
    return this.#model;
  }

  /** 是否具备发请求的最小配置（baseURL + model）。 */
  get configured() {
    return this.#baseURL.length > 0 && this.#model.length > 0;
  }

  /**
   * 现取密钥：字面配置 > 凭据服务 > 环境变量。失败一律按「没有密钥」处理，
   * 让部署方看到的是「请求不带鉴权头」而不是整条检索失败。
   * @returns {Promise<string>} 密钥；没有时为空串。
   */
  async resolveApiKey() {
    if (this.#apiKey.length > 0) return this.#apiKey;
    if (this.#apiKeyEnv.length === 0) return "";
    if (this.#credentials && typeof this.#credentials.resolve === "function") {
      try {
        const resolved = await this.#credentials.resolve(this.#apiKeyEnv);
        if (resolved && typeof resolved.value === "string" && resolved.value.length > 0) return resolved.value;
      } catch {
        // 凭据服务故障按「没有密钥」继续，不阻断请求构造。
      }
    }
    const inherited = this.#env?.[this.#apiKeyEnv];
    return typeof inherited === "string" ? inherited : "";
  }

  /**
   * 请求一批文本的向量。
   * @param {string[]} input 非空文本数组。
   * @param {{signal?: AbortSignal}} [options] 调用方取消信号。
   * @returns {Promise<number[][]>} 与输入等长、顺序一致的 L2 归一向量。
   * @throws {EmbeddingError} 未配置、输入非法、超时/取消、HTTP 非 2xx、响应非法。
   */
  async embed(input, { signal } = {}) {
    if (!this.configured) throw new EmbeddingError("向量端点未配置（缺少 baseURL 或 model）");
    if (!Array.isArray(input) || input.length === 0) throw new EmbeddingError("向量输入非法：需要非空文本数组");
    const texts = input.map((text) => (typeof text === "string" ? text.trim() : ""));
    if (texts.some((text) => text.length === 0)) throw new EmbeddingError("向量输入非法：存在空文本");

    const apiKey = await this.resolveApiKey();
    const controller = new AbortController();
    const timer = this.#setTimeout(() => {
      try {
        controller.abort(new EmbeddingError("向量请求超时"));
      } catch {
        // 取消失败不影响下面的 fetch 拒绝路径。
      }
    }, this.#timeoutMs);
    const forwardAbort = () => {
      try {
        controller.abort(signal?.reason);
      } catch {
        // 同上。
      }
    };
    if (signal) {
      if (signal.aborted) forwardAbort();
      else signal.addEventListener("abort", forwardAbort, { once: true });
    }

    let response;
    try {
      response = await this.#fetch(`${this.#baseURL}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.#model, input: texts }),
        signal: controller.signal,
      });
    } catch (error) {
      throw toEmbeddingError(error, controller.signal);
    } finally {
      try {
        this.#clearTimeout(timer);
      } catch {
        // 清理失败不影响结果。
      }
      if (signal) signal.removeEventListener("abort", forwardAbort);
    }

    if (!response || response.ok !== true) {
      throw new EmbeddingError(`向量服务返回 HTTP ${safeText(response?.status) || "未知状态"}`);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new EmbeddingError("向量服务响应不是合法 JSON");
    }
    return normalizeResponse(texts.length, payload);
  }
}
