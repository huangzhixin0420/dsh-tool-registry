/**
 * 检索消歧层与「最长词加权」的纯度与效果测试。
 *
 * 消歧层（`lib/disambiguation.js`）解决的是实测（2026-12-02）里最硬的一类失败：
 * `read_image` 与 `inspect_image` 的向量相似度**完全相同（0.440）**——
 * 两个工具的描述都是「Read images」，没有一句说「什么时候用哪个」，
 * 于是「这张截图里写的是什么字」永远排不对。
 *
 * 这里守三条线：
 * 1. **消歧文本必须真的有区分度**（易混工具对必须给出不同文本）；
 * 2. **最长词加权必须只认独占词**（共享词不携带区分信息，注入只会拉平相似度）；
 * 3. **加权不得破坏既有优先级契约**（名称/描述整段命中 > 词表命中）。
 *
 * @module tests/disambiguation.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  disambiguationText,
  exclusiveTerms,
  hasDisambiguation,
  longestPhraseMatch,
  userPhrases,
} from "../lib/disambiguation.js";
import { STATIC_LEXICON, longestLexiconMatch } from "../lib/static-lexicon.js";
import { matchEntries } from "../lib/tool-catalog.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const toolset = JSON.parse(fs.readFileSync(path.join(here, "fixtures", "catalog-toolset.json"), "utf8"));
const entries = toolset.entries;

// ============================================================
// A. 消歧层：独占词
// ============================================================

test("独占词只认「不被别的工具共享」的词条", () => {
  const inspect = exclusiveTerms("inspect_image");
  assert.ok(inspect.includes("识别文字"), "inspect_image 独占词必须含「识别文字」");
  assert.ok(!inspect.includes("图片"), "「图片」被 read_image 共享，不是独占词");
  assert.ok(!inspect.includes("截图"), "「截图」被 read_image 共享，不是独占词");

  const read = exclusiveTerms("read_image");
  assert.ok(read.includes("读图"), "read_image 独占词必须含「读图」");
  assert.ok(!read.includes("图片"), "「图片」是共享词");
  assert.ok(!read.includes("看图"), "「看图」是共享词");
});

test("表外工具名的独占词为空数组", () => {
  assert.deepEqual(exclusiveTerms("zzz_不存在的工具"), []);
  assert.deepEqual(exclusiveTerms(""), []);
});

test("独占词自洽：任何词不会同时是两个工具的独占词", () => {
  const owner = new Map();
  for (const tool of Object.keys(STATIC_LEXICON)) {
    for (const term of exclusiveTerms(tool)) {
      assert.ok(!owner.has(term), `词「${term}」同时被 ${owner.get(term)} 与 ${tool} 视为独占`);
      owner.set(term, tool);
    }
  }
  assert.ok(owner.size > 0, "独占词表不应为空");
});

test("独占词必须真的出现在静态词表里", () => {
  for (const tool of Object.keys(STATIC_LEXICON)) {
    const terms = STATIC_LEXICON[tool];
    assert.ok(Array.isArray(terms), `${tool} 的词表条目必须是数组`);
    for (const term of exclusiveTerms(tool)) {
      assert.ok(terms.includes(term), `${tool} 的独占词「${term}」必须来自它的词表条目`);
    }
  }
});

// ============================================================
// B. 消歧文本
// ============================================================

test("易混工具的消歧文本必须彼此不同", () => {
  const pairs = [
    ["read_image", "inspect_image"],
    ["grep", "glob"],
    ["job_list", "job_output"],
    ["memory_store", "memory_search"],
    ["schedule_create", "schedule_list", "schedule_edit"],
    ["web_fetch", "web_search"],
    ["subagent", "send_message", "list_agents"],
    ["write", "edit"],
  ];
  for (const group of pairs) {
    const texts = group.map((tool) => disambiguationText(tool));
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        assert.notEqual(texts[i], texts[j], `${group[i]} 与 ${group[j]} 的消歧文本必须不同`);
      }
    }
  }
});

test("消歧文本含独占词段落与对比说明", () => {
  const text = disambiguationText("inspect_image");
  assert.ok(text.includes("专有说法："), "必须含独占词段落");
  assert.ok(text.includes("识别文字"), "必须含独占词「识别文字」");
  assert.ok(text.includes("inspect_image"), "对比说明里要出现自己的名字");
});

test("表外工具的消歧文本为空串", () => {
  assert.equal(disambiguationText("zzz_不存在的工具"), "");
  assert.equal(hasDisambiguation("zzz_不存在的工具"), false);
});

test("消歧层对全部目录工具都不抛异常，且全部有消歧信息", () => {
  for (const entry of entries) {
    const text = disambiguationText(entry.name);
    assert.equal(typeof text, "string", `${entry.name} 的消歧文本必须是字符串`);
    assert.ok(text.length > 0, `${entry.name} 应当有消歧信息（目录里的工具都易混或多义）`);
    assert.ok(hasDisambiguation(entry.name), `${entry.name} 的 hasDisambiguation 应为 true`);
  }
});

// ============================================================
// C. 用户说法与最长命中
// ============================================================

test("用户说法命中取最长长度", () => {
  assert.ok(
    longestPhraseMatch("memory_store", "帮我把这个信息存到记忆里") > 2,
    "「存到记忆里」比共享词「记忆」更具体",
  );
  assert.equal(longestPhraseMatch("memory_store", "完全不相关的查询内容"), 0);
  assert.equal(longestPhraseMatch("zzz_不存在的工具", "记忆"), 0);
  assert.equal(longestPhraseMatch("memory_store", ""), 0);
});

test("userPhrases 返回副本，改动不污染后续调用", () => {
  const first = userPhrases("memory_store");
  assert.ok(Array.isArray(first));
  first.push("__污染测试__");
  const second = userPhrases("memory_store");
  assert.ok(!second.includes("__污染测试__"), "userPhrases 必须返回副本");
});

// ============================================================
// D. 静态词表的最长命中
// ============================================================

test("最长词表命中体现具体性差异", () => {
  assert.equal(longestLexiconMatch("glob", "查找匹配文件"), 4, "「匹配文件」4 字");
  assert.equal(longestLexiconMatch("grep", "查找匹配文件"), 2, "「匹配」2 字");
  assert.equal(longestLexiconMatch("memory_store", "把刚刚的结论整理进记忆"), 3, "「整理进」3 字");
  assert.equal(longestLexiconMatch("memory_search", "把刚刚的结论整理进记忆"), 2, "「记忆」2 字");
});

test("单字查询与空查询都不命中（避免一个汉字撞满目录）", () => {
  assert.equal(longestLexiconMatch("read", "读"), 0);
  assert.equal(longestLexiconMatch("read", ""), 0);
});

test("最长词表命中对原型链安全", () => {
  assert.equal(longestLexiconMatch("toString", "读取"), 0);
  assert.equal(longestLexiconMatch("constructor", "读取"), 0);
  assert.equal(longestLexiconMatch("__proto__", "读取"), 0);
  assert.equal(longestLexiconMatch("hasOwnProperty", "读取"), 0);
});

// ============================================================
// E. 排序效果：最长词加权必须起作用
// ============================================================

test("最长词加权让「命中独占长词」的工具排在前面", () => {
  const namesOf = (query) => matchEntries(entries, query).map((entry) => entry.name);
  const indexOf = (names, name) => names.indexOf(name);

  const store = namesOf("把刚刚的结论整理进记忆");
  assert.ok(indexOf(store, "memory_store") >= 0, "memory_store 必须命中");
  assert.ok(indexOf(store, "memory_search") >= 0, "memory_search 也命中（共享词「记忆」）");
  assert.ok(
    indexOf(store, "memory_store") < indexOf(store, "memory_search"),
    `「整理进」是 memory_store 独占词，memory_store 必须排在 memory_search 前面：${store.join(",")}`,
  );

  const files = namesOf("查找匹配文件");
  assert.ok(
    indexOf(files, "glob") < indexOf(files, "grep"),
    `「匹配文件」是 glob 独占词，glob 必须排在 grep 前面：${files.join(",")}`,
  );
});

test("加权不得把命中挤出命中集", () => {
  const names = matchEntries(entries, "读取文本文件").map((entry) => entry.name);
  assert.ok(names.includes("read"), `read 必须仍在命中集里：${names.join(",")}`);
});

test("加权不得破坏「名称/描述整段命中优先于词表命中」", () => {
  // 「read」出现在查询里（名称整段命中 = 20 分），另一个工具只靠词表（10+ 分）。
  const names = matchEntries(entries, "read 文件内容").map((entry) => entry.name);
  const readIndex = names.indexOf("read");
  assert.ok(readIndex >= 0, "read 必须命中");
  for (const name of names) {
    if (name === "read") continue;
    const otherIndex = names.indexOf(name);
    assert.ok(readIndex < otherIndex, `名称命中的 read 必须排在词表命中的 ${name} 前面`);
  }
});

test("空查询与不相关查询不得因加权产生命中", () => {
  assert.deepEqual(matchEntries(entries, ""), []);
  const names = matchEntries(entries, "zzz_完全不存在的内容").map((entry) => entry.name);
  assert.ok(names.length === 0, `无关查询不应命中任何工具：${names.join(",")}`);
});
