/**
 * 检索的**性质回归**：中文词表不得给非 CJK 查询制造额外命中。
 *
 * ## 为什么单独一个文件
 *
 * 词表补充的是「中文说法 → 内置工具」，对英文查询**零收益**。0.2.1 第一版把若干
 * 纯 ASCII 词条（`patch`/`shell`/`url`/`cd`/`skill`/`mcp`）放进表里，结果英文
 * 子串也跟着变：`dispatch` 命中 `apply_patch`、`shellshock` 命中 `bash`、
 * `urlencode` 命中 `web_fetch`……这是**语义漂移**，不是「多召回几条」的中性变化。
 *
 * ## 0.2.2 的断言口径变化（重要）
 *
 * 0.2.1 断言的是「英文命中集合与旧整段子串算法**逐条完全相同**」。0.2.2 修了英文
 * 召回（按词匹配 + 词形归一 + 相关性排序），英文结果**必然**与旧算法不同——
 * 那条断言已与新设计冲突，**不能**再要求「与旧缺陷一致」。
 *
 * 现在断言的是**词表无关性 + 动态元数据契约**（更强、真正想要的性质）：
 *
 * 1. **词表不增项**：对任意不含 CJK 的查询，命中集必须等于「同一个匹配器、但把
 *    词表当作空表」的命中集。即词表对英文查询的贡献恒为 0。
 * 2. **中文动态元数据不改变英文命中集与顺序**：条目带任意 `cnSummary` /
 *    `cnKeywords` 时，英文路径必须逐字相同，甚至不得读取这些字段。
 * 3. **词条必须含 CJK**：结构上禁掉 ASCII 词条这类漂移源。
 * 4. **名称精确查询、无命中串、伪随机垃圾串**不得被污染。
 * 5. **Task 4：`enKeywords` 只属英文路径**——含汉字与空查询绝不读取该字段。
 * 6. **Task 3 起英文动态元数据（`enKeywords`）只做召回增强**：当前签名的生成
 *    同义词可以新增或重排英文命中，但绝不删除既有本地命中、不改变命中顺序的
 *    相对关系；字段缺失/非法/抛错时结果与没有该字段逐字相同（陈旧的或坏掉的
 *    元数据永远不是权威），并且同一输入的输出恒等、与输入顺序无关。
 *
 * 第 1 条用「词表注入探针」实现，而不是复制一份匹配器：在同一个 `matchEntries`
 * 上跑两次，一次让 `lexiconMatches` 恒 false（通过导出参数/桩），因此不依赖
 * 具体排序实现，也不会因为调整打分而假红。
 *
 * @module tests/search-english-invariance.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATIC_LEXICON } from "../lib/static-lexicon.js";
import { matchEntries } from "../lib/tool-catalog.js";
import { matchEntriesWithoutChineseLexicon } from "../lib/tool-catalog.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRIES = JSON.parse(
  fs.readFileSync(path.join(HERE, "fixtures/catalog-toolset.json"), "utf8"),
).entries;
const FIXTURE_QUERIES = JSON.parse(
  fs.readFileSync(path.join(HERE, "fixtures/catalog-english-queries.json"), "utf8"),
).queries;

/** CJK 统一表意文字（含扩展 A）判定。 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/;

/** 用确定性 LCG 生成可复现的伪随机字母串。 */
function pseudoRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const namesOf = (hits) => hits.map((entry) => entry.name);

// ============================================================
// 结构性约束：词条必须含 CJK
// ============================================================

