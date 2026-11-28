// 设置页纯逻辑测试：不依赖 DOM 与宿主模块加载器。
//
// client.js 是手写 ModuleLoader 客户端（window.__ModuleLoader__.load），
// 这里用桩替换 window / document，把 factory 跑一遍取出 exports.__test。
//
// Task 4 设置页提交 enabled 与 autoMetadata 两个布尔字段；旧数值输入、
// 翻译开关及其常量/解析/save op 都不恢复。两个 spec 同属一张
// SettingsFormModel，保存一次完整快照（单批 mutate）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");

/** 取出 factory 导出的 __test 出口。 */
function loadTestExports() {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  const runtime = { jsx: () => null, jsxs: () => null };
  const requireStub = () => runtime;
  new Function("window", "document", source)(windowStub, undefined);
  assert.ok(captured, "模块未被 __ModuleLoader__ 捕获");
  const module = captured.factory(requireStub);
  return module.__test;
}

/** 用可控的 SettingsFormModel 桩构造控制器，并记录所有 plan/save/mutate。 */
function loadControllerHarness(initial = { enabled: true, autoMetadata: true }) {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  const runtime = { jsx: () => null, jsxs: () => null };
  const calls = [];
  class FakeSettingsFormModel {
    constructor(scope, specs) {
      calls.push({ kind: "construct", scope, specs: specs.slice() });
      this.scope = scope;
      this.specs = specs;
      this.values = new Map(specs.map((spec) => [spec.field, spec.format(initial[spec.field])]));
      this.dirty = false;
    }
    field(name) { return { text: this.values.get(name) }; }
    shell() { return { available: true, writable: true, dirty: this.dirty }; }
    actions() {
      return {
        edit: (name, text) => {
          this.values.set(name, text);
          this.dirty = true;
        },
        discard: () => { this.dirty = false; },
      };
    }
    bind(project) { return { project }; }
    save() {
      const ops = this.specs.map((spec) => ({
        kind: "set", field: spec.field, value: spec.parse(this.values.get(spec.field))?.value,
      }));
      calls.push({ kind: "save", scope: this.scope, ops });
      this.dirty = false;
      return Promise.resolve();
    }
    dispose() { calls.push({ kind: "dispose" }); }
  }
  const requireStub = (id) => (id === "@deepseek-ai/dsh-client-ui-primitives"
    ? { SettingsFormModel: FakeSettingsFormModel }
    : runtime);
  new Function("window", "document", source)(windowStub, undefined);
  const module = captured.factory(requireStub);
  return { module, calls };
}

// ---- 双布尔字段契约（Task 4）----

test("client 声明插件 id", () => {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  new Function("window", "document", source)(windowStub, undefined);
  assert.equal(captured.id, "dsh-tool-registry");
});

test("inject 只声明本页真正用到的服务", () => {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  new Function("window", "document", source)(windowStub, undefined);
  const module = captured.factory(() => ({ jsx: () => null, jsxs: () => null }));
  // 本页不读 ctx.remote：漏声明会抛 cannot get property "remote" without inject，
  // 多声明则是无谓的依赖。
  assert.deepEqual(module.inject, ["slots", "configForms"]);
});

test("旧设置字段的常量与 spec 必须全部删除", () => {
  const t = loadTestExports();
  // 旧常量（数值字段与上限）不得再暴露。
  for (const name of ["DEFAULT_SUMMARY_LENGTH", "DEFAULT_LIMIT", "MAX_SUMMARY_LENGTH", "MAX_LIMIT"]) {
    assert.equal(name in t, false, `旧常量 ${name} 必须删除`);
  }
  // 旧 spec 不得再暴露。
  for (const name of ["AUTO_TRANSLATE_SPEC", "SUMMARY_LENGTH_SPEC", "DEFAULT_LIMIT_SPEC"]) {
    assert.equal(name in t, false, `旧 spec ${name} 必须删除`);
  }
  // 旧数值解析函数不得再暴露。
  for (const name of ["formatNumber", "parseDecimalInt", "parsePositiveInt", "clampSummaryLength", "clampDefaultLimit"]) {
    assert.equal(name in t, false, `旧数值函数 ${name} 必须删除`);
  }
  // FIELD_ORDER 恰好是两个当前布尔字段，顺序固定。
  assert.deepEqual(t.FIELD_ORDER, ["enabled", "autoMetadata"]);
});

