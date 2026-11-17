/**
 * 英文检索的**分词、轻量词形归一、停用词与内置工具英文别名**——只服务非 CJK 查询。
 *
 * ## 为什么单独一个模块
 *
 * `static-lexicon.js` 是**中文**别名表，其硬约束是「每个词条必须含汉字」，因为
 * 纯 ASCII 词条会让英文子串漂移（`shellshock` 命中 `bash` 之类）。英文召回需要
 * 的是另一套机制：**按词匹配 + 词形归一 + 相关性排序**，而不是把 ASCII 词条塞回
 * 中文表。两者职责不同、约束不同，因此分文件。
 *
 * ## 设计约束
 *
 * 1. **确定性**：纯函数、无随机、无时间、无网络、无 LLM���同一输入恒得同一输出。
 * 2. **词表只覆盖内置工具名**（与 `STATIC_LEXICON` 同样口径）：表外动态工具
 *    （MCP、第三方、运行时新增）只按实时 name / description 参与匹配，不做猜测。
 * 3. **别名是「用户口语说法」**，不是描述原句复制：用于补齐 `google`→`web_search`、
 *    `to-do`→`todo_write` 这类词汇差异，不参与中文检索。
 * 4. **不做通用翻译层**：这里没有「英文句子 → 中文」的映射，只有有限同义词集合。
 *
 * @module dsh-tool-registry/english-lexicon
 */


/**
 * 英文停用词：不参与匹配。
 *
 * 含冠词/介词/代词/助动词/疑问词与口语填充词。把它们当内容词会让几乎每条描述
 * 都命中（`the` 出现在 28/44 条描述里），宽召回失控。
 */
const STOPWORDS = new Set([
  "a", "an", "the", "this", "that", "these", "those", "my", "your", "our", "their",
  "me", "i", "you", "we", "they", "he", "she", "us", "them", "it", "its",
  "to", "of", "in", "on", "at", "for", "with", "by", "from", "into", "onto", "about",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did",
  "and", "or", "but", "if", "then", "so", "as", "than", "too", "very",
  "please", "can", "could", "would", "should", "shall", "will", "may", "might", "must",
  "just", "now", "still", "also", "any", "some", "all", "each", "every",
  "there", "here", "what", "which", "who", "whom", "how", "when", "where", "why",
  "up", "down", "out", "off", "over", "again", "once", "only", "own", "same",
  "this", "not", "no", "yes", "got", "get", "make", "made", "want", "wants",
  "need", "needs", "like", "let", "lets", "go", "goes", "going",
]);

/**
 * 轻量词形归一（不做完整词干化）。
 *
 * 只处理英文里最常见、且能安全互逆的屈折变化：复数 `-s/-es/-ies`、动名词
 * `-ing`、过去式 `-ed`、词尾 `-e`。目的是让 `files`≡`file`、`reading`≡`read`，
 * 而不是引入 Porter stemmer 那种会把不同工具名折叠到一起的重量级规则。
 *
 * 关键性质：**同一个词根的所有变形必须映射到同一个结果**，否则
 * `search`/`searching` 的命中集就不一致。
 * @param {string} token - 已小写化的单个词。
 * @returns {string} 归一后的词干。
 */
export function stem(token) {
  let text = String(token ?? "");
  if (text.length <= 3) return text;
  // 复数 / 第三人称单数
  if (/ies$/.test(text) && text.length > 4) text = `${text.slice(0, -3)}y`;
  else if (/([sxz]|ch|sh)es$/.test(text)) text = text.slice(0, -2);
  else if (/s$/.test(text) && !/(ss|us|is)$/.test(text)) text = text.slice(0, -1);
  // 动名词 / 过去式
  const inflected = text.replace(/(ing|ed)$/, "");
  if (inflected !== text && inflected.length >= 3) text = inflected;
  // 双写辅音（stopped → stop）
  if (/([b-df-hj-np-tv-z])\1$/.test(text) && text.length > 3) text = text.slice(0, -1);
  // 词尾 e（write → writ，使 write/writing/writes 一致）
  if (/e$/.test(text) && text.length > 3) text = text.slice(0, -1);
  return text;
}

/**
 * 把一段文本切成已归一的内容词干（去停用词、丢弃 1 字符词、保序去重）。
 *
 * 标识符（`weibo_post`）按 {@link expandIdentifier} 的组成词展开，因此描述/名称
 * 里的下划线标识符仍然能被组成词命中。
 * @param {string} text - 任意文本（查询或描述）。
 * @returns {string[]} 内容词干数组。
 */
