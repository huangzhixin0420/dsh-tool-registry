/**
 * 本地 ONNX 模型的同源 HTTP API。
 *
 * 与 `lib/model-api.js`（HTTP 路线的 PyTorch 权重）**分开**：
 * - 两套权重格式不同（ONNX `onnx/model.onnx` vs PyTorch `pytorch_model.bin`），
 *   目录也不同（`onnx-<模型名>` vs `<模型名>`），不能混用同一个下载器；
 * - 两套的「已安装」判定也不同（ONNX 路线还要看 transformers 运行时在不在）。
 *
 * 路由：`/tool-registry/onnx/*`，与既有 `/tool-registry/models/*` 并存。
 *
 * @module dsh-tool-registry/onnx/model-api
 */

import { ModelDownloadError } from "../model-downloader.js";
import { ONNX_MODEL_SPECS, findOnnxModelSpec, onnxTotalBytes } from "./model-manifest.js";

/** API 路径（客户端与服务端共用）。 */
export const ONNX_API_PATHS = Object.freeze({
  status: "/tool-registry/onnx/models",
  download: "/tool-registry/onnx/models/download",
  cancel: "/tool-registry/onnx/models/cancel",
  validate: "/tool-registry/onnx/models/validate",
  runtime: "/tool-registry/onnx/runtime",
});

/** 请求体上限。 */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * 发 JSON；不缓存。
 * @param {object} res - 响应对象。
 * @param {number} status - HTTP 状态码。
 * @param {object} payload - 载荷。
 * @returns {void}
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

/**
 * 读有界请求体并解析 JSON。
 * @param {object} req - 请求对象。
 * @returns {Promise<object>} 解析后的对象。
 */
async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ModelDownloadError("请求体过大", { code: "body-too-large", status: 413 });
    chunks.push(Buffer.concat(chunks.length ? [chunks[0], chunk] : [chunk]));
  }
  if (size === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ModelDownloadError("请求体不是合法 JSON", { code: "bad-json", status: 400 });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ModelDownloadError("请求体必须是对象", { code: "bad-body", status: 400 });
  }
  return parsed;
}

/**
 * 鉴权：沿用 DSH connection 的 rejection 语义。
 * @param {object} connection - 连接服务。
 * @param {object} req - 请求对象。
 * @param {object} res - 响应对象。
 * @returns {boolean} 是否已拒绝。
 */
function rejectUnauthorized(connection, req, res) {
  if (connection === undefined || connection === null || typeof connection.requestRejection !== "function") {
    sendJson(res, 503, { ok: false, error: "DSH 连接服务不可用，ONNX 模型 API 不可用" });
    return true;
  }
  const rejection = connection.requestRejection(req);
  if (rejection === undefined) return false;
  res.statusCode = rejection;
  res.end();
  return true;
}

/**
 * 只允许 POST + application/json。
 * @param {object} req - 请求对象。
 * @param {object} res - 响应对象。
 * @returns {boolean} 是否通过。
 */
function requireJsonPost(req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "只支持 POST" });
    return false;
  }
  const type = String(req.headers?.["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json") {
    sendJson(res, 415, { ok: false, error: "content-type 必须是 application/json" });
    return false;
  }
  return true;
}

/**
 * 错误 → HTTP。
 * @param {object} res - 响应对象。
 * @param {unknown} error - 错误。
 * @param {object} logger - 日志。
 * @returns {void}
 */
function sendError(res, error, logger) {
  if (error instanceof ModelDownloadError) {
    sendJson(res, error.status, { ok: false, error: error.message, code: error.code });
    return;
  }
  try {
    logger?.warn?.(`dsh-tool-registry: ONNX 模型 API 失败：${error?.message ?? String(error)}`);
  } catch {
    /* 日志失败不阻塞响应 */
  }
  sendJson(res, 500, { ok: false, error: "ONNX 模型 API 内部错误" });
}

/**
 * 注册 ONNX 模型 API。
 *
 * @param {object} options - 选项。
 * @param {{register: Function}} options.webServer - DSH web server 服务。
 * @param {{requestRejection: Function}} options.connection - DSH 连接服务。
 * @param {import("../model-downloader.js").ModelDownloadManager} options.manager - ONNX 权重下载器。
 * @param {import("./runtime-installer.js").RuntimeInstaller} options.installer - 运行时安装器。
 * @param {object} [options.logger] - 日志。
 * @returns {() => void} 释放函数。
 */
