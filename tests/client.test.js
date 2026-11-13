// 设置页纯逻辑测试：不依赖 DOM 与宿主模块加载器。
//
// client.js 是手写 ModuleLoader 客户端（window.__ModuleLoader__.load），
// 这里用桩替换 window / document，把 factory 跑一遍取出 exports.__test。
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

/** 取出模块加载规格（用于断言 id / inject）。 */
function loadSpec() {
  let captured;
  const windowStub = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
  new Function("window", "document", source)(windowStub, undefined);
  assert.ok(captured, "模块未被 __ModuleLoader__ 捕获");
  return captured;
}

// ---- 模块契约 ----

test("client 声明插件 id", () => {
  assert.equal(loadSpec().id, "dsh-tool-registry");
});

test("inject 只声明本页真正用到的服务", () => {
  const module = loadSpec().factory(() => ({ jsx: () => null, jsxs: () => null }));
  // 本页不读 ctx.remote：漏声明会抛 cannot get property "remote" without inject，
  // 多声明则是无谓的依赖。
  assert.deepEqual(module.inject, ["slots", "configForms"]);
});

test("__test 暴露全部纯函数与常量", () => {
  const t = loadTestExports();
  for (const name of [
    "parsePositiveInt", "clampSummaryLength", "clampDefaultLimit",
    "normalizeBoolean", "parseBoolean", "formatBoolean", "formatNumber",
    "buildSummary",
  ]) {
    assert.equal(typeof t[name], "function", `缺少 ${name}`);
  }
  assert.equal(t.SETTINGS_NS, "tool-registry");
  assert.equal(t.DEFAULT_SUMMARY_LENGTH, 120);
  assert.equal(t.DEFAULT_LIMIT, 10);
  assert.equal(t.MAX_SUMMARY_LENGTH, 500);
  assert.equal(t.MAX_LIMIT, 30);
});

// ---- 正整数解析 ----

test("parsePositiveInt 接受纯十进制正整数", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt("1"), 1);
  assert.equal(parsePositiveInt("10"), 10);
  assert.equal(parsePositiveInt("120"), 120);
  assert.equal(parsePositiveInt("500"), 500);
  assert.equal(parsePositiveInt("007"), 7);
  assert.equal(parsePositiveInt("9007199254740991"), 9007199254740991);
});

test("parsePositiveInt 拒绝空串与空白", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt(""), undefined);
  assert.equal(parsePositiveInt("   "), undefined);
});

test("parsePositiveInt 拒绝负数", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt("-1"), undefined);
  assert.equal(parsePositiveInt("-0"), undefined);
});

test("parsePositiveInt 拒绝小数", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt("1.5"), undefined);
  assert.equal(parsePositiveInt("0.5"), undefined);
  assert.equal(parsePositiveInt("120.0"), undefined);
});

test("parsePositiveInt 拒绝科学计数法", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt("1e3"), undefined);
  assert.equal(parsePositiveInt("1E3"), undefined);
  assert.equal(parsePositiveInt("1.2e-3"), undefined);
});

test("parsePositiveInt 拒绝带空格的输入", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt(" 12"), undefined);
  assert.equal(parsePositiveInt("12 "), undefined);
  assert.equal(parsePositiveInt("1 2"), undefined);
});

test("parsePositiveInt 拒绝非数字与零", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt("abc"), undefined);
  assert.equal(parsePositiveInt("12a"), undefined);
  assert.equal(parsePositiveInt("+12"), undefined);
  assert.equal(parsePositiveInt("0"), undefined);
  assert.equal(parsePositiveInt("１２"), undefined); // 全角数字
});

test("parseDecimalInt 接受 0（由 clamp 夹到下界）", () => {
  const { parseDecimalInt } = loadTestExports();
  assert.equal(parseDecimalInt("0"), 0);
  assert.equal(parseDecimalInt("10"), 10);
  assert.equal(parseDecimalInt(""), undefined);
  assert.equal(parseDecimalInt("-1"), undefined);
  assert.equal(parseDecimalInt("1.5"), undefined);
  assert.equal(parseDecimalInt(" 12"), undefined);
  assert.equal(parseDecimalInt(undefined), undefined);
});

