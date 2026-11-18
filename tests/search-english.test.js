/**
 * 英文自然语言检索的**召回率**基准与匹配语义回归。
 *
 * ## 与 search-english-invariance.test.js 的分工
 *
 * 那个文件是**性质回归**：中文词表不得给非 CJK 查询制造额外命中。
 * 本文件是**召回基准**：50 条英文自然语言查询能否召回预期工具。
 * 0.2.1 只有前者、没有后者，于是「英文与旧算法 0 偏离」被误当成英文功能正常——
 * 实测旧整段 `includes()` 只有 5/50 召回（见 report §10）。
 *
 * ## 断言口径
 *
 * - **召回**：`expected` 任一出现在命中集即算召回（与中文 40 条 / holdout 47 条同口径）。
 * - **英文不变性**：英文查询的命中集与顺序**逐字不变**；动态中文元数据字段
 *   只允许增强 CJK 查询，50 条英文基准不许因它增删任何工具或改变排序。
 * - **排序**：Top1 / Top3 是观察值，Top3 有下界断言；Top1 只记录不作通过条件。
 * - **宽召回控制**：命中集不能无限膨胀；`view file` 不得只召回 `present` 这类误命中。
 * - **确定性**：同分按名称排序，结果与输入顺序、调用次数无关。
 *
 * ## 重要限制
 *
 * fixture 的 50 条**参与过本次实现调参**（英文别名与排序参数据此收敛）。
 * 因此 50/50 是「已知样例覆盖度」，**不是**未知英文查询的泛化率。
 * 泛化需由独立 reviewer 用新写法另行验证——本文件不能自证泛化。
 *
 * @module tests/search-english.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { matchEntries } from "../lib/tool-catalog.js";
import { lexiconMatches } from "../lib/static-lexicon.js";
import { extractSchemaSearch } from "../lib/schema-search.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRIES = JSON.parse(
  fs.readFileSync(path.join(HERE, "fixtures/catalog-toolset.json"), "utf8"),
).entries;
const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(HERE, "fixtures/catalog-english-queries.json"), "utf8"),
);

const names = (hits) => hits.map((entry) => entry.name);

/** 跑一条查询，返回命中名与「第一个 expected 的排名」（0 基，-1 = 未召回）。 */
function run(item) {
  const hits = names(matchEntries(ENTRIES, item.query));
  return {
    query: item.query,
    group: item.group,
    expected: item.expected,
    hits,
    rank: hits.findIndex((name) => item.expected.includes(name)),
    recalled: hits.some((name) => item.expected.includes(name)),
  };
}

const ROWS = FIXTURE.queries.map(run);

// ============================================================
// 结构：fixture 自身必须合法
// ============================================================

test("英文召回 fixture 结构：条数、expected、必填字段齐全", () => {
  assert.equal(FIXTURE.queries.length, 50, "英文召回基准固定 50 条");
  const toolNames = new Set(ENTRIES.map((entry) => entry.name));
  const groups = new Set();
  for (const [index, item] of FIXTURE.queries.entries()) {
    assert.ok(typeof item.query === "string" && item.query.trim().length > 0, `第 ${index + 1} 条 query 不能为空`);
    assert.ok(Array.isArray(item.expected) && item.expected.length >= 1, `第 ${index + 1} 条 expected 至少一个`);
    for (const name of item.expected) {
      assert.ok(toolNames.has(name), `第 ${index + 1} 条 expected「${name}」不在目录快照里`);
    }
    groups.add(item.group);
  }
  assert.deepEqual(
    [...groups].sort(),
    ["keyword", "natural", "synonym", "wordorder"],
    "四组必须齐全",
  );
  assert.match(
    String(FIXTURE.meta?.expectedRule ?? ""),
    /任一/,
    "expectedRule 必须是「任一命中」口径",
  );
  assert.match(
    String(FIXTURE.meta?.caveat ?? ""),
    /泛化/,
    "meta 必须声明这不是未知查询泛化率",
  );
});

// ============================================================
// 召回：逐条硬断言（失败信息必须给出实勘）
// ============================================================

