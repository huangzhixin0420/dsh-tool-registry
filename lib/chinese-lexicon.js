/**
 * 本地混合分词适配层——中文/中英混写检索的**唯一**分词基础。
 *
 * ## 职责
 *
 * 把一段用户查询或工具描述切成「拉丁 token + 中文 token」的统一序列：
 *
 * - **拉丁部分**沿用 `english-lexicon.js` 的 `contentTokens` 机制（词形归一、
 *   英文停用词、下划线标识符展开），保证与英文检索同一套口径；
 * - **中文部分**用本地 `segmentit@2.0.3` 分词（纯本地词典，无向量模型、
 *   无在线服务、无 LLM 调用），再去通用中文停用词。
 *
 * ## 设计约束
 *
 * 1. **确定性**：纯函数、无随机、无时间、无网络、无 LLM，同一输入恒得同一输出。
 * 2. **容错**：`segmentit` 包随包安装；分词器初始化失败（包结构非法）、
 *    `doSegment` 抛错或返回非法值时降级为 `[]`（该 chunk 召回降级），绝不向上
 *    抛——分词失败只是召回降级，不应让检索整体崩溃。
 * 3. **停用词通用**：只收通用中文功能词（疑问词、敬语、口语填充），不收任何
 *    工具名或工具专属词；工具专属召回由 `static-lexicon.js` 的别名词表负责。
 * 4. **`segmentit` 是 CommonJS**：ESM 下 `import segmentitPackage from "segmentit"`
 *    拿到 default 导出，再解构 `Segment/useDefault`；`doSegment` 返回 `{w, p}`
 *    项，读取 `w` 字段。
 *
 * @module dsh-tool-registry/chinese-lexicon
 */

import { contentTokens } from "./english-lexicon.js";
import segmentitPackage from "segmentit";

/** @typedef {(text: string) => Array<string | {w: string, p?: number}>} SegmentFn */

/** @type {SegmentFn | null} 缓存的默认分词函数（包装 `Segment#doSegment`）。 */
let defaultSegmentFn = null;
/** 默认分词器是否已初始化（区分「未初始化」与「初始化失败」）。 */
let defaultSegmenterInitialized = false;

/**
 * 惰性加载默认分词器并包装成 `SegmentFn`。
 *
 * `segmentit` 是 CommonJS：ESM default import 后经 `.default` 解构
 * `Segment/useDefault`。返回包装后的 `(text) => segmenter.doSegment(text)`，
 * 供 {@link runSegmenter} 统一调用；包存在但解构结果非法（缺 `Segment` /
 * `useDefault` / `doSegment`）或初始化抛错时返回 `null`，
 * 由调用方按「分词不可用」处理——召回降级而不是抛出。结果进程内缓存一次。
 * @returns {SegmentFn | null} 包装后的默认分词函数。
 */
function getDefaultSegmentFn() {
  if (defaultSegmenterInitialized) return defaultSegmentFn;
  defaultSegmenterInitialized = true;
  try {
    const mod = segmentitPackage?.default ?? segmentitPackage;
    const { Segment, useDefault } = mod ?? {};
    if (typeof Segment !== "function" || typeof useDefault !== "function") {
      defaultSegmentFn = null;
      return null;
    }
    const segmenter = useDefault(new Segment());
    defaultSegmentFn = typeof segmenter?.doSegment === "function"
      ? (text) => segmenter.doSegment(text)
      : null;
  } catch {
    defaultSegmentFn = null;
  }
  return defaultSegmentFn;
}

/**
 * 通用中文停用词：不参与匹配。
 *
 * 只覆盖「口语里的功能词」：疑问代词、敬语引导词、意图声明、口语填充与
 * 常见虚词。不收任何工具名、工具专属词或领域词——那是 `static-lexicon.js`
 * 的职责。
 */
const CHINESE_STOPWORDS = new Set([
  // 疑问词
  "怎么", "怎样", "如何", "为什么", "为啥", "什么", "啥", "哪些", "哪个", "哪", "多少",
  // 敬语 / 引导词
  "请", "请问", "麻烦", "帮忙", "帮我", "劳驾", "帮",
  // 意图声明
  "我想", "我要", "我需要", "我打算", "我们", "我", "你", "他", "她", "它",
  // 口语填充 / 语气 / 虚词
  "一下", "一些", "个", "了", "的", "吗", "呢", "吧", "啊", "呀", "哦", "嘛",
  "和", "跟", "与", "还有", "以及", "或者", "还是", "可以", "能不能", "能", "会",
  "进行", "做", "作", "是", "在", "有", "想", "要", "用", "这个", "那个", "这些", "那些",
]);

/**
 * 判断一个中文 token 是否为停用词。
 * @param {string} token - 分词结果（已要求非空）。
 * @returns {boolean} 是否停用。
 */
function isChineseStopword(token) {
  return CHINESE_STOPWORDS.has(token);
}

