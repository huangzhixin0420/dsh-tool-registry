/**
 * 主设置页「工具检索」纯逻辑 + 假 jsx 树测试（0.6.0 纯本地）。
 *
 * 不依赖真实 DOM：桩替换 window / document / react/jsx-runtime，跑 client factory。
 * 0.6.0 页面：四个本地模型卡片 + 自定义本地端点；没有 API Key、凭据引用、
 * remote.credentials 注入。旧 vectorApiKeyEnv 字段仍隐藏保留以兼容旧 patch。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { VECTOR_PRESETS, CUSTOM_PRESET_ID as LIB_CUSTOM_PRESET_ID } from "../lib/vector-presets.js";

const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

/** 最简 jsx 记录器：把 React 元素记录成可遍历的普通对象树。 */
function createJsxRuntime() {
  const render = (type, props) => (typeof type === "function"
    ? type(props || {})
    : { type, props: props || {} });
  return { jsx: render, jsxs: render };
}

/** 深度优先遍历假 jsx 树。 */
function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node !== "object") return;
  visit(node);
  const children = node.props && node.props.children;
  if (children === undefined || children === null) return;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) walk(child, visit);
}

/** 取出 factory 导出的 __test 出口。 */
function loadTestExports() {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  new Function("window", "document", source)(windowStub, undefined);
  assert.ok(captured, "模块未被 __ModuleLoader__ 捕获");
  const module = captured.factory(() => createJsxRuntime());
  return module.__test;
}

/**
 * 可控的 SettingsFormModel 桩：field/actions/shell/bind/save。
 * 0.6.0 不再有 secrets 参数；这里仍记录 construct 以断言没有 secret 通道。
 */
function loadControllerHarness(initial = {}, windowSetup = undefined) {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  if (typeof windowSetup === "function") windowSetup(windowStub);
  const jsxRuntime = createJsxRuntime();
  const calls = { constructs: [], saves: [] };
  class FakeSettingsFormModel {
    constructor(scope, specs, secrets) {
      calls.constructs.push({ scope, specs: specs.slice(), secrets: (secrets || []).slice() });
      this.specs = specs;
      this.values = new Map(specs.map((spec) => [spec.field, spec.format(initial[spec.field])]));
      this.dirty = false;
      this.failed = false;
      this.projectFn = undefined;
    }
    invalid() {
      return this.specs.some((spec) => spec.parse(this.values.get(spec.field)) === undefined);
    }
    field(name) { return { text: this.values.get(name) }; }
    shell() {
      return { available: true, writable: true, dirty: this.dirty, invalid: this.invalid(), saving: false, failed: this.failed };
    }
    actions() {
      return {
        edit: (name, text) => {
          this.values.set(name, text);
          this.dirty = true;
          if (typeof this.projectFn === "function") this.projectFn();
        },
        discard: () => { this.dirty = false; },
      };
    }
    bind(project) {
      this.projectFn = project;
      project();
      return { project, set() {} };
    }
    async save() {
      const ops = this.specs.map((spec) => {
        const intent = spec.parse(this.values.get(spec.field));
        if (intent === undefined) return { kind: "invalid", field: spec.field };
        return { kind: intent.kind, field: spec.field, value: intent.value };
      });
      calls.saves.push({ ops });
      this.dirty = false;
    }
    dispose() {}
  }
  const requireStub = (id) => (id === "@deepseek-ai/dsh-client-ui-primitives"
    ? { SettingsFormModel: FakeSettingsFormModel }
    : jsxRuntime);
  // 把裸 setTimeout/clearTimeout 也作为函数参数传入：严格 Window 测试里它们会
  // 校验 this===window，能真正复现旧代码「赋给实例后当方法调用」的浏览器异常。
  new Function("window", "document", "setTimeout", "clearTimeout", source)(
    windowStub,
    undefined,
    windowStub.setTimeout ?? setTimeout,
    windowStub.clearTimeout ?? clearTimeout,
  );
  const module = captured.factory(requireStub);
  return { module, calls };
}

function makeController(harness, initial = {}) {
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {});
  return { controller };
}