test("parsePositiveInt 拒绝非字符串与不安全整数", () => {
  const { parsePositiveInt } = loadTestExports();
  assert.equal(parsePositiveInt(undefined), undefined);
  assert.equal(parsePositiveInt(null), undefined);
  assert.equal(parsePositiveInt(12), undefined);
  assert.equal(parsePositiveInt(true), undefined);
  assert.equal(parsePositiveInt("9007199254740993"), undefined);
});

// ---- summaryLength 夹紧 ----

test("clampSummaryLength 夹紧到 1..500", () => {
  const { clampSummaryLength } = loadTestExports();
  assert.equal(clampSummaryLength(0), 1);
  assert.equal(clampSummaryLength(1), 1);
  assert.equal(clampSummaryLength(120), 120);
  assert.equal(clampSummaryLength(500), 500);
  assert.equal(clampSummaryLength(501), 500);
  assert.equal(clampSummaryLength(99999), 500);
});

test("clampSummaryLength 对负数也夹到 1", () => {
  const { clampSummaryLength } = loadTestExports();
  assert.equal(clampSummaryLength(-5), 1);
});

// ---- defaultLimit 夹紧 ----

test("clampDefaultLimit 夹紧到 1..30", () => {
  const { clampDefaultLimit } = loadTestExports();
  assert.equal(clampDefaultLimit(0), 1);
  assert.equal(clampDefaultLimit(1), 1);
  assert.equal(clampDefaultLimit(10), 10);
  assert.equal(clampDefaultLimit(30), 30);
  assert.equal(clampDefaultLimit(31), 30);
  assert.equal(clampDefaultLimit(99999), 30);
});

test("clampDefaultLimit 对负数也夹到 1", () => {
  const { clampDefaultLimit } = loadTestExports();
  assert.equal(clampDefaultLimit(-5), 1);
});

// ---- 布尔归一 ----

test("normalizeBoolean 只认 true / false，其余回落缺省", () => {
  const { normalizeBoolean } = loadTestExports();
  assert.equal(normalizeBoolean(true, false), true);
  assert.equal(normalizeBoolean(false, false), false);
  assert.equal(normalizeBoolean(true, true), true);
  assert.equal(normalizeBoolean(false, true), false);
  // 缺省值不同的两个布尔字段，同一份输入得到不同结果。
  assert.equal(normalizeBoolean(undefined, false), false);
  assert.equal(normalizeBoolean(undefined, true), true);
  assert.equal(normalizeBoolean(null, false), false);
  assert.equal(normalizeBoolean(null, true), true);
  assert.equal(normalizeBoolean("true", false), false);
  assert.equal(normalizeBoolean("false", true), true);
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
  assert.equal(formatBoolean(false, true), "false");
  assert.equal(formatBoolean(undefined, false), "false");
  assert.equal(formatBoolean(undefined, true), "true");
  assert.deepEqual(parseBoolean(formatBoolean(true, false)), { kind: "set", value: true });
  assert.deepEqual(parseBoolean(formatBoolean(false, true)), { kind: "set", value: false });
});

test("formatNumber 缺省时显示默认值", () => {
  const { formatNumber } = loadTestExports();
  assert.equal(formatNumber(120, 120), "120");
  assert.equal(formatNumber(30, 10), "30");
  assert.equal(formatNumber(undefined, 120), "120");
  assert.equal(formatNumber(null, 10), "10");
  assert.equal(formatNumber("120", 120), "120");
});

// ---- 字段 spec：非法值进不了提交队列 ----

