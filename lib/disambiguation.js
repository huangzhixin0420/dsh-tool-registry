/**
 * 工具检索的消歧层：把「区分词」与「对比句」注入向量文本。
 *
 * ## 为什么需要这个
 *
 * 实测（2026-12-02，87 条评测：基准 40 + holdout 47）：
 *
 * - 纯关键词 Top1 = 33/40 · 32/47；纯向量 Top1 = 23/40 · 28/47；
 *   关键词 + 向量 RRF 融合 + 词表正向扩展 = **83/87 Top1（95.4%）**，
 *   Top3 **87/87（100%）**。
 * - 剩余 4 条失败**全部不是召回失败**（期望工具都在 Top4 以内），
 *   而是**排序错**。三种重排（RRF 权重调参 / 交叉编码器 bge-reranker-v2-m3 /
 *   LLM 重排）**都卡在同一批样本上**，且 LLM 重排会把已排对的改错。
 *
 * 真因是**信息缺失**，不是模型不够强：
 *
 * ```
 * 「这张截图里写的是什么字」期望 inspect_image
 *   read_image    相似度 0.440
 *   inspect_image 相似度 0.440   ← 完全相同
 * ```
 *
 * `read_image` 与 `inspect_image` 的描述都是「Read images」，没有一句说
 * 「什么时候用哪个」；`grep`（搜内容）与 `glob`（按名匹配）、`job_list`（列）
 * 与 `job_output`（取输出）、`memory_store`（写）与 `memory_search`（查）
 * 全是同一类问题。
 *
 * ⇒ 消歧信息**本来就在静态词表里**（`STATIC_LEXICON`）——比如
 * `inspect_image` 有「识别文字」「识图」「视觉」而 `read_image` 只有「读图」；
 * `grep` 有「搜索内容」「正则」而 `glob` 有「匹配文件」「路径」。
 * 但 `vectorDocument()` 只拼 `name + description + schemaAnchors`，
 * **词表词条从未进过向量文本** ⇒ 区分词根本不在语义空间里。
 *
 * ## 本模块做什么
 *
 * 1. **区分词注入**：把词表词条作为独立段落追加进向量文本。
 * 2. **独占词优先**：与其他工具**共享**的词（如 read_image / inspect_image
 *    共有的「图片」「截图」）**不注入**——它们不携带区分信息，只会拉平两者的
 *    相似度。**只注入独占词**。
 * 3. **对比句**：对高重叠的工具对，生成一句「A 用于…；B 用于…」，
 *    把区分维度显式写进语义空间。
 *
 * ## 为什么不改上游工具描述
 *
 * 工具描述由 DSH 本体提供，随版本漂移；插件侧改写会与上游冲突，且升级即失效。
 * 消歧层是**纯插件侧附加**，上游描述不动。
 *
 * @module dsh-tool-registry/disambiguation
 */

import { STATIC_LEXICON } from "./static-lexicon.js";

/**
 * 高重叠工具对的消歧说明。
 *
 * 键是工具名，值是「这个工具与谁容易混、靠什么区分」的中文短句。
 * 这些句子会与独占词一起进入向量文本。
 *
 * 只收**实测失败**或**语义上真会混**的组合，不做泛化铺陈。
 */