function renderSection(harness, controller) {
  const injectFace = controller.inject();
  const props = Object.assign({}, injectFace, {
    useToolRegistry: (selector) => selector(controller.projection()),
  });
  return harness.module.__test.ToolRegistrySection(props);
}

function collect(tree, predicate) {
  const found = [];
  walk(tree, (node) => { if (predicate(node)) found.push(node); });
  return found;
}

// ---- 模块与依赖 ----

test("client 声明插件 id", () => {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  new Function("window", "document", source)(windowStub, undefined);
  assert.equal(captured.id, "dsh-tool-registry");
});

test("inject 只声明设置页插槽 + configForms，不再依赖 remote", () => {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  new Function("window", "document", source)(windowStub, undefined);
  const module = captured.factory(() => createJsxRuntime());
  assert.deepEqual(module.inject, ["slots", "configForms"]);
  assert.equal(module.inject.includes("remote"), false);
  assert.equal(module.inject.includes("remote.credentials"), false);
});

test("package.json 只预载主设置宿主，不含 api-remotes / plugin-manager", () => {
  assert.deepEqual(manifest.dsh.client.inject, ["@deepseek-ai/dsh-client-ui-settings"]);
  assert.equal(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-api-remotes"), false);
  assert.equal(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-plugin-manager"), false);
});

test("源码不残留云端/API Key/凭据读写", () => {
  for (const banned of [
    "api.openai.com", "api.jina.ai", "OPENAI_API_KEY", "JINA_API_KEY",
    "text-embedding-3-small", "jina-embeddings-v3",
    "remote.credentials", "setVectorApiKey", "VECTOR_API_KEY_FIELD",
  ]) {
    assert.equal(source.includes(banned), false, `不得残留 ${banned}`);
  }
  assert.equal(source.includes("plugins.bundle.config"), false);
  assert.doesNotMatch(source, /sk-[A-Za-z0-9]{12,}/u);
});

// ---- 预设与规格 ----

test("客户端 PRESETS 与 lib/vector-presets.js 逐字段一致，且全部本地", () => {
  const t = loadTestExports();
  assert.equal(t.CUSTOM_PRESET_ID, LIB_CUSTOM_PRESET_ID);
  assert.equal(t.PRESETS.length, 4);
  assert.equal(t.PRESETS.length, VECTOR_PRESETS.length);
  for (let index = 0; index < VECTOR_PRESETS.length; index += 1) {
    assert.deepEqual(t.PRESETS[index], VECTOR_PRESETS[index]);
  }
  assert.deepEqual(t.PRESETS.map((preset) => preset.id), [
    "local-minilm-multilingual",
    "local-bge-small-zh",
    "local-bge-base-zh",
    "local-bge-m3",
  ]);
  assert.ok(t.PRESETS.every((preset) => preset.baseURL === "http://127.0.0.1:18888/v1"));
});

test("默认值：本地 18888、512 维 bge-small、30s、默认预设 512", () => {
  const t = loadTestExports();
  assert.equal(t.DEFAULT_VECTOR_BASE_URL, "http://127.0.0.1:18888/v1");
  assert.equal(t.DEFAULT_VECTOR_MODEL, "bge-small-zh-v1.5");
  assert.equal(t.DEFAULT_VECTOR_PRESET, "local-bge-small-zh");
  assert.equal(t.DEFAULT_VECTOR_TIMEOUT_MS, 30000);
  assert.equal(t.VECTOR_MODEL_SPEC.format(undefined), "bge-small-zh-v1.5");
  assert.equal(t.VECTOR_BASE_URL_SPEC.format(undefined), "http://127.0.0.1:18888/v1");
  assert.equal(t.VECTOR_TIMEOUT_SPEC.format(undefined), "30000");
});

test("normalizeTimeoutText 夹紧范围，parseTimeout 只认 1..120000 整数", () => {
  const t = loadTestExports();
  assert.equal(t.normalizeTimeoutText(8000), "8000");
  assert.equal(t.normalizeTimeoutText(1234.6), "1235");
  assert.equal(t.normalizeTimeoutText(0), "1");
  assert.equal(t.normalizeTimeoutText(999999), "120000");
  assert.equal(t.normalizeTimeoutText("abc"), "");
  assert.deepEqual(t.parseTimeout("5000"), { kind: "set", value: 5000 });
  assert.deepEqual(t.parseTimeout(""), { kind: "clear" });
  assert.equal(t.parseTimeout("1.5"), undefined);
  assert.equal(t.parseTimeout("0"), undefined);
  assert.equal(t.parseTimeout("120001"), undefined);
});

test("八个字段 + 隐藏 vectorApiKeyEnv，无 secret 通道", () => {
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);
  const { specs, secrets } = harness.calls.constructs[0];
  assert.deepEqual(specs.map((spec) => spec.field), harness.module.__test.FIELD_ORDER);
  assert.deepEqual(harness.module.__test.FIELD_ORDER, [
    "enabled", "autoMetadata", "vectorSearch", "vectorPreset",
    "vectorBaseURL", "vectorModel", "vectorApiKeyEnv", "vectorTimeoutMs",
  ]);
  assert.deepEqual(secrets, [], "0.6.0 不再有 write-only secret");
  assert.deepEqual(harness.module.__test.VECTOR_API_KEY_ENV_SPEC.parse(""), { kind: "set", value: "" });
  assert.deepEqual(harness.module.__test.VECTOR_API_KEY_ENV_SPEC.parse("OLD_REF"), { kind: "set", value: "OLD_REF" });
  controller.dispose();
});

// ---- 预设点击 ----

test("默认 512 卡片：点 BGE-small 写入本地字段并开启向量检索", async () => {
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);
  controller.inject().applyPreset("local-bge-small-zh");
  const projection = controller.projection();
  assert.equal(projection.selectedPreset, "local-bge-small-zh");
  assert.equal(projection.vectorSearch, true);
  assert.equal(projection.vectorBaseURL, "http://127.0.0.1:18888/v1");
  assert.equal(projection.vectorModel, "bge-small-zh-v1.5");
  assert.equal(projection.vectorTimeoutMs, "30000");
  await controller.save();
  const byField = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op]));
  assert.equal(byField.vectorPreset.value, "local-bge-small-zh");
  assert.equal(byField.vectorModel.value, "bge-small-zh-v1.5");
  assert.equal(byField.vectorBaseURL.value, "http://127.0.0.1:18888/v1");
  assert.equal(byField.vectorTimeoutMs.value, 30000);
  assert.equal(byField.vectorApiKeyEnv.value, "", "本地预设清空旧凭据引用");
  assert.equal(byField.enabled.value, false);
  assert.equal(byField.autoMetadata.value, true);
  controller.dispose();
});

