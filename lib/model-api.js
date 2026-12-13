/**
 * 模型下载/启用的同源 HTTP API。
 *
 * DSH 0.3.0 的 web server **自带路由级鉴权**：`ctx.webServer.register()` 的
 * `auth` 字段接受 `'required'`/`'anonymous'`/`'deny'` 或一个同步选择器。
 * 0.3.0 的 core 在派发路由前先跑 `webserver/authorize` 事件拿到准入决定，
 * 未准入的请求**根本不会进入 handler**——因此本插件不再需要自己调用
 * `ctx.connection.requestRejection()`（该 API 在 0.3.0 已移除）。
 * 浏览器侧 `fetch()` 默认带同源 Cookie，不需要也不接受客户端自带 token。
 *
 * API 只接受内置 preset id；请求体里没有 URL、路径、Hugging Face 仓库或 revision
 * 字段，下载目标完全由服务端 manifest 决定。
 *
 * @module dsh-tool-registry/model-api
 */

import { ModelDownloadError } from "./model-downloader.js";

/** API 路径（客户端与服务端共用；测试会断言）。 */
export const MODEL_API_PATHS = Object.freeze({
  status: "/tool-registry/models",
  download: "/tool-registry/models/download",
  cancel: "/tool-registry/models/cancel",
  validate: "/tool-registry/models/validate",
});

/** 请求体上限：只允许 presetId，防止滥用。 */
const MAX_BODY_BYTES = 64 * 1024;

/** 发 JSON；不缓存。 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

/** 读有界请求体。 */
async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ModelDownloadError("请求体过大", { code: "body-too-large", status: 413 });
    chunks.push(Buffer.from(chunk));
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
 * 鉴权：0.3.0 由 web server 的路由级 `auth: 'required'` 完成。
 *
 * 未准入的请求**不会进入 handler**，所以这里不需要（也不应该）再查一次
 * 连接服务——0.3.0 的 `ctx.connection.requestRejection()` 已移除。
 *
 * @param {object} req - 请求对象。
 * @param {object} res - 响应对象。
 * @returns {boolean} 是否已拒绝（恒为 false，保留签名以便未来扩展）。
 */
function rejectUnauthorized(req, res) {
  void req;
  void res;
  return false;
}

/** 只允许 POST + application/json。 */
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

/** 错误 → HTTP。 */
function sendError(res, error, logger) {
  if (error instanceof ModelDownloadError) {
    sendJson(res, error.status, { ok: false, error: error.message, code: error.code });
    return;
  }
  try { logger?.warn?.(`dsh-tool-registry: 模型 API 失败：${error?.message ?? String(error)}`); } catch { /* 忽略 */ }
  sendJson(res, 500, { ok: false, error: "模型 API 内部错误" });
}

/**
 * 注册模型 API。
 * @param {object} options 选项。
 * @param {{register: Function}} options.webServer DSH web server 服务。
 * @param {import("./model-downloader.js").ModelDownloadManager} options.manager 下载器。
 * @param {{warn?: Function}} [options.logger] 日志。
 * @returns {() => void} 释放函数。
 */
export function registerModelApi({ webServer, manager, logger }) {
  const disposers = [];
  const register = (path, handler) => {
    // `auth: 'required'`：web server 在派发前完成会话鉴权，未准入的请求
    // 不会进入 handler。
    const dispose = webServer.register({ kind: "exact", path, auth: "required", handler });
    if (typeof dispose === "function") disposers.push(dispose);
  };
  register(MODEL_API_PATHS.status, async (req, res) => {
    if (rejectUnauthorized(req, res)) return;
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "只支持 GET" });
      return;
    }
    try {
      sendJson(res, 200, { ok: true, models: await manager.statuses() });
    } catch (error) {
      sendError(res, error, logger);
    }
  });
  register(MODEL_API_PATHS.download, async (req, res) => {
    if (rejectUnauthorized(req, res)) return;
    if (!requireJsonPost(req, res)) return;
    try {
      const body = await readJsonBody(req);
      if (Object.keys(body).length !== 1 || typeof body.presetId !== "string") {
        throw new ModelDownloadError("请求体只允许 {presetId}", { code: "bad-body", status: 400 });
      }
      const status = await manager.start(body.presetId);
      sendJson(res, 202, { ok: true, status });
    } catch (error) {
      sendError(res, error, logger);
    }
  });
  register(MODEL_API_PATHS.cancel, async (req, res) => {
    if (rejectUnauthorized(req, res)) return;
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
  register(MODEL_API_PATHS.validate, async (req, res) => {
    if (rejectUnauthorized(req, res)) return;
    if (!requireJsonPost(req, res)) return;
    try {
      const body = await readJsonBody(req);
      if (Object.keys(body).length !== 1 || typeof body.presetId !== "string") {
        throw new ModelDownloadError("请求体只允许 {presetId}", { code: "bad-body", status: 400 });
      }
      const result = await manager.validate(body.presetId);
      sendJson(res, result.ok === true ? 200 : 422, result);
    } catch (error) {
      sendError(res, error, logger);
    }
  });
  return () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose(); } catch { /* 卸载失败不阻塞插件 */ }
    }
  };
}