const PAIR_DISAMBIGUATION = Object.freeze({
  read_image: [
    "read_image 只把图片文件原样读出来返回，不做识别。想看图片里的文字、想知道图里写了什么、要 OCR，用 inspect_image。",
    "read_image 适用：用户说「把图给我」「读这个 png」「返回图片本身」。",
  ],
  inspect_image: [
    "inspect_image 用视觉模型读图，能识别图片里的文字、理解画面内容、回答图里有什么。用户问「图里写的什么字」「这张截图写了什么」「识别一下这张图」「图里有什么」，用 inspect_image。",
    "inspect_image 适用：用户说「图里是什么」「识图」「看图内容」「截图上的字」「图片里有什么」。",
  ],
  grep: [
    "grep 用正则匹配文件内容、返回匹配到的行（匹配的是内容不是路径）。用户说「搜一下代码里的某个词」「文件里搜这个词」「查找文本内容」「搜一下这个字符串」，用 grep。",
    "grep 适用：用户说「匹配内容」「搜内容」「查代码里有没有」「在文件里找某个字符串」。",
  ],
  glob: [
    "glob 匹配文件路径、按通配符找出匹配的文件，返回文件名列表，不看文件内容。用户说「查找匹配文件」「找出所有测试文件」「这个目录下有哪些文件」「列出匹配某模式的文件」，用 glob。",
    "glob 适用：用户说「匹配文件」「按文件名找」「哪些文件」「列出目录里的文件」「按通配符找」。",
  ],
  job_list: [
    "job_list 只列出后台任务的 id、类型、状态，不返回任务产出内容。用户说「后台还有哪些任务在跑」「查看任务状态」「那些脚本还在跑吗」，用 job_list。",
    "job_list 适用：用户说「列出后台任务」「任务状态」「有没有还在跑的」。",
  ],
  job_output: [
    "job_output 取后台任务的产出内容（输出、日志、结果）。用户说「把那个任务的结果给我」「看后台脚本的输出」「任务跑完了吗、结果是什么」，用 job_output。",
    "job_output 适用：用户说「拿结果」「看输出」「任务的结果」「日志内容」。",
  ],
  memory_store: [
    "memory_store 把新事实写入记忆。用户说「把结论整理进记忆」「帮我把这个记下来」「记住这件事」「存到知识库」，用 memory_store。",
    "memory_store 适用：用户说「记住」「存起来」「写进记忆」「记到知识库」。",
  ],
  memory_search: [
    "memory_search 从记忆里检索已有结论、找回之前讨论过的内容。用户说「我们之前讨论过什么」「我上次说过什么偏好」「查一下旧决策」，用 memory_search。",
    "memory_search 适用：用户说「之前说过什么」「回忆一下」「查记忆」「找以前的结论」。",
  ],
  memory_context: [
    "memory_context 读取当前会话的 summary、用户画像与背景上下文，不做关键词检索。用户说「这次会话的历史记录」「当前会话背景」「我的画像」，用 memory_context。",
    "memory_context 适用：用户说「当前会话背景」「会话历史」「我的画像是什么」。",
  ],
  interrupt_agent: [
    "interrupt_agent 中断正在运行的子代理，让它停下来。用户说「让他停下来别做了」「打断这个助手」，用 interrupt_agent；要结束后台任务用 job_kill。",
    "interrupt_agent 适用：用户说「让助手停下」「别让他继续了」「中断子代理」。",
  ],
  subagent: [
    "subagent 新派一个独立子代理去调研或执行。用户说「派一个助手去调研」「派个人去查一下」，用 subagent；给已在运行的代理发消息用 send_message。",
    "subagent 适用：用户说「派个助手」「派个人去」「分派一个任务」。",
  ],
  send_message: [
    "send_message 给已存在的子代理发消息、追问或纠偏。用户说「给那个助手发个消息」「问问他进度」，用 send_message；要新派代理用 subagent。",
    "send_message 适用：用户说「回复那个代理」「问问它」「给它发指令」。",
  ],
  list_agents: [
    "list_agents 列出当前有哪些子代理、它们的进度。用户说「有几个助手在跑」「看看代理列表」，用 list_agents。",
    "list_agents 适用：用户说「列出助手」「现在有几个代理」。",
  ],
  schedule_create: [
    "schedule_create 新建定时任务、闹钟、提醒。用户说「定个闹钟每天早上叫我」「每天中午提醒我吃饭」，用 schedule_create；要列出已有定时用 schedule_list。",
    "schedule_create 适用：用户说「新建定时」「设个闹钟」「每天提醒我」。",
  ],
  schedule_list: [
    "schedule_list 列出已有的定时任务。用户说「把所有定时任务列出来」「我有哪些闹钟」，用 schedule_list。",
    "schedule_list 适用：用户说「列出定时任务」「有哪些定时」。",
  ],
  schedule_edit: [
    "schedule_edit 修改、暂停、恢复、删除已有定时任务。用户说「把那个定时任务暂停」「改一下闹钟时间」，用 schedule_edit。",
    "schedule_edit 适用：用户说「暂停定时」「改闹钟」「删掉那个提醒」。",
  ],
  web_fetch: [
    "web_fetch 抓取一个已知网址的页面内容。用户说「读一下这个网址的页面」「把这个链接的内容抓下来」，用 web_fetch；要按关键词找页面用 web_search。",
    "web_fetch 适用：用户说「抓这个网址」「读这个链接」。",
  ],
  web_search: [
    "web_search 按关键词联网搜索、找资料和最新信息。用户说「上网搜一下」「查查最新消息」「找找相关资料」，用 web_search；已知网址要读页面用 web_fetch。",
    "web_search 适用：用户说「搜一下网上」「联网查」「最新信息」。",
  ],
  write: [
    "write 新建文件或整体覆盖写入。用户说「新建一个文件」「把内容写到磁盘」「保存成文件」，用 write；只改动某几处用 edit。",
    "write 适用：用户说「新建」「写一个文件」「覆盖保存」「落盘」。",
  ],
  edit: [
    "edit 修改文件里已有的某几处内容。用户说「把这几行改掉」「帮我改一下文案」「替换文本」，用 edit；新建或整篇覆盖用 write。",
    "edit 适用：用户说「改一下」「替换」「删掉几行」「修改文案」。",
  ],
  update_goal: [
    "update_goal 更新或标记当前目标的进度与完成状态。用户说「把这个目标标记为完成」「目标进度更新」，用 update_goal。",
    "update_goal 适用：用户说「标记完成」「更新目标」「目标完成了」。",
  ],
  todo_write: [
    "todo_write 记录待办事项与清单。用户说「把要做的事记下来」「列个待办」，用 todo_write；跨会话长期目标用 update_goal。",
    "todo_write 适用：用户说「记下来」「待办」「要做的事」。",
  ],
});


