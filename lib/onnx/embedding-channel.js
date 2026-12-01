/**
 * 本地 ONNX 嵌入通道：管理 fork 出的推理子进程，对外提供「投文本、收向量」的接口。
 *
 * 与现有 `lib/embeddings.js`（HTTP 客户端）的区别：
 * - `lib/embeddings.js` 走 OpenAI 兼容 HTTP 端点，需要**外部服务**在跑；
 * - 本模块**自带推理**，不依赖任何外部进程、端口或 Python 环境。
 *
 * 因此插件可以有两种向量后端：
 * - `local-onnx`：自包含（本模块）——跨系统通用，装完即用；
 * - `http`：OpenAI 兼容端点（现有 `lib/embeddings.js`）——兼容已有部署。
 *
 * ## 子进程而非 worker_threads
 *
 * 参照 `dsh-prime-memory` 的实测：插件 runtime 的 sharp/libvips 与宿主 Electron 的
 * sharp/libvips 同进程加载会撞 `libvips-42.dll` 名字（OS LoadLibrary 层冲突）。
 * 子进程自带独立 DLL 表，物理隔离。
 *
 * @module dsh-tool-registry/onnx/embedding-channel
 */

import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** 子进程入口文件（相对本模块）。 */
const CHILD_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "embedding-child.cjs");

/** 默认池化口径（BGE 系官方口径）。 */
export const DEFAULT_POOLING = "cls";

/** 默认量化档位——**必须 fp32**，理由见 `embedding-child.cjs` 头部实测数据。 */
export const DEFAULT_DTYPE = "fp32";

/** 单条输入的字符上限（工具文档远小于此；用户自定义查询可能较长）。 */
export const DEFAULT_MAX_INPUT_CHARS = 5000;

/**
 * 自包含的本地 ONNX 嵌入客户端。
 */
export class LocalOnnxEmbeddings {
  /** 运行时目录（transformers 安装处）。 */
  #runtimeDir;
  /** 模型目录（本地权重）。 */
  #modelDir;
  /** 池化口径。 */
  #pooling;
  /** 量化档位。 */
  #dtype;
  /** 字符上限。 */
  #maxInputChars;
  /** 子进程句柄。 */
  #child = null;
  /** 待回执请求表（id → resolve/reject）。 */
  #pending = new Map();
  /** 自增请求 id。 */
  #nextId = 1;
  /** 子进程是否已致命退出。 */
  #fatal = null;
  /** 日志回调。 */
  #logger;
  /** 是否已 dispose。 */
  #disposed = false;

  /**
   * @param {object} options - 选项。
   * @param {string} options.runtimeDir - transformers 安装目录。
   * @param {string} options.modelDir - 本地模型目录。
   * @param {string} [options.pooling] - 池化口径。
   * @param {string} [options.dtype] - 量化档位。
   * @param {number} [options.maxInputChars] - 字符上限。
   * @param {(message: string) => void} [options.logger] - 日志。
   */
  constructor(options) {
    this.#runtimeDir = options.runtimeDir;
    this.#modelDir = options.modelDir;
    this.#pooling = options.pooling ?? DEFAULT_POOLING;
    this.#dtype = options.dtype ?? DEFAULT_DTYPE;
    this.#maxInputChars = options.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS;
    this.#logger = options.logger;
  }

