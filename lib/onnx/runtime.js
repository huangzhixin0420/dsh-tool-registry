/**
 * 自包含 ONNX 向量运行时：把「权重下载 → 推理运行时安装 → 推理子进程」
 * 三件事串成一个可生命周期管理的对象。
 *
 * ## 与 HTTP 路线的分工
 *
 * - HTTP 路线（`lib/embeddings.js`）：向 `{vectorBaseURL}/embeddings` 发请求，
 *   需要用户自己跑一个 OpenAI 兼容服务（本机是 hermes 代理，端口 18888）。
 * - ONNX 路线（本模块）：**插件自带推理**，不依赖任何外部进程、端口或 Python 环境。
 *
 * 两条路线共用同一套向量缓存与检索逻辑（`lib/vector-index.js` /
 * `lib/vector-search.js`），因此切换后端不需要改检索代码。
 *
 * ## 生命周期
 *
 * 1. `ensureRuntime()`：确保 transformers 运行时已安装（首次会下载并安装 npm 包）；
 * 2. `ensureModel()`：确保目标模型权重已下载（走现有 `ModelDownloadManager`，
 *    复用其断点续传 + SHA-256 + 原子发布）；
 * 3. `warmup()`：起推理子进程并加载模型（ONNX 首次会话初始化较慢）。
 *
 * 任何一步失败都**不抛给检索热路径**——调用方应降级为关键词检索。
 *
 * @module dsh-tool-registry/onnx/runtime
 */

import * as path from "node:path";
import { existsSync, statSync } from "node:fs";
import { ModelDownloadManager } from "../model-downloader.js";
import { createMirrorSource } from "./mirror-source.js";
import { normalizeMirrorBase } from "../vector-config.js";
import {
  ONNX_MODEL_SPECS,
  findOnnxModelSpec,
  onnxTotalBytes,
  resolveOnnxModelRoot,
} from "./model-manifest.js";
import { RuntimeInstaller, PINNED_TRANSFORMERS_VERSION } from "./runtime-installer.js";
import { LocalOnnxEmbeddings } from "./embedding-channel.js";

/**
 * 自包含 ONNX 向量运行时。
 */
export class OnnxVectorRuntime {
  /** 数据目录（缓存与运行时的根）。 */
  #dataDir;
  /** 模型名（决定用哪个 preset 规格）。 */
  #modelName;
  /** 日志回调。 */
  #logger;
  /** 权重下载器。 */
  #downloader;
  /** 运行时安装器。 */
  #installer;
  /** 推理通道（惰性创建）。 */
  #channel = null;
  /** 推理子进程是否已 warmup。 */
  #warmed = false;
  /** 规格（按 modelName 解析）。 */
  #spec;
  /** 模型根目录（下载器与路径解析共用同一个值，不能各算各的）。 */
  #modelRoot;
  /** 归一后的镜像根地址（空串 = 走默认 HF 逐文件源）。 */
  #mirrorBase = "";