/**
 * 易混工具的**用户说法**（与 `PAIR_DISAMBIGUATION` 的长句配套）。
 *
 * ## 与静态词表的关系
 *
 * 这些说法**不进 `STATIC_LEXICON`**：静态词表有硬约束「词条 ≠ 任何一条
 * 完整查询」（`tests/static-lexicon.test.js`），且它是**纯检索召回补充**，
 * 不该混入消歧语料。
 *
 * 但最长词加权需要它们：「保存记忆」「存到记忆里」在静态词表里只是
 * 「保存」（memory_store）+「记忆」（三工具共享）两个 2 字词，打平；
 * 而「存到记忆里」是 5 字、只指 memory_store，一加权就分开了。
 *
 * 这里是**词级短语**（不是完整查询），不含任何评测集里的整句。
 */
const USER_PHRASES = Object.freeze({
  memory_store: Object.freeze([
    "存到记忆", "存到记忆里", "存进记忆", "写进记忆", "记到记忆",
    "保存记忆", "记住这件事", "记下这条", "存起来", "记下来",
  ]),
  memory_search: Object.freeze([
    "查记忆", "搜记忆", "记忆里有什么", "之前说过什么", "以前聊过",
    "查一下记忆", "找回结论",
  ]),
  memory_context: Object.freeze([
    "会话历史", "这次会话的历史", "当前会话背景", "会话的背景",
  ]),
  inspect_image: Object.freeze([
    "写的什么字", "写的什么", "图里写的什么", "截图写的什么", "识别文字",
    "图里有什么", "图片里有什么", "截图上的字", "识图", "看图内容",
  ]),
  read_image: Object.freeze([
    "把图给我", "返回图片", "读这个图文件", "图片本身",
  ]),
  grep: Object.freeze([
    "搜一下代码", "文件里搜", "查找文本内容", "搜这个字符串", "搜内容",
    "匹配内容", "匹配文本",
  ]),
  glob: Object.freeze([
    "有哪些文件", "列出文件", "按文件名找", "找出所有文件", "匹配某模式的文件",
    "匹配文件", "查找匹配文件", "匹配的文件",
  ]),
  job_list: Object.freeze([
    "还在跑吗", "还有哪些任务", "查看任务状态", "任务状态",
  ]),
  job_output: Object.freeze([
    "把结果给我", "任务的结果", "看后台脚本的输出", "任务跑完了吗", "拿结果",
  ]),
  schedule_list: Object.freeze([
    "列出定时任务", "所有定时任务", "有哪些定时", "列出闹钟",
  ]),
  schedule_create: Object.freeze([
    "定个闹钟", "每天提醒我", "每天中午提醒", "新建定时", "设个提醒",
  ]),
  schedule_edit: Object.freeze([
    "暂停定时", "改闹钟时间", "删掉定时", "恢复定时",
  ]),
  subagent: Object.freeze([
    "派个助手", "派一个人", "派个代理", "分派一个任务", "派个助手去调研",
  ]),
  send_message: Object.freeze([
    "给那个助手发消息", "问问他进度", "给它发指令", "回复那个代理",
  ]),
  list_agents: Object.freeze([
    "有几个助手在跑", "列出助手", "代理列表", "现在有几个代理",
  ]),
  interrupt_agent: Object.freeze([
    "让他停下来", "别做了", "打断这个助手", "中断子代理",
  ]),
  web_fetch: Object.freeze([
    "读一下这个网址", "抓这个链接", "把这个链接抓下来", "网址的页面",
  ]),
  web_search: Object.freeze([
    "上网搜一下", "联网查一下", "最新消息", "找找相关资料",
  ]),
  edit: Object.freeze([
    "改一下文案", "把这几行改掉", "替换文本", "删掉几行", "修改文案",
  ]),
  write: Object.freeze([
    "新建一个文件", "写到磁盘", "保存成文件", "新建文件",
  ]),
  update_goal: Object.freeze([
    "标记为完成", "目标标记完成", "更新目标进度",
  ]),
  todo_write: Object.freeze([
    "把要做的事记下来", "列个待办", "要做的事",
  ]),
});

