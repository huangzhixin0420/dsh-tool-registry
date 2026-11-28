/**
 * 独立 holdout：中文检索对**未参与词表设计**的说法是否泛化。
 *
 * ## 为什么必须有独立 holdout
 *
 * 40 条基准（`catalog-queries.json`）与词表**部分同源**：词表的设计参考了这批
 * 查询，其中 24 条 verbatim 又逐字取自旧翻译缓存的 `cnKeywords`（词表本身的
 * 65% 词条也来自同一份缓存）。所以「40/40」只能证明「词表覆盖了自己见过的说法」，
 * **不能**代表泛化率。review round 1 的审查者用独立 42 条说法实测只得到 28/42。
 *
 * 本文件因此自带一份**独立 holdout**（`catalog-holdout.json`，47 条），措辞不
 * 取自 40 条基准，也没有逐条进词表。补词条时只允许补词义单元（「图」「磁盘」
 * 「停下」），禁止把 holdout 整句当词条——`tests/static-lexicon.test.js` 与本文
 * 件都逐条断言这一点。
 *
 * ## 断言口径
 *
 * - 硬断言：每条查询至少命中一个 expected（与 40 条基准同口径）；
 * - 记录：Top1 / Top3 与命中数，作为排序质量的观察值（不作通过条件）；
 * - 汇总：整份 holdout 的命中率必须 ≥ 一个**下界**（防止未来回退），下界取本次
 *   修复后的实测值。
 *
 * @module tests/search-holdout.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { matchEntries } from "../lib/tool-catalog.js";
import { STATIC_LEXICON } from "../lib/static-lexicon.js";
import { extractSchemaSearch } from "../lib/schema-search.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOLDOUT = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/catalog-holdout.json"), "utf8"));
const ENTRIES = JSON.parse(
  fs.readFileSync(path.join(HERE, "fixtures/catalog-toolset.json"), "utf8"),
).entries;

/**
 * 本次修复后实测的 holdout 命中率下界。
 *
 * 修复前（同一 44 条快照口径）为 27/47；补词之后为 47/47。下界取 47，
 * 但「47/47」只说明补词覆盖了这批已知失败样例，**不是**未知查询的泛化率。
 * 允许未来词表调整时「不退化」，但不要求每条都 Top1（排序不做加权）。
 */
const HOLDOUT_FLOOR = 47;

/** 跑一条查询，返回命中名与 expected 中的最优排名。 */
function runOne(item) {
  const hits = matchEntries(ENTRIES, item.query).map((entry) => entry.name);
  const rank = hits.findIndex((name) => item.expected.includes(name));
  return { hits, rank, hit: rank >= 0 };
}

test("holdout 结构：条数、expected、kind 与独立性声明齐全", () => {
  assert.ok(Array.isArray(HOLDOUT.queries), "queries 必须是数组");
  assert.ok(HOLDOUT.queries.length >= 40, `holdout 至少 40 条，实际 ${HOLDOUT.queries.length}`);
  assert.equal(typeof HOLDOUT.meta?.independence, "string", "meta.independence 必须说明独立性");
  assert.match(String(HOLDOUT.meta?.expectedRule ?? ""), /任一/, "expectedRule 必须是「任一命中」口径");
  const toolNames = new Set(ENTRIES.map((entry) => entry.name));
  const seen = new Set();
  for (const [index, item] of HOLDOUT.queries.entries()) {
    assert.ok(item.query.trim().length > 0, `第 ${index + 1} 条 query 不能为空`);
    assert.ok(!seen.has(item.query), `query「${item.query}」重复`);
    seen.add(item.query);
    assert.ok(Array.isArray(item.expected) && item.expected.length >= 1, `第 ${index + 1} 条 expected 至少一个`);
    for (const name of item.expected) {
      assert.ok(toolNames.has(name), `第 ${index + 1} 条 expected「${name}」不在目录快照里`);
    }
  }
});

