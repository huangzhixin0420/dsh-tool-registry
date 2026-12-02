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
import { readVectorConfig } from "../lib/vector-config.js";
import { ONNX_MODEL_SPECS, onnxTotalBytes } from "../lib/onnx/model-manifest.js";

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

test("后端 spec：只认 http / local-onnx，非法值归一为 http（与服务端 readBackend 同口径）", () => {
  const t = loadTestExports();
  assert.equal(t.VECTOR_BACKEND_SPEC.field, "vectorBackend");
  assert.deepEqual(t.VECTOR_BACKENDS, ["http", "local-onnx"]);
  assert.equal(t.DEFAULT_VECTOR_BACKEND, "http");
  const cases = [
    [undefined, "http"], [null, "http"], ["", "http"], ["   ", "http"],
    ["http", "http"], [" http ", "http"], ["local-onnx", "local-onnx"],
    [" local-onnx ", "local-onnx"], ["onnx", "http"], ["LOCAL-ONNX", "http"], [123, "http"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(t.VECTOR_BACKEND_SPEC.format(input), expected, `format(${String(input)})`);
    assert.equal(t.normalizeBackend(input), expected, `normalizeBackend(${String(input)})`);
  }
  assert.deepEqual(t.VECTOR_BACKEND_SPEC.parse("local-onnx"), { kind: "set", value: "local-onnx" });
  assert.deepEqual(t.VECTOR_BACKEND_SPEC.parse("bogus"), { kind: "set", value: "http" });
  // 与服务端归一器逐项对齐：客户端不能自己发明第三态。
  for (const raw of [undefined, null, "", "http", "local-onnx", " local-onnx ", "bogus", 123]) {
    assert.equal(t.normalizeBackend(raw), readVectorConfig({ vectorBackend: raw }).backend, String(raw));
  }
});

test("后端切换：写入 vectorBackend；该后端下无已装模型时用 512 维默认预设", async () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "http",
    vectorPreset: "local-bge-m3",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorModel: "bge-m3",
    vectorTimeoutMs: 30000,
  });
  const { controller } = makeController(harness);
  assert.equal(controller.projection().selectedPreset, "local-bge-m3");

  controller.inject().setBackend("local-onnx");
  let projection = controller.projection();
  assert.equal(projection.vectorBackend, "local-onnx");
  assert.equal(projection.vectorPreset, "local-bge-small-zh", "切到 ONNX 后预设重置为 512 维默认");
  assert.equal(projection.vectorModel, "bge-small-zh-v1.5");
  assert.equal(projection.selectedPreset, "local-bge-small-zh");
  await controller.save();
  let byField = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op]));
  assert.equal(byField.vectorBackend.value, "local-onnx");
  assert.equal(byField.vectorPreset.value, "local-bge-small-zh");
  assert.equal(byField.vectorModel.value, "bge-small-zh-v1.5");

  controller.inject().setBackend("http");
  projection = controller.projection();
  assert.equal(projection.vectorBackend, "http");
  assert.equal(projection.vectorPreset, "local-bge-small-zh");
  assert.equal(projection.vectorBaseURL, "http://127.0.0.1:18888/v1");
  await controller.save();
  byField = Object.fromEntries(harness.calls.saves[1].ops.map((op) => [op.field, op]));
  assert.equal(byField.vectorBackend.value, "http");
  assert.equal(byField.vectorBaseURL.value, "http://127.0.0.1:18888/v1");
  controller.dispose();
});