test("四个本地预设都能点：维度/模型/超时正确", () => {
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);
  const expected = {
    "local-minilm-multilingual": ["paraphrase-multilingual-MiniLM-L12-v2", 384],
    "local-bge-small-zh": ["bge-small-zh-v1.5", 512],
    "local-bge-base-zh": ["bge-base-zh-v1.5", 768],
    "local-bge-m3": ["bge-m3", 1024],
  };
  for (const [id, [model, dimensions]] of Object.entries(expected)) {
    controller.inject().applyPreset(id);
    const projection = controller.projection();
    assert.equal(projection.selectedPreset, id);
    assert.equal(projection.vectorModel, model);
    assert.equal(projection.vectorBaseURL, "http://127.0.0.1:18888/v1");
    assert.equal(projection.vectorTimeoutMs, "30000");
    assert.equal(harness.module.__test.findPreset(id).dimensions, dimensions);
  }
  controller.dispose();
});

test("自定义本地端点：保留现有 baseURL/model/timeout，只标 custom 并展开高级区", async () => {
  const harness = loadControllerHarness({
    vectorBaseURL: "http://127.0.0.1:9999/v1",
    vectorModel: "my-local-embedding",
    vectorTimeoutMs: 8000,
    vectorSearch: false,
  });
  const { controller } = makeController(harness);
  assert.equal(controller.projection().selectedPreset, "custom");
  controller.inject().applyPreset("custom");
  const projection = controller.projection();
  assert.equal(projection.selectedPreset, "custom");
  assert.equal(projection.vectorSearch, true);
  assert.equal(projection.vectorBaseURL, "http://127.0.0.1:9999/v1");
  assert.equal(projection.vectorModel, "my-local-embedding");
  assert.equal(projection.vectorTimeoutMs, "8000");
  assert.equal(projection.advancedOpen, true);
  await controller.save();
  const byField = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op]));
  assert.equal(byField.vectorPreset.value, "custom");
  assert.equal(byField.vectorBaseURL.value, "http://127.0.0.1:9999/v1");
  controller.dispose();
});

