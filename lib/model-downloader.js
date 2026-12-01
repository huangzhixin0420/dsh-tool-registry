/**
 * 本地 embedding 模型的下载/安装状态机。
 *
 * 0.7.0 的下载只由 UI 显式点击触发；服务端 API 只接受内置 preset id，URL/路径
 * 完全来自 `lib/model-manifest.js` 的固定 revision 清单。下载器不依赖任何云端
 * 推理：HTTP 只读 Hugging Face 镜像的模型文件，完成后可选调用当前本地
 * OpenAI 兼容 `/embeddings` 做维度自检。
 *
 * 关键不变量：
 * - 同一时刻最多一个下载任务（全局单飞）；同一个模型重复 start 返回当前快照；
 * - 目标目录已存在时绝不覆盖/删除：合法模型直接识别，非法目录明确报错；
 * - 每个文件写 `<file>.part`，支持 Range 断点续传；服务端忽略 Range 时安全
 *   重下该临时文件；完成后校验大小 + SHA-256；
 * - 所有文件成功后才把同级临时目录原子 rename 成目标目录；
 * - 取消/失败保留 `.part`，重启后再次 start 会从临时文件续传，不会假成功；
 * - 状态快照只含可序列化数字/字符串/布尔值。
 *
 * ## 可选镜像源（`options.mirror`）
 *
 * 传了 `mirror`（`{url(spec), unpack(ctx)}`）时改为**单包**流程：先按
 * `<镜像根>/<presetId>.tar.gz` 下整包（同样 Range 续传 + `.part`），再交给镜像源
 * 流式解包并**逐文件核对清单 SHA-256**，之后仍走同一套「写安装 manifest →
 * 原子 rename → 维度自检」。不传时逐文件路径**逐字不变**。
 *
 * @module dsh-tool-registry/model-downloader
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  INSTALL_MANIFEST_NAME,
  MODEL_MANIFEST_VERSION,
  MODEL_SPECS,
  fileURL,
  findModelSpec,
  installManifest,
  resolveModelRoot,
  totalBytes,
} from "./model-manifest.js";

/** 每文件完成后的哈希缓冲（流式，不把大文件读进内存）。 */
const HASH_CHUNK_BYTES = 1024 * 1024;

/** 进度速度的平滑窗口。 */
const SPEED_WINDOW_MS = 1000;

/** 镜像路线的归档文件名（临时目录内，发布前必须删掉）。 */
const MIRROR_ARCHIVE_FILE = ".tool-registry-mirror.tar.gz";

/** 大文件下载的最大尝试次数（连接中断后从 .part 续传）。 */
const DOWNLOAD_MAX_ATTEMPTS = 6;

/** 重试退避基数（毫秒），按尝试次数线性放大。 */
const DOWNLOAD_RETRY_BACKOFF_MS = 1500;

/**
 * 镜像路线进度分段：下载归档占 0–90%，解包与逐文件校验占 90–99%。
 *
 * 两段的「总量」不同量纲（归档 55 MB vs 清单 96 MB），不能再用
 * `已下载/总字节` 反推百分比，否则进度条会先冲到 100% 再退回去。
 */
const MIRROR_DOWNLOAD_SHARE = 90;

/** 下载器错误：`code` 供 API 映射 HTTP 状态。 */
export class ModelDownloadError extends Error {
  /**
   * @param {string} message 可展示给用户的错误。
   * @param {{code?: string, status?: number}} [options] 错误码。
   */
  constructor(message, options = {}) {
    super(message);
    this.name = "ModelDownloadError";
    this.code = options.code ?? "model-error";
    this.status = options.status ?? 500;
  }
}

/** 把路径限制在根目录内，拒绝绝对路径/`..`/NUL。 */
function assertRelativeFile(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\0")) {
    throw new ModelDownloadError("模型清单包含非法文件路径", { code: "bad-manifest", status: 400 });
  }
  if (path.isAbsolute(filePath)) {
    throw new ModelDownloadError("模型清单不允许绝对路径", { code: "bad-manifest", status: 400 });
  }
  const normalized = path.normalize(filePath);
  if (normalized === "." || normalized.startsWith("..") || normalized.split(path.sep).includes("..")) {
    throw new ModelDownloadError("模型清单包含路径穿越", { code: "bad-manifest", status: 400 });
  }
  return normalized;
}

