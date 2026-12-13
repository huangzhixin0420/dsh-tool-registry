/**
 * 启动能力守卫：不认准入扩展的 core 上必须**启动即报错**，而不是留到首个会话
 * 再炸，或让 `includeOwn` 静默失效。
 *
 * 0.3.0 的 `restrict()` 对未知键**不报错**（TypeScript 结构类型在运行时被擦掉），
 * 所以「有没有 `includeOwn`」不能靠读源码判断，只能**实测**：own 层注册的工具
 * 是否真的被掩蔽。守卫用一次性探测 scope 做这件事（见 `lib/core-capabilities.js`）。
 *
 * 两种不满足能力的情形都必须拒绝启动：
 * - 缺 `catalog(scope)`：目录拿不到「限制前」的注册全集，`tool_search` 搜不到
 *   未激活的工具，按需加载失去意义；
 * - `restrict()` 不认 `includeOwn`：own 层（Team 的 `send_message`、MCP 工具）
 *   直接漏出准入，**没有任何报错**——这是最危险的形态。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { PersistedSessionDataService } from "@deepseek-ai/dsh-session-data-persisted";

import { apply } from "../index.js";

/** 不认准入扩展的 core 替身：有 `restrict`，没有 `catalog`。 */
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

test("不认准入扩展的 core（无 catalog）启用插件时 apply 直接抛错", () => {
  const { ctx, warnings } = fakeCtx(officialTools());
  assert.throws(
    () => apply(ctx, { enabled: true, autoMetadata: false }),
    (error) => {
      assert.match(error.message, /dsh-tools/);
      assert.match(error.message, /0\.3\.0/);
      assert.match(error.message, /tools\.catalog/);
      assert.match(error.message, /includeOwn/);
      return true;
    },
  );
  assert.deepEqual(warnings, [], "守卫必须抛错，不能只记 warning 后继续");
});

test("catalog 存在但 restrict 缺失同样拒绝启动", () => {
  const { ctx } = fakeCtx({ catalog: () => [] });
  assert.throws(() => apply(ctx, { enabled: true, autoMetadata: false }), /dsh-tools/);
});

test("tools 服务缺失（undefined）时报错信息仍可读", () => {
  const { ctx } = fakeCtx(undefined);
  assert.throws(() => apply(ctx, { enabled: true, autoMetadata: false }), /0\.3\.0/);
});

test("插件停用时保持惰性：不认准入扩展的 core 上不探测、不抛错", () => {
  const { ctx, warnings } = fakeCtx(officialTools());
  assert.equal(apply(ctx, { enabled: false }), undefined);
  assert.deepEqual(warnings, []);
});

test("支持准入扩展的 core 上守卫放行，apply 不因能力探测失败", async () => {
  const ctx = new Context();
  ctx.provide("webServer", { register: () => () => {} });
  await ctx.plugin(PersistedSessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolsService);
  assert.equal(typeof ctx.tools.catalog, "function", "运行时 core 必须提供 catalog(scope)");
  assert.equal(typeof ctx.tools.restrict, "function");

  // `apply()` 在真实部署里收到的是**注入了 tools 的插件上下文**（插件声明
  // `inject: [..., "tools"]`），能力探测要在那个上下文里 mint 探测 scope。
  // 这里如实复现该形态，而不是拿 root ctx 直接调 apply。
  let applyError;
  await ctx.plugin(Object.assign((pluginCtx) => {
    // autoMetadata=false：守卫通过后同步路径不读 DSH_HOME，测试不碰真实 ~/.dsh。
    try {
      apply(pluginCtx, { enabled: true, autoMetadata: false });
    } catch (error) {
      applyError = error;
    }
  }, { inject: ["tools", "systemPrompt", "webServer", "agents"] }));
  assert.equal(applyError, undefined, `apply 不应抛错：${applyError?.message ?? ""}`);
  assert.deepEqual(ctx.tools.catalog(undefined), [], "root 层不应被注册目录工具");
});