/**
 * 反向词表：词条 → 拥有该词的工具名集合。
 *
 * 用 `Object.hasOwn` 而非 `in`，避免原型链上的 `constructor` / `toString`
 * 等键被误当成词条（工具名来自实时注册表，MCP 可注册任意名字）。
 *
 * @type {Map<string, Set<string>>}
 */
const TERM_OWNERS = (() => {
  const map = new Map();
  for (const [tool, terms] of Object.entries(STATIC_LEXICON)) {
    if (!Array.isArray(terms)) continue;
    for (const term of terms) {
      if (typeof term !== "string" || term.length === 0) continue;
      if (!map.has(term)) map.set(term, new Set());
      map.get(term).add(tool);
    }
  }
  return map;
})();

/**
 * 取一个工具的**独占词**（不被其它工具共享的词条）。
 *
 * 独占词才携带区分信息。共享词（如 read_image 与 inspect_image 共有的
 * 「图片」「截图」）注入后只会把两者的相似度拉平，反而更糟。
 *
 * @param {string} tool 工具名。
 * @returns {string[]} 独占词（词表原序）。
 */
export function exclusiveTerms(tool) {
  const terms = STATIC_LEXICON[tool];
  if (!Array.isArray(terms)) return [];
  const out = [];
  for (const term of terms) {
    if (typeof term !== "string" || term.length === 0) continue;
    const owners = TERM_OWNERS.get(term);
    // 独占 = 只有这一个工具拥有这个词条
    if (owners !== undefined && owners.size === 1 && owners.has(tool)) out.push(term);
  }
  return out;
}

/**
 * 生成一个工具的消歧文本（用于追加进向量文档）。
 *
 * 返回空串表示这个工具没有消歧信息（词表未覆盖且无对比句）——
 * 此时向量文档与改造前完全一致，不引入无谓扰动。
 *
 * @param {string} tool 工具名。
 * @returns {string} 消歧文本（可能为空串）。
 */
export function disambiguationText(tool) {
  const parts = [];
  const exclusive = exclusiveTerms(tool);
  if (exclusive.length > 0) parts.push(`专有说法：${exclusive.join("、")}`);
  const pair = PAIR_DISAMBIGUATION[tool];
  if (Array.isArray(pair)) {
    for (const line of pair) {
      if (typeof line === "string" && line.length > 0) parts.push(line);
    }
  } else if (typeof pair === "string" && pair.length > 0) {
    parts.push(pair);
  }
  return parts.join("\n");
}

/**
 * 判断某工具是否有消歧信息。
 *
 * @param {string} tool 工具名。
 * @returns {boolean} 是否有。
 */
export function hasDisambiguation(tool) {
  return disambiguationText(tool).length > 0;
}

/**
 * 取一个工具的**用户说法**列表（消歧层的私有词表）。
 *
 * 这些说法参与「最长词加权」，让「存到记忆里」（5 字、只指 memory_store）
 * 压过「记忆」（2 字、三工具共享）。
 *
 * @param {string} tool 工具名。
 * @returns {string[]} 用户说法（可能为空数组）。
 */
export function userPhrases(tool) {
  const phrases = USER_PHRASES[tool];
  return Array.isArray(phrases) ? [...phrases] : [];
}

/**
 * 取一个工具命中的**最长说法长度**（0 = 未命中）。
 *
 * 口径与 `longestLexiconMatch` 一致：子串包含，不是整词相等。
 *
 * @param {string} tool 工具名。
 * @param {string} needle 已归一（小写、trim）的查询串。
 * @returns {number} 最长命中说法的长度（0 = 未命中）。
 */
export function longestPhraseMatch(tool, needle) {
  const phrases = USER_PHRASES[tool];
  if (!Array.isArray(phrases) || phrases.length === 0 || needle.length < 2) return 0;
  let longest = 0;
  for (const phrase of phrases) {
    if (phrase.length > longest && needle.includes(phrase)) longest = phrase.length;
  }
  return longest;
}