test("后端切换：该后端下**已有安装好的模型**时优先选它，而不是 512 维默认", async () => {
  // 生产实测的问题：用户装的是 base（768 维），切到 local-onnx 后预设却被
  // 重置成没装过的 small（512 维），于是「下载完了但点启用没反应/没变化」。
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "http",
    vectorPreset: "local-bge-small-zh",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorModel: "bge-small-zh-v1.5",
    vectorTimeoutMs: 30000,
  });
  const { controller } = makeController(harness);
  // 伪造 ONNX 后端的状态快照：base 已装、small 未装。
  controller.onnxStates = {
    "local-bge-base-zh": { presetId: "local-bge-base-zh", state: "installed", installed: true, dimensions: 768 },
    "local-bge-small-zh": { presetId: "local-bge-small-zh", state: "not-installed", installed: false, dimensions: 512 },
  };

  controller.inject().setBackend("local-onnx");
  const projection = controller.projection();
  assert.equal(projection.vectorBackend, "local-onnx");
  assert.equal(projection.vectorPreset, "local-bge-base-zh", "应选中已安装的 base，而不是没装过的 small");
  assert.equal(projection.vectorModel, "bge-base-zh-v1.5");
  controller.dispose();
});

test("「启用」在前端找不到预设时给出**可见错误**，不再静默无反应", async () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "local-onnx",
    vectorPreset: "local-bge-small-zh",
    vectorModel: "bge-small-zh-v1.5",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorTimeoutMs: 30000,
  });
  const { controller } = makeController(harness);
  // 传一个两个后端都不认识的 id → preset 为 null → 旧实现静默 return false。
  const result = await controller.enablePreset("no-such-preset");
  assert.equal(result, false);
  const projection = controller.projection();
  assert.ok(String(projection.modelError || "").length > 0, "必须显示错误文案，而不是静默");
  assert.equal(projection.modelBusy, false, "按钮不能卡在 busy");
  controller.dispose();
});

test("模型卡片主体与右侧按钮做同一件事：点主体即切换到该模型（消除两义性）", async () => {
  // 用户实测反馈：「点启用对应的模型框会拿到焦点，点对应模型框区域也能拿到
  // 焦点，但实际只有点启用会切换模型」——两个可聚焦元素行为不同 → 误解。
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "local-onnx",
    vectorPreset: "local-bge-base-zh",
    vectorModel: "bge-base-zh-v1.5",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorTimeoutMs: 30000,
  });
  const { controller } = makeController(harness);
  controller.applyOnnxSnapshot([
    { presetId: "local-bge-base-zh", state: "installed", installed: true, dimensions: 768 },
  ], { installed: true, installedVersion: "4.2.0" }, "");

  const tree = renderSection(harness, controller);
  // 找到模型卡主体按钮（data-tr-preset）——它必须触发 enablePreset 而不是 applyPreset。
  const mains = collect(tree, (n) => n.props && n.props["data-tr-preset"] === "local-bge-base-zh");
  assert.ok(mains.length > 0, "应渲染出模型卡主体按钮");
  const main = mains[0];
  assert.equal(main.props.role, undefined, "主体不再用 radio 语义（它是动作按钮，不是单选项）");

  // 主体点击 → 走 enablePreset（validate + 保存），而不是只暂存的 applyPreset。
  let enabled = null;
  const originalEnable = controller.enablePreset.bind(controller);
  controller.enablePreset = (id) => { enabled = id; return Promise.resolve(true); };
  await main.props.onClick();
  assert.equal(enabled, "local-bge-base-zh", "点卡片主体应切换到该模型");
  controller.enablePreset = originalEnable;
  controller.dispose();
});

test("已安装模型的卡片按钮文案是「切换到此模型」而不是含糊的「启用」", async () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "local-onnx",
    vectorPreset: "local-bge-base-zh",
    vectorModel: "bge-base-zh-v1.5",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorTimeoutMs: 30000,
  });
  const { controller } = makeController(harness);
  controller.applyOnnxSnapshot([
    { presetId: "local-bge-base-zh", state: "installed", installed: true, dimensions: 768 },
    { presetId: "local-bge-small-zh", state: "not-installed", installed: false, dimensions: 512 },
  ], { installed: true, installedVersion: "4.2.0" }, "");
  const tree = renderSection(harness, controller);
  const actions = collect(tree, (n) => n.props && n.props["data-tr-model-action"]);
  const labels = Object.fromEntries(actions.map((b) => [b.props["data-tr-model-action"], walkText(b)]));
  assert.equal(labels["local-bge-base-zh"], "切换到此模型", "已安装 → 明确说「切换到此模型」");
  assert.equal(labels["local-bge-small-zh"], "下载并启用", "未安装 → 下载并启用");
  controller.dispose();
});

