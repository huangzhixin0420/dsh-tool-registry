/**
 * 中文与混合查询 token 召回（Task 2）。
 *
 * Task 1 提供本地分词适配层（`mixedTokenSequence` / `mixedContentTokens`），
 * Task 2 把它接入 `matchEntries` 的 CJK 路径：
 *
 * ## 验收口径（task-2-brief.md）
 *
 * - 微博工具（name 含 `weibo`、description 为英文）+ 动态关键词
 *   `["发微博", "发布微博", "获取微博热搜"]`：
 *   `weibo 微博`、`微博 发`、`微博发布`、`怎么发微博` 均召回微博工具；
 * - 拉丁 token 只命中名称、中文 token 只命中关键词 → 合并覆盖准入；
 * - 所有 CJK 命中要求名称/静态别名/动态关键词至少一个字段**强命中**；
 *   摘要-only 永远不得单独召回；
 * - 2–4 个有效 token 的短查询必须**全覆盖**（少一个有效 token 不得命中）；
 * - 超过 4 个有效 token 的长查询覆盖率 `>= 0.6`，摘要弱命中不准入；
 * - 连续 token 短语排在非连续全覆盖之前；单字 CJK 查询不启用新 token 扩展；
 * - 分词异常逐条回退到旧整段结果；同分按名称排序，输入乱序不影响输出。
 *
 * 全程不联网、不调 LLM、不写缓存；拉丁 token 命中名称即可并入覆盖，
 * 与英文路径的 `nameTokens` 口径一致。
 *
 * @module tests/search-chinese-tokenized.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { matchEntries, matchEntriesWithoutChineseLexicon } from "../lib/tool-catalog.js";
import { mixedTokenSequence } from "../lib/chinese-lexicon.js";
import { extractSchemaSearch } from "../lib/schema-search.js";

const names = (hits) => hits.map((entry) => entry.name);

const WEIBO = Object.freeze({
  name: "mcp__weibo__weibo_post_status",
  description: "Post a new status to Weibo.",
});
const WEIBO_KEYWORDS = Object.freeze(["发微博", "发布微博", "获取微博热搜"]);
const DECORATED_WEIBO = Object.freeze({
  ...WEIBO,
  cnSummary: "发布一条微博动态。",
  cnKeywords: WEIBO_KEYWORDS,
});
/** 供换序/乱序断言使用的其他条目。 */
const OTHER = Object.freeze({
  name: "mcp__vendor__qubit_calibrator",
  description: "Calibrate a qubit register.",
  cnSummary: "校准量子比特寄存器。",
  cnKeywords: ["量子纠缠校准", "量子比特校准"],
});

// ============================================================
// Step 1：混合查询召回（brief 固定的四条说法）
// ============================================================

test("混合/换序/长句查询均召回微博工具（拉丁 token 命中名称、中文 token 命中关键词合并覆盖）", () => {
  const entries = [WEIBO, DECORATED_WEIBO];
  for (const query of ["weibo 微博", "微博 发", "微博发布", "怎么发微博", "weibo 发微博"]) {
    assert.deepEqual(
      names(matchEntries(entries, query)),
      [WEIBO.name],
      `混合查询「${query}」必须召回 ${WEIBO.name}`,
    );
  }
});

test("拉丁 token 只命中名称、中文 token 只命中关键词：合并覆盖准入", () => {
  // `weibo` 只能在名称里命中；「获取」「热」「搜」三个中文 token 只能命中
  // 「获取微博热搜」这条关键词。任何一个字段单独都不满足全覆盖，
  // 必须跨字段合并才准入。
  const entries = [{ ...WEIBO, cnKeywords: ["获取微博热搜"], cnSummary: "" }];
  assert.deepEqual(
    names(matchEntries(entries, "weibo 获取热搜")),
    [WEIBO.name],
    "拉丁(名称) + 中文(关键词) 跨字段合并覆盖必须准入",
  );
});

// ============================================================
// Step 2：强字段准入与摘要-only 不得召回
// ============================================================