test("旧 local-bge-m3 配置显示原卡片；旧云端配置回落自定义", () => {
  const m3Harness = loadControllerHarness({
    vectorSearch: true,
    vectorPreset: "local-bge-m3",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorModel: "bge-m3",
    vectorTimeoutMs: 30000,
  });
  const m3 = makeController(m3Harness).controller.projection();
  assert.equal(m3.selectedPreset, "local-bge-m3");
  assert.equal(m3.vectorModel, "bge-m3");
  assert.equal(m3.vectorTimeoutMs, "30000");

  const cloudHarness = loadControllerHarness({
    vectorSearch: true,
    vectorPreset: "openai-small",
    vectorBaseURL: "https://api.openai.com/v1",
    vectorModel: "text-embedding-3-small",
  });
  const cloud = makeController(cloudHarness).controller.projection();
  assert.equal(cloud.selectedPreset, "custom", "云端旧配置只显示自定义，不自动改写");
  m3Harness.module === cloudHarness.module;
});

// ---- 高级区 / 渲染 ----

test("高级区默认折叠，展开后只有 Base URL / 模型名 / 超时", () => {
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);
  let tree = renderSection(harness, controller);
  assert.equal(collect(tree, (node) => node.props && node.props["data-tr-advanced-toggle"] !== undefined).length, 1);
  assert.equal(collect(tree, (node) => node.type === "input" && node.props.id === "tr-vector-timeout").length, 0);

  controller.inject().setAdvancedOpen(true);
  tree = renderSection(harness, controller);
  const ids = ["tr-vector-base-url", "tr-vector-model", "tr-vector-timeout"];
  for (const id of ids) {
    assert.equal(collect(tree, (node) => node.type === "input" && node.props.id === id).length, 1, `缺输入框 ${id}`);
  }
  assert.equal(collect(tree, (node) => node.type === "input" && node.props.id === "tr-vector-api-key").length, 0);
  assert.equal(collect(tree, (node) => node.type === "input" && node.props.id === "tr-vector-key-env").length, 0);
  controller.dispose();
});

test("超时可编辑：合法值进保存 op；非法值标 invalid 且禁保存", async () => {
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);
  controller.inject().setVectorTimeout("12000");
  assert.equal(controller.projection().vectorTimeoutMs, "12000");
  assert.equal(controller.projection().canSave, true);
  await controller.save();
  assert.equal(harness.calls.saves[0].ops.find((op) => op.field === "vectorTimeoutMs").value, 12000);

  const invalidHarness = loadControllerHarness();
  const invalid = makeController(invalidHarness).controller;
  invalid.inject().setVectorTimeout("abc");
  assert.equal(invalid.projection().timeoutValid, false);
  assert.equal(invalid.projection().invalid, true);
  assert.equal(invalid.projection().canSave, false);
  invalid.dispose();
  controller.dispose();
});