for (const [index, item] of FIXTURE.queries.entries()) {
  const label = `#${String(index + 1).padStart(2, "0")} [${item.group}] 「${item.query}」`;
  test(`${label} 召回 expected 至少一个`, () => {
    const row = ROWS[index];
    assert.ok(
      row.recalled,
      `${label} 未召回 expected=${JSON.stringify(item.expected)}；实际命中=${JSON.stringify(row.hits)}`,
    );
  });
}

test("英文召回汇总：50/50 召回", () => {
  const misses = ROWS.filter((row) => !row.recalled)
    .map((row) => `「${row.query}」 expected=${row.expected.join("|")} 命中=${row.hits.join("|") || "∅"}`);
  const recalled = ROWS.length - misses.length;
  assert.equal(
    recalled,
    ROWS.length,
    `英文召回 ${recalled}/${ROWS.length}，未召回：\n${misses.join("\n")}`,
  );
});

test("英文排序质量：Top3 至少 45/50（Top1 仅记录）", () => {
  const top1 = ROWS.filter((row) => row.rank === 0).length;
  const top3 = ROWS.filter((row) => row.rank >= 0 && row.rank < 3).length;
  const detail = `Top1=${top1} Top3=${top3}（基准 50 条）`;
  const tail = ROWS.filter((row) => row.rank >= 3 || row.rank === -1)
    .map((row) => `「${row.query}」 rank=${row.rank} 命中=${row.hits.slice(0, 5).join("|") || "∅"}`);
  assert.ok(
    top3 >= 45,
    `Top3=${top3} < 45。落后条目：\n${tail.join("\n")}\n（${detail}）`,
  );
});

test("英文分组召回：四组各自不得有系统性塌陷", () => {
  const groups = {};
  for (const row of ROWS) {
    groups[row.group] ??= { total: 0, recalled: 0 };
    groups[row.group].total += 1;
    if (row.recalled) groups[row.group].recalled += 1;
  }
  const summary = Object.entries(groups)
    .map(([group, stat]) => `${group} ${stat.recalled}/${stat.total}`)
    .join("；");
  for (const [group, stat] of Object.entries(groups)) {
    assert.equal(
      stat.recalled,
      stat.total,
      `${group} 组只召回 ${stat.recalled}/${stat.total}（${summary}）`,
    );
  }
});

// ============================================================
// 匹配语义：插入词 / 词序 / 词形
// ============================================================

test("容忍插入词：加冠词、副词、礼貌语不破坏召回", () => {
  assert.ok(names(matchEntries(ENTRIES, "read the file please")).includes("read"));
  assert.ok(names(matchEntries(ENTRIES, "can you read my file for me")).includes("read"));
  assert.ok(names(matchEntries(ENTRIES, "please run this command now")).includes("bash"));
});

test("容忍换序：同一组词不因顺序不同而丢失召回", () => {
  const pairs = [
    ["read file", "read"],
    ["file read", "read"],
    ["bash command", "bash"],
    ["command bash", "bash"],
    ["glob pattern", "glob"],
    ["pattern glob", "glob"],
  ];
  for (const [query, expected] of pairs) {
    assert.ok(
      names(matchEntries(ENTRIES, query)).includes(expected),
      `「${query}」应召回 ${expected}，实际=${JSON.stringify(names(matchEntries(ENTRIES, query)))}`,
    );
  }
});

test("词形归一：复数与 -ing / -ed 变体等价于词根", () => {
  const cases = [
    ["file", "files"],
    ["read", "reading"],
    ["read", "reads"],
    ["create", "creating"],
    ["list", "listing"],
    ["search", "searching"],
    ["edit", "editing"],
    ["write", "writing"],
    ["job", "jobs"],
  ];
  const misses = [];
  for (const [base, variant] of cases) {
    const baseHits = new Set(names(matchEntries(ENTRIES, base)));
    const variantHits = new Set(names(matchEntries(ENTRIES, variant)));
    if (baseHits.size === 0) {
      misses.push(`词根「${base}」自身零命中，对照无意义`);
      continue;
    }
    const lost = [...baseHits].filter((name) => !variantHits.has(name));
    if (lost.length > 0) {
      misses.push(`「${variant}」比「${base}」少了 ${JSON.stringify(lost)}`);
    }
  }
  assert.deepEqual(misses, [], `词形归一不足：\n${misses.join("\n")}`);
});

// ============================================================
// 宽召回控制：不能把无关工具全拉进来
// ============================================================

