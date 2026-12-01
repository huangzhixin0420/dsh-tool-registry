/**
 * 模型下载/启用的同源 HTTP API。
 *
 * DSH rc.5 官方插件没有“浏览器内存下载”的公共通道；插件侧正式做法是
 * `ctx.webServer.register()` 注册同源路由，并用 `ctx.connection.requestRejection()`
 * 复用 DSH 的会话鉴权（官方 host-open-in-app / experimental-inspector 同款）。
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

/** 鉴权：沿用 DSH connection 的 rejection 语义。 */
function rejectUnauthorized(connection, req, res) {
  if (connection === undefined || connection === null || typeof connection.requestRejection !== "function") {
    sendJson(res, 503, { ok: false, error: "DSH 连接服务不可用，下载 API 不可用" });
    return true;
  }
  const rejection = connection.requestRejection(req);
  if (rejection === undefined) return false;
  res.statusCode = rejection;
  res.end();
  return true;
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
 * @param {{requestRejection: Function}} options.connection DSH connection 服务。
 * @param {import("./model-downloader.js").ModelDownloadManager} options.manager 下载器。
 * @param {{warn?: Function}} [options.logger] 日志。
 * @returns {() => void} 释放函数。
 */
export function registerModelApi({ webServer, connection, manager, logger }) {
  const disposers = [];
  const register = (path, handler) => {
    const dispose = webServer.register({ kind: "exact", path, handler });
    if (typeof dispose === "function") disposers.push(dispose);
  };
  register(MODEL_API_PATHS.status, async (req, res) => {
    if (rejectUnauthorized(connection, req, res)) return;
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
    if (rejectUnauthorized(connection, req, res)) return;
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
  register(MODEL_API_PATHS.validate, async (req, res) => {
    if (rejectUnauthorized(connection, req, res)) return;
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