test("主设置渲染：五张卡片（4 本地 + 自定义），默认无配置时 512 卡选中", () => {
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);
  const tree = renderSection(harness, controller);
  const cards = collect(tree, (node) => node.props && node.props["data-tr-preset"] !== undefined);
  assert.deepEqual(cards.map((card) => card.props["data-tr-preset"]), [
    "local-minilm-multilingual", "local-bge-small-zh", "local-bge-base-zh", "local-bge-m3", "custom",
  ]);
  assert.equal(cards.every((card) => card.props.role === "radio"), true);
  const selected = cards.filter((card) => card.props["data-selected"] === "true");
  assert.equal(selected.length, 1);
  assert.equal(selected[0].props["data-tr-preset"], "local-bge-small-zh", "默认 512");
  const names = cards.map((card) => walkText(card));
  assert.ok(names.some((text) => text.includes("自定义本地端点")));
  assert.equal(collect(tree, (node) => node.type === "input" && node.props.id === "tr-vector-api-key").length, 0);
  controller.dispose();
});

function walkText(node) {
  const parts = [];
  walk(node, (item) => {
    if (typeof item.props.children === "string") parts.push(item.props.children);
  });
  return parts.join(" ");
}

test("卡片描述显示维度/语言/定位；未下载模型不写体积", () => {
  const t = loadTestExports();
  const byId = Object.fromEntries(t.PRESETS.map((preset) => [preset.id, preset.description]));
  assert.match(byId["local-minilm-multilingual"], /384 维.*多语言/u);
  assert.match(byId["local-bge-small-zh"], /512 维.*95\.8MB.*中文/u);
  assert.match(byId["local-bge-base-zh"], /768 维.*中文/u);
  assert.match(byId["local-bge-m3"], /1024 维.*多语言/u);
  for (const id of ["local-minilm-multilingual", "local-bge-base-zh", "local-bge-m3"]) {
    assert.doesNotMatch(byId[id], /\b(?:MB|GB|KiB|MiB)\b/u);
  }
});

// ---- 注册与摘要 ----

test("apply 注册到主设置 settings.section（id/order/label）", () => {
  const harness = loadControllerHarness();
  const registered = [];
  const injected = [];
  const ctx = {
    configForms: { get: (ns) => { assert.equal(ns, "tool-registry"); return { name: ns }; } },
    slots: {
      inject: (name, factory) => { injected.push(name); return factory(); },
      register: (options, component) => { registered.push({ options, component }); return { dispose: () => {} }; },
    },
    effect: (factory) => { factory(); },
  };
  harness.module.apply(ctx);
  assert.deepEqual(injected, ["settings.section"]);
  assert.equal(registered.length, 1);
  const { options } = registered[0];
  assert.equal(options.name, "settings.section");
  assert.equal(options.id, "tool-registry");
  assert.equal(options.order, 12);
  assert.equal(options.label(), "工具检索");
  assert.equal(typeof options.inject().applyPreset, "function");
  assert.equal(typeof options.inject().editVectorField, "function");
  assert.equal(typeof options.inject().save, "function");
});

test("buildSummary 反映本地预设名与自定义本地端点", () => {
  const t = loadTestExports();
  assert.equal(t.buildSummary({ enabled: false }), "已停用，配置保留");
  assert.equal(t.buildSummary({ enabled: true, autoMetadata: true, vectorSearch: false }), "已启用，自动双语词表");
  assert.equal(
    t.buildSummary({
      enabled: true, autoMetadata: true, vectorSearch: true, vectorReady: true,
      selectedPreset: "local-bge-small-zh",
    }),
    "已启用，自动双语词表 + 向量检索（BGE-small 中文）",
  );
  assert.equal(
    t.buildSummary({
      enabled: true, autoMetadata: true, vectorSearch: true, vectorReady: true,
      selectedPreset: "custom",
    }),
    "已启用，自动双语词表 + 向量检索（自定义本地端点）",
  );
});

/**
 * 0.7.0：服务端下载状态渲染与“下载并启用”自动保存。
 */
function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function makeTransport(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    const handler = routes[url];
    if (handler === undefined) return response({ ok: false, error: "not found" }, 404);
    return handler(init);
  };
  return { fetchImpl, calls };
}