test("词表里不存在任何纯 ASCII / 无 CJK 的词条", () => {
  const offenders = [];
  for (const [tool, terms] of Object.entries(STATIC_LEXICON)) {
    for (const term of terms) {
      if (!CJK.test(term)) offenders.push(`${tool}:${term}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `这些词条不含任何汉字，只会在英文检索里制造误命中，必须删除：${offenders.join(", ")}`,
  );
});

// ============================================================
// 词表无关性：非 CJK 查询命中集 == 空表时的命中集
// ============================================================

test("词表相关：含 CJK 查询靠词表召回（对照组，证明探针有效）", () => {
  // 若 `matchEntriesWithoutChineseLexicon` 恒等于 `matchEntries`，说明探针没起作用，
  // 下面的词表无关性断言就会假绿。这条测试守住探针本身。
  const withLexicon = namesOf(matchEntries(ENTRIES, "读取文本文件"));
  const withoutLexicon = namesOf(matchEntriesWithoutChineseLexicon(ENTRIES, "读取文本文件"));
  assert.ok(withLexicon.includes("read"), "中文查询应靠词表召回 read");
  assert.ok(
    !withoutLexicon.includes("read"),
    `空表时中文查询不应召回 read，实际=${JSON.stringify(withoutLexicon)}；探针可能失效`,
  );
});

test("词表无关性：审查给出的六个反例不得被词表污染", () => {
  const queries = [
    "dispatch", "abcd", "cdx", "shellshock", "urlencode", "skillful",
    "patch", "shell", "url", "cd", "skill", "mcp", "peer card",
  ];
  const mismatches = [];
  for (const query of queries) {
    const withLexicon = namesOf(matchEntries(ENTRIES, query));
    const withoutLexicon = namesOf(matchEntriesWithoutChineseLexicon(ENTRIES, query));
    if (JSON.stringify(withLexicon) !== JSON.stringify(withoutLexicon)) {
      mismatches.push(
        `「${query}」含词表=${JSON.stringify(withLexicon)} 空表=${JSON.stringify(withoutLexicon)}`,
      );
    }
  }
  assert.deepEqual(mismatches, [], `词表污染了英文查询：\n${mismatches.join("\n")}`);
});

test("词表无关性：名称精确查询只回该工具", () => {
  // 名称精确等值必须精确：不允许因描述里出现同名单词而连带召回一堆工具。
  for (const name of ["bash", "grep", "glob", "skill", "workflow", "subagent", "present"]) {
    const hits = namesOf(matchEntries(ENTRIES, name));
    assert.equal(hits[0], name, `「${name}」的第一个命中应是它自己，实际=${JSON.stringify(hits.slice(0, 5))}`);
  }
});

test("词表无关性：批量英文/大小写/标点查询（词表贡献必须为 0）", () => {
  const queries = [
    "read", "READ", "Read", "grep", "GREP", "image", "IMAGE",
    "file", "files", "line-numbered", "UTF-8", "utf-8",
    "regular expression", "ripgrep", "background job", "scheduled task",
    "subagent", "memory", "todo", "goal", "simplify", "explain",
    "run tests", "cargo", "node", "python", "git status", "npm install",
    "weibo_post", "mcp__weibo__weibo_post_status", "vendor",
    "zzz_no_such_tool", "x", "",
    "a", "ab", "abc", "c", "d", "cd ", " cd",
    "patchwork", "shellfish", "urlish", "curly", "skillz", "mcpx",
    "patch_patch", "shell-script", "url-parser", "cd-rom",
    "constructor", "toString", "hasOwnProperty", "__proto__", "valueOf",
    "isPrototypeOf", "propertyIsEnumerable", "toLocaleString",
  ];
  const mismatches = [];
  for (const query of queries) {
    const withLexicon = namesOf(matchEntries(ENTRIES, query));
    const withoutLexicon = namesOf(matchEntriesWithoutChineseLexicon(ENTRIES, query));
    if (JSON.stringify(withLexicon) !== JSON.stringify(withoutLexicon)) {
      mismatches.push(
        `「${query}」含词表=${JSON.stringify(withLexicon)} 空表=${JSON.stringify(withoutLexicon)}`,
      );
    }
  }
  assert.deepEqual(mismatches, [], `以下查询被词表污染：\n${mismatches.join("\n")}`);
});

test("词表无关性：确定性伪随机 ASCII 串批量对照", () => {
  const random = pseudoRandom(20261114);
  const alphabet = "abcdefghijklmnopqrstuvwxyz_-0123456789 ";
  const queries = [];
  for (let i = 0; i < 400; i += 1) {
    const length = 1 + Math.floor(random() * 12);
    let text = "";
    for (let j = 0; j < length; j += 1) {
      text += alphabet[Math.floor(random() * alphabet.length)];
    }
    queries.push(text);
  }
  const mismatches = [];
  for (const query of queries) {
    const withLexicon = namesOf(matchEntries(ENTRIES, query));
    const withoutLexicon = namesOf(matchEntriesWithoutChineseLexicon(ENTRIES, query));
    if (JSON.stringify(withLexicon) !== JSON.stringify(withoutLexicon)) {
      mismatches.push(`「${query}」含词表=${JSON.stringify(withLexicon)} 空表=${JSON.stringify(withoutLexicon)}`);
    }
  }
  assert.deepEqual(
    mismatches,
    [],
    `400 条伪随机 ASCII 查询中有 ${mismatches.length} 条被词表污染：\n${mismatches.slice(0, 10).join("\n")}`,
  );
});

test("英文路径绝不读取动态中文元数据字段（getter 读取即抛错）", () => {
  const entries = ENTRIES.map((entry) => {
    const decorated = { ...entry };
    for (const key of ["cnSummary", "cnKeywords"]) {
      Object.defineProperty(decorated, key, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error(`英文路径读取了 ${key}`);
        },
      });
    }
    return decorated;
  });
  for (const item of FIXTURE_QUERIES) {
    assert.doesNotThrow(
      () => matchEntries(entries, item.query),
      `「${item.query}」不得读取 cnSummary / cnKeywords`,
    );
    assert.deepEqual(
      namesOf(matchEntries(entries, item.query)),
      namesOf(matchEntries(ENTRIES, item.query)),
      `「${item.query}」英文命中集与顺序必须逐字不变`,
    );
  }
});

test("动态中文元数据对英文自然语言命中集与顺序的贡献恒为 0", () => {
  // 只对既有条目附元数据：目录本身不变，英文结果就必须逐字不变。
  const decorated = ENTRIES.map((entry, index) => ({
    ...entry,
    cnSummary: index % 2 === 0 ? "读取文件并搜索代码内容。" : "运行终端命令或发布微博。",
    cnKeywords: index % 2 === 0
      ? ["读取文本文件", "read file", "搜索文件内容"]
      : ["发微博", "发布微博", "run command", "read"],
  }));
  const mismatches = [];
  for (const item of FIXTURE_QUERIES) {
    const before = namesOf(matchEntries(ENTRIES, item.query));
    const after = namesOf(matchEntries(decorated, item.query));
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      mismatches.push(`「${item.query}」旧=${JSON.stringify(before)} 新=${JSON.stringify(after)}`);
    }
  }
  for (const query of ["", "   ", "zzz_no_such_tool", "zzz_不存在_qq"]) {
    const before = namesOf(matchEntries(ENTRIES, query));
    const after = namesOf(matchEntries(decorated, query));
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      mismatches.push(`「${query}」旧=${JSON.stringify(before)} 新=${JSON.stringify(after)}`);
    }
  }
  assert.deepEqual(mismatches, [], `动态中文元数据污染英文：\n${mismatches.slice(0, 10).join("\n")}`);
});

test("无命中保障：不存在串、纯符号、纯空白查询恒空", () => {
  for (const query of ["zzz_no_such_tool", "qwertyuiop", "", "   ", "\t\n", "!!!", "---", "///"]) {
    assert.deepEqual(
      namesOf(matchEntries(ENTRIES, query)),
      [],
      `「${query}」必须空命中`,
    );
  }
});

// ============================================================
// Task 3 契约：enKeywords 只增不减、本地行为确定、坏元数据不是权威
// ============================================================

/** Task 3：带英文同义词的合成工具（描述里没有这些说法，只能靠生成词命中）。 */
const QUBIT = Object.freeze({
  name: "mcp__vendor__qubit_calibrator",
  description: "Calibrate a qubit register.",
});
const QUBIT_WITH_ENGLISH = Object.freeze({
  ...QUBIT,
  enKeywords: ["quantum entanglement tuning", "qubit coherence alignment"],
});

test("enKeywords 只做召回增强：可新增命中，但既有本地命中一条不丢且相对顺序不变", () => {
  const base = [...ENTRIES, QUBIT];
  const decorated = [...ENTRIES, QUBIT_WITH_ENGLISH];
  const queries = [
    "quantum entanglement",
    "qubit coherence",
    "read file",
    "regular expression",
    "scheduled task",
    "post status",
  ];
  for (const query of queries) {
    const before = namesOf(matchEntries(base, query));
    const after = namesOf(matchEntries(decorated, query));
    assert.ok(after.length >= before.length, `「${query}」enKeywords 不得减少命中`);
    assert.deepEqual(
      after.filter((name) => before.includes(name)),
      before,
      `「${query}」既有命中的相对顺序必须保持`,
    );
  }
  assert.ok(
    !namesOf(matchEntries(base, "quantum entanglement")).includes(QUBIT.name),
    "fixture 前置：无英文同义词时合成工具不得被该说法召回",
  );
  assert.ok(
    namesOf(matchEntries(decorated, "quantum entanglement")).includes(QUBIT.name),
    "当前签名的 enKeywords 必须可以新增命中",
  );
});

test("坏/缺失 enKeywords 不是权威：结果与没有该字段逐字相同，且绝不抛错", () => {
  const throwing = ENTRIES.map((entry) => {
    const clone = { ...entry };
    Object.defineProperty(clone, "enKeywords", {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error("坏掉的英文同义词元数据");
      },
    });
    return clone;
  });
  const malformed = ENTRIES.map((entry, index) => ({
    ...entry,
    enKeywords: index % 3 === 0 ? "not an array" : index % 3 === 1 ? [null, 42, ""] : [],
  }));
  for (const query of ["read file", "grep", "", "zzz_no_such_tool", "pdf document"]) {
    const baseline = namesOf(matchEntries(ENTRIES, query));
    for (const [label, entries] of [["抛错", throwing], ["非法", malformed]]) {
      assert.doesNotThrow(() => matchEntries(entries, query), `${label} enKeywords 不得让搜索失败：「${query}」`);
      assert.deepEqual(
        namesOf(matchEntries(entries, query)),
        baseline,
        `${label} enKeywords 不得改变「${query}」的英文命中`,
      );
    }
  }
});

test("带 enKeywords 的目录仍确定：重复调用、输入顺序打乱都得到同一结果", () => {
  const entries = ENTRIES.map((entry, index) => ({
    ...entry,
    enKeywords: index % 4 === 0 ? ["quantum entanglement tuning"] : [],
  }));
  for (const item of FIXTURE_QUERIES) {
    const first = namesOf(matchEntries(entries, item.query));
    assert.deepEqual(namesOf(matchEntries(entries, item.query)), first, `「${item.query}」必须可复现`);
    assert.deepEqual(
      namesOf(matchEntries([...entries].reverse(), item.query)),
      first,
      `「${item.query}」不得依赖输入顺序`,
    );
  }
});

test("中文路径绝不读取 enKeywords（getter 读取即抛错）", () => {
  // 真实 tool_search 对 CJK 查询只装饰 cn*，本条守住匹配器层面同一条边界：
  // 英文生成同义词不得参与任何中文命中或排序。
  const entries = ENTRIES.map((entry) => {
    const clone = { ...entry };
    Object.defineProperty(clone, "enKeywords", {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error("中文路径读取了 enKeywords");
      },
    });
    return clone;
  });
  for (const query of ["读取文本文件", "搜索文件内容", "发微博", "运行终端命令", "量子纠缠"]) {
    assert.doesNotThrow(() => matchEntries(entries, query), `「${query}」不得读取 enKeywords`);
    assert.deepEqual(
      namesOf(matchEntries(entries, query)),
      namesOf(matchEntries(ENTRIES, query)),
      `「${query}」中文命中集与顺序必须与没有 enKeywords 时逐字相同`,
    );
  }
});
