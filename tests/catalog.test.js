import assert from "node:assert/strict";
import { test } from "node:test";

import {
  readConfig,
  isVolatileRef,
} from "../lib/catalog.js";
import {
  DEFAULT_LIMIT,
  MAX_DESCRIPTION_LENGTH,
  MAX_LIMIT,
  matchEntries,
  normalizePageArgs,
  oneLineSummary,
  paginate,
} from "../lib/tool-catalog.js";

// ============================================================
// 配置解包
// ============================================================

test("readConfig 解包字段级 volatile 引用（缺省开启自动中文元数据）", () => {
  const config = { enabled: { get: () => true } };
  assert.deepEqual(readConfig(config), { enabled: true, autoMetadata: true });
});

test("readConfig 解包整份 Config 的顶层 volatile", () => {
  const config = { get: () => ({ enabled: true }) };
  assert.deepEqual(readConfig(config), { enabled: true, autoMetadata: true });
});

test("readConfig 对普通对象与空值都给出默认值", () => {
  assert.deepEqual(readConfig(undefined), { enabled: false, autoMetadata: true });
  assert.deepEqual(readConfig(null), { enabled: false, autoMetadata: true });
  assert.deepEqual(readConfig({ enabled: true }), { enabled: true, autoMetadata: true });
  assert.deepEqual(readConfig({ enabled: false }), { enabled: false, autoMetadata: true });
  assert.deepEqual(readConfig({ enabled: "yes" }), { enabled: false, autoMetadata: true });
});

test("readConfig 保留显式关闭 autoMetadata，非法值回落 true", () => {
  assert.deepEqual(readConfig({ enabled: true, autoMetadata: false }), { enabled: true, autoMetadata: false });
  assert.deepEqual(readConfig({ enabled: false, autoMetadata: false }), { enabled: false, autoMetadata: false });
  assert.deepEqual(readConfig({ enabled: true, autoMetadata: "false" }), { enabled: true, autoMetadata: true });
  assert.deepEqual(readConfig({ enabled: { get: () => true }, autoMetadata: { get: () => false } }), { enabled: true, autoMetadata: false });
  assert.deepEqual(readConfig({ get: () => ({ enabled: true, autoMetadata: false }) }), { enabled: true, autoMetadata: false });
});

test("readConfig 忽略已删除的配置字段", () => {
  // autoTranslate / summaryLength / defaultLimit 已随翻译链删除：
  // readConfig 的输出必须只含 enabled 与 autoMetadata。
  assert.deepEqual(Object.keys(readConfig({ enabled: true, autoTranslate: false, summaryLength: 80, defaultLimit: 5 })), ["enabled", "autoMetadata"]);
});

test("isVolatileRef 只认带 get() 的对象", () => {
  assert.equal(isVolatileRef({ get: () => 1 }), true);
  assert.equal(isVolatileRef({ get: 1 }), false);
  assert.equal(isVolatileRef(null), false);
  assert.equal(isVolatileRef("x"), false);
});

// ============================================================
// 分页参数
// ============================================================

test("normalizePageArgs 默认 offset=0 limit=30", () => {
  assert.deepEqual(normalizePageArgs({}), { offset: 0, limit: 30 });
  assert.deepEqual(normalizePageArgs(), { offset: 0, limit: 30 });
  assert.deepEqual(normalizePageArgs(undefined), { offset: 0, limit: 30 });
  assert.equal(DEFAULT_LIMIT, 30);
  assert.equal(MAX_LIMIT, 50);
});