test("0.7.0 卡片渲染：下载中显示百分比/字节/速度/取消，失败显示真实错误与重试", () => {
  const harness = loadControllerHarness();
  const { fetchImpl } = makeTransport({});
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: fetchImpl,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.modelRequested = true;
  controller.applyModelSnapshot([{
    presetId: "local-bge-small-zh",
    state: "downloading",
    installed: false,
    percent: 42,
    downloadedBytes: 100,
    totalBytes: 200,
    speedBytesPerSecond: 50,
  }], "");
  let tree = renderSection(harness, controller);
  const status = collect(tree, (node) => node.props && node.props["data-tr-model-status"] === "local-bge-small-zh")[0];
  assert.match(walkText(status), /42%.*100 B\/200 B.*50 B\/s/u);
  const action = collect(tree, (node) => node.props && node.props["data-tr-model-action"] === "local-bge-small-zh")[0];
  assert.equal(walkText(action), "取消");
  const progress = collect(tree, (node) => node.props && node.props["data-tr-progress"] === "local-bge-small-zh")[0];
  assert.equal(progress.props.style.width, "42%");

  controller.applyModelSnapshot([{
    presetId: "local-bge-small-zh",
    state: "failed",
    installed: false,
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 200,
    speedBytesPerSecond: 0,
    error: "HTTP 503：镜像暂时不可用",
  }], "");
  tree = renderSection(harness, controller);
  const errorNode = collect(tree, (node) => node.props && node.props["data-tr-model-error"] === "local-bge-small-zh")[0];
  assert.match(walkText(errorNode), /HTTP 503/u);
  const retry = collect(tree, (node) => node.props && node.props["data-tr-model-action"] === "local-bge-small-zh")[0];
  assert.equal(walkText(retry), "重试下载");
  controller.dispose();
});

test("0.7.0 下载并启用：POST presetId → 状态变为已安装 → 先维度自检再一次性保存", async () => {
  const harness = loadControllerHarness();
  const calls = [];
  const transport = {
    "/tool-registry/models/download": (init) => {
      calls.push(["download", JSON.parse(init.body)]);
      return response({ ok: true, status: { presetId: "local-bge-small-zh", state: "downloading", downloadedBytes: 0, totalBytes: 100 } }, 202);
    },
    "/tool-registry/models/validate": (init) => {
      calls.push(["validate", JSON.parse(init.body)]);
      return response({ ok: true, presetId: "local-bge-small-zh", model: "bge-small-zh-v1.5", dimensions: 512, baseURL: "http://127.0.0.1:18888/v1" });
    },
  };
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: async (url, init = {}) => transport[url](init),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.modelRequested = true;
  await controller.startDownload("local-bge-small-zh");
  assert.deepEqual(calls[0], ["download", { presetId: "local-bge-small-zh" }]);
  // 模拟轮询看到下载完成；客户端自动执行启用，不需要用户再点一次。
  controller.applyModelSnapshot([{
    presetId: "local-bge-small-zh",
    state: "installed",
    installed: true,
    percent: 100,
    downloadedBytes: 100,
    totalBytes: 100,
    speedBytesPerSecond: 0,
    validation: { ok: true, dimensions: 512 },
  }], "");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls[1], ["validate", { presetId: "local-bge-small-zh" }]);
  assert.equal(harness.calls.saves.length, 1);
  const fields = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op.value]));
  assert.equal(fields.vectorPreset, "local-bge-small-zh");
  assert.equal(fields.vectorModel, "bge-small-zh-v1.5");
  assert.equal(fields.vectorBaseURL, "http://127.0.0.1:18888/v1");
  assert.equal(Number(fields.vectorTimeoutMs), 30000);
  assert.ok(fields.vectorSearch === true || fields.vectorSearch === "true");
  assert.equal(fields.vectorApiKeyEnv, "");
  assert.equal(controller.modelError, "");
  controller.dispose();
});

test("0.7.0 维度自检通过但 SettingsFormModel 保存失败：保留模型，不假切换", async () => {
  const harness = loadControllerHarness();
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: async () => response({ ok: true, presetId: "local-bge-small-zh", model: "bge-small-zh-v1.5", dimensions: 512, baseURL: "http://127.0.0.1:18888/v1" }),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.modelRequested = true;
  controller.form.save = async () => { throw new Error("settings write failed"); };
  const switched = await controller.enablePreset("local-bge-small-zh");
  assert.equal(switched, false);
  assert.match(controller.modelError, /settings write failed/u);
  assert.equal(controller.pendingEnable, null);
  controller.dispose();
});