export function registerOnnxModelApi({ webServer, connection, manager, installer, logger }) {
  const disposers = [];
  const register = (path, handler) => {
    const dispose = webServer.register({ kind: "exact", path, handler });
    if (typeof dispose === "function") disposers.push(dispose);
  };

  register(ONNX_API_PATHS.status, async (req, res) => {
    if (rejectUnauthorized(connection, req, res)) return;
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "只支持 GET" });
      return;
    }
    try {
      const models = [];
      for (const spec of Object.values(ONNX_MODEL_SPECS)) {
        const snapshot = await manager.status(spec.presetId);
        models.push({
          ...snapshot,
          totalBytes: onnxTotalBytes(spec),
          onnx: true,
          pooling: spec.pooling,
          repo: spec.repo,
          revision: spec.revision,
        });
      }
      const runtimeVersion = await installer.installedVersion();
      const runtimeReady = await installer.isReady();
      sendJson(res, 200, {
        ok: true,
        models,
        runtime: {
          installed: runtimeReady,
          installedVersion: runtimeVersion,
          targetVersion: installer.target,
          runtimeDir: installer.runtimeDir,
          progress: installer.getProgress(),
        },
      });
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  register(ONNX_API_PATHS.download, async (req, res) => {
    if (rejectUnauthorized(connection, req, res)) return;
    if (!requireJsonPost(req, res)) return;
    try {
      const body = await readJsonBody(req);
      if (Object.keys(body).length !== 1 || typeof body.presetId !== "string") {
        throw new ModelDownloadError("请求体只允许 {presetId}", { code: "bad-body", status: 400 });
      }
      if (findOnnxModelSpec(body.presetId) === undefined) {
        throw new ModelDownloadError("未知的 ONNX 模型预设", { code: "unknown-preset", status: 400 });
      }
      const status = await manager.start(body.presetId);
      sendJson(res, 202, { ok: true, status });
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  register(ONNX_API_PATHS.cancel, async (req, res) => {
    if (rejectUnauthorized(connection, req, res)) return;
    if (!requireJsonPost(req, res)) return;
    try {
      const body = await readJsonBody(req);
      if (Object.keys(body).length !== 1 || typeof body.presetId !== "string") {
        throw new ModelDownloadError("请求体只允许 {presetId}", { code: "bad-body", status: 400 });
      }
      const status = await manager.cancel(body.presetId);
      sendJson(res, 200, { ok: true, status });
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  register(ONNX_API_PATHS.validate, async (req, res) => {
    if (rejectUnauthorized(connection, req, res)) return;
    if (!requireJsonPost(req, res)) return;
    try {
      const body = await readJsonBody(req);
      if (Object.keys(body).length !== 1 || typeof body.presetId !== "string") {
        throw new ModelDownloadError("请求体只允许 {presetId}", { code: "bad-body", status: 400 });
      }
      const spec = findOnnxModelSpec(body.presetId);
      if (spec === undefined) {
        throw new ModelDownloadError("未知的 ONNX 模型预设", { code: "unknown-preset", status: 400 });
      }
      // 校验两件事：权重在位 + transformers 运行时就位。
      // 只看权重是不够的——没有运行时照样跑不起来。
      const weights = await manager.status(spec.presetId);
      const runtimeVersion = await installer.installedVersion();
      const runtimeReady = await installer.isReady();
      const ok = weights?.state === "installed" && runtimeReady;
      sendJson(res, ok ? 200 : 422, {
        ok,
        presetId: spec.presetId,
        model: spec.model,
        dimensions: spec.dimensions,
        pooling: spec.pooling,
        weightsInstalled: weights?.state === "installed",
        runtimeInstalled: runtimeReady,
        runtimeVersion,
        checkedAt: Date.now(),
        ...(ok ? {} : { error: !runtimeReady ? "推理运行时尚未安装" : "模型权重尚未就位" }),
      });
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  register(ONNX_API_PATHS.runtime, async (req, res) => {
    if (rejectUnauthorized(connection, req, res)) return;
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "只支持 GET" });
      return;
    }
    try {
      const version = await installer.installedVersion();
      sendJson(res, 200, {
        ok: true,
        installed: await installer.isReady(),
        installedVersion: version,
        targetVersion: installer.target,
        runtimeDir: installer.runtimeDir,
        progress: installer.getProgress(),
      });
    } catch (error) {
      sendError(res, error, logger);
    }
  });

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        /* 卸载失败不阻塞插件 */
      }
    }
  };
}
