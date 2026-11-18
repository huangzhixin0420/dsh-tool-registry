/**
 * 目录检索基准：40 条中文查询逐条走**真实检索路径**（`matchEntries`）验证命中。
 *
 * ## 口径修正（2026-11-14 hotfix）
 *
 * 旧版本本文件只校验 fixture 数据完整性，把「检索质量」交给「隔离真实模型看完整
 * 目录后选择工具」的验收——那是**模型选择**基准，不是 `tool_search` 检索基准。
 * 实测（同一 36 条真实目录条目 + 同一 40 条查询）：`matchEntries` 只做
 * name/description 的英文子串匹配，中文查询 withHits=0、expectedHits=0，而旧口径
 * 却报告 40/40。验收口径错误，本文件改为直接断言检索结果：
 *
 * - 逐条调用 `matchEntries(entries, query)`；
 * - 断言命中里**至少出现一个** `expected` 名字（与 fixture 的 expectedRule 一致）；
 * - 目录输入是 `tests/fixtures/catalog-toolset.json` 的 **44 条**真实条目快照
 *   （由同目录 `gen-toolset.mjs` 从本机已安装实现提取，见该文件 meta）。
 *
 * 另外两处防自证：
 * - 目录条目只允许出现 name/description（hit 形状契约由 integration 测试守）；
 * - 「查询→答案」不得硬编码：`static-lexicon` 的词条不得等于任何一条完整查询，
 *   该断言在 `tests/static-lexicon.test.js`。
 *
 * @module tests/catalog-baseline.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { matchEntries, matchEntriesWithoutChineseLexicon } from "../lib/tool-catalog.js";
import { extractSchemaSearch } from "../lib/schema-search.js";

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const QUERY_PATH = path.join(FIXTURE_DIR, "catalog-queries.json");
const TOOLSET_PATH = path.join(FIXTURE_DIR, "catalog-toolset.json");

/** 读取并解析 JSON fixture。 */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const queryData = readJson(QUERY_PATH);
const toolsetData = readJson(TOOLSET_PATH);

/** 真实目录条目（按名称排序，与 tool_search 的目录输入一致）。 */
const entries = toolsetData.entries;

// ============================================================
// fixture 数据完整性
// ============================================================

test("fixture 文件存在且是合法 JSON", () => {
  assert.ok(typeof queryData === "object" && queryData !== null, "顶层必须是对象");
  assert.ok(Array.isArray(entries) && entries.length > 0, "目录快照必须是非空 entries 数组");
});

test("fixture 恰有 40 条查询", () => {
  assert.ok(Array.isArray(queryData.queries), "queries 必须是数组");
  assert.equal(queryData.queries.length, 40, `必须恰有 40 条，实际 ${queryData.queries.length}`);
});

test("每条 query 非空字符串", () => {
  for (const [index, item] of queryData.queries.entries()) {
    assert.equal(typeof item.query, "string", `第 ${index + 1} 条 query 必须是字符串`);
    assert.ok(item.query.trim().length > 0, `第 ${index + 1} 条 query 不能是空白`);
  }
});

test("每条 expected 至少一个名字且无重复", () => {
  for (const [index, item] of queryData.queries.entries()) {
    assert.ok(Array.isArray(item.expected), `第 ${index + 1} 条 expected 必须是数组`);
    assert.ok(item.expected.length >= 1, `第 ${index + 1} 条（${item.query}）expected 至少一个名字`);
    for (const name of item.expected) {
      assert.equal(typeof name, "string", `第 ${index + 1} 条 expected 项必须是字符串`);
      assert.ok(name.length > 0, `第 ${index + 1} 条 expected 名字不能为空`);
    }
    assert.equal(
      new Set(item.expected).size,
      item.expected.length,
      `第 ${index + 1} 条（${item.query}）expected 不得有重复名字`,
    );
  }
});

test("每条 kind 必须是 verbatim 或 paraphrase", () => {
  for (const [index, item] of queryData.queries.entries()) {
    assert.ok(
      item.kind === "verbatim" || item.kind === "paraphrase",
      `第 ${index + 1} 条（${item.query}）kind 必须是 verbatim|paraphrase，实际 ${item.kind}`,
    );
  }
});