test("0.7.0 已安装模型点击启用：也先调用服务端维度自检，再保存", async () => {
  const harness = loadControllerHarness();
  const calls = [];
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: async (url) => {
      calls.push(url);
      return response({ ok: true, presetId: "local-bge-small-zh", model: "bge-small-zh-v1.5", dimensions: 512, baseURL: "http://127.0.0.1:18888/v1" });
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.modelRequested = true;
  controller.modelStates["local-bge-small-zh"] = { presetId: "local-bge-small-zh", state: "installed", installed: true, percent: 100 };
  const switched = await controller.enablePreset("local-bge-small-zh");
  assert.equal(switched, true);
  assert.deepEqual(calls, ["/tool-registry/models/validate"]);
  assert.equal(harness.calls.saves.length, 1);
  controller.dispose();
});

test("0.7.0 维度自检/保存失败：模型保留但不保存配置，显示错误，不假切换", async () => {
  const harness = loadControllerHarness();
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: async (url) => {
      assert.equal(url, "/tool-registry/models/validate");
      return response({ ok: false, error: "维度自检返回 1024 维，期望 512" }, 422);
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.modelRequested = true;
  const switched = await controller.enablePreset("local-bge-small-zh");
  assert.equal(switched, false);
  assert.match(controller.modelError, /维度自检/u);
  assert.equal(harness.calls.saves.length, 0);
  controller.dispose();
});

test("0.7.1 客户端 API base 与官方同源路由一致：绝对 /tool-registry 路径，无 /api 前缀", () => {
  const api = loadTestExports().MODEL_API;
  assert.deepEqual(api, {
    status: "/tool-registry/models",
    download: "/tool-registry/models/download",
    cancel: "/tool-registry/models/cancel",
    validate: "/tool-registry/models/validate",
  });
  for (const value of Object.values(api)) {
    assert.equal(value.startsWith("/tool-registry/models"), true);
    assert.equal(value.startsWith("/api/"), false);
  }
});


/** 严格模拟浏览器 Window.setTimeout/clearTimeout：this 必须是 window。 */
function installStrictWindowTimers(win) {
  let nextId = 1;
  const timers = new Map();
  const calls = { set: [], clear: [] };
  win.setTimeout = function (fn, ms) {
    if (this !== win) throw new TypeError("Can only call Window.setTimeout on instances of Window");
    const id = nextId++;
    timers.set(id, fn);
    calls.set.push({ id, ms });
    return id;
  };
  win.clearTimeout = function (id) {
    if (this !== win) throw new TypeError("Can only call Window.clearTimeout on instances of Window");
    calls.clear.push(id);
    timers.delete(id);
  };
  return {
    calls,
    pending: () => timers.size,
    runNext() {
      const first = timers.entries().next();
      if (first.done) throw new Error("没有待执行的 timer");
      const [id, fn] = first.value;
      timers.delete(id);
      fn();
    },
  };
}

test("0.7.2 浏览器严格 Window.setTimeout：下载中持续 poll 不抛非法调用，完成后自动 validate/save", async () => {
  let timers;
  const harness = loadControllerHarness({}, (win) => { timers = installStrictWindowTimers(win); });
  const calls = [];
  let getCount = 0;
  const transport = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if (url === "/tool-registry/models/download") {
      return response({ ok: true, status: { presetId: "local-bge-small-zh", state: "downloading", downloadedBytes: 0, totalBytes: 100, percent: 0 } }, 202);
    }
    if (url === "/tool-registry/models/validate") {
      return response({ ok: true, presetId: "local-bge-small-zh", model: "bge-small-zh-v1.5", dimensions: 512, baseURL: "http://127.0.0.1:18888/v1" });
    }
    if (url === "/tool-registry/models") {
      getCount += 1;
      if (getCount === 1) {
        return response({ ok: true, models: [{ presetId: "local-bge-small-zh", state: "downloading", installed: false, percent: 50, downloadedBytes: 50, totalBytes: 100, speedBytesPerSecond: 10 }] });
      }
      return response({ ok: true, models: [{ presetId: "local-bge-small-zh", state: "installed", installed: true, percent: 100, downloadedBytes: 100, totalBytes: 100, speedBytesPerSecond: 0 }] });
    }
    return response({ ok: false, error: "unexpected" }, 404);
  };
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, { fetch: transport });
  await controller.startDownload("local-bge-small-zh");
  assert.equal(timers.pending(), 1, "下载中必须安排一次轮询 timer");
  timers.runNext();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getCount, 1);
  assert.equal(timers.pending(), 1, "仍在下载时必须继续 poll");
  timers.runNext();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getCount, 2);
  assert.equal(timers.pending(), 0, "完成后必须清理 timer");
  assert.deepEqual(calls.filter((call) => call.url === "/tool-registry/models/validate").map((call) => call.body), [{ presetId: "local-bge-small-zh" }]);
  const fields = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op.value]));
  assert.equal(fields.vectorModel, "bge-small-zh-v1.5");
  assert.equal(fields.vectorPreset, "local-bge-small-zh");
  assert.equal(Number(fields.vectorTimeoutMs), 30000);
  assert.ok(fields.vectorSearch === true || fields.vectorSearch === "true");
  assert.equal(timers.calls.clear.length, 0, "timer 已触发后完成路径无需再 clear；不得留下新 timer");
  controller.dispose();
});