export function contentTokens(text) {
  const seen = new Set();
  const tokens = [];
  for (const token of tokenSequence(text)) {
    for (const part of expandIdentifier(token)) {
      if (part.length === 0 || seen.has(part)) continue;
      seen.add(part);
      tokens.push(part);
    }
  }
  return tokens;
}

/**
 * 把一段文本切成**有序**的内容词干序列（保留重复，供相邻短语判定用）。
 *
 * **标识符整体保留**：形如 `weibo_post` / `zzz_no_such_tool` 的下划线串不拆开，
 * 而是作为**一个单元**参与匹配，由 {@link expandIdentifier} 负责「要求所有组成词
 * 都命中」的语义。若直接拆成词，`zzz_no_such_tool` 会拆出 `such`/`tool` 这类
 * 泛词并撞上无关描述——实测会命中 `present`（其描述含 `such as … tool call`）。
 * @param {string} text - 任意文本。
 * @returns {string[]} 内容词干序列（保序、可有重复）。
 */
export function tokenSequence(text) {
  const chunks = String(text ?? "").toLowerCase().split(/\s+/);
  const tokens = [];
  for (const chunk of chunks) {
    if (chunk.length === 0) continue;
    // 纯标识符（只含字母数字下划线连字符，且带下划线）整体保留。
    if (/^[a-z0-9_\-]+$/.test(chunk) && chunk.includes("_")) {
      tokens.push(chunk);
      continue;
    }
    for (const part of chunk.split(/[^a-z0-9_\-]+/)) {
      if (part.length > 0) tokens.push(part);
    }
  }
  return tokens
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token))
    .map((token) => (token.includes("_") ? token : stem(token)))
    .filter((token) => token.length > 0);
}

/**
 * 把一个词干展开成「匹配所需的最小组成词集合」。
 *
 * - 普通词：`[stem]`；
 * - 标识符（`weibo_post`）：拆成组成词干 `["weibo","post"]`，**必须全部命中**才算
 *   该标识符命中。这样 `weibo_post` 能召回 `mcp__weibo__weibo_post_status`，而
 *   `zzz_no_such_tool` 因为 `zzz` 不存在而整体不命中（不会退化成泛词匹配）。
 * @param {string} token - 词干或标识符。
 * @returns {string[]} 组成词干（长度 ≥ 2）。
 */
export function expandIdentifier(token) {
  if (!token.includes("_")) return [token];
  return token
    .split("_")
    .filter((part) => part.length >= 2 && !STOPWORDS.has(part))
    .map((part) => stem(part));
}

/**
 * 把工具名切成词干（`web_search` → `web`,`search`；`todo_write` → `todo`,`writ`）。
 * @param {string} name - 工具名。
 * @returns {string[]} 名称词干数组。
 */
export function nameTokens(name) {
  return contentTokens(String(name ?? "").replace(/__/g, " ").replace(/_/g, " "));
}

/**
 * 把工具名切成**有序**词干序列（短语判定用）。
 * @param {string} name - 工具名。
 * @returns {string[]} 名称词干序列。
 */
export function nameTokenSequence(name) {
  return tokenSequence(String(name ?? "").replace(/__/g, " ").replace(/_/g, " "));
}

/**
 * 内置工具的英文别名（用户口语说法 → 内置工具名）。
 *
 * 口径与中文词表一致：**只覆盖可证明存在的内置工具名**，
 * `tests/fixtures/catalog-toolset.json` 的键集之外不会有作用。
 * 别名用来补齐「用户说法」与「描述用词」的词汇差异（`google` vs `search the web`），
 * 不复制描述原句；单个泛词（`file`、`list`）刻意不收，避免宽召回失控。
 */