  /**
   * @param {object} options - 选项。
   * @param {string} options.dataDir - 数据目录。
   * @param {string} options.modelName - 模型名（对应 ONNX preset 的 `model` 字段）。
   * @param {(message: string) => void} [options.logger] - 日志。
   * @param {string} [options.modelRoot] - 模型根目录（默认 `~/models`）。
   * @param {string} [options.mirrorBase] - 模型镜像根地址；空串/非法 = 走默认 HF
   *   逐文件下载（既有行为逐字不变）。
   * @param {Function} [options.fetch] - fetch 实现（测试注入）。
   */
  constructor(options) {
    this.#dataDir = options.dataDir;
    this.#modelName = options.modelName;
    this.#logger = options.logger;
    this.#modelRoot = options.modelRoot ?? resolveOnnxModelRoot();
    this.#spec = this.#resolveSpec(options.modelName);
    // 镜像源：**默认空串 = 不启用**，此时下载器完全走既有的逐文件 HF 路径。
    // 归一在这里再做一次：调用方可能直接构造 runtime（不经 readVectorConfig）。
    const mirrorBase = normalizeMirrorBase(options.mirrorBase);
    const mirror = mirrorBase.length === 0 ? null : createMirrorSource({ base: mirrorBase });
    this.#mirrorBase = mirrorBase;
    this.#downloader = new ModelDownloadManager({
      specs: ONNX_MODEL_SPECS,
      root: this.#modelRoot,
      logger: options.logger,
      // **本地校验**：默认实现会请求 HTTP 端点做维度自检，ONNX 路线没有端点，
      // 必然失败并把「已装好」误判成 failed。改成「本地直载 + 维度核对」。
      validate: (presetId) => this.#validateLocally(presetId),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(mirror === null ? {} : { mirror }),
    });
    this.#installer = new RuntimeInstaller(this.#dataDir, PINNED_TRANSFORMERS_VERSION, {
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
  }

  /**
   * 按模型名找 ONNX 规格。
   * @param {string} modelName - 模型名。
   * @returns {object|undefined} 规格。
   */
  #resolveSpec(modelName) {
    for (const spec of Object.values(ONNX_MODEL_SPECS)) {
      if (spec.model === modelName) return spec;
    }
    return findOnnxModelSpec(modelName);
  }

  /** 规格（未解析到时 undefined）。 */
  get spec() {
    return this.#spec;
  }

  /** 模型目录绝对路径。 */
  get modelDir() {
    if (this.#spec === undefined) return "";
    return path.join(this.#modelRoot, this.#spec.target);
  }

  /** 运行时目录绝对路径。 */
  get runtimeDir() {
    return this.#installer.runtimeDir;
  }

  /** 归一后的镜像根地址；空串表示走默认 HF 逐文件源。 */
  get mirrorBase() {
    return this.#mirrorBase;
  }

  /**
   * 模型是否已就位。
   *
   * 按清单文件的**存在 + 尺寸**判断，不做哈希（大文件哈希太贵）。尺寸不符
   * 说明是半截文件——这正是断点续传中断的残留状态，必须当成未就位，
   * 否则会把坏权重交给 onnxruntime（报错难懂）。
   */
  isModelInstalled() {
    if (this.#spec === undefined) return false;
    const root = this.modelDir;
    return this.#spec.files.every((file) => {
      const full = path.join(root, file.path);
      if (!existsSync(full)) return false;
      try {
        return statSync(full).size === file.size;
      } catch {
        return false;
      }
    });
  }

  /** 运行时是否已安装。 */
  isRuntimeInstalled() {
    return this.#installer.runtimeDir.length > 0 && existsSync(
      path.join(this.#installer.runtimeDir, "node_modules", "@huggingface", "transformers", "package.json"),
    );
  }

  /**
   * 模型安装状态快照（供设置页展示）。
   * @returns {Promise<object>} 状态。
   */
  async modelStatus() {
    if (this.#spec === undefined) {
      return { presetId: "", state: "unknown", installed: false, totalBytes: 0, downloadedBytes: 0 };
    }
    const snapshot = await this.#downloader.status(this.#spec.presetId);
    return { ...snapshot, totalBytes: onnxTotalBytes(this.#spec) };
  }

  /**
   * 本地维度自检：直接加载 ONNX 权重跑一次推理，核对输出维度。
   *
   * **不请求任何 HTTP 端点**——ONNX 路线没有外部服务可问，HTTP 自检在这里
   * 必然失败（"当前没有配置 vectorBaseURL"），并把已装好的模型误判成 failed。
   *
   * @param {string} presetId - 模型预设 id。
   * @returns {Promise<object>} 校验结果。
   */
  async #validateLocally(presetId) {
    const spec = findOnnxModelSpec(presetId);
    if (spec === undefined) throw new Error("未知 ONNX 模型预设");
    if (!this.isModelInstalled()) throw new Error("模型权重尚未就位");
    if (!this.isRuntimeInstalled()) throw new Error("推理运行时尚未安装");
    const channel = new LocalOnnxEmbeddings({
      runtimeDir: this.runtimeDir,
      modelDir: this.modelDir,
      pooling: spec.pooling,
      dtype: "fp32",
      ...(this.#logger === undefined ? {} : { logger: this.#logger }),
    });
    try {
      const ready = await channel.warmup({ timeoutMs: 180_000 });
      if (!ready) throw new Error("推理子进程预热失败");
      const vectors = await channel.embed(["tool-registry onnx model check"]);
      const dimension = Array.isArray(vectors[0]) ? vectors[0].length : 0;
      if (dimension !== spec.dimensions) {
        throw new Error(`维度自检返回 ${dimension} 维，期望 ${spec.dimensions}`);
      }
      return { ok: true, model: spec.model, dimensions: dimension, baseURL: "local-onnx" };
    } finally {
      channel.dispose();
    }
  }

  /**
   * 确保推理运行时已安装（首次会下载并安装 npm 依赖）。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async ensureRuntime() {
    try {
      return await this.#installer.ensure();
    } catch (error) {
      this.#logger?.warn(`dsh-tool-registry: ONNX 运行时安装异常：${error?.message ?? String(error)}`);
      return false;
    }
  }

  /**
   * 确保模型权重已下载（走现有下载器：断点续传 + SHA-256 + 原子发布）。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async ensureModel() {
    if (this.#spec === undefined) {
      this.#logger?.warn("dsh-tool-registry: 未知的 ONNX 模型名，无法准备权重");
      return false;
    }
    try {
      await this.#downloader.start(this.#spec.presetId);
      await this.#downloader.whenIdle();
      const state = await this.#downloader.status(this.#spec.presetId);
      if (state?.state !== "installed") {
        this.#logger?.warn(
          `dsh-tool-registry: ONNX 模型未就位（state=${state?.state ?? "unknown"}）：${state?.error ?? ""}`,
        );
        return false;
      }
      return this.isModelInstalled();
    } catch (error) {
      this.#logger?.warn(`dsh-tool-registry: ONNX 模型下载失败：${error?.message ?? String(error)}`);
      return false;
    }
  }

  /**
   * 预热推理（起子进程 + 加载模型）。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async warmup() {
    if (this.#warmed) return true;
    if (this.#spec === undefined) return false;
    if (!this.isModelInstalled()) {
      this.#logger?.warn("dsh-tool-registry: ONNX 模型权重未就位，跳过预热");
      return false;
    }
    if (!(await this.ensureRuntime())) {
      this.#logger?.warn("dsh-tool-registry: ONNX 推理运行时就位失败，跳过预热");
      return false;
    }
    const channel = new LocalOnnxEmbeddings({
      runtimeDir: this.runtimeDir,
      modelDir: this.modelDir,
      pooling: this.#spec.pooling,
      dtype: "fp32",
      ...(this.#logger === undefined ? {} : { logger: this.#logger }),
    });
    if (!channel.canStart()) {
      this.#logger?.warn("dsh-tool-registry: ONNX 推理条件不满足（运行时或模型目录缺失）");
      return false;
    }
    const ok = await channel.warmup({ timeoutMs: 180_000 });
    if (!ok) {
      channel.dispose();
      return false;
    }
    this.#channel = channel;
    this.#warmed = true;
    return true;
  }

  /**
   * 对一批文本求嵌入。
   * @param {string[]} texts - 文本。
   * @param {object} [options] - 选项。
   * @param {boolean} [options.priority] - 是否插队。
   * @returns {Promise<number[][]>} 向量数组。
   */
  async embed(texts, options = {}) {
    if (this.#channel === null) {
      const ok = await this.warmup();
      if (!ok) throw new Error("ONNX 推理运行时未就绪");
    }
    return this.#channel.embed(texts, options);
  }

  /**
   * 释放推理子进程。
   * @returns {void}
   */
  dispose() {
    this.#channel?.dispose();
    this.#channel = null;
    this.#warmed = false;
  }
}