test("源码不出现旧字段、向量/数值配置或数值输入框", () => {
  // 包括注释、UI 文案与保存 op 里的字段名：一句话都不能残留。
  assert.ok(!source.includes("autoTranslate"), "源码不得包含 autoTranslate");
  assert.ok(!source.includes("summaryLength"), "源码不得包含 summaryLength");
  assert.ok(!source.includes("defaultLimit"), "源码不得包含 defaultLimit");
  assert.ok(!source.includes("embedding"), "本期不新增向量配置");
  assert.ok(!source.includes("type: \"number\""), "不新增数值输入");
  assert.ok(source.includes('.tr-panel{box-sizing:border-box;width:100%;max-width:640px;padding:22px 24px 18px'), "保持原有紧凑面板尺寸");
});

// ---- 布尔归一（enabled 仍在用） ----

test("normalizeBoolean 只认 true / false，其余回落缺省", () => {
  const { normalizeBoolean } = loadTestExports();
  assert.equal(normalizeBoolean(true, false), true);
  assert.equal(normalizeBoolean(false, false), false);
  assert.equal(normalizeBoolean(true, true), true);
  assert.equal(normalizeBoolean(false, true), false);
  assert.equal(normalizeBoolean(undefined, false), false);
  assert.equal(normalizeBoolean(null, true), true);
  assert.equal(normalizeBoolean("true", false), false);
  assert.equal(normalizeBoolean(1, false), false);
  assert.equal(normalizeBoolean(0, true), true);
});

test("parseBoolean 只接受 \"true\" / \"false\"", () => {
  const { parseBoolean } = loadTestExports();
  assert.deepEqual(parseBoolean("true"), { kind: "set", value: true });
  assert.deepEqual(parseBoolean("false"), { kind: "set", value: false });
  assert.equal(parseBoolean("TRUE"), undefined);
  assert.equal(parseBoolean("True"), undefined);
  assert.equal(parseBoolean("1"), undefined);
  assert.equal(parseBoolean("0"), undefined);
  assert.equal(parseBoolean(""), undefined);
  assert.equal(parseBoolean(" yes "), undefined);
});

test("formatBoolean 输出可被 parseBoolean 读回", () => {
  const { formatBoolean, parseBoolean } = loadTestExports();
  assert.equal(formatBoolean(true, false), "true");
  assert.equal(formatBoolean(false, false), "false");
  assert.equal(formatBoolean(undefined, false), "false");
  assert.deepEqual(parseBoolean(formatBoolean(true, false)), { kind: "set", value: true });
  assert.deepEqual(parseBoolean(formatBoolean(false, false)), { kind: "set", value: false });
});

// ---- 字段 spec：非法值进不了提交队列 ----

test("enabled spec：format 与 parse 互逆，非法输入返回 undefined", () => {
  const { ENABLED_SPEC } = loadTestExports();
  assert.equal(ENABLED_SPEC.field, "enabled");
  assert.equal(ENABLED_SPEC.format(true), "true");
  assert.equal(ENABLED_SPEC.format(false), "false");
  assert.equal(ENABLED_SPEC.format(undefined), "false");
  assert.deepEqual(ENABLED_SPEC.parse("true"), { kind: "set", value: true });
  assert.deepEqual(ENABLED_SPEC.parse("false"), { kind: "set", value: false });
  assert.equal(ENABLED_SPEC.parse("TRUE"), undefined);
  assert.equal(ENABLED_SPEC.parse("1"), undefined);
  assert.equal(ENABLED_SPEC.parse(""), undefined);
});

test("autoMetadata spec：缺省 true，非法输入返回 undefined", () => {
  const { AUTO_METADATA_SPEC } = loadTestExports();
  assert.equal(AUTO_METADATA_SPEC.field, "autoMetadata");
  assert.equal(AUTO_METADATA_SPEC.format(true), "true");
  assert.equal(AUTO_METADATA_SPEC.format(false), "false");
  assert.equal(AUTO_METADATA_SPEC.format(undefined), "true");
  assert.equal(AUTO_METADATA_SPEC.format("bad"), "true");
  assert.deepEqual(AUTO_METADATA_SPEC.parse("true"), { kind: "set", value: true });
  assert.deepEqual(AUTO_METADATA_SPEC.parse("false"), { kind: "set", value: false });
  assert.equal(AUTO_METADATA_SPEC.parse("TRUE"), undefined);
  assert.equal(AUTO_METADATA_SPEC.parse("1"), undefined);
  assert.equal(AUTO_METADATA_SPEC.parse(""), undefined);
});

