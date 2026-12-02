/**
 * 纯本地工具目录：分页参数规范化、查询匹配与相关性排序、单行摘要。
 *
 * 设计（删除在线翻译链之后）：目录不再有在线翻译或索引重建，每次检索直接
 * 从实时继承层（`ShadowRegistry.catalogTools()`）构造条目。
 *
 * ## 两条匹配路径（按查询是否含汉字分流）
 *
 * 1. **含 CJK 的查询**：名称/描述整段子串 + 内置工具中文别名
 *    （`static-lexicon.js`）+ 混合分词 token 覆盖召回（`chinese-lexicon.js`
 *    本地 `segmentit` 分词）+ 当前条目可选的 `cnSummary` / `cnKeywords` 生成
 *    元数据。token 覆盖准入：强字段（名称/静态别名/动态关键词）至少命中一个
 *    查询 token；2–4 个有效 token 要求全覆盖，>4 个 token 要求覆盖率 ≥0.6；
 *    英文/中文描述与摘要只参与覆盖统计（coveredTokens），绝不进入强命中，
 *    描述-only / 摘要-only 永远不得单独召回。关键词整段/整词优先于摘要子串，
 *    同分按名称稳定排序；中文允许新增命中与重排，但旧路径命中一律保留。
 * 2. **不含 CJK 的查询**：按**词**匹配而非整段子串。英文自然语言把整条 query 当
 *    一个 needle 去 `includes()` 时，几乎不可能出现在任何描述里——0.2.2 实测
 *    50 条英文查询只召回 5 条（report §10）。现在改为切词 + 轻量词形归一 +
 *    确定性相关性排序，容忍插入词与换序（`english-lexicon.js`）。条目上可选的
 *    生成英文同义词 `enKeywords`（当前签名的模型输出）参与命中：它是「用户会这么问」
 *    的等价说法，可独立准入，但排序严格低于名称、与静态别名同权。
 *
 * ## schema 能力检索
 *
 * 许多能力（`pdf`/`csv`/`screenshot`）只写在参数 JSON Schema 里，因此两条路径
 * 都消费条目的 `schemaText` / `schemaValueAnchors`（`schema-search.js` 抽取）：
 *
 * - **稀有的 schema 值锚点可独立准入**。值锚点只取 `title` / `enum` / `const` /
 *   `examples` 的**值**，不含属性名；稀有度按实时目录的锚点文档频率判定
 *   （{@link SCHEMA_RARE_ANCHOR_RATIO}）。`path` / `offset` / `limit` 这类通用
 *   **属性名**不参与独立准入（小目录里它们频率也低，会被误判成专指词），只留在
 *   `schemaText` 里；`pdf` 这类只出现在少数工具 enum 里的能力值才能锚定召回。
 *   中文混合查询里未命中的动作词（`把报告转成pdf`）靠它补召回。
 * - **schemaText 只做覆盖/低权重排序**：英文路径权重 {@link SCHEMA_TEXT_WEIGHT}
 *   低于描述，中文路径只进 coveredTokens；两者都不得单独召回。
 * - schema 分严格低于名称与静态英文别名；schema 字段绝不拼进公开 description，
 *   命中的仍是输入原条目。
 *
 * 英文路径绝不读取 `cnSummary` / `cnKeywords`，但会消费条目的可选 `enKeywords`
 * （生成英文同义词：缺省/非法/抛错一律等价于没有该字段，只做召回增强）；
 * 中文路径绝不读取 `enKeywords`。两条路径都**不调 LLM、不写缓存、不建索引、
 * 无网络**，且结果只由输入决定。缓存只增强召回（中文 `cn*`、英文 `enKeywords`），
 * 实时 name / description 仍是工具存在与检索兜底的来源。
 * schema 字段与生成词表都绝不拼进公开 description，命中的仍是输入原条目。
 *
 * @module dsh-tool-registry/tool-catalog
 */

import { lexiconTerms, longestLexiconMatch } from "./static-lexicon.js";
import { longestPhraseMatch } from "./disambiguation.js";
import { mixedContentTokens, mixedTokenSequence } from "./chinese-lexicon.js";
import {
  aliasPhraseMatches,
  aliasTokens,
  contentTokens,
  expandIdentifier,
  nameTokenSequence,
  nameTokens,
  tokenSequence,
} from "./english-lexicon.js";

/** 单次搜索默认返回条数。 */
export const DEFAULT_LIMIT = 30;

/** 单次搜索最大返回条数。 */
export const MAX_LIMIT = 50;

/** 目录条目描述单行最大字符数。 */
export const MAX_DESCRIPTION_LENGTH = 160;

/**
 * 规范化分页参数。
 *
 * - `limit`：仅接受整数；非法退回默认 30，再夹紧到 1–50；
 * - `offset`：仅接受非负整数；非法退回 0（负数、小数都不夹，直接退回）。
 * @param {object} [args] - `tool_search` 的参数。
 * @returns {{offset: number, limit: number}} 规范化后的分页参数。
 */
export function normalizePageArgs(args = {}) {
  const rawLimit = args.limit;
  const limit = Number.isInteger(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), MAX_LIMIT)
    : DEFAULT_LIMIT;
  const rawOffset = args.offset;
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  return { offset, limit };
}

/**
 * 把任意描述归一成单行、最多 160 字符的摘要。
 *
 * 换行（含 `\r\n`）统一折叠成单个空格，多余空白收紧；空描述安全返回空串。
 * 截断**不切开代理对**（emoji 等增补平面字符）：硬切会把代理对切成孤立的
 * 高/低位 surrogate，序列化到模型上下文是非法 UTF-8；截断点落在代理对中间时
 * 让出该对（结果最多 MAX_DESCRIPTION_LENGTH + 1 个 code unit）。
 * @param {string} text - 原始描述。
 * @returns {string} 单行摘要。
 */