test("宽召回受控：命中集不膨胀，且 expected 进入 Top3", () => {
  // 上限是**在这 50 条参与调参的 fixture 上实测的回归护栏**，不是产品级不变量：
  // 人为堆泛词的合成查询（如 `list show find search view read write`）实测可达 16 条。
  // 它的作用只有一个——本次或未来改动若让宽度漂移，这里会红。
  //
  // 历史：C1 修复（别名准入）前实测最大 8 条，修复后 11 条（中位 3 → 5）。
  // 原阈值 12 只剩 1 条余量，已收紧到实测值 11，使「再宽一条」即被发现。
  const CEILING = 11;
  const offenders = [];
  for (const row of ROWS) {
    if (row.hits.length > CEILING) {
      offenders.push(`「${row.query}」命中 ${row.hits.length} 条（> ${CEILING}）：${row.hits.join("|")}`);
    }
    if (row.rank >= 3) {
      offenders.push(`「${row.query}」expected 排第 ${row.rank + 1}：${row.hits.slice(0, 6).join("|")}`);
    }
  }
  assert.deepEqual(offenders, [], `宽召回失控或排序退化：\n${offenders.join("\n")}`);

  // 中位数护栏：只靠上限会漏掉「整体变宽但没破顶」的漂移。
  const sizes = ROWS.map((row) => row.hits.length).sort((a, b) => a - b);
  const median = sizes[Math.floor(sizes.length / 2)];
  assert.ok(
    median <= 5,
    `命中集中位数 ${median} 超过 C1 修复后的实测值 5，宽召回在整体漂移`,
  );
});

test("误命中回归：view file 不得以 present 为主结果", () => {
  const hits = names(matchEntries(ENTRIES, "view file"));
  assert.ok(hits.includes("read"), `「view file」应召回 read，实际=${JSON.stringify(hits)}`);
  const rankOfRead = hits.indexOf("read");
  const rankOfPresent = hits.indexOf("present");
  assert.ok(rankOfRead >= 0, "read 必须命中");
  if (rankOfPresent >= 0) {
    assert.ok(
      rankOfRead < rankOfPresent,
      `read 必须排在 present 之前，实际 read=${rankOfRead} present=${rankOfPresent}`,
    );
  }
});

test("无关工具不得因共用一个泛词被大量召回（stoplist 生效）", () => {
  // 「the / is / of」这类词不参与匹配：否则几乎每条描述都会命中。
  const hits = names(matchEntries(ENTRIES, "the is of"));
  assert.deepEqual(hits, [], `纯停用词查询必须空结果，实际=${JSON.stringify(hits)}`);
});

test("垃圾串与不存在的词零命中", () => {
  for (const query of ["zzz_no_such_tool", "qwertyuiop", "xyzzy", "zzz_不存在_qq"]) {
    assert.deepEqual(names(matchEntries(ENTRIES, query)), [], `「${query}」必须空命中`);
  }
});

// ============================================================
// 确定性：同分按名称，结果与输入顺序无关
// ============================================================

test("确定性：同一查询重复调用结果逐字相同", () => {
  for (const row of ROWS) {
    const first = names(matchEntries(ENTRIES, row.query));
    const second = names(matchEntries(ENTRIES, row.query));
    assert.deepEqual(second, first, `「${row.query}」两次结果不一致`);
  }
});

test("确定性：打乱输入顺序不影响命中顺序（排序是全序）", () => {
  const shuffled = [...ENTRIES].reverse();
  const mismatches = [];
  for (const row of ROWS) {
    const a = names(matchEntries(ENTRIES, row.query));
    const b = names(matchEntries(shuffled, row.query));
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      mismatches.push(`「${row.query}」正序=${JSON.stringify(a.slice(0, 5))} 逆序=${JSON.stringify(b.slice(0, 5))}`);
    }
  }
  assert.deepEqual(mismatches, [], `命中顺序依赖输入顺序：\n${mismatches.join("\n")}`);
});

// ============================================================
// 动态 / MCP 工具：按实时 name / description 参与英文匹配
// ============================================================