test("normalizePageArgs 只接受整数 limit 并夹紧到 1–50", () => {
  assert.deepEqual(normalizePageArgs({ limit: 10 }), { offset: 0, limit: 10 });
  assert.deepEqual(normalizePageArgs({ limit: 0 }), { offset: 0, limit: 1 });
  assert.deepEqual(normalizePageArgs({ limit: -5 }), { offset: 0, limit: 1 });
  assert.deepEqual(normalizePageArgs({ limit: 999 }), { offset: 0, limit: 50 });
  assert.deepEqual(normalizePageArgs({ limit: 1.5 }), { offset: 0, limit: 30 }, "小数退回默认");
  assert.deepEqual(normalizePageArgs({ limit: "10" }), { offset: 0, limit: 30 }, "字符串退回默认");
  assert.deepEqual(normalizePageArgs({ limit: null }), { offset: 0, limit: 30 }, "null 退回默认");
  assert.deepEqual(normalizePageArgs({ limit: NaN }), { offset: 0, limit: 30 }, "NaN 退回默认");
  assert.deepEqual(normalizePageArgs({ limit: Number.POSITIVE_INFINITY }), { offset: 0, limit: 30 }, "Infinity 退回默认");
});

test("normalizePageArgs offset 为非负整数，非法退回 0", () => {
  assert.deepEqual(normalizePageArgs({ offset: 30 }), { offset: 30, limit: 30 });
  assert.deepEqual(normalizePageArgs({ offset: 0 }), { offset: 0, limit: 30 });
  assert.deepEqual(normalizePageArgs({ offset: -5 }), { offset: 0, limit: 30 }, "负数退回 0");
  assert.deepEqual(normalizePageArgs({ offset: 2.5 }), { offset: 0, limit: 30 }, "小数退回 0");
  assert.deepEqual(normalizePageArgs({ offset: "3" }), { offset: 0, limit: 30 }, "字符串退回 0");
  assert.deepEqual(normalizePageArgs({ offset: null }), { offset: 0, limit: 30 }, "null 退回 0");
});

// ============================================================
// 单行摘要
// ============================================================

test("oneLineSummary 归一换行与空白", () => {
  assert.equal(oneLineSummary("line1\nline2\r\nline3"), "line1 line2 line3");
  assert.equal(oneLineSummary("  a   b  "), "a b");
  assert.equal(oneLineSummary(undefined), "");
  assert.equal(oneLineSummary(""), "");
  assert.equal(oneLineSummary(null), "");
});

test("oneLineSummary 截断到 160 字符", () => {
  const long = "x".repeat(500);
  const cut = oneLineSummary(long);
  assert.equal(cut.length, MAX_DESCRIPTION_LENGTH);
  assert.equal(MAX_DESCRIPTION_LENGTH, 160);
  const exact = oneLineSummary("x".repeat(160));
  assert.equal(exact.length, 160, "恰好 160 不截断");
});

// ============================================================
// 本地匹配
// ============================================================

const entries = [
  { name: "read", description: "Read a UTF-8 text file and return its contents." },
  { name: "grep", description: "Search file contents with a regular expression." },
  { name: "mcp__weibo__weibo_post_status", description: "Post a new status to Weibo." },
];

test("matchEntries 名称子串命中（不区分大小写）", () => {
  assert.deepEqual(matchEntries(entries, "grep").map((e) => e.name), ["grep"]);
  assert.deepEqual(matchEntries(entries, "GREP").map((e) => e.name), ["grep"]);
  assert.deepEqual(matchEntries(entries, "weibo_post").map((e) => e.name), ["mcp__weibo__weibo_post_status"]);
});

test("matchEntries 英文描述命中", () => {
  assert.deepEqual(matchEntries(entries, "regular expression").map((e) => e.name), ["grep"]);
  assert.deepEqual(matchEntries(entries, "UTF-8").map((e) => e.name), ["read"]);
});