export function oneLineSummary(text) {
  const flat = String(text ?? "").replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_DESCRIPTION_LENGTH) return flat;
  let cut = flat.slice(0, MAX_DESCRIPTION_LENGTH);
  // 截断点切在代理对中间（末位是高位代理）→ 把低位代理带上，代理对完整
  // 保留（结果最多 MAX_DESCRIPTION_LENGTH + 1 个 code unit）。
  const last = cut.codePointAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = flat.slice(0, MAX_DESCRIPTION_LENGTH + 1);
  return cut;
}

/**
 * 非空查询的本地匹配。按查询是否含汉字分流（见模块头）。
 *
 * 查询在函数内自行 trim：调用方只需判断 `query.trim().length === 0` 决定走
 * 浏览分支还是匹配分支，前后空白不参与匹配。
 *
 * **CJK 查询**：名称/描述整段子串 + 中文别名 + 混合分词 token 覆盖召回 +
 *   条目上可选的动态中文元数据（当前签名命中优先，同名最近变体兜底只影响
 *   召回）。稀有 schema 值锚点可独立准入并补足动作词未命中的覆盖率；
 *   `schemaText` 只进覆盖统计。
 *   旧本地命中全部保留，新增元数据命中按确定性分数排序（同分按名称）。
 *
 * **非 CJK 查询**：切词后的词级匹配 + 相关性排序；**不读取任何中文字段**。命中条件为「至少一个查询
 * 内容词出现在工具的 name / description 里，或落在该工具的英文别名里，或命中该工具生成的英文
 * 同义词 `enKeywords`，或命中某条稀有 schema 值锚点」。排序键依次为：
 *   1. 名称精确等于查询（整条）；
 *   2. 名称整段包含查询串 / 别名整句命中；
 *   3. 名称命中的查询词数；
 *   4. 描述命中的查询词数；
 *   5. 查询词覆盖率（区分「命中 2/2」与「命中 2/6」）；
 *   6. 名称字典序（保证同分全序，结果与输入顺序无关）。
 * 词级权重（按查询词累加，每个词只取先命中的那一层）：名称 3 > 生成英文同义词 = 静态别名 2
 * > schema 值锚点 1.5 > 描述 1 > schemaText 0.5。
 * 全程无随机、无计时、无网络，同一输入恒得同一输出。
 * @param {Array<{name: string, description?: string, cnSummary?: string, cnKeywords?: string[], enKeywords?: string[], schemaText?: string, schemaValueAnchors?: string[]}>} entries - 目录条目。
 * @param {string} query - 查询串（前后空白被忽略）。
 * @returns {Array<object>} 命中条目（返回输入中的原对象，不改写字段）。
 */
export function matchEntries(entries, query) {
  return matchEntriesInternal(entries, query, true);
}

/**
 * 与 {@link matchEntries} 完全相同，但**不查中文词表**（`static-lexicon.js`）。
 *
 * 唯一用途是测试里的「词表无关性」探针：对非 CJK 查询，两次调用的命中集必须
 * 逐字相同，即中文词表对英文检索的贡献恒为 0。**英文别名、生成英文同义词
 * （`enKeywords`）与 schema 检索字段（`schemaText` / `schemaValueAnchors`）
 * 都不受此开关影响**——它们属于各自的匹配路径，不是中文词表的一部分。
 * 生产中不要用它。
 * @param {Array<{
 *   name: string,
 *   description?: string,
 *   cnSummary?: string,
 *   cnKeywords?: string[],
 *   enKeywords?: string[],
 *   schemaText?: string,
 *   schemaValueAnchors?: string[],
 * }>} entries - 目录条目（可选字段只在对应语言路径被读取）。

 * @param {string} query - 查询串。
 * @returns {Array<object>} 命中条目。
 */
export function matchEntriesWithoutChineseLexicon(entries, query) {
  return matchEntriesInternal(entries, query, false);
}

/** CJK 统一表意文字（含扩展 A）判定，用于选择匹配路径。 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/;

// ---- schema 检索（Task 2）：能力词只写在参数 schema 里的召回与误召回控制 ----

/**
 * schema 值锚点的「稀有」文档频率占比上界。
 *
 * 值锚点（title/enum/const/examples 的值）在当前实时目录里出现在不超过
 * `max(1, floor(total * RATIO))` 条工具的 schema 里才算专指能力词。属性名不参与
 * 这套判定：`path` / `offset` / `limit` 这类通用参数名在小目录里频率也很低
 * （实测 44 条目录里 `offset` 只出现在 3 条），用频率判不出来，只能靠「属性名
 * 一律不可独立准入」这个结构区分（design「检索与误召回控制」）。
 * 占比而非绝对值：目录越大，允许共享的次数越多。
 */
const SCHEMA_RARE_ANCHOR_RATIO = 0.1;

/** 稀有 schema 值锚点命中的排序权重：严格低于静态别名（2）与名称（3）。 */
const SCHEMA_ANCHOR_WEIGHT = 1.5;

/** schemaText（参数名、description 等）命中的排序权重：低于描述（1）。 */
const SCHEMA_TEXT_WEIGHT = 0.5;

/** CJK token 路径里稀有 schema 值锚点的排名分：低于 token 强命中（8）。 */
const CJK_SCHEMA_ANCHOR_SCORE = 5;