test("holdout 不与 40 条基准重复（独立样本，不是换皮）", () => {
  const baselineQueries = JSON.parse(
    fs.readFileSync(path.join(HERE, "fixtures/catalog-queries.json"), "utf8"),
  ).queries.map((item) => item.query);
  const baselineSet = new Set(baselineQueries);
  const duplicated = HOLDOUT.queries.map((item) => item.query).filter((query) => baselineSet.has(query));
  assert.deepEqual(duplicated, [], `holdout 不得复用 40 条基准的查询：${duplicated.join(", ")}`);
});

test("holdout 的查询没有被抄进词表（禁止整句硬编码成答案）", () => {
  const holdoutQueries = new Set(HOLDOUT.queries.map((item) => item.query.replace(/\s+/g, "")));
  const offenders = [];
  for (const [tool, terms] of Object.entries(STATIC_LEXICON)) {
    for (const term of terms) {
      if (holdoutQueries.has(term.replace(/\s+/g, ""))) offenders.push(`${tool}:${term}`);
    }
  }
  assert.deepEqual(offenders, [], `词条不得等于任何 holdout 完整查询：${offenders.join(", ")}`);
});

for (const [index, item] of HOLDOUT.queries.entries()) {
  const label = `#${String(index + 1).padStart(2, "0")} 「${item.query}」`;
  test(`${label} 命中 expected 至少一个`, () => {
    const { hits, rank } = runOne(item);
    assert.ok(
      rank >= 0,
      `${label} 未命中任何 expected=${JSON.stringify(item.expected)}；实际命中=${JSON.stringify(hits)}`,
    );
  });
}

test("holdout 汇总：命中率不得低于本次实测下界，并记录 Top1/Top3", () => {
  const rows = HOLDOUT.queries.map((item) => ({ item, ...runOne(item) }));
  const hits = rows.filter((row) => row.hit).length;
  const top1 = rows.filter((row) => row.rank === 0).length;
  const top3 = rows.filter((row) => row.rank >= 0 && row.rank < 3).length;
  const avgHits = rows.reduce((sum, row) => sum + row.hits.length, 0) / rows.length;

  console.log(
    `holdout: ${hits}/${rows.length} 命中, Top1=${top1}, Top3=${top3}, 平均命中 ${avgHits.toFixed(2)} 个工具`,
  );

  const misses = rows.filter((row) => !row.hit)
    .map((row) => `「${row.item.query}」 expected=${row.item.expected.join("|")} 命中=${row.hits.join("|") || "∅"}`);

  assert.ok(
    hits >= HOLDOUT_FLOOR,
    `holdout 命中 ${hits}/${rows.length}，低于下界 ${HOLDOUT_FLOOR}。未命中：\n${misses.join("\n")}`,
  );
});

// ============================================================
// schema 泛词：holdout 挂了参数 schema 后不得漂移
// ============================================================

/** 真实工具人人皆有的通用参数：必须被判成泛词，只作覆盖/低权重。 */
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

test("holdout 在通用 schema 参数下命中率与逐条排序不变", () => {
  const { text, anchors, valueAnchors } = extractSchemaSearch(GENERIC_PARAMETERS);
  const decorated = ENTRIES.map((entry) => ({
    ...entry,
    schemaText: text,
    schemaAnchors: anchors,
    schemaValueAnchors: valueAnchors,
  }));
  const drift = [];
  let recalled = 0;
  for (const item of HOLDOUT.queries) {
    const before = matchEntries(ENTRIES, item.query).map((entry) => entry.name);
    const after = matchEntries(decorated, item.query).map((entry) => entry.name);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      drift.push(`「${item.query}」无 schema=${JSON.stringify(before)} 有 schema=${JSON.stringify(after)}`);
    }
    if (after.some((name) => item.expected.includes(name))) recalled += 1;
  }
  assert.deepEqual(drift, [], `schema 泛词参数让 holdout 漂移：\n${drift.slice(0, 8).join("\n")}`);
  assert.equal(recalled, HOLDOUT_FLOOR, `挂 schema 后 holdout 召回 ${recalled}/${HOLDOUT.queries.length}`);
});
