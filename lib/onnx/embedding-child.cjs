/**
 * 本地嵌入子进程：ONNX 推理在 fork 出的独立子进程执行，主线程只投递文本、收回向量。
 *
 * ## 为什么用子进程而不是 worker_threads
 *
 * 参照 `dsh-prime-memory`（npm，0.29.8）的 `dist/embedding-child.cjs`：插件 runtime 的
 * sharp/libvips 与宿主 Electron 的 sharp/libvips 在同一进程内加载会撞
 * `libvips-42.dll` 名字（OS LoadLibrary 层冲突，同名不同路径行为未定义）。
 * worker_thread 与主线程同进程，撞名前提仍在；**子进程自带独立 DLL 表，物理隔离**。
 *
 * ## 协议（自增 id）
 *
 * - 入向：`{id, type:'ping'}` | `{id, type:'warmup'}` | `{id, type:'embed', texts, priority}`
 * - 出向：`{id, ok:true, type:'pong'|'ready'|'embedded', vectors?}`
 *   | `{id, ok:false, stage:'load'|'infer', error}` | `{type:'fatal', error}`
 *
 * ## 调度
 *
 * 单线程串行。`embedBatch` 拆成逐条 job、条间 `setImmediate` 让路——单条请求
 * （priority，即召回 query）unshift 插队，最坏只等「正在算的那一条」，不会被
 * reindex 批次堵在队尾。
 *
 * ## 量化口径（重要）
 *
 * **必须 fp32**。实测（2026-12-01，Xenova/bge-base-zh-v1.5）：
 * fp32 与 PyTorch sentence-transformers 向量余弦 **1.000000**、检索 Top1 **8/8 一致**；
 * q8 余弦仅 0.923–0.968，且**改变检索排序**（Top1 掉到 6/8）。用户看到的是 Top1，
 * 量化损失不是可忽略的噪声。代价是权重 388.1 MB（q8 为 98.1 MB）。
 *
 * @module dsh-tool-registry/onnx/embedding-child
 */
"use strict";

const path = require("node:path");
const { createRequire } = require("node:module");

/** 错误消息归一化。 */
function errMsg(err) {
  return err && err.message ? err.message : String(err);
}

const cfg = JSON.parse(process.env.DSH_EMBED_CFG || "{}");
const RUNTIME_DIR = typeof cfg.runtimeDir === "string" ? cfg.runtimeDir : "";
const MODEL_DIR = typeof cfg.modelDir === "string" ? cfg.modelDir : "";
const POOLING = cfg.pooling === "mean" ? "mean" : "cls";
const DTYPE = typeof cfg.dtype === "string" ? cfg.dtype : "fp32";
const MAX_INPUT_CHARS = cfg.maxInputChars > 0 ? cfg.maxInputChars : 5000;

/** 必须由 fork 启动（需要 IPC channel）；裸 node 执行时静默退出。 */
if (typeof process.send !== "function") {
  console.error("[embedding-child] 未经 fork 启动，无 IPC 通道，退出");
  process.exit(0);
}

let extractor = null;
let loadState = "idle";
let loadPromise = null;
let loadError = null;

/**
 * 模型懒加载（首请求触发；失败后经 warmup 可重试）。
 * @returns {Promise<object>} pipeline 对象。
 */
function ensureLoaded() {
  if (loadState === "ready") return Promise.resolve(extractor);
  if (loadState === "loading" && loadPromise !== null) return loadPromise;
  loadState = "loading";
  loadError = null;
  loadPromise = (async () => {
    try {
      if (!RUNTIME_DIR || !MODEL_DIR) throw new Error("DSH_EMBED_CFG 缺少 runtimeDir/modelDir");
      const req = createRequire(path.join(RUNTIME_DIR, "package.json"));
      const mod = req("@huggingface/transformers");
      if (mod.env) {
        // 权重一律从本地目录加载，绝不联网。
        mod.env.allowRemoteModels = false;
        if (mod.env.allowLocalModels !== undefined) mod.env.allowLocalModels = true;
      }
      extractor = await mod.pipeline("feature-extraction", MODEL_DIR, {
        dtype: DTYPE,
        // 关掉 ORT 的 memPattern：默认按图形预分配输入绑定驻留 BFCArena，
        // 连发时新旧 T² 张量共存把峰值叠成 m×T²。
        session_options: { enableMemPattern: false },
      });
      loadState = "ready";
      return extractor;
    } catch (err) {
      loadState = "failed";
      loadError = errMsg(err);
      loadPromise = null;
      throw err;
    }
  })();
  return loadPromise;
}