test("摘要-only 命中不得召回；静态别名 token 命中属于强字段", () => {
  // 摘要与查询共享 token（[读取,文本文件]）但不含查询整段（旧整段摘要路径不
  // 触发）：摘要 token 不算强命中，因此摘要-only 候选不得凭 token 覆盖准入。
  const summaryOnly = {
    name: "mcp__unrelated__tool",
    description: "Unrelated English description.",
    cnSummary: "读取与文本文件的工具。",
  };
  assert.deepEqual(
    names(matchEntries([summaryOnly], "读取文本文件")),
    [],
    "摘要-only 命中不得单独召回",
  );

  // 对照：静态词表工具 read 的别名 token 命中即强字段，准入。用 token-only
  // 查询「内容文件」（needle ⊉ 任一整段词条，旧整段词表路径不触发），
  // 证明是 token 层在召回（审查发现 3）。
  const reader = { name: "read", description: "Read a UTF-8 text file." };
  assert.deepEqual(
    names(matchEntries([reader], "内容文件")),
    ["read"],
    "静态别名 token 全覆盖（token-only 查询）应召回 read",
  );
});

test("描述与摘要是覆盖-only：强命中必须来自名称/别名/关键词，覆盖可由描述/摘要补足", () => {
  // 第 2 轮审查裁定（规格）：中文 token 可匹配静态别名/动态关键词/摘要/中文
  // 描述；拉丁 token 可匹配名称/描述/英文别名。description/summary 参与
  // coveredTokens 但**绝不**进入 strongHits。
  //
  // 描述-only 强准入探针：名称/静态别名/关键词零命中，描述 token 全覆盖
  // （2/2）也不得召回——覆盖-only 字段不能替代强命中。描述措辞避开旧整段
  // 子串路径（needle ⊄ 描述整段）。
  const descOnly = [{
    name: "mcp__y__widget",
    description: "Adjust the panel. 预览与图片调整。",
  }];
  assert.deepEqual(
    names(matchEntries([descOnly[0]], "预览图片")),
    [],
    "只有描述 token 命中（无强命中）不得召回",
  );

  // 正向覆盖（中文描述补足）：resiz 名称强命中 + 预览/图片 仅中文描述
  // → 覆盖 3/3，按覆盖规则准入（第 1 轮曾错误断言为不召回）。
  const withCnDesc = [{
    name: "mcp__x__resize_image",
    description: "Resize. 调整预览图片。",
  }];
  assert.deepEqual(
    names(matchEntries(withCnDesc, "resize 预览图片")),
    ["mcp__x__resize_image"],
    "名称强命中 + 中文描述补足覆盖必须准入",
  );

  // 摘要-only 仍不得召回（既有约束不变）；摘要在已有强命中时补覆盖见
  // 长查询测试（7t fixture）。
  const summaryOnly = {
    name: "mcp__unrelated__tool",
    description: "Unrelated English description.",
    cnSummary: "读取与文本文件的工具。",
  };
  assert.deepEqual(
    names(matchEntries([summaryOnly], "读取文本文件")),
    [],
    "摘要-only 命中不得单独召回",
  );

  // 对照：同一 token「微博」落到动态关键词（强字段）时，合并覆盖照常准入。
  const withKeyword = [{
    name: "mcp__x__resize_image",
    description: "Resize the weibo preview image.",
    cnKeywords: ["发微博"],
  }];
  assert.deepEqual(
    names(matchEntries(withKeyword, "resize 微博")),
    ["mcp__x__resize_image"],
    "名称(强) + 关键词(强) 跨字段合并仍准入",
  );
});

test("2–4 个有效 token 短查询必须全覆盖；缺一个有效 token 不得命中", () => {
  const entries = [{ ...WEIBO, cnKeywords: ["发布微博"] }];
  // 「发布微博」→ [发布, 微博]，2 个 token 全覆盖 → 命中。
  assert.deepEqual(names(matchEntries(entries, "发布微博")), [WEIBO.name]);
  // 「发微博」→ [发, 微博]：「发」不在关键词 token 集（[发布, 微博]）里，
  // 覆盖 1/2，短查询缺 token 不得命中。
  assert.deepEqual(names(matchEntries(entries, "发微博")), []);
  // 「发布」单 token 完全覆盖 → 命中（1 token 也是全覆盖）。
  // 注：旧整段子串路径也会命中「发布微博」（needle ∈ keyword 整段），
  // 两条路径殊途同归，断言只看命中集合。
  assert.deepEqual(names(matchEntries(entries, "发布")), [WEIBO.name]);
});