test("当前使用的模型卡明确标出「当前使用中」", async () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "local-onnx",
    vectorPreset: "local-bge-base-zh",
    vectorModel: "bge-base-zh-v1.5",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorTimeoutMs: 30000,
  });
  const { controller } = makeController(harness);
  controller.applyOnnxSnapshot([
    { presetId: "local-bge-base-zh", state: "installed", installed: true, dimensions: 768 },
    { presetId: "local-bge-small-zh", state: "installed", installed: true, dimensions: 512 },
  ], { installed: true, installedVersion: "4.2.0" }, "");
  const tree = renderSection(harness, controller);
  const statuses = collect(tree, (n) => n.props && n.props["data-tr-model-status"]);
  const inUse = statuses.filter((n) => n.props["data-tr-model-inuse"] === "true");
  assert.equal(inUse.length, 1, "只有一张卡标记为当前使用中");
  assert.match(walkText(inUse[0]), /当前使用中/);
  controller.dispose();
});

test("非法 vectorBackend 配置：投影按 http 显示，保存 op 也写 http", async () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "bogus",
    vectorPreset: "local-bge-small-zh",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorModel: "bge-small-zh-v1.5",
  });
  const { controller } = makeController(harness);
  const projection = controller.projection();
  assert.equal(projection.vectorBackend, "http");
  assert.equal(projection.selectedPreset, "local-bge-small-zh");
  await controller.save();
  const byField = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op]));
  assert.equal(byField.vectorBackend.value, "http");
  controller.dispose();
});

test("两套预设卡按后端切换显示：http 5 张（含自定义）/ local-onnx 4 张", () => {
  const t = loadTestExports();
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);

  let tree = renderSection(harness, controller);
  let cards = collect(tree, (node) => node.props && node.props["data-tr-preset-card"] !== undefined);
  assert.deepEqual(cards.map((card) => card.props["data-tr-preset-card"]), t.PRESETS.map((preset) => preset.id));
  assert.equal(cards.every((card) => card.props["data-tr-backend-card"] === "http"), true);
  const httpCustom = collect(tree, (node) => node.props && node.props["data-tr-preset"] === "custom");
  assert.equal(httpCustom.length, 1, "HTTP 后端保留自定义本地端点卡");
  const backends = collect(tree, (node) => node.props && node.props["data-tr-backend"] !== undefined);
  assert.deepEqual(backends.map((node) => node.props["data-tr-backend"]), ["http", "local-onnx"]);
  assert.equal(backends.every((node) => node.props.role === "radio"), true);
  assert.deepEqual(
    backends.filter((node) => node.props["data-selected"] === "true").map((node) => node.props["data-tr-backend"]),
    ["http"],
  );

  // 通过渲染出来的 radio 按钮切换，覆盖 UI 到控制器的接线。
  const onnxButton = backends.find((node) => node.props["data-tr-backend"] === "local-onnx");
  assert.ok(onnxButton, "缺少 local-onnx 后端按钮");
  onnxButton.props.onClick();
  tree = renderSection(harness, controller);
  cards = collect(tree, (node) => node.props && node.props["data-tr-preset-card"] !== undefined);
  assert.deepEqual(cards.map((card) => card.props["data-tr-preset-card"]), t.ONNX_PRESETS.map((preset) => preset.id));
  assert.equal(cards.every((card) => card.props["data-tr-backend-card"] === "local-onnx"), true);
  assert.equal(collect(tree, (node) => node.props && node.props["data-tr-preset"] === "custom").length, 0, "ONNX 后端没有自定义卡");
  const onnxBackends = collect(tree, (node) => node.props && node.props["data-tr-backend"] !== undefined);
  assert.deepEqual(
    onnxBackends.filter((node) => node.props["data-selected"] === "true").map((node) => node.props["data-tr-backend"]),
    ["local-onnx"],
  );
  const text = walkText(tree);
  assert.match(text, /权重 464\.8 MB/u);
  assert.match(text, /权重 91\.0 MB/u);
  assert.match(text, /权重 388\.6 MB/u);
  assert.match(text, /权重 2178\.7 MB/u);
  controller.dispose();
});