test("matchEntries 多命中按相关性排序（0.2.2 起不再保持传入顺序）", () => {
  // 0.2.1 断言的是「保持传入顺序」（`read`, `grep`）。0.2.2 引入确定性相关性
  // 排序后，`file` 在 grep 描述里是 `Search file contents…`（名称不含），
  // 而 read 的描述主体就是文件读写，排序键让两者都命中但顺序由分数决定。
  // 这里断言的是**集合**（不因输入顺序变化）与**确定性**（重复调用一致），
  // 不再断言与传入顺序相同——那正是本次修复要替换掉的旧行为。
  const hits = matchEntries(entries, "file").map((e) => e.name).sort();
  assert.deepEqual(hits, ["grep", "read"]);
  assert.deepEqual(
    matchEntries(entries, "file").map((e) => e.name),
    matchEntries(entries, "file").map((e) => e.name),
    "同一查询必须可复现",
  );
  // 逆序输入必须得到相同结果（排序是全序，不依赖传入顺序）。
  assert.deepEqual(
    matchEntries([...entries].reverse(), "file").map((e) => e.name),
    matchEntries(entries, "file").map((e) => e.name),
    "命中顺序不得依赖输入顺序",
  );
});

test("matchEntries 无命中返回空数组", () => {
  assert.deepEqual(matchEntries(entries, "zzz_no_such"), []);
});

test("matchEntries 空查询返回空数组（调用方负责空查询走浏览分支）", () => {
  assert.deepEqual(matchEntries(entries, ""), []);
  assert.deepEqual(matchEntries(entries, "   "), []);
});

test("matchEntries 自行 trim 查询（调用方不需预先 trim）", () => {
  // 纯空白查询必须回落为「空查询」语义：返回空数组而不是匹配描述里的空白。
  assert.deepEqual(matchEntries(entries, "  \t  "), []);
  // 带前后空白的真实查询必须命中：调用方（index.js 的 tool_search）只判断
  // `query.trim().length === 0`，trim 本身由 matchEntries 内部完成。
  assert.deepEqual(matchEntries(entries, " grep ").map((e) => e.name), ["grep"]);
  assert.deepEqual(matchEntries(entries, "\nUTF-8\n").map((e) => e.name), ["read"]);
});

// ============================================================
// 动态中文元数据：只增强 CJK，英文结果逐字不变
// ============================================================

test("可选 cnKeywords / cnSummary 让动态工具按中文召回，返回原条目引用", () => {
  const weibo = entries[2];
  const decorated = entries.map((entry) => (entry.name === weibo.name
    ? { ...entry, cnSummary: "发布一条微博动态。", cnKeywords: ["发微博", "发布微博"] }
    : entry));
  for (const query of ["发微博", "发布微博", "微博", "发布一条微博动态"]) {
    const hits = matchEntries(decorated, query);
    assert.deepEqual(hits.map((entry) => entry.name), [weibo.name], `「${query}」应命中微博 MCP`);
    assert.equal(hits[0], decorated[2], "不得复制或改写返回条目");
    assert.deepEqual(Object.keys(hits[0]).sort(), ["cnKeywords", "cnSummary", "description", "name"]);
  }
  assert.deepEqual(matchEntries(entries, "发微博"), [], "无元数据时仍走旧本地路径");
});

test("关键词整段/整词优先于摘要子串，旧 CJK 命中不丢失，同分按名称", () => {
  const sample = [
    { name: "zz_local", description: "校准仪器" },
    { name: "mm_summary", description: "Unrelated", cnSummary: "校准仪器说明" },
    { name: "aa_keyword", description: "Unrelated", cnKeywords: ["校准仪器"] },
  ];
  assert.deepEqual(
    matchEntries(sample, "校准仪器").map((entry) => entry.name),
    ["aa_keyword", "zz_local", "mm_summary"],
  );
  assert.deepEqual(
    matchEntries([...sample].reverse(), "校准仪器").map((entry) => entry.name),
    ["aa_keyword", "zz_local", "mm_summary"],
    "排序不得依赖目录输入顺序",
  );
});

test("英文查询不读取 cnSummary / cnKeywords，命中集与顺序逐字不变", () => {
  const trapped = entries.map((entry) => {
    const copy = { ...entry };
    for (const key of ["cnSummary", "cnKeywords"]) {
      Object.defineProperty(copy, key, {
        enumerable: true,
        get() { throw new Error(`英文路径读取了 ${key}`); },
      });
    }
    return copy;
  });
  for (const query of ["weibo_post", "file", "UTF-8", "regular expression", ""]) {
    assert.deepEqual(
      matchEntries(trapped, query).map((entry) => entry.name),
      matchEntries(entries, query).map((entry) => entry.name),
      `「${query}」结果必须逐字不变`,
    );
  }
});