test("动态工具按实时名称与描述参与英文词匹配", () => {
  const entries = [
    { name: "mcp__vendor__doc_reader", description: "Read a remote document over HTTP." },
    { name: "mcp__vendor__weather", description: "Current weather forecast." },
    { name: "read", description: "Read a UTF-8 text file and return line-numbered content." },
  ];
  const hits = names(matchEntries(entries, "read document"));
  assert.ok(hits.includes("mcp__vendor__doc_reader"), `动态工具应被召回，实际=${JSON.stringify(hits)}`);
  const weather = names(matchEntries(entries, "weather forecast"));
  assert.deepEqual(weather, ["mcp__vendor__weather"], `动态工具按描述召回，实际=${JSON.stringify(weather)}`);
});

// ============================================================
// CJK 路径：允许生成元数据带来的新增命中与重排，保留 40/47 期望工具召回下界
// ============================================================

/** 0.2.1 的 `matchEntries` 原样实现，仅用于说明被替换的旧逐字契约。 */
function legacyMatch(entries, query) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (needle.length === 0) return [];
  return entries
    .filter((entry) => entry.name.toLowerCase().includes(needle)
      || String(entry.description ?? "").toLowerCase().includes(needle)
      || lexiconMatches(entry.name, needle))
    .map((entry) => entry.name);
}

/**
 * 给一部分条目装上有区分度的生成元数据：既有工具仍必须命中，同时允许新增
 * 动态命中与关键词命中重排。这里的关键词特意覆盖基准与 holdout 中的常见说法，
 * 以验证「新命中不被旧顺序断言挡住」。
 */
function decorateForContract(entries) {
  const metadata = {
    read: { cnSummary: "读取文本文件。", cnKeywords: ["读文件", "查看文件"] },
    grep: { cnSummary: "在代码里搜索内容。", cnKeywords: ["代码搜索", "找代码"] },
    bash: { cnSummary: "运行终端命令。", cnKeywords: ["运行命令", "执行脚本", "终端命令"] },
    mcp__weibo__weibo_post_status: {
      cnSummary: "发布一条微博动态。",
      cnKeywords: ["发微博", "发布微博", "发博文"],
    },
  };
  const decorated = entries.map((entry) => ({ ...entry, ...(metadata[entry.name] ?? {}) }));
  decorated.push({
    name: "mcp__vendor__qubit_calibrator",
    description: "Calibrate a qubit register.",
    cnSummary: "校准量子比特寄存器。",
    cnKeywords: ["搜索文件内容", "量子纠缠校准", "量子比特校准"],
  });
  return decorated;
}

test("中文 40 + holdout 47 条期望工具在生成元数据下仍全部命中", () => {
  const READ_QUERIES = JSON.parse(
    fs.readFileSync(path.join(HERE, "fixtures/catalog-queries.json"), "utf8"),
  ).queries;
  const HOLDOUT_QUERIES = JSON.parse(
    fs.readFileSync(path.join(HERE, "fixtures/catalog-holdout.json"), "utf8"),
  ).queries;
  assert.equal(READ_QUERIES.length, 40, "基准仍固定 40 条");
  assert.ok(HOLDOUT_QUERIES.length >= 47, `独立 holdout 不得低于 47 条，实际 ${HOLDOUT_QUERIES.length}`);

  const plain = ENTRIES;
  const decorated = decorateForContract(ENTRIES);
  const misses = [];
  let changed = 0;
  for (const [source, queries] of [["基准", READ_QUERIES], ["holdout", HOLDOUT_QUERIES]]) {
    for (const item of queries) {
      const before = names(matchEntries(plain, item.query));
      const after = names(matchEntries(decorated, item.query));
      if (!item.expected.some((name) => after.includes(name))) {
        misses.push(`${source}「${item.query}」 expected=${JSON.stringify(item.expected)}；命中=${JSON.stringify(after)}`);
      }
      // 旧命中的工具不得因新增元数据丢失；允许额外命中与重排。
      const lost = before.filter((name) => !after.includes(name));
      if (lost.length > 0) {
        misses.push(`${source}「${item.query}」丢失旧命中 ${JSON.stringify(lost)}`);
      }
      if (JSON.stringify(before) !== JSON.stringify(after)) changed += 1;
    }
  }
  assert.deepEqual(misses, [], `中文期望召回下界被破坏：\n${misses.slice(0, 8).join("\n")}`);
  assert.ok(changed > 0, "生成元数据应允许中文结果新增命中/重排；旧逐字契约已不再适用");
});

