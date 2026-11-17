/**
 * 本地混合分词适配层（`lib/chinese-lexicon.js`）的边界测试。
 *
 * 断言固定三类行为：
 * 1. 中英混写：拉丁 token 沿用 `contentTokens` 展开，中文走 segmentit 分词；
 * 2. 顺序语义：`mixedTokenSequence` 保序保留重复，`mixedContentTokens` 稳定去重；
 * 3. 容错：注入分词器抛错或返回非法值时返回 `[]`，绝不抛出。
 *
 * @module tests/chinese-lexicon.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { mixedContentTokens, mixedTokenSequence } from "../lib/chinese-lexicon.js";

test("中英混写同时得到拉丁与中文 token", () => {
  const tokens = mixedContentTokens("weibo 微博");
  assert.ok(tokens.includes("weibo"), `应包含 weibo，实际 ${JSON.stringify(tokens)}`);
  assert.ok(tokens.includes("微博"), `应包含 微博，实际 ${JSON.stringify(tokens)}`);
});

test("纯中文按分词器切出预期词", () => {
  const tokens = mixedContentTokens("发布微博");
  assert.ok(tokens.includes("发布"), `应包含 发布，实际 ${JSON.stringify(tokens)}`);
  assert.ok(tokens.includes("微博"), `应包含 微博，实际 ${JSON.stringify(tokens)}`);
});

test("拉丁标识符沿用 contentTokens 的组成词展开", () => {
  const tokens = mixedContentTokens("weibo_post");
  assert.ok(tokens.includes("weibo"), `应包含 weibo，实际 ${JSON.stringify(tokens)}`);
  assert.ok(tokens.includes("post"), `应包含 post，实际 ${JSON.stringify(tokens)}`);
});

test("通用中文停用词不进入结果，内容词保留", () => {
  const tokens = mixedContentTokens("怎么发微博");
  assert.ok(!tokens.includes("怎么"), `不应包含停用词 怎么，实际 ${JSON.stringify(tokens)}`);
  assert.ok(tokens.includes("发"), `应包含 发，实际 ${JSON.stringify(tokens)}`);
  assert.ok(tokens.includes("微博"), `应包含 微博，实际 ${JSON.stringify(tokens)}`);
});

test("mixedTokenSequence 保序且保留重复", () => {
  assert.deepEqual(mixedTokenSequence("发布微博 发布"), ["发布", "微博", "发布"]);
});

test("mixedContentTokens 对同一输入稳定去重", () => {
  const tokens = mixedContentTokens("发布微博 发布");
  assert.deepEqual(tokens, ["发布", "微博"]);
  // 稳定：重复调用结果一致，且与序列的首现顺序一致
  assert.deepEqual(mixedContentTokens("发布微博 发布"), tokens);
});

test("空值返回空数组", () => {
  assert.deepEqual(mixedTokenSequence(""), []);
  assert.deepEqual(mixedTokenSequence(null), []);
  assert.deepEqual(mixedTokenSequence(undefined), []);
  assert.deepEqual(mixedContentTokens(""), []);
  assert.deepEqual(mixedContentTokens(null), []);
  assert.deepEqual(mixedContentTokens(undefined), []);
  assert.deepEqual(mixedContentTokens(42), []);
});

test("标点-only 输入返回空数组", () => {
  assert.deepEqual(mixedTokenSequence("！？。，"), []);
  assert.deepEqual(mixedContentTokens("!!! ??? ,,, 。"), []);
});

test("纯停用词输入返回空数组", () => {
  assert.deepEqual(mixedContentTokens("怎么 请 帮我 我想 我要 一下 如何"), []);
});

test("注入返回 {w,p} 项时读取 w 字段", () => {
  const tokens = mixedTokenSequence("发布微博", () => [{ w: "微博", p: 1 }]);
  assert.deepEqual(tokens, ["微博"]);
});

test("注入抛错的 segment 返回空数组且不抛出", () => {
  assert.doesNotThrow(() => mixedTokenSequence("发布微博", () => {
    throw new Error("boom");
  }));
  assert.deepEqual(mixedTokenSequence("发布微博", () => {
    throw new Error("boom");
  }), []);
});

test("注入非法返回的 segment 返回空数组且不抛出", () => {
  const illegalReturns = [
    () => null,
    () => undefined,
    () => "not an array",
    () => 42,
    () => [null],
    () => [42],
    () => [{ other: "no-w-field" }],
  ];
  for (const segment of illegalReturns) {
    assert.doesNotThrow(() => mixedTokenSequence("发布微博", segment));
    assert.deepEqual(mixedTokenSequence("发布微博", segment), []);
  }
});

test("中文 chunk 混入 CJK 标点时标点不进入 token 序列", () => {
  assert.deepEqual(mixedTokenSequence("发布，微博"), ["发布", "微博"]);
  assert.deepEqual(mixedTokenSequence("发布微博。"), ["发布", "微博"]);
  assert.deepEqual(mixedTokenSequence("发布、微博;weibo！"), ["发布", "微博", "weibo"]);
  assert.deepEqual(mixedContentTokens("发布，微博，发布"), ["发布", "微博"]);
});

test("真实 segmentit 2.0.3 默认分词器切出预期词", async () => {
  const segmentit = await import("segmentit");
  const { Segment, useDefault } = segmentit.default ?? segmentit;
  const segmenter = useDefault(new Segment());
  const segment = (text) => segmenter.doSegment(text);

  const assertHas = (text, expected) => {
    const tokens = mixedTokenSequence(text, segment);
    for (const word of expected) {
      assert.ok(tokens.includes(word), `"${text}" 应包含 ${word}，实际 ${JSON.stringify(tokens)}`);
    }
  };
  assertHas("发微博", ["发", "微博"]);
  assertHas("发布微博", ["发布", "微博"]);
  assertHas("weibo 微博", ["weibo", "微博"]);
  assertHas("微博发布", ["微博", "发布"]);
});