export const ENGLISH_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  // ---- 文件读写 ----
  read: Object.freeze(["view", "cat", "show", "display", "open", "print", "look at", "contents", "see"]),
  write: Object.freeze(["save", "store", "create", "new file", "output file", "disk", "write out", "dump", "dump file"]),
  edit: Object.freeze(["change", "modify", "replace", "rewrite", "update line", "fix line"]),
  read_image: Object.freeze(["image", "picture", "photo", "screenshot", "look at image"]),
  inspect_image: Object.freeze(["inspect image", "analyze image", "describe image"]),

  // ---- 文件检索 / 命令 ----
  glob: Object.freeze(["find files", "list files", "test files", "match files", "file pattern", "glob"]),
  grep: Object.freeze(["search contents", "search code", "function", "codebase", "code", "regex", "look for", "find in files", "string"]),
  bash: Object.freeze(["shell", "run", "execute", "terminal", "command", "script", "process"]),

  // ---- 网页 ----
  web_search: Object.freeze(["google", "search web", "internet", "online", "news", "latest", "web search", "look up"]),
  web_fetch: Object.freeze(["fetch", "download", "page", "link", "url", "website"]),

  // ---- 后台任务 ----
  job_output: Object.freeze(["job output", "output", "log", "logs", "job result"]),
  job_list: Object.freeze(["jobs", "background jobs", "background tasks", "tasks", "running", "job status"]),
  job_kill: Object.freeze(["kill job", "stop job", "cancel job", "terminate job"]),

  // ---- 计划 / 交付 ----
  todo_write: Object.freeze(["todo", "to-do", "task list", "track", "steps", "plan", "checklist", "tracking", "progress"]),
  present: Object.freeze(["deliver", "deliverable", "final files"]),
  working_directory: Object.freeze(["directory", "cwd", "current directory", "where am i", "workdir"]),
  skill: Object.freeze(["skill", "instructions", "guide"]),
  ask_user_question: Object.freeze(["ask", "question", "confirm", "clarify"]),

  // ---- 定时任务 ----
  schedule_create: Object.freeze(["schedule", "remind", "recurring", "cron"]),
  schedule_list: Object.freeze(["schedules", "list schedules", "scheduled tasks"]),
  schedule_view: Object.freeze(["schedule detail", "view schedule"]),
  schedule_edit: Object.freeze(["edit schedule", "pause schedule", "delete schedule"]),

  // ---- 子代理 / 编排 ----
  subagent: Object.freeze(["agent", "helper", "delegate", "spawn", "hand off", "research agent", "assistant"]),
  subagent_fork: Object.freeze(["fork", "derive agent", "continue conversation"]),
  list_agents: Object.freeze(["list agents", "agents", "agent list"]),
  send_message: Object.freeze(["message agent", "send message", "notify agent"]),
  interrupt_agent: Object.freeze(["interrupt", "stop agent", "cancel agent"]),
  workflow: Object.freeze(["orchestrate", "parallel", "parallel agents", "many agents", "multiple agents", "pipeline"]),
  exit_plan_mode: Object.freeze(["exit plan", "submit plan", "approve plan"]),

  // ---- 记忆 ----
  memory_store: Object.freeze(["remember", "store memory", "save memory"]),
  memory_search: Object.freeze(["recall", "search memory", "past decisions"]),
  memory_context: Object.freeze(["memory context", "user context"]),
  memory_profile: Object.freeze(["profile", "user profile", "preferences"]),

  // ---- 目标 ----
  get_goal: Object.freeze(["goal", "current goal", "goal status"]),
  create_goal: Object.freeze(["create goal", "new goal"]),
  update_goal: Object.freeze(["update goal", "complete goal"]),
}));

/** 预计算别名词干集（模块加载时一次，避免每次匹配重复分词）。 */
const ALIAS_TOKEN_CACHE = new Map();
for (const [tool, phrases] of Object.entries(ENGLISH_ALIASES)) {
  const tokens = new Set();
  for (const phrase of phrases) {
    for (const token of contentTokens(phrase)) tokens.add(token);
  }
  ALIAS_TOKEN_CACHE.set(tool, tokens);
}

/** 预计算别名整串（归一后），用于「整句别名」强信号。 */
const ALIAS_PHRASE_CACHE = new Map();
for (const [tool, phrases] of Object.entries(ENGLISH_ALIASES)) {
  ALIAS_PHRASE_CACHE.set(tool, new Set(phrases.map((phrase) => phrase.toLowerCase())));
}

/**
 * 取某个内置工具的英文别名词干集。
 * 用 `Object.hasOwn` 语义（`Map.has`）避免原型链问题——工具名来自实时注册表。
 * @param {string} toolName - 工具名。
 * @returns {Set<string>} 别名词干集；表外工具为空集。
 */
export function aliasTokens(toolName) {
  return ALIAS_TOKEN_CACHE.get(String(toolName ?? "").toLowerCase()) ?? EMPTY_SET;
}

/** 空集合（冻结复用）。 */
const EMPTY_SET = new Set();

/**
 * 判断查询是否整句等于某内置工具的英文别名（强信号）。
 * @param {string} toolName - 工具名。
 * @param {string} needle - 已 trim + 小写化的查询串。
 * @returns {boolean} 是否整句命中别名。
 */
export function aliasPhraseMatches(toolName, needle) {
  const phrases = ALIAS_PHRASE_CACHE.get(String(toolName ?? "").toLowerCase());
  if (!phrases || needle.length === 0) return false;
  return phrases.has(needle);
}

/** 冻结的空词条数组，供外部需要时复用。 */