test("ONNX 预设体积与 lib/onnx/model-manifest.js 清单逐项一致，描述由字节格式化", () => {
  const t = loadTestExports();
  assert.deepEqual(t.ONNX_PRESETS.map((preset) => preset.id), t.PRESETS.map((preset) => preset.id));
  for (const preset of t.ONNX_PRESETS) {
    const spec = ONNX_MODEL_SPECS[preset.id];
    assert.ok(spec, `清单缺 ${preset.id}`);
    assert.equal(preset.weightBytes, onnxTotalBytes(spec), `${preset.id} 体积必须来自服务端清单`);
    assert.equal(preset.dimensions, spec.dimensions);
    assert.equal(preset.model, spec.model);
    assert.equal(preset.onnx, true);
    assert.ok(
      preset.description.includes("权重 " + t.formatBytes(preset.weightBytes)),
      `${preset.id} 描述里的 MB 必须与清单字节一致：${preset.description}`,
    );
  }
});

test("ONNX 卡状态与运行时：下载中显示进度，运行时未安装给出明确提示；启用后提示消失", () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "local-onnx",
    vectorPreset: "local-bge-small-zh",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorModel: "bge-small-zh-v1.5",
  });
  const { controller } = makeController(harness);
  controller.applyOnnxSnapshot([{
    presetId: "local-bge-small-zh",
    state: "downloading",
    installed: false,
    percent: 42,
    downloadedBytes: 100,
    totalBytes: 200,
    speedBytesPerSecond: 50,
  }], {
    installed: false,
    installedVersion: null,
    targetVersion: "3.7.0",
    runtimeDir: "/tmp/transformers",
    progress: null,
  }, "");
  let tree = renderSection(harness, controller);
  const status = collect(tree, (node) => node.props && node.props["data-tr-model-status"] === "local-bge-small-zh")[0];
  assert.match(walkText(status), /42%.*100 B\/200 B.*50 B\/s/u);
  const action = collect(tree, (node) => node.props && node.props["data-tr-model-action"] === "local-bge-small-zh")[0];
  assert.equal(walkText(action), "取消下载");
  const progress = collect(tree, (node) => node.props && node.props["data-tr-progress"] === "local-bge-small-zh")[0];
  assert.equal(progress.props.style.width, "42%");
  const runtimeNode = collect(tree, (node) => node.props && node.props["data-tr-onnx-runtime"] !== undefined)[0];
  assert.equal(runtimeNode.props["data-tr-onnx-runtime"], "missing");
  const hint = collect(tree, (node) => node.props && node.props["data-tr-onnx-runtime-hint"] !== undefined)[0];
  assert.ok(hint, "运行时未安装必须给提示");
  const hintText = walkText(hint);
  assert.match(hintText, /@huggingface\/transformers/u);
  assert.match(hintText, /模型权重与运行时都就位/u);

  // 高级区在 ONNX 下不显示 Base URL（后端不读端点）。
  controller.inject().setAdvancedOpen(true);
  tree = renderSection(harness, controller);
  assert.equal(collect(tree, (node) => node.type === "input" && node.props.id === "tr-vector-base-url").length, 0);
  assert.equal(collect(tree, (node) => node.type === "input" && node.props.id === "tr-vector-model").length, 1);

  controller.applyOnnxSnapshot([{
    presetId: "local-bge-small-zh",
    state: "installed",
    installed: true,
    percent: 100,
    downloadedBytes: 200,
    totalBytes: 200,
    speedBytesPerSecond: 0,
  }], { installed: true, installedVersion: "3.7.0", targetVersion: "3.7.0" }, "");
  tree = renderSection(harness, controller);
  assert.equal(collect(tree, (node) => node.props && node.props["data-tr-onnx-runtime-hint"] !== undefined).length, 0);
  assert.equal(
    collect(tree, (node) => node.props && node.props["data-tr-onnx-runtime"] !== undefined)[0].props["data-tr-onnx-runtime"],
    "installed",
  );
  // 「已安装」与「当前使用中」是两回事：当前选中的卡额外标出「当前使用中」，
  // 用户才知道现在跑的到底是哪个模型。
  assert.equal(
    walkText(collect(tree, (node) => node.props && node.props["data-tr-model-status"] === "local-bge-small-zh")[0]),
    "已安装 · 当前使用中",
  );
  controller.dispose();
});