test("paraphrase 至少 15 条且不与 verbatim 查询重复", () => {
  const paraphrases = queryData.queries.filter((item) => item.kind === "paraphrase");
  assert.ok(paraphrases.length >= 15, `paraphrase 必须至少 15 条，实际 ${paraphrases.length}`);
  const verbatimSet = new Set(
    queryData.queries.filter((item) => item.kind === "verbatim").map((item) => item.query),
  );
  for (const item of paraphrases) {
    assert.ok(!verbatimSet.has(item.query), `paraphrase「${item.query}」与 verbatim 查询重复`);
  }
});

test("query 本身不得重复", () => {
  const seen = new Set();
  for (const item of queryData.queries) {
    assert.ok(!seen.has(item.query), `query「${item.query}」重复出现`);
    seen.add(item.query);
  }
});

test("meta 明确标注基准来源与 expectedRule 口径", () => {
  assert.equal(queryData.meta?.origin, "reconstructed", "origin 必须是 reconstructed");
  assert.ok(
    typeof queryData.meta?.note === "string" && queryData.meta.note.includes("重建基准"),
    "meta.note 必须明确记录重建基准及不可恢复的原因",
  );
  assert.ok(
    typeof queryData.meta?.toolSetSource === "string" && queryData.meta.toolSetSource.length > 0,
    "meta.toolSetSource 必须记录真实工具集来源",
  );
  assert.match(
    String(queryData.meta?.expectedRule ?? ""),
    /任一命中/,
    "expectedRule 必须明确「expected 任一命中即计命中」口径",
  );
});

test("目录快照的 expected 名字全部存在（fixture 不指向不存在的工具）", () => {
  const names = new Set(entries.map((entry) => entry.name));
  assert.ok(names.size >= 30, `目录快照条目数不足：${names.size}`);
  for (const [index, item] of queryData.queries.entries()) {
    for (const name of item.expected) {
      assert.ok(names.has(name), `第 ${index + 1} 条（${item.query}）expected「${name}」不在目录快照里`);
    }
  }
});

test("目录快照的每条目只有 name/description 且描述非空", () => {
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), ["description", "name"], `${entry.name} 只允许 name/description 字段`);
    assert.ok(entry.name.length > 0, "条目名不能为空");
    assert.equal(typeof entry.description, "string", `${entry.name} 的描述必须是字符串`);
    assert.ok(entry.description.trim().length > 0, `${entry.name} 的描述不能为空`);
  }
});

// ============================================================
// 检索命中：40 条逐条走真实 matchEntries
// ============================================================

for (const [index, item] of queryData.queries.entries()) {
  const label = `#${String(index + 1).padStart(2, "0")} [${item.kind}] 「${item.query}」`;
  test(`${label} 检索命中 expected 至少一个`, () => {
    const hits = matchEntries(entries, item.query).map((entry) => entry.name);
    const expectedHit = item.expected.filter((name) => hits.includes(name));
    assert.ok(
      expectedHit.length > 0,
      `${label} 未命中任何 expected=${JSON.stringify(item.expected)}；`
        + `实际命中=${JSON.stringify(hits)}`,
    );
  });
}

test("40 条查询检索命中率汇总（expected 任一命中口径）", () => {
  const misses = [];
  for (const [index, item] of queryData.queries.entries()) {
    const hits = matchEntries(entries, item.query).map((entry) => entry.name);
    if (!item.expected.some((name) => hits.includes(name))) {
      misses.push(`#${index + 1} 「${item.query}」 expected=${item.expected.join("|")} 命中=${hits.join("|") || "∅"}`);
    }
  }
  const passed = queryData.queries.length - misses.length;
  assert.equal(
    passed,
    queryData.queries.length,
    `检索命中 ${passed}/${queryData.queries.length}，未命中：\n${misses.join("\n")}`,
  );
});