  /** 模型名（用于缓存键）。 */
  get model() {
    return path.basename(this.#modelDir);
  }

  /**
   * 就绪前置条件：运行时与模型目录都在。
   * @returns {boolean} 是否具备启动条件。
   */
  canStart() {
    return existsSync(path.join(this.#runtimeDir, "node_modules", "@huggingface", "transformers", "package.json"))
      && existsSync(this.#modelDir);
  }

  /**
   * 启动子进程并做一次 warmup（加载模型）。
   *
   * warmup 可能要几十秒（ONNX 首次会话初始化），因此单独暴露，
   * 让调用方在「模型就绪」与「模型可用」之间有明确边界。
   *
   * @param {object} [options] - 选项。
   * @param {number} [options.timeoutMs] - warmup 超时（默认 120s）。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async warmup(options = {}) {
    const timeoutMs = options.timeoutMs ?? 120_000;
    if (this.#disposed) return false;
    if (this.#fatal !== null) return false;
    if (this.#child === null) {
      const cfg = {
        runtimeDir: this.#runtimeDir,
        modelDir: this.#modelDir,
        pooling: this.#pooling,
        dtype: this.#dtype,
        maxInputChars: this.#maxInputChars,
      };
      const child = fork(CHILD_SCRIPT, [], {
        env: { ...process.env, DSH_EMBED_CFG: JSON.stringify(cfg) },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      this.#child = child;
      child.on("message", (msg) => this.#onMessage(msg));
      child.on("exit", (code, signal) => this.#onExit(code, signal));
      child.on("error", (error) => {
        this.#logger?.warn(`dsh-tool-registry: ONNX 子进程错误：${error?.message ?? String(error)}`);
        this.#onExit(null, null);
      });
      child.stderr?.on("data", (chunk) => {
        const text = String(chunk).trim();
        if (text.length > 0) this.#logger?.warn(`dsh-tool-registry: ONNX 子进程 stderr：${text.slice(0, 300)}`);
      });
    }
    try {
      const reply = await this.#send({ type: "warmup" }, timeoutMs);
      return reply.ok === true;
    } catch (error) {
      this.#logger?.warn(`dsh-tool-registry: ONNX 运行时预热失败：${error?.message ?? String(error)}`);
      return false;
    }
  }

  /**
   * 对一批文本求嵌入。
   * @param {string[]} texts - 文本。
   * @param {object} [options] - 选项。
   * @param {boolean} [options.priority] - 是否插队（召回 query 用）。
   * @param {number} [options.timeoutMs] - 超时。
   * @returns {Promise<number[][]>} 向量数组（已 L2 归一化）。
   */
  async embed(texts, options = {}) {
    const timeoutMs = options.timeoutMs ?? 60_000;
    if (!Array.isArray(texts) || texts.length === 0) return [];
    if (this.#disposed) throw new Error("ONNX 嵌入通道已释放");
    if (this.#fatal !== null) throw new Error(`ONNX 推理子进程已退出：${this.#fatal}`);
    if (this.#child === null) throw new Error("ONNX 推理子进程未启动");
    const reply = await this.#send(
      { type: "embed", texts, priority: options.priority === true },
      timeoutMs,
    );
    if (reply.ok !== true) throw new Error(`ONNX 推理失败（${reply.stage ?? "unknown"}）：${reply.error ?? "未知错误"}`);
    const vectors = reply.vectors;
    if (!Array.isArray(vectors)) throw new Error("ONNX 推理返回缺少 vectors");
    return vectors;
  }

  /**
   * 释放子进程。
   * @returns {void}
   */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const [, entry] of this.#pending) {
      entry.reject(new Error("ONNX 嵌入通道已释放"));
    }
    this.#pending.clear();
    if (this.#child !== null) {
      try {
        this.#child.kill();
      } catch {
        /* 子进程可能已退出 */
      }
      this.#child = null;
    }
  }

  /**
   * 发一条请求并等回执。
   * @param {object} payload - 请求体（不含 id）。
   * @param {number} timeoutMs - 超时。
   * @returns {Promise<object>} 回执。
   */
  #send(payload, timeoutMs) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`ONNX 推理超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.#child?.send({ id, ...payload });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  /**
   * 处理子进程消息。
   * @param {object} msg - 消息。
   * @returns {void}
   */
  #onMessage(msg) {
    if (msg === null || typeof msg !== "object") return;
    if (msg.type === "fatal") {
      this.#fatal = String(msg.error ?? "未知致命错误");
      for (const [, entry] of this.#pending) entry.reject(new Error(this.#fatal));
      this.#pending.clear();
      return;
    }
    if (msg.type === "embedProgress") return;
    const entry = this.#pending.get(msg.id);
    if (entry === undefined) return;
    this.#pending.delete(msg.id);
    entry.resolve(msg);
  }

  /**
   * 处理子进程退出：拒绝所有在途请求。
   * @param {number|null} code - 退出码。
   * @param {string|null} signal - 终止信号。
   * @returns {void}
   */
  #onExit(code, signal) {
    this.#child = null;
    const reason = `ONNX 推理子进程已退出（code=${code ?? "null"} signal=${signal ?? "null"}）`;
    if (this.#fatal === null) this.#fatal = reason;
    for (const [, entry] of this.#pending) entry.reject(new Error(reason));
    this.#pending.clear();
  }
}
