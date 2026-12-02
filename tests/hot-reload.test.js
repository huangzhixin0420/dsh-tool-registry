/**
 * 0.5.1 热更新契约：直接用真实 DSH/Cordis Loader 的 Entry.update 机制。
 *
 * 背景（生产事故）：0.5.0 的行为字段全部 volatile，设置页保存后 Loader 走
 * `_commitVolatile` 原地更新 ref，不重启插件 → `apply()` 不重跑，
 * `vectorCoordinator` 永远是启动时的 undefined，向量检索实际不生效。
 *
 * 实测的 Loader 行为（本文件真实加载 @deepseek-ai/cordis-plugin-loader，
 * 通过 `loader.root.create()` 挂一个全 volatile 的对照夹具）：
 *   - 只改 volatile 字段 → 只发 `loader/volatile-update`，apply 不重跑、dispose 0；
 *   - 这就是 0.5.0 的 bug 机制，也是本文件要防住的对象。
 *
 * 0.5.1 的修法：这些字段**必须保持 volatile**（DSH `dsh-settings:507` 对非
 * volatile 路径直接抛 `Config field "..." is not volatile`，设置页保存会失败），
 * 插件自己监听 `loader/volatile-update`，命中行为字段时主动 `ctx.fiber.restart()`
 * 把原地更新升级成真正的 dispose + apply；只改 vectorPreset 不重启。
 * 真实插件 + 真实 Loader 的端到端重载在 tests/vector-lifecycle.test.js 覆盖。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

import { Context } from "@deepseek-ai/cordis";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import { Config, BEHAVIOR_FIELDS, touchesBehaviorFields } from "../index.js";

const FIXTURE_DIR = pathToFileURL(new URL("./hot-reload-fixtures/", import.meta.url).pathname).href;

/** 静默 test 进程里的 Loader 日志，避免 reload 噪音。 */
function quietLogger(ctx) {
  ctx.logger.exporter({ colors: 0, export: () => {} });
}

test("0.5.0 事故复现：真实 Loader 对 volatile-only 配置变化不 dispose、不重跑 apply", async () => {
  globalThis.__hotReloadFixture = { apply: 0, dispose: 0, paths: [], applied: [] };
  const ctx = new Context();
  quietLogger(ctx);
  await ctx.plugin(Loader, { baseUrl: FIXTURE_DIR });
  const loader = ctx.get("loader");
  await loader.root.create({
    id: "fixture",
    name: "./volatile-only.mjs",
    config: { vectorSearch: false, vectorPreset: "" },
  });
  await loader.await();
  const state = globalThis.__hotReloadFixture;
  assert.equal(state.apply, 1);
  assert.equal(state.dispose, 0);

  const entry = [...loader.entries()].find((row) => row.options.id === "fixture");
  assert.ok(entry, "夹具 entry 必须已挂载");
  await entry.update({ config: { vectorSearch: true, vectorPreset: "" } });
  await loader.await();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(state.apply, 1, "0.5.0 机制：volatile 变化不会重跑 apply");
  assert.equal(state.dispose, 0, "0.5.0 机制：旧运行时不会被释放");
  assert.deepEqual(state.paths.at(-1), [["vectorSearch"]], "Loader 只发 volatile-update 路径");

  await entry.update({ config: { vectorSearch: true, vectorPreset: "local-bge-m3" } });
  await loader.await();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.apply, 1, "只改 preset 同样不会重跑 apply");
  assert.deepEqual(state.paths.at(-1), [["vectorPreset"]]);

  await ctx.fiber.dispose();
});

test("行为字段清单：10 个字段，vectorPreset 是纯 UI 状态不在其中", () => {
  assert.deepEqual([...BEHAVIOR_FIELDS], [
    "enabled",
    "autoMetadata",
    "vectorSearch",
    "vectorBackend",
    "vectorModelMirror",
    "vectorBaseURL",
    "vectorModel",
    "vectorApiKey",
    "vectorApiKeyEnv",
    "vectorTimeoutMs",
  ]);
  assert.equal(BEHAVIOR_FIELDS.includes("vectorPreset"), false);
  // 换模型源必须重建 runtime：下载器在构造时就固化了源，运行时改字段不会生效。
  assert.equal(BEHAVIOR_FIELDS.includes("vectorModelMirror"), true);
});

test("touchesBehaviorFields 只认行为字段路径（含嵌套/非法输入边界）", () => {
  assert.equal(touchesBehaviorFields([["vectorSearch"]]), true);
  assert.equal(touchesBehaviorFields([["vectorPreset"], ["vectorBaseURL"]]), true);
  assert.equal(touchesBehaviorFields([["vectorPreset"]]), false);
  assert.equal(touchesBehaviorFields([]), false);
  assert.equal(touchesBehaviorFields(undefined), false);
  assert.equal(touchesBehaviorFields("vectorSearch"), false);
  assert.equal(touchesBehaviorFields([[null]]), false);
  assert.equal(touchesBehaviorFields([["unknownField"]]), false);
});

test("行为字段必须保持 volatile：否则 dsh-settings 会拒绝设置页写入", () => {
  // dsh-settings/lib/index.js:507 对非 volatile 路径抛
  // `Config field "..." is not volatile`；这里用真实 schemastery 解析结果断言
  // meta.volatile，防止有人为了「让 Loader 重启」把它删掉而静默弄坏设置页。
  const resolved = Config({});
  for (const field of [...BEHAVIOR_FIELDS, "vectorPreset"]) {
    const descriptor = resolved[field];
    assert.ok(descriptor && typeof descriptor.get === "function", `${field} 必须是 volatile ref（设置页可写的前置条件）`);
  }
  for (const field of [...BEHAVIOR_FIELDS, "vectorPreset"]) {
    assert.equal(Config.dict[field]?.meta?.volatile, true, `${field} 的 schema meta.volatile 必须为 true`);
  }
});
