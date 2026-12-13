/**
 * 0.7.1 回归：webServer 是静态 inject，必须由 Cordis 依赖解析装载；apply 直接
 * 使用注入服务注册同源 API，不能再靠 ctx.get 缺失时静默跳过。
 *
 * 0.3.0 变化：**不再需要 `connection` 服务**。鉴权改由 web server 的路由级
 * `auth: "required"` 承担——未准入的请求在派发前就被挡掉，不会进入 handler。
 * 因此本测试的假 web server 按同款语义实现，并断言：
 * - `inject` 不含 `connection`；
 * - 注册的路由都带 `auth: "required"`；
 * - 匿名请求 401、认证请求 200、未知 preset 400。
 *
 * 本测试用真实 Cordis Context + 真实 ToolsService/SystemPrompt 装载插件，
 * 只把 webServer/agents 换成最小服务桩，证明 `webServer.register` 的确被
 * apply 调用且路由可被同源 HTTP 命中。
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
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { MemorySessionDataService } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";

import { apply, inject, name } from "../index.js";
import { MODEL_API_PATHS } from "../lib/model-api.js";

function provideWebServices(ctx, routes = new Map()) {
  ctx.provide("agents", { list: () => [] });
  ctx.provide("webServer", {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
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

test("真实导出 inject 包含 webServer，保留 agents/tools/systemPrompt；0.3.0 不再依赖 connection", () => {
  assert.deepEqual(inject, ["agents", "tools", "systemPrompt", "webServer"]);
});

test("真实 Cordis 装载 apply：四个 API 路由注册，匿名 401、认证 200、未知 preset 400", async (t) => {
  const oldRoot = process.env.TOOL_REGISTRY_MODEL_ROOT;
  const oldHome = process.env.DSH_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tr-api-apply-"));
  process.env.TOOL_REGISTRY_MODEL_ROOT = root;
  process.env.DSH_HOME = path.join(root, "home");
  const routes = new Map();
  const ctx = new Context();
  await ctx.plugin(MemorySessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolsService);
  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  provideWebServices(ctx, routes);
  const fiber = ctx.plugin({ name, inject, apply }, { enabled: true, autoMetadata: false });
  await fiber;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://local").pathname;
    const route = routes.get(pathname);
    if (route === undefined) {
      res.statusCode = 404;
      res.end();
      return;
    }
    // 0.3.0 的路由级鉴权：未准入的请求不会进入 handler。
    if (route.auth === "required" && req.headers.cookie !== "authenticated") {
      res.statusCode = 401;
      res.end();
      return;
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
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
  assert.equal(
    [...routes.values()].every((route) => route.auth === "required"),
    true,
    "所有模型 API 路由必须声明 auth: 'required'（0.3.0 的路由级鉴权）",
  );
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
  await ctx.plugin(MemorySessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolsService);
  await ctx.plugin({ name: "native-tool-registry", inject: ["tools"], apply: NativeToolRegistry.apply });
  ctx.provide("agents", { list: () => [] });
  // 缺 webServer 时必须**显式失败**，不静默跳过 API 注册。
  //
  // 0.3.0 的 Cordis 在插件声明 `inject` 缺失的服务时就会拒绝装载
  // （"cannot get property \"webServer\" without inject"）——这比插件自己
  // 再查一遍更早、更明确。插件自己的 `typeof webServer.register !== "function"`
  // 检查保留为第二道防线（服务存在但形状不对的情形）。
  let thrown;
  await ctx.plugin(Object.assign((pluginCtx) => {
    try {
      apply(pluginCtx, { enabled: true, autoMetadata: false });
    } catch (error) {
      thrown = error;
    }
  }, { inject: ["tools", "systemPrompt", "agents"] }));
  assert.match(String(thrown), /webServer/u, "缺 webServer 必须显式失败，不得静默跳过 API");
});