test("两个 spec 同属一张 SettingsFormModel：单批保存完整快照", async () => {
  const { module, calls } = loadControllerHarness({ enabled: false, autoMetadata: true });
  const scope = { id: "tool-registry" };
  const controller = new module.__test.ToolRegistryController(scope);
  assert.equal(calls.filter((call) => call.kind === "construct").length, 1, "只创建一张表单");
  assert.deepEqual(calls[0].specs.map((spec) => spec.field), ["enabled", "autoMetadata"]);
  assert.equal(calls[0].scope, scope);

  const injected = controller.inject();
  injected.setEnabled(true);
  injected.setAutoMetadata(false);
  await injected.save();

  const saves = calls.filter((call) => call.kind === "save");
  assert.equal(saves.length, 1, "一次保存只调用一次 form.save()");
  assert.deepEqual(saves[0].ops, [
    { kind: "set", field: "enabled", value: true },
    { kind: "set", field: "autoMetadata", value: false },
  ], "一次提交必须包含两个字段的完整快照");
  controller.dispose();
});

// ---- 插槽契约：表单必须挂在组合包详情页的 plugins.bundle.config（keyed slot）----
//
// 3918 隔离 DOM 验收两轮确认：settings.section 宿主根本不渲染；第一轮改成的
// plugins.item 也只服务官方内置插件卡片（list slot，要求 id/label），已安装
// 组合包的详情页是 PackageDetail，其配置区按 `renderSlot("plugins.bundle.config",
// {view:"page"}, {entryKey: pkg.name})` 渲染——keyed slot，条目必须携带
// `key: 组合包包名`（宿主 ledger 用 entry.options.key 收集可配置组合包）。
// 这里调用真实 module.apply(ctx)，用最小 fake ctx 捕获注册行为断言。

/**
 * 构造最小 fake ctx：捕获 slots.inject / slots.register / effect 调用。
 * configForms 返回桩 scope；whileServed 立即回调（同步 served 集合）；
 * effect 的工厂立即执行（cordis 语义：回调返回 disposer）。
 */
function createFakeCtx() {
  const calls = { inject: [], register: [], effects: [] };
  const served = new Set(["tool-registry"]);
  const ctx = {
    configForms: {
      get: (ns) => ({ id: ns }),
      whileServed: (_names, fn) => fn(served),
    },
    slots: {
      inject: (slot, render) => {
        calls.inject.push(slot);
        return render();
      },
      register: (def) => { calls.register.push(def); },
    },
    effect: (factory, label) => {
      calls.effects.push(label);
      return factory();
    },
  };
  return { ctx, calls };
}

test("apply 把设置表单注册到组合包详情页的 plugins.bundle.config 插槽", () => {
  const { module } = loadControllerHarness();
  const { ctx, calls } = createFakeCtx();
  module.apply(ctx);
  // slots.inject 与 slots.register 必须一致地使用 plugins.bundle.config：
  // settings.section（第一轮之前的旧实现）与 plugins.item（第一轮的中间实现）
  // 都不会被已安装组合包的 PackageDetail 渲染。
  assert.equal(calls.inject.length, 1, "应有一次 slots.inject 调用");
  assert.equal(calls.inject[0], "plugins.bundle.config");
  assert.equal(calls.register.length, 1, "应有一次 slots.register 调用");
  const def = calls.register[0];
  assert.equal(def.name, "plugins.bundle.config", "register 的插槽名必须是 plugins.bundle.config");
  assert.equal(def.key, "dsh-tool-registry", "keyed slot 的 key 必须是组合包包名 dsh-tool-registry（宿主按 entryKey=pkg.name 过滤）");
  assert.equal(typeof def.inject, "function", "条目必须提供 inject 以渲染表单");
});

test("apply 注册的 plugins.bundle.config 条目 inject 可产出表单注入面", async () => {
  const { module } = loadControllerHarness({ enabled: false, autoMetadata: true });
  const { ctx, calls } = createFakeCtx();
  module.apply(ctx);
  const def = calls.register[0];
  const injected = def.inject();
  // 注入面走控制器：set* 走暂存、save 走单批 mutate。
  injected.setEnabled(true);
  injected.setAutoMetadata(true);
  await injected.save();
  assert.ok(injected.hooks && injected.hooks.toolRegistry, "注入面必须带 hooks.toolRegistry 快照订阅");
});

// ---- 摘要 ----

test("buildSummary 停用时只说保留配置", () => {
  const { buildSummary } = loadTestExports();
  assert.equal(buildSummary({ enabled: false }), "已停用，配置保留");
  assert.equal(buildSummary({ enabled: false, autoMetadata: false }), "已停用，配置保留");
});

test("buildSummary 区分自动双语词表与仅本地检索", () => {
  const { buildSummary } = loadTestExports();
  assert.equal(buildSummary({ enabled: true, autoMetadata: true }), "已启用，自动双语词表");
  assert.equal(buildSummary({ enabled: true, autoMetadata: false }), "已启用，仅本地检索");
  assert.ok(!buildSummary({ enabled: true, autoMetadata: true }).includes("自动翻译"));
  assert.ok(!buildSummary({ enabled: true, autoMetadata: false }).includes("条"));
});
