/**
 * 静态中文词表的边界与纯度测试。
 *
 * 词表只做「检索召回补充」，因此这里的断言集中在三件事：
 * 1. 不把 fixture 查询硬编码成答案（词条 ≠ 任何一条完整查询）；
 * 2. 运行时纯净：不读文件、不调 LLM、不写缓存、不建索引；
 * 3. 作用域收敛：只对表内内置工具名生效，动态/未知工具仍按实时名称与描述匹配。
 *
 * @module tests/static-lexicon.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATIC_LEXICON, lexiconMatches, lexiconTerms } from "../lib/static-lexicon.js";
import { matchEntries } from "../lib/tool-catalog.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEXICON_SOURCE = fs.readFileSync(path.join(HERE, "../lib/static-lexicon.js"), "utf8");
const QUERIES = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/catalog-queries.json"), "utf8")).queries;

const allTerms = Object.entries(STATIC_LEXICON).flatMap(([tool, terms]) => terms.map((term) => ({ tool, term })));

test("词表是非空常量对象，键与词条都是非空字符串", () => {
  const tools = Object.keys(STATIC_LEXICON);
  assert.ok(tools.length >= 30, `词表应覆盖主流内置工具，实际 ${tools.length} 个`);
  for (const tool of tools) {
    assert.equal(typeof tool, "string");
    assert.match(tool, /^[a-z][a-z0-9_]*$/, `工具名必须是规范的 snake_case：${tool}`);
    const terms = STATIC_LEXICON[tool];
    assert.ok(Array.isArray(terms) && terms.length > 0, `${tool} 必须有至少一个词条`);
    for (const term of terms) {
      assert.equal(typeof term, "string");
      assert.ok(term.trim().length >= 2, `${tool} 的词条「${term}」必须至少 2 个字符（单词条会误召回）`);
      assert.equal(term, term.trim(), `${tool} 的词条「${term}」不得带首尾空白`);
    }
    assert.equal(new Set(terms).size, terms.length, `${tool} 的词条不得重复`);
  }
});

test("词表不是 fixture 答案：没有任何词条等于一条完整查询", () => {
  // 反自证：把「读取文本文件」这类完整查询直接当词条，等于把答案抄进检索器。
  // 允许词条是查询的子串（「读取」⊂「读取文本文件」），禁止整句照抄。
  const querySet = new Set(QUERIES.map((item) => item.query));
  const normalizedQuerySet = new Set(QUERIES.map((item) => item.query.replace(/\s+/g, "")));
  for (const { tool, term } of allTerms) {
    assert.ok(!querySet.has(term), `词条「${term}」（${tool}）与 fixture 完整查询完全相同`);
    assert.ok(
      !normalizedQuerySet.has(term.replace(/\s+/g, "")),
      `词条「${term}」（${tool}）与 fixture 完整查询在去空白后相同`,
    );
    assert.ok(term.length < 12, `词条「${term}」（${tool}）过长，疑似整句而非词义单元`);
  }
});

test("词表不得把基准查询整句当词条：词条长度必须显著短于命中它的查询", () => {
  // 旧版本这条断言筛 `term.length >= 8`，但词表最长词条只有 5 个字，循环体一次都
  // 不执行——**空转断言**，什么都没验证。这里改成真正有判别力的形状：
  //
  // 对每个「命中某条基准查询」的词条，要求该词条在本条查询里只占一小段
  // （词条长度 < 查询长度）。若有人把「读取文本文件」整句写进词表去凑指标，
  // 词条长度就等于查询长度，这条会红。
  const offenders = [];
  for (const { tool, term } of allTerms) {
    for (const item of QUERIES) {
      if (!item.query.includes(term)) continue;
      if (term.length >= item.query.length) {
        offenders.push(`${tool}:"${term}" 覆盖整条查询「${item.query}」`);
      }
    }
  }
  assert.deepEqual(offenders, [], `词条不得等于整条基准查询：\n${offenders.join("\n")}`);

  // 同时断言真的有词条命中了基准查询——否则上面那个循环可能又是空转。
  const anyHit = allTerms.some(({ term }) => QUERIES.some((item) => item.query.includes(term)));
  assert.equal(anyHit, true, "至少应有词条命中基准查询，否则本断言在空转");
});

test("词表只覆盖内置工具名（键与 DSH 工具命名风格一致，不含 MCP 动态名）", () => {
  for (const tool of Object.keys(STATIC_LEXICON)) {
    assert.ok(!tool.startsWith("mcp__"), `${tool}：MCP 动态工具不得进静态词表`);
    assert.ok(!tool.includes("__"), `${tool}：第三方命名空间工具不得进静态词表`);
  }
});

test("词表键集合与目录快照的工具面双向一致（缺失键与多余键都变红）", () => {
  // I-5：词表键集必须与「可证明真实存在的工具面」完全一致。
  // - 缺失键：真实工具没有中文词条 → 它只能英文检索，是静默降级；
  // - 多余键：词表列了根本不存在的工具 → 死数据，且会误导后续维护者。
  // 双向比较，两边都不允许有差集。
  const snapshotNames = JSON.parse(
    fs.readFileSync(path.join(HERE, "fixtures/catalog-toolset.json"), "utf8"),
  ).entries.map((entry) => entry.name);
  const lexiconKeys = Object.keys(STATIC_LEXICON);

  const missingKeys = snapshotNames.filter((entryName) => !lexiconKeys.includes(entryName));
  const extraKeys = lexiconKeys.filter((key) => !snapshotNames.includes(key));

  assert.deepEqual(missingKeys, [], `真实工具缺中文词条：${missingKeys.join(", ")}`);
  assert.deepEqual(extraKeys, [], `词表收录了快照里不存在的工具（死键）：${extraKeys.join(", ")}`);
});

// ============================================================
// 原型链安全（I-1）
// ============================================================

test("原型链属性名不得穿透词表：constructor / __proto__ / toString", () => {
  // `STATIC_LEXICON[key]` 会走原型链：`constructor` 拿回 Object 构造函数、
  // `toString` 拿回函数，随后 `lexiconMatches` 里 `terms.length === 0` 与 `for…of`
  // 直接抛 TypeError。工具名来自实时注册表（MCP/第三方可注册任意名字），
  // 所以这不是理论问题：会话里出现一个名为 `constructor` 的工具就足以让
  // tool_search 抛错。
  for (const hostile of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf"]) {
    assert.deepEqual(lexiconTerms(hostile), [], `lexiconTerms("${hostile}") 必须返回空数组`);
    assert.equal(lexiconMatches(hostile, "读取"), false, `lexiconMatches("${hostile}") 必须为 false`);
  }
});

test("工具名为 constructor / __proto__ 时 matchEntries 不抛错且只按名称/描述匹配", () => {
  const entries = [
    { name: "constructor", description: "Construct an object." },
    { name: "__proto__", description: "Set the prototype." },
    { name: "toString", description: "Convert to a string." },
    { name: "read", description: "Read a UTF-8 text file." },
  ];
  // 不能抛错——这是本次修复的核心断言。
  assert.doesNotThrow(() => matchEntries(entries, "读取文本文件"), "中文查询不得因原型链工具名抛错");
  assert.doesNotThrow(() => matchEntries(entries, "construct"), "英文查询不得抛错");
  // 语义：只有真内置 read 被中文词表召回；原型名工具只能靠自己的名称/描述命中。
  assert.deepEqual(matchEntries(entries, "读取文本文件").map((entry) => entry.name), ["read"]);
  assert.deepEqual(matchEntries(entries, "construct").map((entry) => entry.name), ["constructor"]);
  assert.deepEqual(matchEntries(entries, "__proto__").map((entry) => entry.name), ["__proto__"]);
  assert.deepEqual(matchEntries(entries, "string").map((entry) => entry.name), ["toString"]);
});

test("词表对象自身没有可被继承命中的键（null 原型或 Map）", () => {
  // 结构断言：即使实现改用普通对象，也必须保证原型链不可达。
  const proto = Object.getPrototypeOf(STATIC_LEXICON);
  const isNullProto = proto === null;
  const isMap = STATIC_LEXICON instanceof Map;
  assert.ok(
    isNullProto || isMap,
    `STATIC_LEXICON 必须是 null 原型对象或 Map，实际原型是 ${proto === Object.prototype ? "Object.prototype" : String(proto)}`,
  );
});

test("运行时纯净：词表模块不读文件、不调 LLM、不写缓存、不建索引", () => {
  // 只扫描**代码**（去掉注释），否则本文件的解释性注释会让断言自我否定。
  const code = LEXICON_SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.doesNotMatch(code, /from\s+["']node:fs|require\(["']fs/, "不得读文件系统");
  assert.doesNotMatch(code, /\bllm\b|dsh-llm|stream\(/, "不得调用 LLM");
  assert.doesNotMatch(code, /catalog\.json|storages|localStorage|writeFile/, "不得读写旧缓存");
  assert.doesNotMatch(code, /setTimeout|setInterval|AbortController|Promise/, "不得引入计时器/单飞");
  assert.doesNotMatch(code, /^import /m, "词表模块不得有任何 import（纯常量 + 纯函数）");
  // 也无法在运行时偷偷加载模块：模块体内没有任何动态 import / require。
  assert.doesNotMatch(code, /import\(|require\(/, "不得动态加载模块");
});

test("lexiconTerms 对表内/表外工具分别返回词条与空数组", () => {
  assert.ok(lexiconTerms("read").length > 0);
  assert.ok(lexiconTerms("READ").length > 0, "工具名大小写不敏感");
  assert.deepEqual(lexiconTerms("mcp__weibo__weibo_post_status"), []);
  assert.deepEqual(lexiconTerms("some_dynamic_tool"), []);
  assert.deepEqual(lexiconTerms(undefined), []);
});

test("lexiconMatches 单词条查询不命中（避免一个汉字撞满目录）", () => {
  assert.equal(lexiconMatches("read", "读"), false);
  assert.equal(lexiconMatches("read", ""), false);
  assert.equal(lexiconMatches("read", "读取"), true);
  assert.equal(lexiconMatches("read", "读取文本文件"), true, "查询包含词条即命中");
  assert.equal(lexiconMatches("bash", "跑一下这个脚本"), true, "查询里的口语片段命中词条");
  assert.equal(lexiconMatches("read", "件内"), false, "反向不匹配：查询只是词条的片段时不命中");
  assert.equal(lexiconMatches("read", "zzz_不存在"), false);
});

test("matchEntries 对内置工具用词表召回、对动态工具只用名称与描述", () => {
  const entries = [
    { name: "read", description: "Read a UTF-8 text file and return line-numbered content." },
    // 同名语义但属于动态命名空间的工具：不得被内置词表命中。
    { name: "mcp__vendor__doc_reader", description: "Read a document." },
  ];
  assert.deepEqual(matchEntries(entries, "读取文本文件").map((entry) => entry.name), ["read"]);
  assert.deepEqual(matchEntries(entries, "read").map((entry) => entry.name), ["read", "mcp__vendor__doc_reader"]);
  assert.deepEqual(matchEntries(entries, "读取").map((entry) => entry.name), ["read"]);
});

test("词表命中不改变返回条目本身（description 与顺序原样保留）", () => {
  const entries = [
    { name: "write", description: "Create or fully replace a UTF-8 text file." },
    { name: "read", description: "Read a UTF-8 text file and return line-numbered content." },
  ];
  const hits = matchEntries(entries, "读取文本文件");
  assert.equal(hits.length, 1);
  assert.equal(hits[0], entries[1], "必须返回原对象引用，不得改写或复制 description");
  assert.equal(hits[0].description, "Read a UTF-8 text file and return line-numbered content.");
  assert.deepEqual(Object.keys(hits[0]).sort(), ["description", "name"], "hit 不得掺入词表字段");
});

test("词表命中不影响英文查询的命中集合", () => {
  const entries = [
    { name: "read", description: "Read a UTF-8 text file." },
    { name: "grep", description: "Search file contents with a regular expression." },
  ];
  assert.deepEqual(matchEntries(entries, "utf-8").map((entry) => entry.name), ["read"]);
  assert.deepEqual(matchEntries(entries, "regular").map((entry) => entry.name), ["grep"]);
  // 英文单词不得被中文字段意外拉进无关工具。
  assert.deepEqual(matchEntries(entries, "zzz"), []);
});