test("中文新增命中可重排，且排序确定、同分按名称", () => {
  const decorated = decorateForContract(ENTRIES);
  const query = "搜索文件内容";
  const before = names(matchEntries(ENTRIES, query));
  const after = names(matchEntries(decorated, query));
  assert.ok(before.includes("grep"), "旧基准必须命中 grep");
  assert.ok(after.includes("grep"), "新增元数据不得丢失 grep");
  assert.notDeepEqual(after, before, "关键词命中允许重排");
  assert.deepEqual(
    names(matchEntries(decorated, query)),
    names(matchEntries([...decorated].reverse(), query)),
    "中文结果不得依赖目录输入顺序",
  );
  assert.deepEqual(
    names(matchEntries(decorated, "量子纠缠校准")),
    ["mcp__vendor__qubit_calibrator"],
    "动态工具只靠生成词表即可召回，无需静态词表改码",
  );
  void legacyMatch;
});

test("英文 50 条命中集与顺序不因动态中文元数据发生任何变化", () => {
  const decorated = decorateForContract(ENTRIES);
  const mismatches = [];
  for (const item of FIXTURE.queries) {
    const before = names(matchEntries(ENTRIES, item.query));
    const after = names(matchEntries(decorated, item.query));
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      mismatches.push(`「${item.query}」旧=${JSON.stringify(before)} 新=${JSON.stringify(after)}`);
    }
  }
  assert.deepEqual(mismatches, [], `英文逐字不变性被破坏：\n${mismatches.slice(0, 5).join("\n")}`);
  assert.deepEqual(
    names(matchEntries(decorated, "weibo_post")),
    names(matchEntries(ENTRIES, "weibo_post")),
    "动态工具英文查询也不得被中文元数据改变结果",
  );
});

test("全停用词标识符不匹配任何工具（空组成词不得退化为「命中所有」）", () => {
  // `the_of` 这种全由停用词组成的标识符，展开后组成词为空。若不做防护，
  // `[].every()` 恒为 true，会让它「命中」目录里的每一个工具——实测曾达 44/44。
  for (const query of ["the_of", "a_an", "to_be", "of_the", "is_a"]) {
    assert.deepEqual(names(matchEntries(ENTRIES, query)), [], `「${query}」必须空命中`);
  }
  // 与真实词混用时，只按真实词匹配（不得因为混了个空标识符就把目录全召回）。
  const mixed = names(matchEntries(ENTRIES, "the_of read"));
  assert.ok(mixed.length > 0 && mixed.length < ENTRIES.length, `混合查询不应召回整个目录，实际 ${mixed.length} 条`);
  assert.ok(mixed.includes("read"), `混合查询应召回 read，实际=${JSON.stringify(mixed)}`);
});

// ============================================================
// C1 回归（review round 4）：仅别名命中、且覆盖率 < 0.5 时必须仍能准入
// ============================================================

test("C1：`run the test suite` 不得为空，且必须含 bash", () => {
  // 根因：准入条件 `strong` 收了 `nameUnits > 0` 却漏了 `aliasUnits > 0`。
  // `run` 是 bash 的别名、`suite` 谁都不认识 → satisfied=1 / units=4，coverage=0.25，
  // 既不 strong 也不满足 coverage≥0.5 → 被 `continue` 丢弃，结果整条查询返空。
  // 而单词 `run` 却能召回 10 条（singleUnit 分支放行）——「加词反而归零」。
  for (const query of ["run the test suite", "run the tests", "run something"]) {
    const hits = names(matchEntries(ENTRIES, query));
    assert.ok(hits.length > 0, `「${query}」不得为空（实测为空即 C1 未修）`);
    assert.ok(hits.includes("bash"), `「${query}」应召回 bash，实际=${JSON.stringify(hits)}`);
  }
});

