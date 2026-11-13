/**
 * 工具目录检索：分词、加权打分与排序。
 *
 * 设计背景（实测于 68 个真实工具）：
 * DSH 内置工具的 description 是规范英文，模型却用中文检索（「读文件」
 * 对 `Read a UTF-8 text file`）。纯字形/子串匹配跨不过中英鸿沟——实测
 * 零命中率 14/18。解法是让 LLM 为每个工具额外产出**中英双关键词**
 * （见 `translator.js`），检索时把「工具名 / 中文关键词 / 英文关键词 /
 * 中文摘要 / 英文原描述」五个域分别加权，中英各管各的，避免「搜索」这类
 * 通用词在两个域同时命中、稀释区分度。
 *
 * 词组匹配是关键：`list files` 要能整体命中 `glob` 的英文关键词
 * `["find files", "list files", ...]`，而不是靠 "list" 这种弱词。
 *
 * @module dsh-tool-registry/indexer
 */

/** 无检索价值的停用词（中英）。 */
export const STOP_WORDS = new Set([
  "的", "了", "和", "与", "或", "在", "是", "我", "要", "把", "给", "用", "个",
  "一下", "这个", "那个", "一个", "可以", "怎么", "如何", "什么", "当前",
  "助手", "视角", "内容", "东西", "工具", "文件", "请", "帮我", "需要",
  "the", "a", "an", "of", "to", "in", "for", "my", "is", "and", "or", "on",
  "with", "that", "this", "it", "be", "do", "i", "you",
]);

/** 名称整段命中的权重。 */
const W_NAME_EXACT = 14;
/** 名称分词命中的权重。 */
const W_NAME_PART = 11;
/** 名称子串命中的权重。 */
const W_NAME_SUBSTR = 5;
/** LLM 中文关键词命中的权重。 */
const W_CN_KEYWORD = 10;
/** 中文摘要命中的权重。 */
const W_CN_SUMMARY = 7;
/** 中文摘要子串命中的权重。 */
const W_CN_SUBSTR = 3;
/** LLM 英文关键词命中的权重。 */
const W_EN_KEYWORD = 9;
/** 英文原描述命中的权重。 */
const W_EN_DESC = 5;
/** 英文原描述子串命中的权重。 */
const W_EN_SUBSTR = 2;
/** 整条查询出现在名称里的额外权重。 */
const W_PHRASE_NAME = 20;
/** 整条查询出现在英文关键词里的额外权重。 */
const W_PHRASE_EN_KW = 18;
/** 整条查询出现在中文摘要里的额外权重。 */
const W_PHRASE_CN = 12;
/** 去停用词后的词组命中名称的额外权重。 */
const W_PHRASE_NAME_CORE = 14;
/** 去停用词后的词组命中英文关键词的额外权重。 */
const W_PHRASE_EN_KW_CORE = 14;
/** 查询实词按顺序命中同一个英文关键词（中间可跳过其它词）的额外权重。 */
const W_LOOSE_PHRASE = 12;
/** 查询实词被全部覆盖（词序不限）的额外权重。 */
const W_ALL_COVERED = 8;

/**
 * 查询里参与词组判定的实词（排除虚词）。
 *
 * 英文虚词表单独维护：中文停用词表里没有 "in"/"the" 这类词，
 * 而 "search in files" 的 "in" 必须被排除，否则词组永远匹配不上。
 */
const QUERY_GLUE_WORDS = new Set([
  "in", "on", "at", "of", "the", "a", "an", "to", "for", "with", "by", "and", "or",
]);

/**
 * 分词：英文按非字母数字切；中文按字 + 相邻二元组切。
 *
 * 相邻二元组让「文件」能命中「读取文件」，单字则保证「图」能命中「图片」。
 * @param {string} text - 原始文本。
 * @returns {string[]} 词元列表。
 */
export function tokenize(text) {
  const tokens = [];
  const lower = String(text ?? "").toLowerCase();
  for (const match of lower.matchAll(/[a-z0-9_]+/g)) tokens.push(match[0]);
  const cjk = lower.replace(/[^一-鿿]+/g, " ").trim();
  for (const chunk of cjk.split(/\s+/)) {
    if (!chunk) continue;
    for (let i = 0; i < chunk.length; i++) {
      tokens.push(chunk[i]);
      if (i + 1 < chunk.length) tokens.push(chunk.slice(i, i + 2));
    }
  }
  return tokens;
}

/**
 * 判断查询里是否只剩停用词。
 * @param {string[]} tokens - 词元列表。
 * @returns {boolean} 是否没有有效词元。
 */
export function isEmptyQuery(tokens) {
  return tokens.filter((token) => !STOP_WORDS.has(token)).length === 0;
}

/**
 * 工具名的分词形式（按非字母数字切）。
 * @param {string} name - 工具名。
 * @returns {string[]} 词段列表。
 */
