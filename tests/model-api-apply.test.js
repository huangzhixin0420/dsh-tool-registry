/**
 * 0.7.1 回归：webServer/connection 是静态 inject，必须由 Cordis 依赖解析装载；
 * apply 直接使用注入服务注册同源 API，不能再靠 ctx.get 缺失时静默跳过。
 *
 * 本测试用真实 Cordis Context + 真实 ToolsService/SystemPrompt 装载插件，
 * 只把 webServer/connection/agents 换成最小服务桩，证明 `webServer.register`
 * 的确被 apply 调用且路由可被同源 HTTP 命中。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";

import { apply, inject, name } from "../index.js";
import { MODEL_API_PATHS } from "../lib/model-api.js";

function provideWebServices(ctx, routes = new Map()) {
  ctx.provide("agents", { list: () => [] });
  ctx.provide("webServer", {
    register(route) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  });
  ctx.provide("connection", {
    requestRejection(req) {
      return req.headers.cookie === "authenticated" ? undefined : 401;
    },
  });
}

function request(port, pathname, method = "GET", cookie = "authenticated", body = undefined) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = { connection: "close" };
    if (cookie !== undefined && cookie !== null) headers.cookie = cookie;
    if (text !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(text);
    }
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: raw.length === 0 ? null : JSON.parse(raw) });
      });
    });
    req.on("error", reject);
    if (text !== undefined) req.write(text);
    req.end();
  });
}

test("真实导出 inject 包含 webServer/connection，保留 agents/tools/systemPrompt", () => {
  assert.deepEqual(inject, ["agents", "tools", "systemPrompt", "webServer", "connection"]);
});

test("真实 Cordis 装载 apply：四个 API 路由注册，匿名 401、认证 200、未知 preset 400", async (t) => {
  const oldRoot = process.env.TOOL_REGISTRY_MODEL_ROOT;
  const oldHome = process.env.DSH_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tr-api-apply-"));
  process.env.TOOL_REGISTRY_MODEL_ROOT = root;
  process.env.DSH_HOME = path.join(root, "home");
  const routes = new Map();
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  provideWebServices(ctx, routes);
  const fiber = ctx.plugin({ name, inject, apply }, { enabled: true, autoMetadata: false });
  await fiber;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://local").pathname;
    const handler = routes.get(pathname);
    if (handler === undefined) {
      res.statusCode = 404;
      res.end();
      return;
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fiber.dispose();
    await ctx.fiber.dispose();
    if (oldRoot === undefined) delete process.env.TOOL_REGISTRY_MODEL_ROOT;
    else process.env.TOOL_REGISTRY_MODEL_ROOT = oldRoot;
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.deepEqual([...routes.keys()].sort(), Object.values(MODEL_API_PATHS).sort());
  const anonymous = await request(port, MODEL_API_PATHS.status, "GET", null);
  assert.equal(anonymous.status, 401);
  const authenticated = await request(port, MODEL_API_PATHS.status);
  assert.equal(authenticated.status, 200);
  assert.equal(authenticated.body.ok, true);
  assert.equal(authenticated.body.models.length, 4);
  assert.equal(authenticated.body.models.every((model) => model.state === "not-installed"), true);
  const unknown = await request(port, MODEL_API_PATHS.download, "POST", "authenticated", {
    presetId: "https://evil.example/model.bin",
  });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /未知模型预设/u);
});

test("缺 webServer 时直接 apply 显式失败，不静默跳过 API", async () => {
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  ctx.provide("agents", { list: () => [] });
  assert.throws(
    () => apply(ctx, { enabled: true, autoMetadata: false }),
    /webServer 服务/u,
  );
});