test("超过 4 个有效 token 的长查询覆盖率 >= 0.6，摘要弱命中不准入", () => {
  // 审查发现 3：必须用**换序查询**让旧整段子串路径不命中——
  // `获取微博热搜榜单数据` 的 needle ⊇ 关键词「获取微博热搜」，旧路径会
  // 遮蔽 token 覆盖阈值。改用「微博热搜获取…」（needle ⊉ 关键词整段）。
  const entries = [{
    name: "mcp__weibo__hot_search",
    // 第 2 轮审查：摘要必须与查询 token **不重叠**，否则摘要 token 会混入
    // 4/7 的覆盖算术（第 1 轮 fixture 摘要「微博热点列表。」与查询共享
    // 微博/热点/列表，实际覆盖 6/7，边界失真）。
    cnSummary: "定时提醒任务。",
    cnKeywords: ["获取微博热搜"],
  }];
  // 6t：关键词 token [获取,微博,热,搜] 中 4 个出现 → 4/6 ≈ 0.67 >= 0.6 准入。
  assert.deepEqual(
    names(matchEntries(entries, "微博热搜获取评论列表")),
    [entries[0].name],
    "token-only 长查询覆盖率 4/6 >= 0.6 必须准入（旧整段不命中）",
  );
  // 7t：4/7 ≈ 0.57 < 0.6 → 不准入。摘要 token（定时/提醒/任务）与查询零
  // 重叠，覆盖算术只由关键词 token 构成——纯 token 路径的阈值下界验证。
  assert.deepEqual(
    names(matchEntries(entries, "微博热搜获取评论列表正文")),
    [],
    "token-only 长查询覆盖率 4/7 < 0.6 不得准入",
  );
  // 摘要补覆盖（正向）：同样的 7t 查询，摘要含正文 token → 覆盖 5/7 ≈ 0.71
  // >= 0.6，强命中（关键词 4 个）已成立时摘要允许把覆盖推过线。
  assert.deepEqual(
    names(matchEntries([{
      name: "mcp__weibo__hot_search",
      cnSummary: "微博正文定时提醒任务。",
      cnKeywords: ["获取微博热搜"],
    }], "微博热搜获取评论列表正文")),
    ["mcp__weibo__hot_search"],
    "摘要可在已有强命中时补足长查询覆盖（覆盖-only 字段）",
  );
  // 长查询只有摘要 token 弱命中（0/6 关键词，0/6 名称）不得召回。摘要与
  // 查询 token 重叠但不含查询整段（旧整段摘要路径不触发）。
  assert.deepEqual(
    names(matchEntries([{
      name: "mcp__other__tool",
      description: "Something unrelated entirely.",
      cnSummary: "微博热点列表搜索工具。",
    }], "微博热点列表与搜索工具")),
    [],
    "长查询摘要-only 弱命中不得召回",
  );
});

// ============================================================
// Step 3：排序、单字、异常回退、确定性
// ============================================================

test("连续 token 短语排在非连续全覆盖之前", () => {
  // 审查发现 3：`发微博` 精确等于关键词整段，旧路径的
  // CJK_KEYWORD_EXACT_BONUS（36）会遮蔽短语加分，断言假绿。改用换序查询
  // 「微博发」[微博,发]：needle ⊉ 任何关键词整段，只有 token 路径参与。
  // kw_b「微博发动态」token [微博,发,动态] 全覆盖且连续（微博→发 相邻）
  // → 10 分；kw_a「微博动态发」token [微博,动态,发] 全覆盖但非连续 → 8 分。
  const entries = [
    { name: "aa_noncontiguous", description: "Unrelated", cnKeywords: ["微博动态发"] },
    { name: "mm_contiguous", description: "Unrelated", cnKeywords: ["微博发动态"] },
  ];
  assert.deepEqual(
    names(matchEntries(entries, "微博发")),
    ["mm_contiguous", "aa_noncontiguous"],
    "连续短语（10）必须排在非连续全覆盖（8）之前",
  );
  // 「发微博」精确等于 kw_b 另一关键词整段的旧路径行为保持不变（精确 36 分
  // 置顶）：换一个 kw_b 精确含「发微博」的对照条目验证旧优先级未被破坏。
  const exactEntries = [
    { name: "aa_noncontiguous", description: "Unrelated", cnKeywords: ["微博动态发"] },
    { name: "mm_contiguous", description: "Unrelated", cnKeywords: ["发微博"] },
  ];
  assert.deepEqual(
    names(matchEntries(exactEntries, "发微博")),
    ["mm_contiguous", "aa_noncontiguous"],
    "整段精确命中条目仍置顶（既有优先级保留）",
  );
});

test("单字 CJK 查询不启用新 token 扩展", () => {
  // 「校」：任何字段都不得因 token 扩展而召回。
  const entries = [
    { name: "mcp__cal__tool", description: "Calibrate qubits.", cnSummary: "校准仪器。", cnKeywords: ["校准"] },
  ];
  assert.deepEqual(names(matchEntries(entries, "校")), [], "单字查询不得靠 token 扩展召回");
});