/** 路径是否位于目录内（含根目录本身）。 */
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** 安全 stat：不存在返回 undefined；不是普通文件返回非法信息。 */
async function statFile(file) {
  try {
    return await fsp.lstat(file);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** 消费文件流并计算 SHA-256。 */
async function hashFile(file) {
  const hash = createHash("sha256");
  const stream = fs.createReadStream(file, { highWaterMark: HASH_CHUNK_BYTES });
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

/** 人类可读错误（不夹带响应体/密钥）。 */
function errorMessage(error) {
  const raw = typeof error?.message === "string" ? error.message : String(error);
  return raw.replace(/\s+/gu, " ").slice(0, 300);
}

/** 状态快照的稳定默认值。 */
function emptySnapshot(spec) {
  return {
    presetId: spec.presetId,
    model: spec.model,
    dimensions: spec.dimensions,
    download: true,
    state: "not-installed",
    installed: false,
    downloadedBytes: 0,
    totalBytes: totalBytes(spec),
    percent: 0,
    speedBytesPerSecond: 0,
    error: "",
    validation: null,
    updatedAt: Date.now(),
    target: spec.target,
    preinstalled: spec.preinstalled === true,
  };
}

/**
 * 模型下载管理器。
 */

/**
 * 判断错误是否为「镜像源没有该模型的资产」（HTTP 404）。
 * 命中时调用方会自动回退到 Hugging Face 官方源。
 * @param {unknown} error 抛出的错误。
 * @returns {boolean} 是否为镜像资产缺失。
 */
function isMirrorAssetMissing(error) {
  if (!error || typeof error !== "object") return false;
  const code = typeof error.code === "string" ? error.code : "";
  if (code === "download-http") {
    const status = Number(error.status);
    // 下载器把上游 HTTP 状态包在 message 里（`下载镜像包失败：HTTP 404`）。
    return status === 502 && /HTTP\s+404/u.test(String(error.message ?? ""));
  }
  return false;
}


/**
 * 判断错误是否为「连接类网络错误」——这类错误重试有意义（能从 .part 续传）。
 * 典型来源：代理 fake-ip 链路中断（EADDRNOTAVAIL）、连接重置（ECONNRESET）、
 * undici 的 `terminated`。协议级错误（HTTP 4xx/5xx、哈希不符）不在此列。
 * @param {unknown} error 抛出的错误。
 * @returns {boolean} 是否可重试。
 */
function isRetryableNetworkError(error) {
  if (!error || typeof error !== "object") return false;
  // 协议级/校验类错误明确不可重试。
  if (typeof error.code === "string" && error.code.startsWith("download-http")) return false;
  if (typeof error.code === "string" && error.code === "hash-mismatch") return false;
  const cause = error.cause ?? null;
  const causeCode = cause && typeof cause.code === "string" ? cause.code : "";
  const messages = [String(error.message ?? ""), String(cause?.message ?? "")].join(" ");
  if (/terminated/iu.test(messages)) return true;
  if (/EADDRNOTAVAIL|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_/u.test(causeCode + " " + messages)) {
    return true;
  }
  return false;
}

export class ModelDownloadManager {
  #root;
  #fetch;
  #now;
  #logger;
  #baseURL;
  #timeoutMs;
  #validateImpl;
  #specs;
  #mirror;
  #states = new Map();
  #tasks = new Map();
  #activeId = "";
  #disposed = false;
  #idleWaiters = [];

  /**
   * @param {object} [options] 选项。
   * @param {string} [options.root] 模型根目录；默认 `TOOL_REGISTRY_MODEL_ROOT` 或 `~/models`。
   * @param {Function} [options.fetch] fetch 实现（测试注入；生产用全局 fetch）。
   * @param {Function} [options.now] 时钟（测试注入）。
   * @param {{warn?: Function}} [options.logger] 插件日志。
   * @param {string} [options.baseURL] 当前向量服务基址（维度自检用）。
   * @param {number} [options.timeoutMs] 维度自检超时。
   * @param {Function} [options.validate] 维度自检实现；测试注入，参数为 presetId。
   * @param {Record<string, object>} [options.specs] 规格表（测试注入；生产不传）。
   * @param {{url: Function, unpack: Function}} [options.mirror] 镜像源：给了就改走
   *   「单包 tar.gz + 解包」，不给则维持逐文件下载（**默认路径逐字不变**）。
   */
  constructor(options = {}) {
    this.#root = path.resolve(options.root ?? resolveModelRoot());
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = typeof options.now === "function" ? options.now : Date.now;
    this.#logger = options.logger ?? null;
    this.#baseURL = typeof options.baseURL === "string" ? options.baseURL.replace(/\/+$/u, "") : "";
    this.#timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000;
    this.#validateImpl = typeof options.validate === "function" ? options.validate : null;
    this.#specs = options.specs ?? MODEL_SPECS;
    this.#mirror = options.mirror ?? null;
    for (const spec of Object.values(this.#specs)) {
      if (spec !== null && typeof spec === "object") this.#assertSpec(spec);
    }
  }

  /** 目标根目录（只读，测试/观测用）。 */
  get root() {
    return this.#root;
  }

  /** 当前活动任务 id；空闲为空串。 */
  get activeId() {
    return this.#activeId;
  }

  /** 校验 manifest 结构（构造与 start 都调用）。 */
  #assertSpec(spec) {
    if (typeof spec.target !== "string" || spec.target.length === 0 || spec.target.includes("\0") || path.isAbsolute(spec.target)) {
      throw new ModelDownloadError("模型目标目录名非法", { code: "bad-manifest", status: 500 });
    }
    if (spec.target.split(/[\\/]/u).includes("..")) {
      throw new ModelDownloadError("模型目标目录包含路径穿越", { code: "bad-manifest", status: 500 });
    }
    const seen = new Set();
    for (const file of Array.isArray(spec.files) ? spec.files : []) {
      const normalized = assertRelativeFile(file.path);
      if (seen.has(normalized)) throw new ModelDownloadError("模型清单文件重复", { code: "bad-manifest", status: 500 });
      seen.add(normalized);
      if (!Number.isSafeInteger(file.size) || file.size < 0) {
        throw new ModelDownloadError("模型清单文件大小非法", { code: "bad-manifest", status: 500 });
      }
      if (typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(file.sha256)) {
        throw new ModelDownloadError("模型清单 SHA-256 非法", { code: "bad-manifest", status: 500 });
      }
    }
    if (!Array.isArray(spec.files) || spec.files.length === 0) {
      throw new ModelDownloadError("模型清单为空", { code: "bad-manifest", status: 500 });
    }
  }

  /** 取规格（测试注入的 specs 也走这里）。 */
  #spec(presetId) {
    if (typeof presetId !== "string") return undefined;
    return Object.hasOwn(this.#specs, presetId) ? this.#specs[presetId] : undefined;
  }

  /** 目标目录绝对路径。 */
  #target(spec) {
    const target = path.resolve(this.#root, spec.target);
    if (!inside(this.#root, target)) {
      throw new ModelDownloadError("模型目标目录越界", { code: "bad-manifest", status: 500 });
    }
    return target;
  }

  /** 临时目录与目标同级。 */
  #tempDir(spec) {
    return `${this.#target(spec)}.partial`;
  }

  /** 安装 manifest 路径。 */
  #installManifestPath(target) {
    return path.join(target, INSTALL_MANIFEST_NAME);
  }

  /** 检查目录是否为合法模型；默认只 stat 尺寸，不 hash 大文件。 */
  async #validModelDir(spec, target) {
    const info = await statFile(target);
    if (info === undefined || !info.isDirectory() || info.isSymbolicLink()) return false;
    const manifestFile = this.#installManifestPath(target);
    let declared = null;
    try {
      const parsed = JSON.parse(await fsp.readFile(manifestFile, "utf8"));
      if (parsed?.schema === MODEL_MANIFEST_VERSION && parsed.presetId === spec.presetId && parsed.revision === spec.revision) {
        declared = new Map(parsed.files.map((file) => [file.path, file]));
      }
    } catch {
      declared = null;
    }
    if (declared !== null) {
      for (const file of spec.files) {
        const item = declared.get(file.path);
        if (item === undefined || item.size !== file.size) return false;
        const stat = await statFile(path.join(target, assertRelativeFile(file.path)));
        if (stat === undefined || !stat.isFile() || stat.size !== file.size) return false;
      }
      return true;
    }
    // 旧模型/手工目录：按必需文件 + 尺寸识别，不读 2GB 内容。
    for (const file of spec.files) {
      const stat = await statFile(path.join(target, assertRelativeFile(file.path)));
      if (stat === undefined || !stat.isFile() || stat.size !== file.size) return false;
    }
    return true;
  }

  /** 临时目录里已完成/未完成字节数（只 stat，不 hash）。 */
  async #partialBytes(spec) {
    const temp = this.#tempDir(spec);
    let bytes = 0;
    for (const file of spec.files) {
      const finalFile = path.join(temp, assertRelativeFile(file.path));
      const partFile = `${finalFile}.part`;
      const finalStat = await statFile(finalFile);
      if (finalStat?.isFile()) bytes += Math.min(finalStat.size, file.size);
      const partStat = await statFile(partFile);
      if (partStat?.isFile()) bytes += Math.min(partStat.size, file.size);
    }
    return Math.min(bytes, totalBytes(spec));
  }

  /** 读取目标是否已存在（不 follow symlink）。 */
  async #targetExists(spec) {
    return (await statFile(this.#target(spec))) !== undefined;
  }

  /** 状态快照（基于内存 + 磁盘，不 hash 大文件）。 */
  async #snapshot(spec) {
    const existing = this.#states.get(spec.presetId);
    if (existing !== undefined) return { ...existing, updatedAt: existing.updatedAt ?? this.#now() };
    const snapshot = emptySnapshot(spec);
    const target = this.#target(spec);
    if (await this.#validModelDir(spec, target)) {
      return { ...snapshot, state: "installed", installed: true, downloadedBytes: snapshot.totalBytes, percent: 100, updatedAt: this.#now() };
    }
    if (await this.#targetExists(spec)) {
      return {
        ...snapshot,
        state: "failed",
        error: "目标目录已存在，但不是该清单的合法模型；为避免覆盖，请先手工处理该目录",
        updatedAt: this.#now(),
      };
    }
    const partial = await this.#partialBytes(spec);
    return {
      ...snapshot,
      downloadedBytes: partial,
      percent: snapshot.totalBytes > 0 ? Math.min(100, Math.round((partial / snapshot.totalBytes) * 100)) : 0,
      updatedAt: this.#now(),
    };
  }

  /** 更新内存状态并发布。 */
  #setState(spec, patch) {
    const previous = this.#states.get(spec.presetId) ?? emptySnapshot(spec);
    const next = { ...previous, ...patch, presetId: spec.presetId, updatedAt: this.#now() };
    if (typeof patch.percent === "number" && Number.isFinite(patch.percent)) {
      // 镜像路线显式给百分比：下载与解包两段的总量不同量纲，不能由字节比反推。
      next.percent = Math.max(0, Math.min(100, Math.round(patch.percent)));
    } else if (typeof next.totalBytes === "number" && next.totalBytes > 0) {
      next.percent = Math.max(0, Math.min(100, Math.round((next.downloadedBytes / next.totalBytes) * 100)));
    }
    this.#states.set(spec.presetId, next);
    return next;
  }

  /** 所有内置预设的快照（按 manifest 顺序）。 */
  async statuses() {
    const list = [];
    for (const spec of Object.values(this.#specs)) {
      list.push(await this.#snapshot(spec));
    }
    return list;
  }

  /** 单个预设快照；非内置 id 返回 undefined。 */
  async status(presetId) {
    const spec = this.#spec(presetId);
    return spec === undefined ? undefined : this.#snapshot(spec);
  }

  /** 参数校验：只允许内置 preset id。 */
  #requireSpec(presetId) {
    const spec = this.#spec(presetId);
    if (spec === undefined) {
      throw new ModelDownloadError("未知模型预设；只允许内置 preset id", { code: "unknown-preset", status: 400 });
    }
    this.#assertSpec(spec);
    return spec;
  }

  /**
   * 启动下载（或返回已安装/当前任务快照）。
   * @param {unknown} presetId 内置 preset id。
   * @returns {Promise<object>} 状态快照。
   */
  async start(presetId) {
    if (this.#disposed) throw new ModelDownloadError("下载器已释放", { code: "disposed", status: 503 });
    const spec = this.#requireSpec(presetId);
    if (typeof this.#fetch !== "function") {
      throw new ModelDownloadError("当前运行环境没有 fetch，无法下载模型", { code: "no-fetch", status: 500 });
    }
    const current = this.#tasks.get(spec.presetId);
    if (current !== undefined) return this.#snapshot(spec);
    if (this.#activeId !== "") {
      throw new ModelDownloadError("已有另一个模型正在下载；一次只允许一个下载任务", { code: "download-busy", status: 409 });
    }
    const target = this.#target(spec);
    if (await this.#validModelDir(spec, target)) {
      return this.#setState(spec, { state: "installed", installed: true, downloadedBytes: totalBytes(spec), percent: 100, error: "", validation: this.#states.get(spec.presetId)?.validation ?? null });
    }
    if (await this.#targetExists(spec)) {
      const snapshot = this.#setState(spec, {
        state: "failed",
        installed: false,
        error: "目标目录已存在，但不是该清单的合法模型；为避免覆盖，请先手工处理该目录",
        downloadedBytes: 0,
      });
      throw new ModelDownloadError(snapshot.error, { code: "target-exists", status: 409 });
    }
    const controller = new AbortController();
    const task = {
      controller,
      startedAt: this.#now(),
      lastAt: this.#now(),
      lastBytes: 0,
      speed: 0,
      currentFile: "",
      promise: null,
    };
    this.#tasks.set(spec.presetId, task);
    this.#activeId = spec.presetId;
    const partial = await this.#partialBytes(spec);
    // 镜像路线的「已下载字节」是**归档包**字节数，与清单原始权重总量不是同一
    // 量纲（bge-m3：归档 1.33 GB vs 权重 2.28 GB）。在这里按清单口径算百分比
    // 会让进度显示失真——起始就报 63% 而实际才下了归档的 63%。
    // ⇒ 镜像路线不在这里预设百分比，交给路线自己按归档口径给。
    const mirrorRoute = this.#mirror !== null;
    this.#setState(spec, {
      state: "downloading",
      installed: false,
      downloadedBytes: partial,
      ...(mirrorRoute ? {
        // 归档总大小要等响应头才知道，先清零（别拿清单口径冒充）。
        totalBytes: 0,
      } : {
        percent: totalBytes(spec) > 0 ? Math.round((partial / totalBytes(spec)) * 100) : 0,
      }),
      speedBytesPerSecond: 0,
      error: "",
      validation: null,
    });
    task.promise = this.#run(spec, task).catch((error) => {
      const message = errorMessage(error);
      const aborted = controller.signal.aborted || error?.name === "AbortError";
      this.#setState(spec, {
        state: aborted ? "cancelled" : "failed",
        installed: false,
        speedBytesPerSecond: 0,
        error: aborted ? "下载已取消；临时文件保留，可重试续传" : message,
      });
      if (!aborted) this.#warn("模型下载失败", `${spec.presetId}：${message}`);
    }).finally(() => {
      this.#tasks.delete(spec.presetId);
      if (this.#activeId === spec.presetId) this.#activeId = "";
      this.#flushIdle();
    });
    return this.#snapshot(spec);
  }

  /** 取消当前下载（保留临时文件）。 */
  async cancel(presetId) {
    const spec = this.#spec(presetId);
    if (spec === undefined) throw new ModelDownloadError("未知模型预设；只允许内置 preset id", { code: "unknown-preset", status: 400 });
    const task = this.#tasks.get(spec.presetId);
    if (task === undefined) return this.#snapshot(spec);
    task.controller.abort();
    this.#setState(spec, { speedBytesPerSecond: 0 });
    try { await task.promise; } catch { /* 状态由任务收尾写入 */ }
    return this.#snapshot(spec);
  }

  /** 从目标目录读取/更新状态，验证前调用。 */
  async #ensureInstalled(spec) {
    const snapshot = await this.#snapshot(spec);
    if (!snapshot.installed) {
      throw new ModelDownloadError("模型尚未安装完成，不能启用", { code: "not-installed", status: 409 });
    }
    return snapshot;
  }

  /** 默认维度自检：请求当前本地 OpenAI 兼容服务一次最小 embedding。 */
  async #defaultValidate(presetId) {
    const spec = this.#spec(presetId);
    if (spec === undefined) throw new ModelDownloadError("未知模型预设", { code: "unknown-preset", status: 400 });
    if (this.#baseURL.length === 0) {
      throw new ModelDownloadError("当前没有配置 vectorBaseURL，无法做 embedding 维度自检", { code: "no-base-url", status: 409 });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(`${this.#baseURL}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: spec.model, input: ["tool-registry model check"] }),
        signal: controller.signal,
      });
      if (!response.ok) throw new ModelDownloadError(`维度自检返回 HTTP ${response.status}`, { code: "validate-http", status: 502 });
      const payload = await response.json();
      if (payload?.model !== spec.model) {
        throw new ModelDownloadError(`维度自检响应 model=${String(payload?.model)}，期望 ${spec.model}`, { code: "validate-model", status: 502 });
      }
      const vector = payload?.data?.[0]?.embedding;
      if (!Array.isArray(vector) || vector.length !== spec.dimensions) {
        throw new ModelDownloadError(`维度自检返回 ${Array.isArray(vector) ? vector.length : "非数组"} 维，期望 ${spec.dimensions}`, { code: "validate-dimension", status: 502 });
      }
      return { ok: true, model: spec.model, dimensions: spec.dimensions, baseURL: this.#baseURL };
    } catch (error) {
      if (error instanceof ModelDownloadError) throw error;
      if (controller.signal.aborted) throw new ModelDownloadError(`维度自检超时（${this.#timeoutMs}ms）`, { code: "validate-timeout", status: 504 });
      throw new ModelDownloadError(`维度自检失败：${errorMessage(error)}`, { code: "validate-failed", status: 502 });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 对已安装模型做真实 embedding 维度自检。任何异常都返回 `{ok:false}` 并写状态。
   * @param {unknown} presetId 内置预设 id。
   * @returns {Promise<{ok:boolean,presetId:string,model?:string,dimensions?:number,baseURL?:string,error?:string}>}
   */
  async validate(presetId) {
    const spec = this.#requireSpec(presetId);
    try {
      await this.#ensureInstalled(spec);
      const result = this.#validateImpl !== null
        ? await this.#validateImpl(spec.presetId)
        : await this.#defaultValidate(spec.presetId);
      const validation = {
        ok: result?.ok !== false,
        model: result?.model ?? spec.model,
        dimensions: result?.dimensions ?? spec.dimensions,
        baseURL: result?.baseURL ?? this.#baseURL,
        checkedAt: this.#now(),
      };
      if (validation.ok !== true) {
        throw new ModelDownloadError(`维度自检失败：${result?.error ?? "服务返回不通过"}`, { code: "validate-failed", status: 502 });
      }
      if (validation.dimensions !== spec.dimensions) {
        throw new ModelDownloadError(`维度自检返回 ${validation.dimensions} 维，期望 ${spec.dimensions}`, { code: "validate-dimension", status: 502 });
      }
      this.#setState(spec, { state: "installed", installed: true, error: "", validation });
      return { ok: true, presetId: spec.presetId, ...validation };
    } catch (error) {
      const message = errorMessage(error);
      const validation = { ok: false, error: message, checkedAt: this.#now() };
      if (this.#states.has(spec.presetId) || await this.#targetExists(spec)) {
        this.#setState(spec, { state: "failed", installed: (await this.#validModelDir(spec, this.#target(spec))), error: message, validation });
      }
      this.#warn("模型维度自检失败", `${spec.presetId}：${message}`);
      return { ok: false, presetId: spec.presetId, error: message };
    }
  }

  /** 等待所有任务结束（测试/卸载用）。 */
  async whenIdle() {
    if (this.#activeId === "" && this.#tasks.size === 0) return;
    await new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  #flushIdle() {
    if (this.#tasks.size !== 0) return;
    const waiters = this.#idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  /** 日志去重。 */
  #warn(kind, detail) {
    try { this.#logger?.warn?.(`dsh-tool-registry: ${kind}：${detail}`); } catch { /* 日志故障不影响下载 */ }
  }

  /** 下载一个文件（Range/ETag/哈希校验）。 */
  async #downloadFile(spec, file, task, onProgress) {
    // 连接中断时自动续传（.part 已保留），不整文件重来。
    let lastError = null;
    for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this.#downloadFileOnce(spec, file, task, onProgress);
      } catch (error) {
        lastError = error;
        if (task.controller.signal.aborted) throw Object.assign(new Error("下载已取消"), { name: "AbortError" });
        if (!isRetryableNetworkError(error) || attempt === DOWNLOAD_MAX_ATTEMPTS) throw error;
        const note = `连接中断，正在续传${file.path ? " " + file.path : ""}（第 ${attempt}/${DOWNLOAD_MAX_ATTEMPTS} 次重试）`;
        task.note = note;
        this.#setState(spec, { note });
        await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_RETRY_BACKOFF_MS * attempt));
      }
    }
    throw lastError ?? new ModelDownloadError(`文件 ${file.path} 下载失败`, { code: "download-failed", status: 502 });
  }

  /**
   * 单文件的单次下载尝试。
   * @param {object} spec 模型规格。
   * @param {object} file 文件条目。
   * @param {object} task 下载任务。
   * @param {(delta: number) => void} onProgress 增量进度回调。
   * @returns {Promise<void>} 完成。
   */
  async #downloadFileOnce(spec, file, task, onProgress) {
    const temp = this.#tempDir(spec);
    const relative = assertRelativeFile(file.path);
    const finalFile = path.join(temp, relative);
    const partFile = `${finalFile}.part`;
    await fsp.mkdir(path.dirname(finalFile), { recursive: true });
    task.currentFile = file.path;
    if (!inside(temp, finalFile)) throw new ModelDownloadError("文件路径越界", { code: "bad-manifest", status: 400 });

    const finalStat = await statFile(finalFile);
    if (finalStat?.isFile() && finalStat.size === file.size) {
      if (await hashFile(finalFile) === file.sha256) return;
      await fsp.unlink(finalFile).catch(() => {});
    }

    let offset = 0;
    const partStat = await statFile(partFile);
    if (partStat?.isFile()) offset = Math.min(partStat.size, file.size);
    if (offset === file.size) {
      if (await hashFile(partFile) === file.sha256) {
        await fsp.rename(partFile, finalFile);
        return;
      }
      await fsp.unlink(partFile).catch(() => {});
      offset = 0;
    }
    if (offset > file.size) {
      await fsp.unlink(partFile).catch(() => {});
      offset = 0;
    }

    const etagFile = path.join(temp, ".tool-registry-etags.json");
    let etags = {};
    try { etags = JSON.parse(await fsp.readFile(etagFile, "utf8")); } catch { etags = {}; }
    const headers = {};
    if (offset > 0) {
      headers.Range = `bytes=${offset}-`;
      if (typeof etags[file.path] === "string" && etags[file.path].length > 0) headers["If-Range"] = etags[file.path];
    }
    const response = await this.#fetch(fileURL(spec, file.path), { headers, signal: task.controller.signal });
    if (!response.ok) {
      if (response.status === 416 && offset > 0) {
        await fsp.unlink(partFile).catch(() => {});
        throw new ModelDownloadError(`断点续传范围无效（HTTP 416），已清理临时文件，请重试`, { code: "range-invalid", status: 502 });
      }
      throw new ModelDownloadError(`下载 ${file.path} 失败：HTTP ${response.status}`, { code: "download-http", status: 502 });
    }
    let append = offset > 0 && response.status === 206;
    if (response.status === 206) {
      const contentRange = String(response.headers.get("content-range") ?? "");
      const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/u.exec(contentRange.trim());
      const validRange = match !== null && Number(match[1]) === offset && (match[3] === "*" || Number(match[3]) === file.size);
      if (!validRange) {
        // 206 + 非法 Content-Range 不能把这段部分体当全量写；明确失败，由下一次
        // 显式重试重新发无 Range 请求（不能靠最终 hash 兜底掩盖协议错误）。
        throw new ModelDownloadError(
          `下载 ${file.path} 的 Range 响应非法（Content-Range=${contentRange || "缺失"}，起点=${offset}）`,
          { code: "range-invalid", status: 502 },
        );
      }
    } else if (response.status !== 200) {
      throw new ModelDownloadError(`下载 ${file.path} 返回不支持的状态 ${response.status}`, { code: "download-http", status: 502 });
    }
    if (!append && offset > 0) {
      // 服务端返回 200 忽略了 Range：安全清空并重下该临时文件。
      await fsp.unlink(partFile).catch(() => {});
      offset = 0;
    }
    const etag = response.headers.get("etag");
    if (typeof etag === "string" && etag.length > 0) {
      etags[file.path] = etag;
      await fsp.writeFile(etagFile, JSON.stringify(etags)).catch(() => {});
    }
    const out = fs.createWriteStream(partFile, { flags: append ? "a" : "w" });
    let written = offset;
    try {
      if (response.body === null || response.body === undefined) {
        const buffer = Buffer.from(await response.arrayBuffer());
        written += buffer.length;
        if (!out.write(buffer)) await new Promise((resolve) => out.once("drain", resolve));
        onProgress(buffer.length);
      } else if (typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          written += value.length;
          if (written > file.size) throw new ModelDownloadError(`下载 ${file.path} 超出清单大小`, { code: "download-size", status: 502 });
          if (!out.write(Buffer.from(value))) await new Promise((resolve) => out.once("drain", resolve));
          onProgress(value.length);
        }
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        written += buffer.length;
        if (!out.write(buffer)) await new Promise((resolve) => out.once("drain", resolve));
        onProgress(buffer.length);
      }
      await new Promise((resolve, reject) => {
        out.end(() => resolve());
        out.once("error", reject);
      });
    } catch (error) {
      out.destroy();
      throw error;
    }
    const stat = await statFile(partFile);
    if (stat === undefined || stat.size !== file.size) {
      throw new ModelDownloadError(`下载 ${file.path} 后大小 ${stat?.size ?? 0}，期望 ${file.size}`, { code: "download-size", status: 502 });
    }
    if (await hashFile(partFile) !== file.sha256) {
      await fsp.unlink(partFile).catch(() => {});
      throw new ModelDownloadError(`文件 ${file.path} SHA-256 校验失败，已丢弃坏包，可重试`, { code: "hash-mismatch", status: 502 });
    }
    await fsp.rename(partFile, finalFile);
  }

  /**
   * 镜像路线：下载单个 tar.gz 归档（Range 续传）。
   *
   * 与逐文件下载的关键差异：归档的**总字节与哈希事先未知**（清单只描述解包后的
   * 文件），所以这里不做大小/哈希校验——完整性由解包阶段的逐文件 SHA-256 兜底。
   * 已经下完的归档（本进程内重入）直接复用。
   *
   * @param {object} spec 模型规格。
   * @param {object} task 任务（带取消信号）。
   * @param {string} url 归档直链。
   * @param {string} temp 临时目录。
   * @param {(bytes: number, expectedTotal: number) => void} onProgress 进度回调。
   * @returns {Promise<string>} 归档绝对路径。
   */
  async #downloadArchive(spec, task, url, temp, onProgress) {
    const finalFile = path.join(temp, MIRROR_ARCHIVE_FILE);
    const partFile = `${finalFile}.part`;
    const done = await statFile(finalFile);
    if (done?.isFile() && done.size > 0) return finalFile;

    // 大文件下载必带重试：网络抖动（代理 fake-ip 链路中断、CDN 断流）会让一次
    // 1.3 GB 的下载在途中夭折，而 .part 已保留——续传即可，不该整包失败。
    let lastError = null;
    for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this.#downloadArchiveOnce(spec, task, url, temp, onProgress);
      } catch (error) {
        lastError = error;
        if (task.controller.signal.aborted) throw Object.assign(new Error("下载已取消"), { name: "AbortError" });
        if (!isRetryableNetworkError(error) || attempt === DOWNLOAD_MAX_ATTEMPTS) throw error;
        // 退避后从 .part 续传（下一轮会重新 stat partFile 拿到新 offset）。
        const backoff = DOWNLOAD_RETRY_BACKOFF_MS * attempt;
        const note = `连接中断，正在续传（第 ${attempt}/${DOWNLOAD_MAX_ATTEMPTS} 次重试）`;
        task.note = note;
        this.#setState(spec, { note });
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }
    throw lastError ?? new ModelDownloadError("镜像包下载失败", { code: "download-failed", status: 502 });
  }

  /**
   * 镜像包下载的单次尝试（发请求 + 读流写 .part）。断点续传由调用方重试循环兜住。
   * @param {object} spec 模型规格。
   * @param {object} task 下载任务。
   * @param {string} url 归档直链。
   * @param {string} temp 临时目录。
   * @param {(bytes: number, expectedTotal: number) => void} onProgress 进度回调。
   * @returns {Promise<string>} 归档绝对路径。
   */
  async #downloadArchiveOnce(spec, task, url, temp, onProgress) {
    const finalFile = path.join(temp, MIRROR_ARCHIVE_FILE);
    const partFile = `${finalFile}.part`;

    let offset = 0;
    const partStat = await statFile(partFile);
    if (partStat?.isFile()) offset = partStat.size;
    const headers = {};
    if (offset > 0) headers.Range = `bytes=${offset}-`;
    const response = await this.#fetch(url, { headers, signal: task.controller.signal });
    if (!response.ok) {
      if (response.status === 416 && offset > 0) {
        await fsp.unlink(partFile).catch(() => {});
        throw new ModelDownloadError("镜像包断点续传范围无效（HTTP 416），已清理临时文件，请重试", { code: "range-invalid", status: 502 });
      }
      throw new ModelDownloadError(`下载镜像包失败：HTTP ${response.status}`, { code: "download-http", status: 502 });
    }
    let expectedTotal = 0;
    let append = false;
    if (response.status === 206) {
      const contentRange = String(response.headers.get("content-range") ?? "");
      const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/u.exec(contentRange.trim());
      const valid = match !== null && Number(match[1]) === offset && Number(match[2]) >= Number(match[1]);
      if (!valid) {
        throw new ModelDownloadError(
          `镜像包 Range 响应非法（Content-Range=${contentRange || "缺失"}，起点=${offset}）`,
          { code: "range-invalid", status: 502 },
        );
      }
      expectedTotal = match[3] === "*" ? 0 : Number(match[3]);
      append = offset > 0;
    } else if (response.status === 200) {
      const length = Number(response.headers.get("content-length"));
      expectedTotal = Number.isSafeInteger(length) && length > 0 ? length : 0;
      if (offset > 0) {
        // 服务端忽略 Range：安全清空并重下整包。
        await fsp.unlink(partFile).catch(() => {});
        offset = 0;
      }
    } else {
      throw new ModelDownloadError(`下载镜像包返回不支持的状态 ${response.status}`, { code: "download-http", status: 502 });
    }

    const out = fs.createWriteStream(partFile, { flags: append ? "a" : "w" });
    let written = offset;
    try {
      if (response.body === null || response.body === undefined || typeof response.body.getReader !== "function") {
        const buffer = Buffer.from(await response.arrayBuffer());
        written += buffer.length;
        if (!out.write(buffer)) await new Promise((resolve) => out.once("drain", resolve));
        onProgress(written, expectedTotal);
      } else {
        // 与逐文件下载同款背压策略：write 返回 false 才等 drain，不逐块 await 回调
        // （逐块等回调会把 55 MB 的包写成 850 次同步往返，实测慢一半以上）。
        const reader = response.body.getReader();
        while (true) {
          const { done: finished, value } = await reader.read();
          if (finished) break;
          if (!value || value.length === 0) continue;
          written += value.length;
          if (!out.write(Buffer.from(value))) await new Promise((resolve) => out.once("drain", resolve));
          onProgress(written, expectedTotal);
        }
      }
      await new Promise((resolve, reject) => {
        out.end(() => resolve());
        out.once("error", reject);
      });
    } catch (error) {
      out.destroy();
      throw error;
    }
    const stat = await statFile(partFile);
    if (stat === undefined || stat.size === 0) {
      throw new ModelDownloadError("镜像包下载后为空", { code: "download-size", status: 502 });
    }
    if (expectedTotal > 0 && stat.size !== expectedTotal) {
      throw new ModelDownloadError(
        `镜像包下载后大小 ${stat.size}，期望 ${expectedTotal}（可重试续传）`,
        { code: "download-size", status: 502 },
      );
    }
    await fsp.rename(partFile, finalFile);
    return finalFile;
  }

  /**
   * 镜像路线全流程：下整包 → 解包并逐文件核对哈希 → 清理归档。
   *
   * 发布（写安装 manifest + 原子 rename + 维度自检）与逐文件路线共用 `#run` 的
   * 收尾段，两条路线只在「怎么把文件放进临时目录」这一步分叉。
   *
   * @param {object} spec 模型规格。
   * @param {object} task 任务。
   * @param {string} temp 临时目录。
   * @returns {Promise<void>} 完成。
   */
  /**
   * 从 Hugging Face 官方源逐文件下载（镜像源没有该模型资产时的回退路径）。
   * @param {object} spec 模型规格。
   * @param {object} task 下载任务（进度与取消）。
   * @param {string} temp 临时目录。
   * @returns {Promise<void>}
   */
  async #runOfficial(spec, task, temp) {
    const total = totalBytes(spec);
    let completed = 0;
    let lastReportAt = this.#now();
    let lastReportBytes = await this.#partialBytes(spec);
    for (const file of spec.files) {
      if (task.controller.signal.aborted) throw Object.assign(new Error("下载已取消"), { name: "AbortError" });
      await this.#downloadFile(spec, file, task, (delta) => {
        completed += delta;
        const now = this.#now();
        if (now - lastReportAt >= SPEED_WINDOW_MS) {
          const bytes = Math.max(0, lastReportBytes + completed);
          task.speed = Math.max(0, Math.round((bytes - lastReportBytes) / Math.max(0.001, (now - lastReportAt) / 1000)));
          lastReportAt = now;
          lastReportBytes = bytes;
          completed = 0;
        }
        const downloaded = Math.min(total, lastReportBytes + completed);
        const snapshot = this.#setState(spec, {
          state: "downloading",
          downloadedBytes: downloaded,
          speedBytesPerSecond: task.speed,
          error: "",
        });
        if (snapshot.percent === 100) snapshot.percent = 99;
      });
    }
  }

  async #runMirror(spec, task, temp) {
    const total = totalBytes(spec);
    const url = this.#mirror.url(spec);
    let expectedTotal = 0;
    let lastReportAt = this.#now();
    let lastReportBytes = 0;

    let reportedArchiveSize = false;
    const archive = await this.#downloadArchive(spec, task, url, temp, (bytes, expected) => {
      expectedTotal = expected;
      const now = this.#now();
      if (now - lastReportAt >= SPEED_WINDOW_MS) {
        task.speed = Math.max(0, Math.round((bytes - lastReportBytes) / Math.max(0.001, (now - lastReportAt) / 1000)));
        lastReportAt = now;
        lastReportBytes = bytes;
      }
      const ratio = expected > 0 ? Math.min(1, bytes / expected) : 0;
      this.#setState(spec, {
        state: "downloading",
        totalBytes: expected > 0 ? expected : 0,
        downloadedBytes: bytes,
        speedBytesPerSecond: task.speed,
        percent: Math.round(ratio * MIRROR_DOWNLOAD_SHARE),
        error: "",
      });
      // 归档总量第一次拿到时立刻补报一次状态：速度窗口内的小包会让用户全程
      // 看到 totalBytes=0、百分比停在 0。
      if (!reportedArchiveSize && expected > 0) {
        reportedArchiveSize = true;
        this.#setState(spec, { totalBytes: expected, downloadedBytes: bytes });
      }
    });

    if (task.controller.signal.aborted) throw Object.assign(new Error("下载已取消"), { name: "AbortError" });
    this.#setState(spec, {
      state: "downloading",
      totalBytes: expectedTotal > 0 ? expectedTotal : 0,
      downloadedBytes: expectedTotal,
      speedBytesPerSecond: 0,
      percent: MIRROR_DOWNLOAD_SHARE,
      error: "",
    });

    // 解包：进度按已解出字节占清单总字节折算到 90–99%，不超过 99（100 留给发布）。
    await this.#mirror.unpack({
      archive,
      tempDir: temp,
      spec,
      signal: task.controller.signal,
      onProgress: ({ bytes }) => {
        const ratio = total > 0 ? Math.min(1, bytes / total) : 0;
        this.#setState(spec, {
          state: "downloading",
          totalBytes: total,
          downloadedBytes: Math.min(total, bytes),
          speedBytesPerSecond: 0,
          percent: MIRROR_DOWNLOAD_SHARE + Math.round(ratio * (99 - MIRROR_DOWNLOAD_SHARE)),
        });
      },
    });

    // 归档本身不进最终模型目录。
    await fsp.rm(path.join(temp, MIRROR_ARCHIVE_FILE), { force: true }).catch(() => {});
    await fsp.rm(path.join(temp, `${MIRROR_ARCHIVE_FILE}.part`), { force: true }).catch(() => {});
  }

  /** 下载全流程：文件→校验→写安装 manifest→原子发布→维度自检。 */
  async #run(spec, task) {
    const temp = this.#tempDir(spec);
    const target = this.#target(spec);
    const total = totalBytes(spec);
    await fsp.mkdir(temp, { recursive: true });
    if (this.#mirror !== null) {
      try {
        await this.#runMirror(spec, task, temp);
      } catch (error) {
        // 镜像源里没有这个模型的资产（HTTP 404）时，**自动回退到 Hugging Face
        // 官方源**，而不是直接判失败——镜像仓库把资产分散在多个 Release tag
        // 时就会命中（实测：bge-m3 的资产在 v0.8.0-bge-m3，镜像只指向 v0.8.0）。
        if (!isMirrorAssetMissing(error)) throw error;
        if (task.controller.signal.aborted) throw Object.assign(new Error("下载已取消"), { name: "AbortError" });
        const note = "镜像源没有该模型，已自动切换到 Hugging Face 官方源";
        task.note = note;
        this.#setState(spec, { state: "downloading", error: "", percent: 0, note });
        await this.#runOfficial(spec, task, temp);
      }
    } else {
      await this.#runOfficial(spec, task, temp);
    }
    if (task.controller.signal.aborted) throw Object.assign(new Error("下载已取消"), { name: "AbortError" });
    // 写安装 manifest（临时目录内），然后原子 rename；目标已存在时不覆盖。
    await fsp.rm(path.join(temp, ".tool-registry-etags.json"), { force: true }).catch(() => {});
    const payload = JSON.stringify({ ...installManifest(spec), installedAt: new Date(this.#now()).toISOString() }, null, 2);
    await fsp.writeFile(path.join(temp, INSTALL_MANIFEST_NAME), payload, "utf8");
    if (await this.#targetExists(spec)) {
      throw new ModelDownloadError("目标目录在下载期间出现，拒绝覆盖", { code: "target-exists", status: 409 });
    }
    await fsp.rename(temp, target);
    this.#setState(spec, {
      state: "installed",
      installed: true,
      downloadedBytes: total,
      percent: 100,
      speedBytesPerSecond: 0,
      error: "",
    });
    const validation = await this.validate(spec.presetId);
    if (validation.ok !== true) {
      this.#setState(spec, {
        state: "failed",
        installed: true,
        error: `模型已下载，但维度自检失败：${validation.error ?? "未知错误"}`,
        validation: { ok: false, error: validation.error ?? "未知错误", checkedAt: this.#now() },
      });
    }
  }

  /** 释放：取消在途任务（保留临时文件），拒绝后续 start。 */
  dispose() {
    this.#disposed = true;
    for (const task of this.#tasks.values()) {
      try { task.controller.abort(); } catch { /* 忽略 */ }
    }
    this.#flushIdle();
  }
}