// ============================================================
// 单行摘要：160 字符截断不得切开代理对
// ============================================================

test("oneLineSummary 截断不切开代理对（emoji 等多字节字符）", () => {
  // 159 个 ASCII + 1 个代理对字符（𝄞 U+1D11E）：旧实现在 160 处硬切会把
  // 代理对切成孤立 lone surrogate（字符串仍长 160，但那个"字符"已损坏，
  // 序列化到模型上下文是 U+FFFD 或非法 UTF-8）。
  const text = "a".repeat(159) + "𝄞" + "b".repeat(50);
  const cut = oneLineSummary(text);
  assert.ok(cut.length <= MAX_DESCRIPTION_LENGTH + 1, `截断不得超出 ${MAX_DESCRIPTION_LENGTH}+1（代理对成对保留），实际 ${cut.length}`);
  // 关键断言：截断结果不得含孤立代理对。
  for (const ch of cut) {
    const code = ch.codePointAt(0);
    const isLoneSurrogate = (code >= 0xd800 && code <= 0xdbff) || (code >= 0xdc00 && code <= 0xdfff);
    assert.equal(isLoneSurrogate, false, `截断结果不得含孤立代理对（U+${code?.toString(16)}）`);
  }
  // 代理对完整保留时长度正好停在 161（159 ASCII + 2 个 code unit）。
  assert.equal([...cut].pop(), "𝄞", "边界上的代理对必须完整保留");
});

test("oneLineSummary 截断点恰在代理对中间时向后让位", () => {
  // 160 个 code unit 恰好切在代理对中间：第 160 位是高位代理，第 161 位是
  // 低位代理。正确行为是把高位代理让出去，结果 ≤161 个 code unit 且无孤立代理。
  const text = "a".repeat(160) + "😀" + "tail";
  const cut = oneLineSummary(text);
  for (const ch of cut) {
    const code = ch.codePointAt(0);
    const isLoneSurrogate = (code >= 0xd800 && code <= 0xdbff) || (code >= 0xdc00 && code <= 0xdfff);
    assert.equal(isLoneSurrogate, false, `截断结果不得含孤立代理对（U+${code?.toString(16)}）`);
  }
  assert.ok(cut.length <= MAX_DESCRIPTION_LENGTH + 1, `长度不超 161 个 code unit，实际 ${cut.length}`);
});

// ============================================================
// 分页切片
// ============================================================

/** 构造 n 个按名称排好序的条目。 */
const make = (n) => Array.from({ length: n }, (_, i) => ({ name: `tool_${String(i).padStart(2, "0")}`, description: "" }));

test("paginate 切片与 nextOffset", () => {
  const hits = make(45);
  const p1 = paginate(hits, { offset: 0, limit: 30 });
  assert.equal(p1.page.length, 30);
  assert.equal(p1.nextOffset, 30);
  const p2 = paginate(hits, { offset: 30, limit: 30 });
  assert.equal(p2.page.length, 15);
  assert.equal(p2.nextOffset, null);
  const over = paginate(hits, { offset: 99, limit: 30 });
  assert.deepEqual(over.page, []);
  assert.equal(over.nextOffset, null);
});

test("paginate 恰好整除时末页 nextOffset 为 null", () => {
  const hits = make(60);
  const p1 = paginate(hits, { offset: 0, limit: 30 });
  assert.equal(p1.nextOffset, 30);
  const p2 = paginate(hits, { offset: 30, limit: 30 });
  assert.equal(p2.page.length, 30);
  assert.equal(p2.nextOffset, null, "offset+limit === length 时不能多给一页空页");
});

test("paginate 空命中集返回空页", () => {
  const p = paginate([], { offset: 0, limit: 30 });
  assert.deepEqual(p.page, []);
  assert.equal(p.nextOffset, null);
});