test("分词异常逐条回退到旧整段结果", () => {
  // cnKeywords 为 throwing getter 的条目：token 增强路径对它回退（null），
  // 但旧英文整段路径照常命中（name 含 `weibo`）——回退指「不崩、不多召回」，
  // 不是「抹掉旧本地命中」。
  const broken = { name: "mcp__broken__weibo", description: "Post to Weibo." };
  Object.defineProperty(broken, "cnKeywords", {
    enumerable: true,
    configurable: true,
    get() { throw new Error("cnKeywords getter 故障"); },
  });
  const healthy = { ...WEIBO, cnKeywords: WEIBO_KEYWORDS };
  const hits = matchEntries([broken, healthy], "weibo");
  assert.deepEqual(
    names(hits).sort(),
    [WEIBO.name, broken.name].sort(),
    "故障条目保留旧本地命中，健康条目正常命中，同分按名称",
  );
  // CJK 查询：故障条目无旧本地命中（name 不含 needle、词表无该工具），
  // token 增强也不准入（回退），不抛错；健康条目按 token 覆盖召回。
  const cnHits = matchEntries([broken, healthy], "发微博");
  assert.deepEqual(names(cnHits), [healthy.name], "CJK 查询时故障条目逐条回退，不影响其他条目");
});

test("英文别名是覆盖-only：拉丁 token 仅由英文别名补足时允许准入，但别名不得单独强准入", () => {
  // 最终 whole-branch review 裁定：spec「拉丁 token 可匹配名称、描述与英文
  // 别名」——英文别名必须参与 coveredTokens（与描述/摘要同口径），绝不进
  // strongHits。
  //
  // 真实准入探针（只能走 token 路径）：`show` 仅在 read 的英文别名
  // （view/cat/show/…）token 集，不在名称（[read]）/描述/关键词；「微博」
  // 在动态关键词「微博内容」（强命中）。needle 不含任何整段（旧英文整段、
  // 关键词整段、词表路径均不触发）。修复前 coveredTokens 漏掉英文别名，
  // show 无法覆盖 → 1/2 错误丢失（RED）。
  const entry = { name: "read", description: "Read a UTF-8 text file.", cnKeywords: ["微博内容"] };
  assert.deepEqual(
    names(matchEntries([entry], "show 微博")),
    ["read"],
    "拉丁 token 仅由英文别名补足 + 中文 token 强命中必须准入",
  );

  // 守护：无强命中时英文别名 + 中文描述覆盖不得单独召回（`display` 仅英文
  // 别名、「微博」仅中文描述，strongHits=0，覆盖-only 字段不能替代强命中）。
  // 用混合查询保证走 CJK token 路径（纯拉丁查询走英文路径，口径不同）；
  // needle 不含任何整段、read 的中文静态词条不含「微博」。
  const guardEntry = { name: "read", description: "Weibo reader. 微博阅读器。", cnKeywords: ["评论管理"] };
  assert.deepEqual(
    names(matchEntries([guardEntry], "display 微博")),
    [],
    "英文别名+描述覆盖而无强命中不得召回",
  );
});

test("同分按名称排序，输入乱序不影响输出", () => {
  const entries = [
    { name: "zz_weibo_tool", description: "Unrelated", cnKeywords: ["发微博"] },
    { name: "aa_weibo_tool", description: "Unrelated", cnKeywords: ["发微博"] },
    { name: "mm_weibo_tool", description: "Unrelated", cnKeywords: ["发微博"] },
  ];
  const expected = ["aa_weibo_tool", "mm_weibo_tool", "zz_weibo_tool"];
  assert.deepEqual(names(matchEntries(entries, "发微博")), expected);
  assert.deepEqual(names(matchEntries([...entries].reverse(), "发微博")), expected);
});

test("空查询与非 CJK 查询行为不变", () => {
  assert.deepEqual(names(matchEntries([DECORATED_WEIBO], "")), [], "空查询恒空");
  assert.deepEqual(names(matchEntries([DECORATED_WEIBO], "   ")), [], "纯空白恒空");
  assert.deepEqual(
    names(matchEntries([DECORATED_WEIBO], "weibo")),
    [WEIBO.name],
    "纯英文查询走旧英文路径，命中不变",
  );
});