test("ONNX 下载/启用走 /tool-registry/onnx/*；保存写 vectorBackend 且不动 vectorBaseURL", async () => {
  const harness = loadControllerHarness({
    vectorSearch: false,
    vectorBackend: "local-onnx",
    vectorPreset: "local-bge-small-zh",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorModel: "bge-small-zh-v1.5",
    vectorTimeoutMs: 30000,
  });
  const calls = [];
  const transport = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined });
    if (url === "/tool-registry/onnx/models/download") {
      return response({ ok: true, status: { presetId: "local-bge-small-zh", state: "downloading", installed: false, percent: 0, downloadedBytes: 0, totalBytes: 100 } }, 202);
    }
    if (url === "/tool-registry/onnx/models/validate") {
      return response({ ok: true, presetId: "local-bge-small-zh", model: "bge-small-zh-v1.5", dimensions: 512, pooling: "cls", weightsInstalled: true, runtimeInstalled: true });
    }
    if (url === "/tool-registry/onnx/models") {
      return response({ ok: true, models: [{ presetId: "local-bge-small-zh", state: "installed", installed: true, percent: 100, downloadedBytes: 100, totalBytes: 100 }], runtime: { installed: true } });
    }
    return response({ ok: false, error: "unexpected" }, 404);
  };
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: transport,
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.modelRequested = true;
  await controller.startDownload("local-bge-small-zh");
  assert.deepEqual(calls[0], { url: "/tool-registry/onnx/models/download", method: "POST", body: { presetId: "local-bge-small-zh" } });
  controller.applyOnnxSnapshot([{
    presetId: "local-bge-small-zh",
    state: "installed",
    installed: true,
    percent: 100,
    downloadedBytes: 100,
    totalBytes: 100,
    speedBytesPerSecond: 0,
  }], { installed: true }, "");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const validate = calls.filter((call) => call.url === "/tool-registry/onnx/models/validate");
  assert.deepEqual(validate.map((call) => call.body), [{ presetId: "local-bge-small-zh" }]);
  assert.equal(harness.calls.saves.length, 1);
  const fields = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op.value]));
  assert.equal(fields.vectorBackend, "local-onnx");
  assert.equal(fields.vectorPreset, "local-bge-small-zh");
  assert.equal(fields.vectorModel, "bge-small-zh-v1.5");
  assert.equal(fields.vectorBaseURL, "http://127.0.0.1:18888/v1", "ONNX 不写 undefined 覆盖端点");
  assert.ok(fields.vectorTimeoutMs === 30000 || fields.vectorTimeoutMs === "30000");
  assert.ok(fields.vectorSearch === true || fields.vectorSearch === "true");
  assert.equal(controller.modelError, "");
  controller.dispose();
});

