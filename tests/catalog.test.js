import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LIMIT,
  DEFAULT_SUMMARY_LENGTH,
  isVolatileRef,
  matches,
  normalizeConfig,
  readConfig,
  search,
  toEntry,
} from "../lib/catalog.js";

test("readConfig 解包字段级 volatile 引用", () => {
  const config = {
    enabled: { get: () => true },
    summaryLength: { get: () => 80 },
    defaultLimit: { get: () => 5 },
  };
  assert.deepEqual(readConfig(config), { enabled: true, summaryLength: 80, defaultLimit: 5 });
});

test("readConfig 兼容整份 Config 被顶层 volatile 包裹", () => {
  const config = { get: () => ({ enabled: true, summaryLength: 200, defaultLimit: 3 }) };
  assert.deepEqual(readConfig(config), { enabled: true, summaryLength: 200, defaultLimit: 3 });
});

test("readConfig 对空配置返回默认值", () => {
  assert.deepEqual(readConfig(undefined), {
    enabled: false,
    summaryLength: DEFAULT_SUMMARY_LENGTH,
    defaultLimit: DEFAULT_LIMIT,
  });
});

test("isVolatileRef 只认带 get() 的对象", () => {
  assert.equal(isVolatileRef({ get: () => 1 }), true);
  assert.equal(isVolatileRef({}), false);
  assert.equal(isVolatileRef(null), false);
  assert.equal(isVolatileRef("x"), false);
});

test("normalizeConfig 夹紧越界数值", () => {
  const result = normalizeConfig({ enabled: true, summaryLength: 9999, defaultLimit: 999 });
  assert.equal(result.summaryLength, 500);
  assert.equal(result.defaultLimit, 30);
  assert.equal(result.enabled, true);
});

test("normalizeConfig 对非整数数值回落到默认值", () => {
  const result = normalizeConfig({ enabled: "yes", summaryLength: 1.5, defaultLimit: 0 });
  assert.equal(result.enabled, false);
  assert.equal(result.summaryLength, DEFAULT_SUMMARY_LENGTH);
  assert.equal(result.defaultLimit, DEFAULT_LIMIT);
});

test("toEntry 按 summaryLength 截断描述", () => {
  const entry = toEntry("read", { description: "x".repeat(200) }, 10);
  assert.equal(entry.name, "read");
  assert.equal(entry.description.length, 11); // 10 字 + 省略号
  assert.ok(entry.description.endsWith("…"));
});

test("toEntry 对缺描述的工具有兜底", () => {
  const entry = toEntry("bare", {}, 10);
  assert.equal(entry.description, "");
});

test("matches 空 query 命中全部", () => {
  assert.equal(matches({ name: "read", description: "x" }, ""), true);
});

test("matches 同时匹配工具名与描述", () => {
  assert.equal(matches({ name: "read_file", description: "x" }, "read"), true);
  assert.equal(matches({ name: "foo", description: "reads a file" }, "read"), true);
  assert.equal(matches({ name: "foo", description: "bar" }, "read"), false);
});

test("search 返回命中项、总数与截断标记", () => {
  const entries = [
    { name: "read", description: "read a file" },
    { name: "write", description: "write a file" },
    { name: "bash", description: "run shell" },
  ];
  const result = search(entries, "file", 10);
  assert.equal(result.total, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.hits.map((h) => h.name), ["read", "write"]);
});

test("search 超出 limit 时标记 truncated", () => {
  const entries = Array.from({ length: 40 }, (_, i) => ({ name: `t${i}`, description: "x" }));
  const result = search(entries, "", 5);
  assert.equal(result.hits.length, 5);
  assert.equal(result.total, 40);
  assert.equal(result.truncated, true);
});

test("search limit 被 MAX_LIMIT 夹紧", () => {
  const entries = Array.from({ length: 40 }, (_, i) => ({ name: `t${i}`, description: "x" }));
  const result = search(entries, "", 999);
  assert.equal(result.hits.length, 30);
});

test("search 空 query 返回全部（受 limit 约束）", () => {
  const entries = [{ name: "a", description: "" }, { name: "b", description: "" }];
  const result = search(entries, "", 10);
  assert.equal(result.total, 2);
  assert.equal(result.hits.length, 2);
});