test("词表探针：matchEntriesWithoutChineseLexicon 对 token 路径同样关闭静态词表", () => {
  const reader = { name: "read", description: "Read a UTF-8 text file." };
  // 「读取文本文件」依赖静态别名「读取」token 强命中；关表后不得召回。
  assert.deepEqual(
    names(matchEntriesWithoutChineseLexicon([reader], "读取文本文件")),
    [],
    "关表后静态别名 token 命中必须消失",
  );
  // 审查发现 2：必须用 needle ⊉ 任一整段词条的 token-only 查询——否则旧整段
  // 词表路径（lexiconMatches）会被误认为 token 路径仍在工作。「内容文件」
  // [内容,文件] 都在 read 别名 token 集（词条含「文件内容」「文本内容」），
  // 但 needle 不包含「读取」「文件内容」等任何整段词条，旧路径不命中。
  assert.deepEqual(
    names(matchEntries([reader], "内容文件")),
    ["read"],
    "含表时别名 token 全覆盖应召回（token-only 查询，旧整段词表不命中）",
  );
  assert.deepEqual(
    names(matchEntriesWithoutChineseLexicon([reader], "内容文件")),
    [],
    "关表后别名 token 强命中必须消失（含表/关表结果必须不同，探针有效）",
  );
  // 对照组：证明两条路径在本查询上确实不同（探针有效性）。
  assert.notEqual(
    names(matchEntries([reader], "内容文件")).length,
    names(matchEntriesWithoutChineseLexicon([reader], "内容文件")).length,
    "含表召回、关表为空——否则本测试假绿",
  );
});

test("分词层契约：mixedTokenSequence 对本任务固定查询产出预期 token", () => {
  assert.deepEqual(mixedTokenSequence("发微博"), ["发", "微博"]);
  assert.deepEqual(mixedTokenSequence("怎么发微博"), ["发", "微博"]);
  assert.deepEqual(mixedTokenSequence("weibo 微博"), ["weibo", "微博"]);
  assert.deepEqual(mixedTokenSequence("微博 发"), ["微博", "发"]);
  assert.deepEqual(mixedTokenSequence("获取微博热搜"), ["获取", "微博", "热", "搜"]);
});

// ============================================================
// schema 字段与 token 路径的边界（Task 2）
// ============================================================

/** 真实工具的通用参数：anchor 是 `path`/`format`，说明是中文。 */
const GENERIC_PARAMETERS = {
  type: "object",
  properties: {
    path: { type: "string", description: "文件路径。" },
    format: { type: "string", description: "输出格式。" },
    offset: { type: "integer" },
  },
};

test("挂上通用 schema 后既有 token 判定逐条不变", () => {
  const { text, anchors, valueAnchors } = extractSchemaSearch(GENERIC_PARAMETERS);
  const entries = [{
    ...WEIBO,
    cnKeywords: ["发布微博"],
    schemaText: text,
    schemaAnchors: anchors,
    schemaValueAnchors: valueAnchors,
  }];
  const cases = [
    ["发布微博", [WEIBO.name]],
    // 「发」不在关键词 token 集 → 覆盖 1/2，短查询缺 token 仍不得命中；
    // schemaText 的「文件/路径/输出/格式」既不放宽覆盖，也不构成强命中。
    ["发微博", []],
    ["发布", [WEIBO.name]],
  ];
  for (const [query, expected] of cases) {
    assert.deepEqual(
      names(matchEntries(entries, query)),
      expected,
      `挂 schema 后「${query}」的判定不得改变`,
    );
  }
});

test("schemaText 只在强命中已成立时补覆盖，不能替代强命中", () => {
  const extracted = extractSchemaSearch({
    type: "object",
    properties: { mode: { type: "string", description: "正文输出" } },
  });
  const schema = {
    schemaText: extracted.text,
    schemaAnchors: extracted.anchors,
    schemaValueAnchors: extracted.valueAnchors,
  };
  // 7 个 token：关键词「获取微博热搜」强命中 4 个 → 4/7 ≈ 0.57 < 0.6；
  // schemaText 的「正文」补一个覆盖 token → 5/7 ≈ 0.71 >= 0.6，且强命中已成立。
  const strong = {
    name: "mcp__weibo__hot_search",
    cnKeywords: ["获取微博热搜"],
    cnSummary: "定时提醒任务。",
    ...schema,
  };
  assert.deepEqual(
    names(matchEntries([strong], "微博热搜获取评论列表正文")),
    [strong.name],
    "强命中成立时 schemaText 可补足长查询覆盖率",
  );
  // 同一个 schemaText 单独命中（无名称/别名/关键词、无稀有 anchor）不得准入。
  const weak = { name: "mcp__other__tool", ...schema };
  assert.deepEqual(
    names(matchEntries([weak], "正文输出")),
    [],
    "schemaText-only 不得单独召回",
  );
});