test("英文查询不被中文词表污染（0.2.2 口径：词表贡献恒为 0）", () => {
  // 0.2.1 这里断言「英文命中集合与旧整段子串算法完全相同」。0.2.2 修了英文召回
  // （按词匹配 + 词形归一 + 相关性排序），与旧算法必然不同，那条断言已作废。
  // 现在断言真正想要的性质：**中文词表对非 CJK 查询的贡献恒为 0**。
  // 完整性质对照见 tests/search-english-invariance.test.js（含 400 条伪随机串）。
  const queries = [
    "line-numbered", "ripgrep", "Read", "IMAGE", "file", "regular expression",
    "patch", "shell", "url", "cd", "skill", "constructor", "WEIBO_NO_SUCH",
  ];
  const mismatches = queries
    .map((query) => ({
      query,
      actual: matchEntries(entries, query).map((entry) => entry.name),
      withoutChinese: matchEntriesWithoutChineseLexicon(entries, query).map((entry) => entry.name),
    }))
    .filter((row) => JSON.stringify(row.actual) !== JSON.stringify(row.withoutChinese));
  assert.deepEqual(
    mismatches,
    [],
    `中文词表污染了英文查询：${mismatches.map((row) => `${row.query} 含词表=${JSON.stringify(row.actual)} 空表=${JSON.stringify(row.withoutChinese)}`).join("；")}`,
  );
  assert.deepEqual(matchEntries(entries, "WEIBO_NO_SUCH"), [], "不存在的英文串必须空命中");
  // 单词级匹配仍然要精确：描述里出现同名单词才召回，不做子串误伤。
  assert.deepEqual(matchEntries(entries, "ripgrep").map((entry) => entry.name), ["grep"]);
});

test("空查询仍返回空数组（浏览分支由调用方处理）", () => {
  assert.deepEqual(matchEntries(entries, ""), []);
  assert.deepEqual(matchEntries(entries, "   "), []);
});

test("未知查询返回空数组（词表不得无差别命中）", () => {
  assert.deepEqual(matchEntries(entries, "zzz_不存在的查询_qq"), []);
});

// ============================================================
// schema 泛词：真实集成会给每个工具挂参数 schema，基准不得因此漂移
// ============================================================

/**
 * 真实工具参数 schema 的通用形态：`path` / `format` / `content` / `url` /
 * `offset` / `limit` 几乎每个工具都有。它们必须被文档频率判成泛词，只参与
 * 覆盖与低权重排序，不能独立召回。
 */
const GENERIC_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string", description: "A file path." },
    format: { type: "string", description: "Output format." },
    content: { type: "string", description: "Text content." },
    url: { type: "string", description: "Target URL." },
    offset: { type: "integer" },
    limit: { type: "integer" },
  },
};

/** 给目录里每条工具挂上同一份通用 schema（模拟 Task 4 的真实接线）。 */
function withGenericSchema(source) {
  const { text, anchors, valueAnchors } = extractSchemaSearch(GENERIC_PARAMETERS);
  return source.map((entry) => ({
    ...entry,
    schemaText: text,
    schemaAnchors: anchors,
    schemaValueAnchors: valueAnchors,
  }));
}

test("通用 schema 参数挂满目录后，40 条基准的命中与排序逐条不变", () => {
  const decorated = withGenericSchema(entries);
  const drift = [];
  for (const item of queryData.queries) {
    const before = matchEntries(entries, item.query).map((entry) => entry.name);
    const after = matchEntries(decorated, item.query).map((entry) => entry.name);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      drift.push(`「${item.query}」无 schema=${JSON.stringify(before)} 有 schema=${JSON.stringify(after)}`);
    }
  }
  assert.deepEqual(drift, [], `schema 泛词参数改变了基准结果：\n${drift.join("\n")}`);
});

test("schema 泛词不得给目录新增命中（命中集与无 schema 时相同）", () => {
  const decorated = withGenericSchema(entries);
  const drift = [];
  for (const query of ["path", "format", "content"]) {
    const before = matchEntries(entries, query).map((entry) => entry.name);
    const after = matchEntries(decorated, query).map((entry) => entry.name);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      drift.push(`「${query}」无 schema=${JSON.stringify(before)} 有 schema=${JSON.stringify(after)}`);
    }
  }
  assert.deepEqual(drift, [], `schema 泛词造成了新增命中：\n${drift.join("\n")}`);
});