/**
 * 读取条目的 **schema 值锚点**（`schemaValueAnchors`：title/enum/const/examples 的值）；
 * 坏形状（非数组、非字符串项、抛错 getter、元素级 getter 抛错）一律降级为空，
 * 绝不让目录搜索失败。
 *
 * 只读值锚点、不读合并的 `schemaAnchors`：属性名（`path` / `offset` / `limit`）
 * 在小目录里频率也很低，若参与独立准入就会被误判成专指能力词。
 * @param {object} entry - 目录条目。
 * @returns {string[]} 小写、去空白的值锚点数组。
 */
function schemaValueAnchorsOf(entry) {
  let value;
  try {
    value = entry?.schemaValueAnchors;
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  let length = 0;
  try {
    length = value.length;
  } catch {
    return [];
  }
  const anchors = [];
  for (let index = 0; index < length; index += 1) {
    let item;
    try {
      item = value[index];
    } catch {
      // 元素级 getter/Proxy 抛错只丢掉该元素，其余锚点照常可用。
      continue;
    }
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (normalized.length > 0) anchors.push(normalized);
  }
  return anchors;
}

/**
 * 读取条目的 schema 检索文本；坏形状降级为空串。
 * @param {object} entry - 目录条目。
 * @returns {string} schema 文本。
 */
function schemaTextOf(entry) {
  try {
    const value = entry?.schemaText;
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

/**
 * 每条条目的 schema 检索视图：稀有 **值锚点** 的 token 集与 schemaText 的 token 集。
 *
 * 文档频率按 **anchor 整串**统计（`pdf` 与 `pdf document` 是两条），阈值由
 * {@link SCHEMA_RARE_ANCHOR_RATIO} 与目录条目数决定。两条匹配路径共用这份
 * 计算，只换分词器：英文用词干（`contentTokens`），中文用混合分词。
 *
 * 只把 `schemaValueAnchors`（title/enum/const/examples 的值）当作候选专指词：
 * 属性名只存在于 `schemaText` 里，永远不能独立准入。
 *
 * `rareAnchorTokenSets` 保留「单条 anchor 内部的 token 集」：命中判定是
 * **unit 的每个 part 都落在同一个 anchor 的 token 集内**（`.every`），不是
 * anchor 整串等值匹配，也不是跨 anchor 拼凑。`rareAnchorTokens` 是它的并集，
 * 供中文 token 路径按单 token 命中（中文查询一个 token 就足以锚定）。
 * @param {Array<object>} entries - 实时目录条目。
 * @param {(text: string) => string[]} tokenize - 分词器。
 * @returns {Array<{rareAnchorTokenSets: Set<string>[], rareAnchorTokens: Set<string>, textTokens: Set<string>}>}
 *   与 `entries` 等长的 schema 视图。
 */
function schemaSearchRows(entries, tokenize) {
  const anchorsPerEntry = entries.map((entry) => schemaValueAnchorsOf(entry));
  const frequency = new Map();
  for (const anchors of anchorsPerEntry) {
    for (const anchor of new Set(anchors)) {
      frequency.set(anchor, (frequency.get(anchor) ?? 0) + 1);
    }
  }
  const rareLimit = Math.max(1, Math.floor(entries.length * SCHEMA_RARE_ANCHOR_RATIO));
  return entries.map((entry, index) => {
    const rareAnchorTokenSets = [];
    const rareAnchorTokens = new Set();
    for (const anchor of new Set(anchorsPerEntry[index])) {
      if ((frequency.get(anchor) ?? 0) > rareLimit) continue;
      const tokens = tokenize(anchor);
      if (tokens.length === 0) continue;
      rareAnchorTokenSets.push(new Set(tokens));
      for (const token of tokens) rareAnchorTokens.add(token);
    }
    return {
      rareAnchorTokenSets,
      rareAnchorTokens,
      textTokens: new Set(tokenize(schemaTextOf(entry))),
    };
  });
}

/**
 * 中文路径的 schema 分词：混合分词后丢弃单字符 token。
 *
 * 单字 anchor（如 `图`）几乎没有专指性，若参与「稀有 anchor 独立准入」会让
 * 任意含该字的查询把工具拉进来；英文词干侧本就丢弃 1 字符词，口径一致。
 * @param {string} text - anchor 或 schemaText。
 * @returns {string[]} token 序列。
 */
function mixedSchemaTokens(text) {
  return mixedContentTokens(text).filter((token) => token.length >= 2);
}

/**
 * 匹配实现。`useLexicon` 决定是否启用中文词表（仅测试探针置 false）。
 * @param {Array<object>} entries - 目录条目。
 * @param {string} query - 查询串。
 * @param {boolean} useLexicon - 是否允许静态中文词表参与。
 * @returns {Array<object>} 命中条目。
 */
function matchEntriesInternal(entries, query, useLexicon) {
  const needle = String(query ?? "").trim().toLowerCase();
  if (needle.length === 0) return [];

  // ---- 路径 1：含 CJK → 旧本地命中 + 动态中文元数据 ----
  if (CJK.test(needle)) return matchChineseEntries(entries, needle, useLexicon);

  // ---- 路径 2：非 CJK → 词级匹配 + 相关性排序（绝不读取 cn* 字段） ----
  const querySequence = tokenSequence(needle);
  // 标识符（`weibo_post`）展开成组成词，且**必须全部命中**才算该标识符命中；
  // 普通词直接作为计数单位。组成词为空的标识符（`the_of` 全由停用词组成）直接丢弃
  // ——否则 `[].every()` 恒为 true，会让它「命中」目录里每一个工具。
  const queryUnits = [];
  for (const token of querySequence) {
    const parts = expandIdentifier(token);
    if (parts.length === 0) continue;
    queryUnits.push({ parts });
  }
  if (queryUnits.length === 0) return [];
  const uniqueParts = [...new Set(queryUnits.flatMap((unit) => unit.parts))];
  if (uniqueParts.length === 0) return [];

  // 预分词 + 文档频率：泛词（`file` 出现在 10/44 条描述里）权重低于专指词
  // （`ripgrep`）。没有这一步，宽召回会被冠词级泛词淹没。
  // schema 视图按同一套文档频率口径计算：只有稀有 anchor 可独立准入，
  // `schemaText`（参数名/description）只提供低权重排序分。
  const schemaRows = schemaSearchRows(entries, contentTokens);
  const prepared = entries.map((entry, index) => {
    const nameStems = new Set(nameTokens(entry.name));
    const descriptionStems = new Set(contentTokens(entry.description));
    return {
      entry,
      nameStems,
      descriptionStems,
      // 英文别名**恒启用**：它属于英文匹配路径，不是中文词表的一部分。
      // 测试探针只关中文词表，用于证明「中文词表对英文贡献为 0」。
      aliasStems: aliasTokens(entry.name),
      // 生成英文同义词（Task 3）：同样只属于非 CJK 路径。
      keywordStems: new Set(contentTokens(englishKeywordText(entry))),
      nameSequence: nameTokenSequence(entry.name),
      descriptionSequence: tokenSequence(entry.description),
      rareAnchorTokenSets: schemaRows[index].rareAnchorTokenSets,
      schemaTextStems: schemaRows[index].textTokens,
    };
  });

  const documentFrequency = new Map();
  for (const row of prepared) {
    for (const token of uniqueParts) {
      // 文档频率只统计名称/描述/别名：schema 字段与生成英文同义词（`enKeywords`）
      // 都不得改变既有词的 idf，否则给目录挂上 schema/词表就会让历史排序漂移
      // （基准与 holdout 不许回退）。
      if (row.nameStems.has(token) || row.descriptionStems.has(token) || row.aliasStems.has(token)) {
        documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
      }
    }
  }
  const total = prepared.length;
  const idf = (token) => 1 + Math.log(total / (1 + (documentFrequency.get(token) ?? total)));

  const scored = [];
  for (const row of prepared) {
    let nameUnits = 0;
    let aliasUnits = 0;
    let keywordUnits = 0;
    let descriptionUnits = 0;
    let schemaUnits = 0;
    let score = 0;
    let satisfied = 0;
    for (const unit of queryUnits) {
      const weight = unit.parts.reduce((sum, part) => sum + idf(part), 0) / unit.parts.length;
      const inName = unit.parts.every((part) => row.nameStems.has(part));
      const inAlias = !inName && unit.parts.every((part) => row.aliasStems.has(part));
      // 生成英文同义词：与别名同权，可独立准入；只对非 CJK 查询生效。
      const inKeyword = !inName && !inAlias
        && unit.parts.every((part) => row.keywordStems.has(part));
      const inDescription = !inName && !inAlias && !inKeyword
        && unit.parts.every((part) => row.descriptionStems.has(part));
      // 稀有 anchor：单条 anchor 内部的 token 集必须覆盖整个 unit（多词 anchor
      // 仍按整条判定）。非稀有 anchor 只会落在下方的 schemaText 里，不能独立准入。
      const inSchemaAnchor = !inName && !inAlias && !inKeyword && !inDescription
        && row.rareAnchorTokenSets.some((stems) => unit.parts.every((part) => stems.has(part)));
      // schemaText：**排序-only**，既不进 satisfied 也不进 strong——参数说明里
      // 的泛词永远不能单独召回，只在工具已被其他信号准入后加低权重分。
      const inSchemaText = !inName && !inAlias && !inKeyword && !inDescription && !inSchemaAnchor
        && unit.parts.every((part) => row.schemaTextStems.has(part));
      if (!inName && !inAlias && !inKeyword && !inDescription && !inSchemaAnchor && !inSchemaText) continue;
      if (!inSchemaText) satisfied += 1;
      if (inName) {
        nameUnits += 1;
        score += NAME_WEIGHT * weight;
      } else if (inAlias) {
        aliasUnits += 1;
        score += ALIAS_WEIGHT * weight;
      } else if (inKeyword) {
        keywordUnits += 1;
        score += KEYWORD_WEIGHT * weight;
      } else if (inDescription) {
        descriptionUnits += 1;
        score += DESCRIPTION_WEIGHT * weight;
      } else if (inSchemaAnchor) {
        schemaUnits += 1;
        score += SCHEMA_ANCHOR_WEIGHT * weight;
      } else {
        score += SCHEMA_TEXT_WEIGHT * weight;
      }
    }
    // schemaText 命中不构成 `satisfied`：参数说明里的泛词永远不能单独召回。
    if (satisfied === 0) continue;

    const nameLower = row.entry.name.toLowerCase();
    const nameExact = nameLower === needle;
    const nameContains = !nameExact && nameLower.includes(needle);
    const namePhrase = containsSequence(row.nameSequence, querySequence);
    const descriptionPhrase = containsSequence(row.descriptionSequence, querySequence);
    const aliasPhrase = aliasPhraseMatches(row.entry.name, needle);
    score += (nameExact ? 12 : 0) + (nameContains ? 6 : 0) + (namePhrase ? 4 : 0)
      + (aliasPhrase ? 3 : 0) + (descriptionPhrase ? 2 : 0);

    // ---- 准入：宁可少召回，也不要把无关工具塞给模型 ----
    // 1. 有结构性强信号（名称命中 / 短语命中 / 别名整句 / **别名词命中** /
    //    **生成英文同义词命中**）；
    // 2. 或命中 ≥2 个查询词且覆盖过半；
    // 3. 或单查询词但有实质命中（专指词，如 `ripgrep`）。
    // `aliasUnits > 0` 不可省：`assistant` 这类词只存在于英文别名、不在任何描述里，
    // 长句查询（`stop the assistant`）靠它命中时 coverage 必然 < 0.5。只收
    // `nameUnits` 会把这类查询整条丢弃，表现为「单词能搜到、加词反而归零」。
    // `keywordUnits > 0` 同理：生成英文同义词是「用户会这么问」的等价说法，必须能
    // 独立召回（否则英文同义词无法改善任何查询）。
    // `schemaUnits > 0` 是 schema 的唯一独立准入来源：只有稀有 anchor 命中才
    // 计入（design「稀有 anchor 可独立锚定召回」）。
    const coverage = satisfied / queryUnits.length;
    const strong = nameExact || nameContains || namePhrase || descriptionPhrase || aliasPhrase
      || nameUnits > 0 || aliasUnits > 0 || keywordUnits > 0 || schemaUnits > 0;
    const multiUnit = satisfied >= 2 && coverage >= 0.5;
    const singleUnit = queryUnits.length === 1;
    if (!(strong || multiUnit || singleUnit)) continue;

    scored.push({
      entry: row.entry,
      score,
      nameHits: nameUnits,
      descriptionHits: descriptionUnits,
      aliasHits: aliasUnits,
      coverage,
      nameExact: nameExact ? 1 : 0,
      nameContains: nameContains ? 1 : 0,
    });
  }

  scored.sort(compareScored);
  return scored.map((row) => row.entry);
}

/**
 * 读取条目的生成英文同义词（`enKeywords`：当前签名的模型输出，英文查询专用）。
 *
 * 坏形状一律降级：非数组、元素级 getter 抛错、非字符串项都只丢掉对应部分，
 * 字段本身抛错则按「无英文同义词」处理——生成元数据绝不能成为搜索的故障点。
 * 只读取字符串项、去空白、小写化，再交给英文分词器统一做停用词与词形归一。
 * @param {object} entry - 目录条目。
 * @returns {string} 以空白拼接的英文同义词文本（可能为空串）。
 */
function englishKeywordText(entry) {
  let value;
  try {
    value = entry?.enKeywords;
  } catch {
    return "";
  }
  if (!Array.isArray(value)) return "";
  let length = 0;
  try {
    length = value.length;
  } catch {
    return "";
  }
  const parts = [];
  for (let index = 0; index < length; index += 1) {
    let item;
    try {
      item = value[index];
    } catch {
      // 元素级 getter/Proxy 抛错只该条同义词不可用，其余照常。
      continue;
    }
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (normalized.length > 0) parts.push(normalized);
  }
  return parts.join(" ");
}

/** 名称/描述整段命中的基础分；旧本地路径的命中一律保留。 */
const CJK_LOCAL_SCORE = 20;
/** 静态别名词条命中：仍次于名称/描述整段命中。 */
const CJK_ALIAS_SCORE = 10;
/**
 * 静态词条命中的「具体性」加分：按命中的**最长词条字数**给。
 *
 * 词条越长越具体：「整理进」（3 字，memory_store 独占）比「记忆」（2 字，
 * 三个工具共享）具体得多；「匹配文件」（4 字，glob 独占）比「匹配」（2 字，
 * grep 独占）具体得多。所有词表命中同分时，排序会被向量相似度接管，
 * 具体的长词反而被淹没（实测「把刚刚的结论整理进记忆」期望 memory_store，
 * 实际排第 2）。
 *
 * 权重刻意取 1 分/字：词条最长 6 字 ⇒ 最多 6 分，
 * 远小于名称/描述整段命中（20）与生成关键词命中（30），
 * **不改变「名称 > 描述 > 词表」这个既有优先级契约**，只在词表内部做区分。
 */
const CJK_ALIAS_SPECIFICITY = 1;
/** 生成关键词整词命中的分数，严格高于旧本地命中与摘要子串。 */
const CJK_KEYWORD_SCORE = 30;
/** 生成关键词等于整条查询时再加的整段优先分。 */
const CJK_KEYWORD_EXACT_BONUS = 6;
/** 摘要子串命中：低于关键词、旧本地命中和静态别名。 */
const CJK_SUMMARY_SCORE = 1;

/**
 * `cnKeywords` 只接受字符串数组；字符串本身不是合法词表（Task 1/2 契约）。
 * @param {unknown} value - 字段值。
 * @returns {string[]} 去重后的非空关键词。
 */
function chineseKeywords(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0))];
}

