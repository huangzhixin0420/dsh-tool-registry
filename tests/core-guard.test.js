/**
 * 启动能力守卫：官方 core 上必须**启动即报错**，而不是留到首个会话再炸或让
 * `includeOwn` 静默失效。
 *
 * 官方 `@deepseek-ai/dsh-tools` 没有 `catalog()`；`restrict()` 存在但不认
 * `includeOwn`，只会门控继承层，own 层的 Team/MCP 工具直接漏出准入且不报错。
 * 守卫在 `apply()` 里、`enabled` 判定之后检查这两个能力，缺失即抛。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";

import { apply } from "../index.js";

/** 官方 core 的替身：有 `restrict`，没有 `catalog`。 */
function officialTools() {
  return { restrict: () => () => {} };
}

/**
 * 最小 fake root ctx：只提供守卫与 `apply()` 同步路径会用到的字段。
 * @param {object} tools - `ctx.tools` 替身。
 * @returns {{ctx: object, warnings: string[]}} ctx 与收集到的 warning。
 */
function fakeCtx(tools) {
  const warnings = [];
  return {
    ctx: { tools, logger: { warn: (line) => warnings.push(line) } },
    warnings,
  };
}

test("官方 core（无 catalog）启用插件时 apply 直接抛错", () => {
  const { ctx, warnings } = fakeCtx(officialTools());
  assert.throws(
    () => apply(ctx, { enabled: true, autoMetadata: false }),
    (error) => {
      assert.match(error.message, /定制 core/);
      assert.match(error.message, /0\.2\.2-rc\.3\.unified\.1/);
      assert.match(error.message, /官方 core/);
      assert.match(error.message, /tools\.catalog/);
      assert.match(error.message, /includeOwn/);
      return true;
    },
  );
  assert.deepEqual(warnings, [], "守卫必须抛错，不能只记 warning 后继续");
});

test("catalog 存在但 restrict 缺失同样拒绝启动", () => {
  const { ctx } = fakeCtx({ catalog: () => [] });
  assert.throws(() => apply(ctx, { enabled: true, autoMetadata: false }), /定制 core/);
});

test("tools 服务缺失（undefined）时报错信息仍可读", () => {
  const { ctx } = fakeCtx(undefined);
  assert.throws(() => apply(ctx, { enabled: true, autoMetadata: false }), /0\.2\.2-rc\.3\.unified\.1/);
});

test("插件停用时保持惰性：官方 core 上不探测、不抛错", () => {
  const { ctx, warnings } = fakeCtx(officialTools());
  assert.equal(apply(ctx, { enabled: false }), undefined);
  assert.deepEqual(warnings, []);
});

test("定制 core 上守卫放行，apply 不因能力探测失败", async () => {
  const ctx = new Context();
  ctx.provide("webServer", { register: () => () => {} });
  ctx.provide("connection", { requestRejection: () => undefined });
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolsService);
  assert.equal(typeof ctx.tools.catalog, "function", "运行时必须是定制 core");
  assert.equal(typeof ctx.tools.restrict, "function");
  // autoMetadata=false：守卫通过后同步路径不读 DSH_HOME，测试不碰真实 ~/.dsh。
  assert.doesNotThrow(() => apply(ctx, { enabled: true, autoMetadata: false }));
  assert.deepEqual(ctx.tools.catalog(undefined), [], "root 层不应被注册目录工具");
});
