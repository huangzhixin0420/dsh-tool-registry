/**
 * 本地 ONNX 向量后端：实现 `lib/embeddings.js` 那套 HTTP 客户端的最小接口，
 * 但**不发起任何 HTTP 请求**——推理在插件自己的子进程里完成。
 *
 * ## 为什么要有这层适配
 *
 * `lib/vector-search.js` 只依赖「给一批文本、拿一批向量」这一件事，
 * 不关心向量从哪来。所以本模块把 `LocalOnnxEmbeddings` 包成与
 * `EmbeddingClient` 同形的样子，检索层一行都不用改。
 *
 * ## 缓存隔离
 *
 * 返回的 `model` 是**复合键** `<后端>:<模型名>`（如 `local-onnx:bge-base-zh-v1.5`）。
 * 同一模型名在 `http` 后端下由外部 sentence-transformers 产出（英文分词带
 * `▁` 前缀标记），在本后端下由 transformers.js 产出（不带该标记），
 * 两者**不在同一语义空间**（实测余弦仅 0.94）。复合键保证切换后端时
 * 向量缓存整体作废重建，而不是静默复用错空间的向量。
 *
 * @module dsh-tool-registry/onnx/backend
 */

import { OnnxVectorRuntime } from "./runtime.js";
import { VECTOR_BACKEND_LOCAL_ONNX } from "../vector-config.js";

/**
 * 自包含 ONNX 向量后端。
 */
export class LocalOnnxBackend {
  /** 运行时。 */
  #runtime;
  /** 日志回调。 */
  #logger;
  /** 是否已预热。 */
  #ready = false;

  /**
   * @param {object} options - 选项。
   * @param {string} options.dataDir - 数据目录。
   * @param {string} options.model - 模型名。
   * @param {(message: string) => void} [options.logger] - 日志。
   * @param {string} [options.modelRoot] - 模型根目录。
   * @param {string} [options.mirrorBase] - 模型镜像根地址；空串 = 走默认 HF 逐文件源。
   */
  constructor(options) {
    this.#logger = options.logger;
    this.#runtime = new OnnxVectorRuntime({
      dataDir: options.dataDir,
      modelName: options.model,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.modelRoot === undefined ? {} : { modelRoot: options.modelRoot }),
      ...(options.mirrorBase === undefined ? {} : { mirrorBase: options.mirrorBase }),
    });
  }

  /** 模型名（纯模型名，不含后端前缀）。 */
  get modelName() {
    return this.#runtime.spec?.model ?? "";
  }

  /** 缓存隔离键（复合键，含后端）。 */
  get model() {
    return `${VECTOR_BACKEND_LOCAL_ONNX}:${this.modelName}`;
  }

  /** 向量维度。 */
  get dimensions() {
    return this.#runtime.spec?.dimensions ?? 0;
  }

  /**
   * 是否已具备发请求的条件（模型规格已知）。
   *
   * 与 HTTP 客户端的 `configured` 同义：协调器用它决定「是否该发请求」。
   * 本地后端不需要端点，只要模型名能解析出规格就算已配置。
   */
  get configured() {
    return this.#runtime.spec !== undefined;
  }

  /** 是否具备运行条件（运行时与模型都在位）。 */
  isReady() {
    return this.#runtime.isRuntimeInstalled() && this.#runtime.isModelInstalled();
  }

  /**
   * 预热（装运行时 + 拉模型 + 起子进程）。任一步失败都返回 false，
   * 调用方应降级为关键词检索，**不要**把异常抛到检索热路径。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async prepare() {
    if (this.#ready) return true;
    const spec = this.#runtime.spec;
    if (spec === undefined) {
      this.#logger?.warn("dsh-tool-registry: 本地 ONNX 后端未知的模型名，无法准备");
      return false;
    }
    // **顺序要紧**：运行时必须先于模型装好。模型下载完成后的维度自检是
    // 本地直载推理（没有 HTTP 端点可问），运行时不在位就自检不过，
    // 下载器会把「已装好」误判成 failed。
    if (!this.#runtime.isRuntimeInstalled()) {
      this.#logger?.info("dsh-tool-registry: 本地 ONNX 后端开始安装推理运行时");
      const ok = await this.#runtime.ensureRuntime();
      if (!ok) {
        this.#logger?.warn("dsh-tool-registry: 本地 ONNX 推理运行时准备失败");
        return false;
      }
    }
    if (!this.#runtime.isModelInstalled()) {
      this.#logger?.info(`dsh-tool-registry: 本地 ONNX 后端开始准备模型 ${spec.presetId}`);
      const ok = await this.#runtime.ensureModel();
      if (!ok) {
        this.#logger?.warn(`dsh-tool-registry: 本地 ONNX 模型准备失败（${spec.presetId}）`);
        return false;
      }
    }
    const warm = await this.#runtime.warmup();
    if (!warm) return false;
    this.#ready = true;
    return true;
  }

  /**
   * 对一批文本求嵌入。
   * @param {string[]} texts - 文本。
   * @param {object} [options] - 选项。
   * @param {boolean} [options.priority] - 是否插队（召回 query 用）。
   * @returns {Promise<number[][]>} 已 L2 归一化的向量。
   */
  async embed(texts, options = {}) {
    // 协调器会传 AbortSignal：取消时立刻退出，不等推理跑完。
    if (options.signal?.aborted === true) {
      const error = new Error("本地 ONNX 推理已取消");
      error.name = "AbortError";
      throw error;
    }
    // 首次调用时装载运行时与模型（协调器不感知准备过程，装载失败由本层抛错，
    // 协调器记失败并降级为关键词检索）。
    if (!this.#ready) {
      const prepared = await this.prepare();
      if (!prepared) throw new Error("本地 ONNX 推理运行时未就绪");
    }
    return this.#runtime.embed(texts, {
      ...options,
      // 本地推理不走 HTTP，没有「查询超时」这一说；用协调器的信号即可。
      timeoutMs: 120_000,
    });
  }

  /**
   * 释放推理子进程。
   * @returns {void}
   */
  dispose() {
    this.#runtime.dispose();
    this.#ready = false;
  }
}