test("C1：仅别名命中的长句必须准入（assistant / helper 之类）", () => {
  // `assistant` 只出现在 subagent 的英文别名里，不在任何描述文本中。
  // `stop the assistant` = 3 个单元、只有 assistant 命中 → coverage=1/3 < 0.5。
  // C1 的性质是「**不得为空**」，不是「必须顶到语义上最贴切的那个工具」——
  // 后者取决于词汇覆盖（见下方 halt 的说明），属另一类限制。
  const cases = [
    // stop 在 interrupt_agent 的别名与描述里都有 → 应能顶到 interrupt_agent。
    ["stop the assistant", ["interrupt_agent", "subagent"]],
    // halt 在任何别名与描述里都不存在（纯词汇缺口，见 §12 遗留 I 类），
    // 因此只要求「不为空且召回 assistant 对应的 subagent」。
    ["halt the assistant", ["subagent"]],
    ["spawn a helper assistant", ["subagent"]],
  ];
  for (const [query, accepted] of cases) {
    const hits = names(matchEntries(ENTRIES, query));
    assert.ok(hits.length > 0, `「${query}」不得为空（实测为空即 C1 未修）`);
    const ok = accepted.some((name) => hits.includes(name));
    assert.ok(ok, `「${query}」应召回 ${JSON.stringify(accepted)} 中至少一个，实际=${JSON.stringify(hits)}`);
  }
});

test("C1：别名长句的对照——已有结构性强信号的查询不受影响", () => {
  // 反向确认修复没有依赖「放宽一切」：名称/短语命中路径的行为不变。
  assert.deepEqual(names(matchEntries(ENTRIES, "terminal")), ["bash"]);
  assert.ok(names(matchEntries(ENTRIES, "halt the agent")).includes("interrupt_agent"));
});

// ============================================================
// schema 泛词：真实集成会给每个工具挂参数 schema，英文 50 条不得漂移
// ============================================================

/**
 * 真实工具参数 schema 的通用形态：`path` / `format` / `content` / `url` 等。
 * 它们几乎人人都有，必须被文档频率判成泛词——只参与低权重排序，不能独立召回，
 * 也不能改动既有词的 idf（否则历史排序会漂移）。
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

test("英文 50 条在通用 schema 参数下召回与命中集不变，schemaText 只做尾部低权重重排", () => {
  const { text, anchors, valueAnchors } = extractSchemaSearch(GENERIC_PARAMETERS);
  const decorated = ENTRIES.map((entry) => ({
    ...entry,
    schemaText: text,
    schemaAnchors: anchors,
    schemaValueAnchors: valueAnchors,
  }));
  const setDrift = [];
  const rankDrift = [];
  let drifted = 0;
  for (const item of FIXTURE.queries) {
    const before = names(matchEntries(ENTRIES, item.query));
    const after = names(matchEntries(decorated, item.query));
    // 命中集必须逐条相同：schema 泛词不得新增或丢失任何工具。
    if (JSON.stringify([...before].sort()) !== JSON.stringify([...after].sort())) {
      setDrift.push(`「${item.query}」无 schema=${JSON.stringify(before)} 有 schema=${JSON.stringify(after)}`);
    }
    // expected 的排名不得退化：尾部的同分重排是 spec 允许的低权重排序信号
    // （「schema 的描述与泛词只参与覆盖/排序」），但召回位次不许下沉。
    const rankBefore = before.findIndex((name) => item.expected.includes(name));
    const rankAfter = after.findIndex((name) => item.expected.includes(name));
    if (rankBefore !== rankAfter) {
      rankDrift.push(`「${item.query}」rank ${rankBefore} → ${rankAfter}`);
    }
    if (JSON.stringify(before) !== JSON.stringify(after)) drifted += 1;
  }
  assert.deepEqual(setDrift, [], `schema 泛词改变了英文命中集：\n${setDrift.slice(0, 5).join("\n")}`);
  assert.deepEqual(rankDrift, [], `schema 泛词让 expected 位次下沉：\n${rankDrift.join("\n")}`);
  // 实测：50 条里 6 条出现「同分尾部重排」，expected 全部仍 rank 0；Top1=49、
  // Top3=50 与无 schema 时一致。若未来重排越出尾部，上一条断言会红。
  assert.ok(drifted <= 6, `尾部重排条数 ${drifted} 超出本次实测值 6`);
  // 泛词本身不得刷目录：与无 schema 的命中集完全一致。
  for (const query of ["path", "format", "content"]) {
    assert.deepEqual(
      names(matchEntries(decorated, query)),
      names(matchEntries(ENTRIES, query)),
      `泛词「${query}」不得靠 schema 新增命中`,
    );
  }
});