/** 推理队列。 */
const queue = [];
let pumping = false;

/**
 * 向主进程回一条消息（通道已断时静默）。
 * @param {object} msg - 消息。
 * @returns {void}
 */
function postReply(msg) {
  try {
    process.send(msg);
  } catch {
    /* IPC 已关闭，回复无处可去 */
  }
}

/**
 * 请求全部条目完成 → 回执。
 * @param {object} request - 请求记录。
 * @returns {void}
 */
function settle(request) {
  if (request.failed || request.remaining !== 0) return;
  postReply({
    id: request.id,
    ok: true,
    type: "embedded",
    vectors: request.vectors.map((vector) => Array.from(vector)),
    ack: request.total,
  });
}

/**
 * 首个失败即回执错误，并移除该请求尚未开跑的条目。
 * @param {object} request - 请求记录。
 * @param {unknown} error - 错误。
 * @param {string} stage - 失败阶段。
 * @returns {void}
 */
function failRequest(request, error, stage) {
  if (request.failed) return;
  request.failed = true;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].request === request) queue.splice(i, 1);
  }
  postReply({ id: request.id, ok: false, stage, error: errMsg(error) });
}

/**
 * 队列泵：逐条推理，条间让路。
 * @returns {Promise<void>} 排空即 resolve。
 */
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift();
      if (job.request.failed) continue;
      try {
        const text = job.text.slice(0, MAX_INPUT_CHARS);
        const result = await extractor([text], { pooling: POOLING, normalize: true });
        const data = result[0] && result[0].data;
        job.request.vectors[job.index] = data instanceof Float32Array ? data : new Float32Array(data);
        job.request.remaining -= 1;
        if (job.request.total > 1) {
          postReply({
            id: job.request.id,
            cid: job.request.cid,
            type: "embedProgress",
            done: job.request.total - job.request.remaining,
          });
        }
        settle(job.request);
      } catch (err) {
        failRequest(job.request, err, "infer");
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    pumping = false;
  }
}

/**
 * 处理一次 embed 请求。
 * @param {object} msg - 请求消息。
 * @returns {void}
 */
function handleEmbed(msg) {
  const texts = Array.isArray(msg.texts) ? msg.texts : [];
  if (texts.length === 0) {
    postReply({ id: msg.id, ok: true, type: "embedded", vectors: [] });
    return;
  }
  const request = {
    id: msg.id,
    cid: msg.cid,
    total: texts.length,
    vectors: new Array(texts.length),
    remaining: texts.length,
    failed: false,
  };
  const priority = msg.priority === true && texts.length === 1;
  for (let i = 0; i < texts.length; i++) {
    const job = { request, index: i, text: String(texts[i] == null ? "" : texts[i]) };
    if (priority) queue.unshift(job);
    else queue.push(job);
  }
  void pump();
}

process.on("message", (msg) => {
  if (!msg || typeof msg.id !== "number" || typeof msg.type !== "string") return;
  if (msg.type === "ping") {
    postReply({ id: msg.id, ok: true, type: "pong" });
    return;
  }
  if (msg.type === "warmup") {
    ensureLoaded().then(
      () => postReply({ id: msg.id, ok: true, type: "ready" }),
      () => postReply({ id: msg.id, ok: false, stage: "load", error: loadError ?? "模型加载失败" }),
    );
    return;
  }
  if (msg.type === "embed") {
    void (async () => {
      try {
        await ensureLoaded();
      } catch {
        postReply({ id: msg.id, ok: false, stage: "load", error: loadError ?? "模型加载失败" });
        return;
      }
      handleEmbed(msg);
    })();
  }
});

// 父进程断开（宿主优雅退出等）：模型与 onnxruntime 只服务于这条通道，
// 留着就是孤儿常驻——直接退出。
process.on("disconnect", () => process.exit(0));

// 未捕获异常：通知父进程后强制退出，不保持半死状态。
process.on("uncaughtException", (err) => {
  postReply({ type: "fatal", error: errMsg(err) });
  setTimeout(() => process.exit(1), 50);
});