test("数值 spec 对合法输入返回 set，非法输入返回 undefined", () => {
  const { SUMMARY_LENGTH_SPEC, DEFAULT_LIMIT_SPEC } = loadTestExports();
  assert.deepEqual(SUMMARY_LENGTH_SPEC.parse("120"), { kind: "set", value: 120 });
  assert.deepEqual(SUMMARY_LENGTH_SPEC.parse("501"), { kind: "set", value: 500 });
  assert.deepEqual(SUMMARY_LENGTH_SPEC.parse("0"), { kind: "set", value: 1 });
  assert.equal(SUMMARY_LENGTH_SPEC.parse("abc"), undefined);
  assert.equal(SUMMARY_LENGTH_SPEC.parse(""), undefined);
  assert.equal(SUMMARY_LENGTH_SPEC.parse("-3"), undefined);

  assert.deepEqual(DEFAULT_LIMIT_SPEC.parse("10"), { kind: "set", value: 10 });
  assert.deepEqual(DEFAULT_LIMIT_SPEC.parse("31"), { kind: "set", value: 30 });
  assert.deepEqual(DEFAULT_LIMIT_SPEC.parse("0"), { kind: "set", value: 1 });
  assert.equal(DEFAULT_LIMIT_SPEC.parse("abc"), undefined);
  assert.equal(DEFAULT_LIMIT_SPEC.parse(""), undefined);
  assert.equal(DEFAULT_LIMIT_SPEC.parse("1.5"), undefined);
});

test("数值 spec 的 format 与 parse 互逆", () => {
  const { SUMMARY_LENGTH_SPEC, DEFAULT_LIMIT_SPEC } = loadTestExports();
  assert.equal(SUMMARY_LENGTH_SPEC.format(120), "120");
  assert.equal(SUMMARY_LENGTH_SPEC.format(undefined), "120");
  assert.equal(DEFAULT_LIMIT_SPEC.format(10), "10");
  assert.equal(DEFAULT_LIMIT_SPEC.format(undefined), "10");
});

test("布尔 spec 的 format 与 parse 互逆", () => {
  const { ENABLED_SPEC, AUTO_TRANSLATE_SPEC } = loadTestExports();
  assert.equal(ENABLED_SPEC.format(true), "true");
  assert.equal(ENABLED_SPEC.format(false), "false");
  assert.equal(ENABLED_SPEC.format(undefined), "false");
  assert.equal(AUTO_TRANSLATE_SPEC.format(undefined), "true");
  assert.deepEqual(ENABLED_SPEC.parse("true"), { kind: "set", value: true });
  assert.deepEqual(AUTO_TRANSLATE_SPEC.parse("false"), { kind: "set", value: false });
});

test("四个字段的 spec 顺序与 FIELD_ORDER 一致", () => {
  const t = loadTestExports();
  assert.deepEqual(t.FIELD_ORDER, ["enabled", "autoTranslate", "summaryLength", "defaultLimit"]);
  const specs = [t.ENABLED_SPEC, t.AUTO_TRANSLATE_SPEC, t.SUMMARY_LENGTH_SPEC, t.DEFAULT_LIMIT_SPEC];
  assert.deepEqual(specs.map((spec) => spec.field), t.FIELD_ORDER);
});

// ---- 摘要 ----

test("buildSummary 停用时只说保留配置", () => {
  const { buildSummary } = loadTestExports();
  const summary = buildSummary({
    enabled: false,
    autoTranslate: true,
    summaryLength: { text: "120" },
    defaultLimit: { text: "10" },
  });
  assert.equal(summary, "已停用，配置保留");
});

test("buildSummary 启用时列出四个字段的当前值", () => {
  const { buildSummary } = loadTestExports();
  const summary = buildSummary({
    enabled: true,
    autoTranslate: true,
    summaryLength: { text: "120" },
    defaultLimit: { text: "10" },
  });
  assert.ok(summary.includes("已启用"));
  assert.ok(summary.includes("自动翻译开启"));
  assert.ok(summary.includes("120"));
  assert.ok(summary.includes("10"));
});