test("ONNX 状态读取：初始 local-onnx 从 /tool-registry/onnx/models 取模型与运行时", async () => {
  const harness = loadControllerHarness({
    vectorBackend: "local-onnx",
    vectorSearch: true,
    vectorModel: "bge-base-zh-v1.5",
    vectorPreset: "local-bge-base-zh",
  });
  const calls = [];
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method ?? "GET" });
      return response({
        ok: true,
        models: [{ presetId: "local-bge-base-zh", state: "not-installed", installed: false, percent: 0, downloadedBytes: 0, totalBytes: 407503264 }],
        runtime: { installed: true, installedVersion: "3.7.0", targetVersion: "3.7.0", runtimeDir: "/tmp/transformers", progress: null },
      });
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.inject();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [{ url: "/tool-registry/onnx/models", method: "GET" }]);
  const projection = controller.projection();
  assert.equal(projection.vectorBackend, "local-onnx");
  assert.equal(projection.selectedPreset, "local-bge-base-zh");
  assert.equal(projection.modelStates["local-bge-base-zh"].state, "not-installed");
  assert.equal(projection.onnxRuntime.installed, true);
  controller.dispose();
});

test("切换后端立即刷新对应端点的状态：HTTP → ONNX 各打各的 API", async () => {
  const harness = loadControllerHarness({ vectorBackend: "http" });
  const calls = [];
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: async (url) => {
      calls.push(url);
      if (url === "/tool-registry/models") return response({ ok: true, models: [] });
      if (url === "/tool-registry/onnx/models") {
        return response({ ok: true, models: [], runtime: { installed: true, installedVersion: "3.7.0" } });
      }
      return response({ ok: false, error: "not found" }, 404);
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  controller.inject();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["/tool-registry/models"]);
  controller.inject().setBackend("local-onnx");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["/tool-registry/models", "/tool-registry/onnx/models"]);
  assert.equal(controller.projection().onnxRuntime.installed, true);
  controller.dispose();
});

