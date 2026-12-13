/**
 * 0.7.0 模型下载 API：官方 webServer.register 同源路由 + **路由级鉴权**，
 * 只接受内置 preset id，拒绝 URL/路径/额外字段，状态可序列化。
 *
 * 0.3.0 的鉴权口径：`ctx.webServer.register({ auth: "required", ... })`——
 * web server 在派发路由前跑 `webserver/authorize` 拿到准入决定，**未准入的
 * 请求不会进入 handler**。0.2.2 的 `ctx.connection.requestRejection()` 已移除。
 * 本文件的假 web server 按同款语义实现：`auth: "required"` 的路由只接受带
 * 鉴权头的请求，其余一律 401。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { MODEL_API_PATHS, registerModelApi } from "../lib/model-api.js";
import { ModelDownloadError } from "../lib/model-downloader.js";

function makeManager(overrides = {}) {
  const calls = [];
  return {
    calls,
    async statuses() {
      calls.push(["statuses"]);
      return [{ presetId: "local-bge-small-zh", state: "installed", installed: true, percent: 100, downloadedBytes: 10, totalBytes: 10, speedBytesPerSecond: 0, error: "", validation: { ok: true } }];
    },
    async start(presetId) {
      calls.push(["start", presetId]);
      if (presetId !== "local-bge-small-zh" && presetId !== "local-bge-base-zh") {
        throw new ModelDownloadError("未知模型预设；只允许内置 preset id", { code: "unknown-preset", status: 400 });
      }
      return { presetId, state: "downloading", installed: false, percent: 1 };
    },
    async cancel(presetId) { calls.push(["cancel", presetId]); return { presetId, state: "cancelled", installed: false }; },
    async validate(presetId) {
      calls.push(["validate", presetId]);
      return presetId === "local-bge-small-zh"
        ? { ok: true, presetId, model: "bge-small-zh-v1.5", dimensions: 512, baseURL: "http://127.0.0.1:18888/v1" }
        : { ok: false, presetId, error: "维度自检失败" };
    },
    ...overrides,
  };
}

async function startApi(manager = makeManager()) {
  const routes = new Map();
  const webServer = {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  const dispose = registerModelApi({ webServer, manager });
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://local").pathname;
    const route = routes.get(pathname);
    if (route === undefined) {
      res.statusCode = 404;
      res.end();
      return;
    }
    // 0.3.0 的路由级鉴权：未准入的请求不会进入 handler。
    if (route.auth === "required" && req.headers["x-dsh-auth"] !== "ok") {
      res.statusCode = 401;
      res.end();
      return;
    }
    try { await route.handler(req, res); } catch { res.statusCode = 500; res.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    manager,
    routes,
    dispose,
    async request(pathname, options = {}) {
      const bodyText = options.body === undefined ? undefined : (typeof options.body === "string" ? options.body : JSON.stringify(options.body));
      const headers = { connection: "close", "content-type": "application/json", ...(options.auth === false ? {} : { "x-dsh-auth": "ok" }), ...(options.headers ?? {}) };
      if (bodyText !== undefined) headers["content-length"] = Buffer.byteLength(bodyText);
      return await new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: pathname, method: options.method ?? "GET", headers, agent: false }, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({ status: res.statusCode, body: text.length === 0 ? null : JSON.parse(text) });
          });
        });
        req.on("error", reject);
        if (bodyText !== undefined) req.write(bodyText);
        req.end();
      });
    },
    async close() {
      dispose();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("模型 API 路径固定；未鉴权返回 401，GET 返回可序列化状态", async () => {
  const api = await startApi();
  try {
    assert.deepEqual(Object.values(MODEL_API_PATHS), [
      "/tool-registry/models",
      "/tool-registry/models/download",
      "/tool-registry/models/cancel",
      "/tool-registry/models/validate",
    ]);
    const denied = await api.request(MODEL_API_PATHS.status, { auth: false });
    assert.equal(denied.status, 401);
    const ok = await api.request(MODEL_API_PATHS.status);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.models[0].presetId, "local-bge-small-zh");
    assert.equal(JSON.stringify(ok.body).includes("Buffer"), false);
  } finally {
    await api.close();
  }
});

test("下载 API 只接受 {presetId: 内置 id}；任意 URL/路径/额外字段拒绝", async () => {
  const api = await startApi();
  try {
    const arbitrary = await api.request(MODEL_API_PATHS.download, { method: "POST", body: { presetId: "https://evil.example/model" } });
    assert.equal(arbitrary.status, 400);
    assert.match(arbitrary.body.error, /未知模型预设/u);
    const pathLike = await api.request(MODEL_API_PATHS.download, { method: "POST", body: { presetId: "../../etc/passwd" } });
    assert.equal(pathLike.status, 400);
    const extra = await api.request(MODEL_API_PATHS.download, { method: "POST", body: { presetId: "local-bge-base-zh", url: "https://evil" } });
    assert.equal(extra.status, 400);
    const ok = await api.request(MODEL_API_PATHS.download, { method: "POST", body: { presetId: "local-bge-base-zh" } });
    assert.equal(ok.status, 202);
    assert.equal(ok.body.status.state, "downloading");
    assert.deepEqual(api.manager.calls.at(-1), ["start", "local-bge-base-zh"]);
  } finally {
    await api.close();
  }
});

test("取消与维度自检 API：成功/不通过分别返回 200/422，且不伪装配置保存", async () => {
  const api = await startApi();
  try {
    const cancelled = await api.request(MODEL_API_PATHS.cancel, { method: "POST", body: { presetId: "local-bge-small-zh" } });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status.state, "cancelled");
    const validated = await api.request(MODEL_API_PATHS.validate, { method: "POST", body: { presetId: "local-bge-small-zh" } });
    assert.equal(validated.status, 200);
    assert.deepEqual(validated.body, { ok: true, presetId: "local-bge-small-zh", model: "bge-small-zh-v1.5", dimensions: 512, baseURL: "http://127.0.0.1:18888/v1" });
    const failed = await api.request(MODEL_API_PATHS.validate, { method: "POST", body: { presetId: "local-bge-base-zh" } });
    assert.equal(failed.status, 422);
    assert.equal(failed.body.ok, false);
    assert.match(failed.body.error, /维度自检/u);
  } finally {
    await api.close();
  }
});

test("API 方法/Content-Type 边界；未准入请求一律 401 且不进入 handler", async () => {
  const api = await startApi();
  try {
    const wrongMethod = await api.request(MODEL_API_PATHS.status, { method: "POST", body: {} });
    assert.equal(wrongMethod.status, 405);
    const wrongType = await api.request(MODEL_API_PATHS.download, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" });
    assert.equal(wrongType.status, 415);
    const badJson = await api.request(MODEL_API_PATHS.download, { method: "POST", body: "{" });
    assert.equal(badJson.status, 400);
  } finally {
    await api.close();
  }

  // 0.3.0：鉴权是**路由级**的（`auth: "required"`），未准入的请求由 web
  // server 直接挡掉，不会进入 handler——因此不需要「connection 不可用 → 503」
  // 这条分支了（0.3.0 没有 connection.requestRejection）。
  const denied = await startApi();
  try {
    const unauthenticated = await denied.request(MODEL_API_PATHS.status, { auth: false });
    assert.equal(unauthenticated.status, 401, "未准入请求必须 401");
    assert.equal(denied.manager.calls.length, 0, "未准入请求不得触达 handler（不产生任何副作用）");
  } finally {
    await denied.close();
  }
});