/**
 * `cnSummary` 只接受非空字符串；数组/对象等非法字段静默降级。
 * @param {unknown} value - 字段值。
 * @returns {string} 归一化摘要或空串。
 */
function chineseSummary(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

/**
 * 动态中文元数据打分：关键词整段/整词优先于摘要子串。
 * 单字符查询不启用生成元数据，避免一个汉字把整份目录拉进候选。
 * @param {object} entry - 实时目录条目（可带可选元数据）。
 * @param {string} needle - 已 trim/lowercase 的 CJK 查询。
 * @returns {number} 元数据分数；0 表示未命中。
 */
function chineseMetadataScore(entry, needle) {
  if (needle.length < 2) return 0;
  // 只有 CJK 路径会触碰这两个字段；英文路径连 getter 都不会触发。
  const keywords = chineseKeywords(entry?.cnKeywords);
  const summary = chineseSummary(entry?.cnSummary);
  let score = 0;
  for (const keyword of keywords) {
    const lower = keyword.toLowerCase();
    if (needle === lower) score = Math.max(score, CJK_KEYWORD_SCORE + CJK_KEYWORD_EXACT_BONUS);
    else if (needle.includes(lower)) score = Math.max(score, CJK_KEYWORD_SCORE);
  }
  if (summary.includes(needle)) score = Math.max(score, CJK_SUMMARY_SCORE);
  return score;
}

// ---- Task 2：中文/混合查询的确定性 token 覆盖召回 ----

/**
 * token 短语命中的加分：连续短语排在非连续全覆盖之前，但**不得高于关键词
 * 整段命中**（CJK_KEYWORD_SCORE=30）——旧整段路径命中一律保留优先。
 */
const CJK_TOKEN_PHRASE_BONUS = 2;

/**
 * 2–4 个有效 token 的短查询要求的最低覆盖率：**全覆盖**（1.0）。
 */
const CJK_TOKEN_SHORT_MIN_COVERAGE = 1;

/**
 * 超过 4 个有效 token 的长查询要求的最低覆盖率。
 */
const CJK_TOKEN_LONG_MIN_COVERAGE = 0.6;

/**
 * 触发短查询全覆盖规则的 token 数上界（含）。
 */
const CJK_TOKEN_SHORT_MAX = 4;

/**
 * 读取某个字段并切出混合 token 集；字段 getter 抛错时返回 `null` 表示
 * 「该字段故障」，由调用方对**整条条目**回退旧本地路径。
 * @param {() => unknown} read - 字段读取闭包。
 * @param {unknown} fallbackValue - 字段缺失时的默认值。
 * @param {(value: unknown) => string | string[]} normalize - 字段归一函数。
 * @returns {Set<string> | null} token 集；字段故障为 `null`。
 */
function fieldTokenSet(read, fallbackValue, normalize) {
  let value;
  try {
    value = read();
  } catch {
    return null;
  }
  if (value === undefined || value === null) value = fallbackValue;
  const text = normalize(value);
  // 归一结果为非法形状（normalize 契约内的降级值）按空集处理。
  if (!Array.isArray(text) && typeof text !== "string") return new Set();
  return new Set(mixedContentTokens(text));
}

/**
 * 静态中文别名 token 集：词条拼接后过混合分词（每条含汉字，词条间以空白
 * 分隔，避免跨词条误切）。
 * @param {string} toolName - 工具名。
 * @param {boolean} useLexicon - 是否启用静态中文词表（关表时别名恒空集，
 *   与旧整段词表路径的开关语义一致，审查发现 2）。
 * @returns {{set: Set<string>, seq: string[]} | null} token 集与保序序列；
 *   词表故障为 `null`。
 */
function staticAliasTokens(toolName, useLexicon) {
  if (!useLexicon) return { set: new Set(), seq: [] };
  let terms;
  try {
    terms = lexiconTerms(toolName);
  } catch {
    return null;
  }
  if (!Array.isArray(terms) || terms.length === 0) return { set: new Set(), seq: [] };
  const seq = mixedTokenSequence(terms.join(" "));
  return { set: new Set(seq), seq };
}

/**
 * 判断 `tokens` 是否作为**连续子序列**出现在 `haystack` 中（保序短语判定）。
 * 与 `containsSequence` 同型，但两侧都可能是字符串数组。
 * @param {string[]} haystack - 字段 token 的保序序列。
 * @param {string[]} needle - 查询 token 的保序序列。
 * @returns {boolean} 是否连续出现。
 */
function tokenSequenceContained(haystack, needle) {
  return containsSequence(haystack, needle);
}

/** 空 token 集（schema 字段缺失时复用，避免每次分配）。 */
const EMPTY_TOKEN_SET = new Set();

/**
 * 按字段构造 token 集并计算 token 召回得分；任一强字段故障返回 `null`。
 *
 * 强字段 = 名称 / 静态别名 / 动态关键词（决定 strongHits）；**覆盖-only**
 * 字段 = 英文别名 / 英文/中文描述 + 摘要 + schemaText——按规格参与覆盖统计
 * （coveredTokens），但绝不进入强命中，因此描述-only / 摘要-only / schemaText-only
 * 永远不得单独召回。稀有 schema 值锚点 是第四条独立准入来源（schema 分低于
 * 名称与静态别名）。准入规则（task-2-brief）：
 *
 * 1. 至少一个查询 token 落在某个强字段，或命中某条稀有 schema 值锚点；
 * 2. 有效 token 数 2–4 → 全覆盖；≤1 → 全覆盖（天然满足）；>4 → 覆盖率 ≥0.6。
 *    覆盖统计看「强字段 ∪ 英文别名 ∪ 英文/中文描述 ∪ 摘要 ∪ 稀有 anchor ∪ schemaText」
 *    能命中的 token——覆盖-only 字段永远不能代替强命中，只能把「强命中已成立」
 *    的候选推过覆盖线；
 * 3. 只有稀有 anchor 命中时不再要求覆盖率：它补的正是中文混合查询里
 *    未命中的动作词（design「专指 schema anchor 可解决中文混合查询中的动作词未命中」）。
 * @param {object} entry - 目录条目。
 * @param {string[]} querySeq - 查询 token 保序序列（已去停用词）。
 * @param {string[]} queryTokens - 查询 token 去重序列。
 * @param {number} tokenCount - 有效 token 数。
 * @param {boolean} useLexicon - 是否启用静态中文词表（仅影响静态别名 token；
 *   动态关键词与摘要不受此开关影响）。
 * @param {{rareAnchorTokens: Set<string>, textTokens: Set<string>}} [schemaRow] -
 *   条目的 schema 检索视图（稀有 anchor token 集与 schemaText token 集）。
 * @returns {{score: number, contiguous: boolean} | null} 结果；条目故障为 `null`。
 */
function chineseTokenRecallScore(entry, querySeq, queryTokens, tokenCount, useLexicon, schemaRow) {
  const safeName = typeof entry?.name === "string" ? entry.name : "";
  const nameSet = fieldTokenSet(
    () => entry?.name,
    "",
    (value) => String(value ?? ""),
  );
  // 英文/中文描述：**覆盖-only** 字段（第 2 轮审查裁定，规格原文）——
  // 拉丁 token 可匹配名称/描述/英文别名，中文 token 可匹配静态别名/
  // 动态关键词/摘要/中文描述；描述与摘要参与 coveredTokens 但绝不进入
  // strongHits。getter 抛错时该字段降级为空集（覆盖缩水），不影响其他字段。
  const descriptionSet = fieldTokenSet(
    () => entry?.description,
    "",
    (value) => String(value ?? ""),
  );
  const alias = staticAliasTokens(safeName, useLexicon);
  // 英文别名：**覆盖-only** 字段（最终 whole-branch review 裁定，spec
  // 「拉丁 token 可匹配名称、描述与英文别名」）——参与 coveredTokens，
  // 绝不进入 strongHits。复用英文路径既有的 `aliasTokens`（ENGLISH_ALIASES
  // 预计算表），不新增依赖；词表开关不影响它（英文别名属英文匹配路径）。
  const enAliasSet = aliasTokens(safeName);
  // 动态关键词：非法形状由 chineseKeywords 降级为空数组；getter 抛错视为
  // 整条条目故障（返回 null，回退旧本地路径）。
  let keywordsValue;
  try {
    keywordsValue = entry?.cnKeywords;
  } catch {
    return null;
  }
  const keywordText = Array.isArray(keywordsValue)
    ? keywordsValue.filter((item) => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase())
      .join(" ")
    : "";
  const keywordSet = new Set(mixedContentTokens(keywordText));
  // 摘要：**覆盖-only** 字段（同描述）——参与 coveredTokens、不进 strongHits；
  // 摘要-only 仍不得单独召回（强命中门槛拦截）。getter 抛错降级为空集。
  const summarySet = fieldTokenSet(
    () => entry?.cnSummary,
    "",
    (value) => String(value ?? ""),
  ) ?? new Set();

  if (nameSet === null || descriptionSet === null || alias === null) return null;
  const aliasSet = alias.set;
  const aliasSeq = alias.seq;
  const rareAnchorTokens = schemaRow?.rareAnchorTokens ?? EMPTY_TOKEN_SET;
  const schemaTextTokens = schemaRow?.textTokens ?? EMPTY_TOKEN_SET;

  // 字段级 token 命中计数 + 连续短语判定（保序序列）。
  // 强命中（strongHits）只有名称/静态别名/动态关键词三套强字段（规格）；
  // 描述与摘要 token 只参与下方 coveredTokens 的覆盖统计。
  let strongHits = 0;
  for (const token of queryTokens) {
    if (nameSet.has(token) || aliasSet.has(token) || keywordSet.has(token)) {
      strongHits += 1;
    }
  }
  // 稀有 schema 值锚点：第四条独立准入来源（design「稀有 anchor 才可独立准入」）。
  const anchorHits = queryTokens.filter((token) => rareAnchorTokens.has(token)).length;
  if (strongHits === 0 && anchorHits === 0) return null;

  const coveredTokens = queryTokens.filter((token) =>
    nameSet.has(token) || descriptionSet.has(token) || enAliasSet.has(token)
    || aliasSet.has(token) || keywordSet.has(token) || summarySet.has(token)
    || rareAnchorTokens.has(token) || schemaTextTokens.has(token));
  const coverage = coveredTokens.length / queryTokens.length;
  const minCoverage = tokenCount <= CJK_TOKEN_SHORT_MAX
    ? CJK_TOKEN_SHORT_MIN_COVERAGE
    : CJK_TOKEN_LONG_MIN_COVERAGE;
  // 只有稀有 anchor 命中时不受覆盖率门槛约束：它要补的正是「动作词查无此词」。
  if (anchorHits === 0 && coverage < minCoverage) return null;

  // 连续短语：查询 token 序列作为连续子序列出现在某个**强字段**的 token 序
  // 列里（名称/静态别名/动态关键词）。
  const nameSeq = mixedTokenSequence(typeof entry?.name === "string" ? entry.name : "");
  const keywordSeq = mixedContentTokens(keywordText);
  const contiguous = [nameSeq, aliasSeq, keywordSeq]
    .some((fieldSeq) => tokenSequenceContained(fieldSeq, querySeq));

  // token 召回基础分严格低于关键词整段命中（30）：强命中 8、连续短语 +2，
  // 旧本地/关键词整段路径命中永远排在 token 增量命中之前。
  // 只有 schema 值锚点命中时给更低的分数：schema 分低于名称与静态别名。
  if (strongHits === 0) return { score: CJK_SCHEMA_ANCHOR_SCORE, contiguous: false };
  return { score: 8 + (contiguous ? CJK_TOKEN_PHRASE_BONUS : 0), contiguous };
}

/**
 * 含 CJK 查询的确定性匹配与排序。
 *
 * 旧本地命中全部保留：关键词整段/整词命中置顶，其余按旧路径分排序，摘要
 * 只用于补充召回、不越过既有命中。同分按名称，结果与输入顺序无关。
 * @param {Array<object>} entries - 实时目录条目。
 * @param {string} needle - 已 trim/lowercase 的查询串。
 * @param {boolean} useLexicon - 是否启用静态中文词表（仅测试探针可关）。
 * @returns {Array<object>} 命中条目。
 */
function matchChineseEntries(entries, needle, useLexicon) {
  // ---- Task 2：查询 token 序列只在函数入口计算一次（brief Step 3）----
  // 单字 CJK 查询不启用新 token 扩展（与生成元数据的口径一致）。
  const querySeq = needle.length < 2 ? [] : mixedTokenSequence(needle);
  const queryTokens = [...new Set(querySeq)];
  const tokenCount = queryTokens.length;
  const tokenRecallEnabled = tokenCount > 0;
  // schema 视图：稀有 anchor + schemaText 的 token 集（与目录同一套文档频率）。
  const schemaRows = schemaSearchRows(entries, mixedSchemaTokens);

  const scored = [];
  for (const [index, entry] of entries.entries()) {
    let name = "";
    let description = "";
    let localScore = 0;
    let metadataScore = 0;
    // 旧本地路径命中一律保留：字段读取/匹配抛错只让**该条目**回退为
    // 「无旧本地命中」，绝不向上抛、更不能让其他条目陪葬。
    try {
      name = String(entry?.name ?? "").toLowerCase();
      description = String(entry?.description ?? "").toLowerCase();
      if (name.includes(needle) || description.includes(needle)) {
        localScore = CJK_LOCAL_SCORE;
      } else if (useLexicon) {
        // 具体性 = 静态词条命中长度 与 消歧层用户说法命中长度 的较大者。
        // 两者都是「更长的说法更具体」，取大者即可，不叠加（避免长说法把
        // 词表命中顶到不合理的分数档）。
        const aliasLength = longestLexiconMatch(name, needle);
        const phraseLength = longestPhraseMatch(name, needle);
        const specificity = aliasLength > phraseLength ? aliasLength : phraseLength;
        localScore = specificity > 0
          ? CJK_ALIAS_SCORE + specificity * CJK_ALIAS_SPECIFICITY
          : 0;
      } else {
        localScore = 0;
      }
      metadataScore = chineseMetadataScore(entry, needle);
    } catch {
      localScore = 0;
      metadataScore = 0;
    }

    // token 召回：单字查询禁用；该条目字段故障（null）时回退旧本地结果。
    let tokenRecall = null;
    if (tokenRecallEnabled) {
      try {
        tokenRecall = chineseTokenRecallScore(
          entry,
          querySeq,
          queryTokens,
          tokenCount,
          useLexicon,
          schemaRows[index],
        );
      } catch {
        tokenRecall = null;
      }
    }
    if (localScore === 0 && metadataScore === 0 && tokenRecall === null) continue;
    // 排序键：关键词整段（30/36）> 旧本地（20/10）> token 增量命中（8/10）
    // > 稀有 schema 值锚点（5）> 摘要新命中（1）。schema 命中不越过名称/别名。
    const rankScore = Math.max(
      localScore,
      metadataScore,
      tokenRecall === null ? 0 : tokenRecall.score,
    );
    scored.push({
      entry,
      name,
      rankScore,
      contiguous: tokenRecall?.contiguous === true ? 1 : 0,
    });
  }
  scored.sort((a, b) => {
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    if (b.contiguous !== a.contiguous) return b.contiguous - a.contiguous;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return scored.map((row) => row.entry);
}

/** 名称命中权重。 */
const NAME_WEIGHT = 3;
/** 别名词命中权重。 */
const ALIAS_WEIGHT = 2;
/** 描述命中的基础权重。 */
const DESCRIPTION_WEIGHT = 1;
/**
 * 生成英文同义词（`enKeywords`）命中的权重。
 *
 * 与静态别名同权：两者都是「用户会这么问」的等价说法，但都不如实时名称权威；
 * 高于描述，因为同义词是模型针对该工具筛选过的搜索说法，而描述里任何词都可能
 * 只是顺带出现。它只进非 CJK 路径，绝不参与中文匹配，也不计入 idf 文档频率
 * （否则给目录挂上生成词表就会让历史排序漂移）。
 */
const KEYWORD_WEIGHT = 2;

/**
 * 判定 `needle` 是否作为**连续子序列**出现在 `haystack` 中（短语命中）。
 * @param {string[]} haystack - 已归一的有序词干序列。
 * @param {string[]} needle - 已归一的有序词干序列。
 * @returns {boolean} 是否连续出现。
 */
function containsSequence(haystack, needle) {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * 相关性比较：得分降序，同分依次按名称命中数、描述命中数、覆盖率降序，
 * 最后按名称升序（保证全序，结果与输入顺序无关）。
 * @param {object} a - 评分行。
 * @param {object} b - 评分行。
 * @returns {number} 排序结果。
 */
function compareScored(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.nameHits !== a.nameHits) return b.nameHits - a.nameHits;
  if (b.descriptionHits !== a.descriptionHits) return b.descriptionHits - a.descriptionHits;
  if (b.coverage !== a.coverage) return b.coverage - a.coverage;
  return a.entry.name < b.entry.name ? -1 : a.entry.name > b.entry.name ? 1 : 0;
}

/**
 * 分页切片：返回本页命中与 `nextOffset`。
 * @param {Array<{name: string, description: string}>} hits - 已排序的命中条目。
 * @param {{offset: number, limit: number}} page - 规范化后的分页参数。
 * @returns {{page: Array<object>, nextOffset: number|null}} 本页条目与下一页偏移。
 */
export function paginate(hits, page) {
  const start = page.offset;
  const slice = hits.slice(start, start + page.limit);
  const next = start + page.limit;
  return {
    page: slice,
    nextOffset: next < hits.length ? next : null,
  };
}