test("0.7.2 严格 Window timers：取消下载清理轮询 timer，不抛非法调用", async () => {
  let timers;
  const harness = loadControllerHarness({}, (win) => { timers = installStrictWindowTimers(win); });
  let getCount = 0;
  const transport = async (url) => {
    if (url === "/tool-registry/models/download") {
      return response({ ok: true, status: { presetId: "local-bge-small-zh", state: "downloading", downloadedBytes: 0, totalBytes: 100, percent: 0 } }, 202);
    }
    if (url === "/tool-registry/models") {
      getCount += 1;
      return response({ ok: true, models: [{ presetId: "local-bge-small-zh", state: "downloading", installed: false, percent: 10, downloadedBytes: 10, totalBytes: 100, speedBytesPerSecond: 1 }] });
    }
    if (url === "/tool-registry/models/cancel") {
      return response({ ok: true, status: { presetId: "local-bge-small-zh", state: "cancelled", installed: false, percent: 10, downloadedBytes: 10, totalBytes: 100, speedBytesPerSecond: 0 } });
    }
    return response({ ok: false }, 404);
  };
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, { fetch: transport });
  await controller.startDownload("local-bge-small-zh");
  assert.equal(timers.pending(), 1);
  timers.runNext();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getCount, 1);
  await controller.cancelDownload("local-bge-small-zh");
  assert.equal(timers.pending(), 0, "取消后不得留下轮询 timer");
  assert.ok(timers.calls.clear.length >= 1);
  controller.dispose();
  assert.doesNotThrow(() => timers.calls.clear.forEach((id) => id));
});


test("0.7.2 严格 Window timers：下载中 dispose 清理轮询 timer，不抛非法调用", async () => {
  let timers;
  const harness = loadControllerHarness({}, (win) => { timers = installStrictWindowTimers(win); });
  const transport = async (url) => {
    if (url === "/tool-registry/models/download") {
      return response({ ok: true, status: { presetId: "local-bge-small-zh", state: "downloading", downloadedBytes: 0, totalBytes: 100, percent: 0 } }, 202);
    }
    return response({ ok: true, models: [{ presetId: "local-bge-small-zh", state: "downloading", installed: false, percent: 1, downloadedBytes: 1, totalBytes: 100, speedBytesPerSecond: 1 }] });
  };
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, { fetch: transport });
  await controller.startDownload("local-bge-small-zh");
  assert.equal(timers.pending(), 1);
  controller.dispose();
  assert.equal(timers.pending(), 0, "dispose 必须清理轮询 timer");
  assert.equal(timers.calls.clear.length, 1);
});