test("ONNX 接口未装配（404）：错误留在 ONNX 区并提示先保存，不污染 HTTP 错误文案", async () => {
  const harness = loadControllerHarness({ vectorBackend: "local-onnx" });
  const controller = new harness.module.__test.ToolRegistryController({ name: "tool-registry" }, {}, {
    fetch: async () => response({ ok: false, error: "not found" }, 404),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  await controller.refreshModels();
  assert.match(controller.onnxError, /保存后端切换/u);
  assert.equal(controller.modelError, "");
  controller.dispose();
});

test("buildSummary 对 ONNX 后端标明插件自带 ONNX，HTTP 路线文案不变", () => {
  const t = loadTestExports();
  assert.equal(
    t.buildSummary({
      enabled: true, autoMetadata: true, vectorSearch: true, vectorBackend: "local-onnx",
      vectorReady: true, selectedPreset: "local-bge-small-zh",
    }),
    "已启用，自动双语词表 + 向量检索（插件自带 ONNX · BGE-small 中文）",
  );
  assert.equal(
    t.buildSummary({
      enabled: true, autoMetadata: true, vectorSearch: true, vectorBackend: "http",
      vectorReady: true, selectedPreset: "local-bge-small-zh",
    }),
    "已启用，自动双语词表 + 向量检索（BGE-small 中文）",
  );
});

test("ONNX API base 与官方同源路由一致：绝对 /tool-registry/onnx 路径", () => {
  const api = loadTestExports().ONNX_MODEL_API;
  assert.deepEqual(api, {
    status: "/tool-registry/onnx/models",
    download: "/tool-registry/onnx/models/download",
    cancel: "/tool-registry/onnx/models/cancel",
    validate: "/tool-registry/onnx/models/validate",
  });
  for (const value of Object.values(api)) {
    assert.equal(value.startsWith("/tool-registry/onnx/"), true);
    assert.equal(value.startsWith("/api/"), false);
  }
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

test("十个字段 + 隐藏 vectorApiKeyEnv，无 secret 通道", () => {
  const harness = loadControllerHarness();
  const { controller } = makeController(harness);
  const { specs, secrets } = harness.calls.constructs[0];
  assert.deepEqual(specs.map((spec) => spec.field), harness.module.__test.FIELD_ORDER);
  assert.deepEqual(harness.module.__test.FIELD_ORDER, [
    "enabled", "autoMetadata", "vectorSearch", "vectorBackend", "vectorModelMirror",
    "vectorPreset", "vectorBaseURL", "vectorModel", "vectorApiKeyEnv", "vectorTimeoutMs",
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
  // 主体按钮不再是 radio：它是「切换到该模型并保存」的动作按钮，
  // radio 语义（在一组里选一个且立即生效）与实际行为不符，会造成误解。
  // 4 张内置卡的主体不再是 radio（它是「切换到该模型并保存」的动作按钮）；
  // 「自定义本地端点」整张卡就是一个选项，保留 radio 语义。
  assert.equal(cards.filter((card) => card.props.role === "radio").length, 1,
    "只有「自定义」卡保留 radio 语义");
  assert.equal(cards.filter((card) => card.props["data-tr-preset"] !== "custom"
    && card.props.role !== undefined).length, 0,
    "内置模型卡主体不应再用 radio 语义");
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
  assert.equal(walkText(action), "取消下载");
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

// ---- 0.8.0 模型源（镜像地址） ----

test("ONNX 后端高级区有镜像地址输入框：缺省 = 官方仓，清空 = 回退 HF", async () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "local-onnx",
    vectorPreset: "local-bge-small-zh",
    vectorModel: "bge-small-zh-v1.5",
    vectorTimeoutMs: 30000,
    vectorModelMirror: "https://github.com/huangzhixin0420/dsh-onnx-models/releases/download/v0.8.0",
  });
  const { controller } = makeController(harness);
  controller.inject().setAdvancedOpen(true);
  const tree = renderSection(harness, controller);
  const inputs = collect(tree, (node) => node.props && node.props["data-tr-model-mirror"] === true);
  assert.equal(inputs.length, 1, "ONNX 后端必须有且只有一个镜像地址输入框");
  const input = inputs[0];
  assert.equal(input.props.value, "https://github.com/huangzhixin0420/dsh-onnx-models/releases/download/v0.8.0");
  assert.equal(input.props.disabled, false);
  // 清空语义必须写在界面上，否则用户不知道空串 = 回退 hf-mirror 逐文件。
  const hints = collect(tree, (node) => typeof node.props?.children === "string" && node.props.children.includes("清空 = 回退 hf-mirror"));
  assert.equal(hints.length, 1);

  controller.inject().editVectorField("vectorModelMirror", "  https://mirror.test/onnx/  ");
  assert.equal(controller.projection().vectorModelMirror, "https://mirror.test/onnx/");
  await controller.save();
  const byField = Object.fromEntries(harness.calls.saves[0].ops.map((op) => [op.field, op]));
  assert.equal(byField.vectorModelMirror.value, "https://mirror.test/onnx/");

  // 清空 = 显式写空串（回落默认源），不是「不提交」。
  controller.inject().editVectorField("vectorModelMirror", "");
  await controller.save();
  const cleared = Object.fromEntries(harness.calls.saves[1].ops.map((op) => [op.field, op]));
  assert.deepEqual(cleared.vectorModelMirror, { kind: "set", field: "vectorModelMirror", value: "" });
  controller.dispose();
});

test("HTTP 后端不渲染镜像地址输入框（该字段只对 ONNX 路线生效）", () => {
  const harness = loadControllerHarness({
    vectorSearch: true,
    vectorBackend: "http",
    vectorBaseURL: "http://127.0.0.1:18888/v1",
    vectorModel: "bge-small-zh-v1.5",
    vectorTimeoutMs: 30000,
  });
  const { controller } = makeController(harness);
  controller.inject().setAdvancedOpen(true);
  const tree = renderSection(harness, controller);
  assert.equal(collect(tree, (node) => node.props && node.props["data-tr-model-mirror"] === true).length, 0);
  // 但字段仍在表单里（切回 ONNX 时原值不丢）。
  assert.ok(harness.module.__test.FIELD_ORDER.includes("vectorModelMirror"));
  assert.equal(harness.module.__test.VECTOR_MODEL_MIRROR_SPEC.parse("  ").value, "");
  controller.dispose();
});