/**
 * 把 segmentit 的一个分词项归一为字符串。
 *
 * `doSegment` 正常返回 `{w, p}` 项；注入的分词器可能返回裸字符串。两者都取
 * 字符串内容并 lowercase；其余（数字、缺 `w` 的对象等）视为非法项返回 `null`。
 * @param {unknown} item - 单个分词项。
 * @returns {string | null} 归一后的 token（lowercase），非法项为 `null`。
 */
function normalizeSegmentItem(item) {
  if (typeof item === "string") {
    const token = item.trim().toLowerCase();
    return token.length > 0 ? token : null;
  }
  if (item !== null && typeof item === "object" && typeof item.w === "string") {
    const token = item.w.trim().toLowerCase();
    return token.length > 0 ? token : null;
  }
  return null;
}

/**
 * 判断一个（已 lowercase 的）token 是否为纯 Unicode 标点/符号噪声。
 *
 * segmentit 会把全角逗号、顿号、句号等 CJK 标点切成独立项（`发布，微博`
 * → `发布/，/微博`）；brief 要求输入做「标点归一」，因此这类不含任何
 * 字母、数字或汉字的项一律丢弃。判断口径：token 里有至少一个
 * 「字母/数字/汉字」字符才算内容 token。
 * @param {string} token - 归一后的分词项。
 * @returns {boolean} 是否应丢弃。
 */
function isPunctuationNoise(token) {
  return !/\p{L}|\p{N}/u.test(token);
}

/**
 * 安全调用分词函数：抛错、返回非数组或数组里混入非法项时降级。
 *
 * 分词器的非法返回**整体**视为失败（返回 `null`），而不是静默丢弃部分项——
 * 注入的分词器若行为异常，宁可空结果也不要产出不可信的片段。
 * @param {SegmentFn} segment - 分词函数。
 * @param {string} text - 输入文本。
 * @returns {string[] | null} 归一后的中文 token 序列；分词失败为 `null`。
 */
function runSegmenter(segment, text) {
  let result;
  try {
    result = segment(text);
  } catch {
    return null;
  }
  // 契约要求同步数组；若注入方误返回 Promise，这里按非法返回降级，
  // 但需给被丢弃的 Promise 挂上 catch，避免它稍后 reject 时变成
  // 全局 unhandledRejection（Node 的 rejected Promise 在无人 catch 时会告警）。
  if (result !== null && typeof result === "object" && typeof result.then === "function") {
    result.catch(() => {});
    return null;
  }
  if (!Array.isArray(result)) return null;
  const tokens = [];
  for (const item of result) {
    const token = normalizeSegmentItem(item);
    if (token === null) return null;
    tokens.push(token);
  }
  return tokens;
}

/**
 * 判断一段文本是否包含汉字（CJK 统一表意文字等，Unicode Script=Han）。
 * @param {string} text - 任意文本。
 * @returns {boolean} 是否含汉字。
 */
function containsHan(text) {
  return /\p{Script=Han}/u.test(text);
}

/**
 * 把一段文本切成**有序**的混合 token 序列（lowercase、去停用词、保留重复）。
 *
 * 拉丁 chunk（不含汉字）交给 `contentTokens` 展开（含标识符组成词语义）；
 * 含汉字的 chunk 交给分词器切词后去中文停用词。纯标点 chunk 两边都不产
 * token，自然被丢弃。非字符串输入按空串处理，返回 `[]`。
 * @param {unknown} text - 任意文本（非字符串视为空串）。
 * @param {SegmentFn} [segment] - 可注入的分词函数；缺省用真实 `segmentit`
 *   默认分词器。
 * @returns {string[]} 混合 token 序列（保序、可有重复）。
 */
export function mixedTokenSequence(text, segment) {
  const source = typeof text === "string" ? text : "";
  if (source.length === 0) return [];

  const segmentFn = typeof segment === "function"
    ? segment
    : getDefaultSegmentFn();
  const tokens = [];

  // 按空白切 chunk，与 english-lexicon.tokenSequence 的切分口径一致。
  for (const chunk of source.split(/\s+/)) {
    if (chunk.length === 0) continue;
    if (containsHan(chunk)) {
      // 中文 chunk：交给分词函数；分词不可用或失败时该 chunk 召回降级为空。
      if (segmentFn === null) continue;
      const segmented = runSegmenter(segmentFn, chunk);
      if (segmented === null) continue;
      for (const token of segmented) {
        if (token.length === 0 || isPunctuationNoise(token) || isChineseStopword(token)) continue;
        tokens.push(token);
      }
    } else {
      // 拉丁 chunk：沿用 contentTokens（词形归一、英文停用词、标识符展开、去重）。
      for (const token of contentTokens(chunk)) {
        tokens.push(token);
      }
    }
  }
  return tokens;
}

/**
 * {@link mixedTokenSequence} 的稳定去重版本：保序、重复 token 只保留首次出现。
 * @param {unknown} text - 任意文本（非字符串视为空串）。
 * @param {SegmentFn} [segment] - 可注入的分词函数。
 * @returns {string[]} 去重后的混合 token 序列。
 */
export function mixedContentTokens(text, segment) {
  const seen = new Set();
  const tokens = [];
  for (const token of mixedTokenSequence(text, segment)) {
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}