export function nameParts(name) {
  return String(name ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * 给一条目录条目打分。
 * @param {object} entry - 目录条目。
 * @param {string} entry.name - 工具名。
 * @param {string} entry.enDesc - 英文原描述。
 * @param {string} entry.cnSummary - 中文摘要（LLM 产出）。
 * @param {string[]} entry.cnKeywords - 中文关键词（LLM 产出）。
 * @param {string[]} entry.enKeywords - 英文关键词（LLM 产出）。
 * @param {string[]} tokens - 查询词元。
 * @param {string} rawQuery - 原始查询串。
 * @returns {number} 分数；0 表示未命中。
 */
export function scoreEntry(entry, tokens, rawQuery) {
  const name = entry.name.toLowerCase();
  const parts = nameParts(entry.name);
  const nameTokens = new Set(tokenize(entry.name));
  const enDesc = String(entry.enDesc ?? "").toLowerCase();
  const enDescTokens = new Set(tokenize(entry.enDesc));
  const cnSummary = String(entry.cnSummary ?? "");
  const cnSummaryTokens = new Set(tokenize(cnSummary));
  const cnSummaryRaw = cnSummary.toLowerCase();
  const cnKeywords = new Set(tokenize((entry.cnKeywords ?? []).join(" ")));
  const enKeywords = new Set(tokenize((entry.enKeywords ?? []).join(" ")));
  const enKeywordsRaw = (entry.enKeywords ?? []).join(" ").toLowerCase();

  let score = 0;
  for (const token of tokens) {
    if (STOP_WORDS.has(token)) continue;
    if (name === token) score += W_NAME_EXACT;
    else if (parts.includes(token)) score += W_NAME_PART;
    else if (nameTokens.has(token)) score += W_NAME_PART;
    else if (name.includes(token)) score += W_NAME_SUBSTR;

    if (cnKeywords.has(token)) score += W_CN_KEYWORD;
    else if (cnSummaryTokens.has(token)) score += W_CN_SUMMARY;
    else if (cnSummaryRaw.includes(token)) score += W_CN_SUBSTR;

    if (enKeywords.has(token)) score += W_EN_KEYWORD;
    else if (enDescTokens.has(token)) score += W_EN_DESC;
    else if (enDesc.includes(token)) score += W_EN_SUBSTR;
  }

  const query = String(rawQuery ?? "").trim().toLowerCase();
  if (query) {
    if (name.includes(query.replace(/\s+/g, ""))) score += W_PHRASE_NAME;
    if (enKeywordsRaw.includes(query)) score += W_PHRASE_EN_KW;
    if (cnSummaryRaw.includes(query)) score += W_PHRASE_CN;
    const core = tokens.filter((token) => !STOP_WORDS.has(token)).join(" ");
    if (core.length > 2) {
      if (name.includes(core.replace(/\s+/g, ""))) score += W_PHRASE_NAME_CORE;
      if (enKeywordsRaw.includes(core)) score += W_PHRASE_EN_KW_CORE;
    }
  }

  // 宽松词组：查询的实词按顺序出现在**同一个**关键词里（中间可跳过其它词）。
  //
  // 为什么需要：LLM 产出的关键词是自然短语（"list matching files"、
  // "search paths with pattern"），用户的查询往往更短（"list files"）。
  // 严格子串匹配不到，于是 `list files` 被 `list background jobs` 抢走——
  // 实测这条查询的 Top1 是 job_list 而非 glob。允许跳词后，glob 的
  // "list matching files" 命中查询的 list→files 顺序，glob 拿回 Top1。
  const coreTokens = tokens.filter((token) => !STOP_WORDS.has(token) && !QUERY_GLUE_WORDS.has(token));
  if (coreTokens.length >= 2) {
    let looseHit = false;
    for (const keyword of entry.enKeywords ?? []) {
      const keywordTokens = tokenize(keyword);
      let cursor = 0;
      let matched = 0;
      for (const token of coreTokens) {
        const at = keywordTokens.indexOf(token, cursor);
        if (at === -1) break;
        matched++;
        cursor = at + 1;
      }
      if (matched === coreTokens.length) {
        looseHit = true;
        break;
      }
    }
    if (looseHit) {
      score += W_LOOSE_PHRASE;
    } else {
      // 实词被不同字段分别覆盖（词序不限）也算强信号：区分度高于单词命中。
      let covered = 0;
      for (const token of coreTokens) {
        if (enKeywords.has(token) || nameTokens.has(token) || cnSummaryTokens.has(token)) covered++;
      }
      if (covered === coreTokens.length) score += W_ALL_COVERED;
    }
  }
  return score;
}

/**
 * 在目录里检索。
 * @param {Array<object>} entries - 目录条目。
 * @param {string} rawQuery - 查询串；空串表示返回全部。
 * @param {number} limit - 最大返回条数。
 * @returns {{hits: Array<object>, total: number, truncated: boolean}} 检索结果。
 */
export function searchEntries(entries, rawQuery, limit) {
  const query = String(rawQuery ?? "").trim();
  const tokens = tokenize(query);
  if (isEmptyQuery(tokens)) {
    const capped = Math.min(limit, entries.length);
    return {
      hits: entries.slice(0, capped).map((entry) => ({ ...entry, score: 0 })),
      total: entries.length,
      truncated: entries.length > capped,
    };
  }
  const scored = entries
    .map((entry) => ({ ...entry, score: scoreEntry(entry, tokens, query) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const capped = Math.min(limit, scored.length);
  return {
    hits: scored.slice(0, capped),
    total: scored.length,
    truncated: scored.length > capped,
  };
}
