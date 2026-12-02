/**
 * 内置工具的静态中文别名/关键词表——**只作中文检索补充**。
 *
 * ## 为什么需要它
 *
 * `tool_search` 是纯本地目录：条目来自实时继承层，name 与 description 全是英文。
 * 中文查询（「读取文本文件」）在 `includes()` 上必然 miss——2026-11-14 实测用
 * 同一真实目录条目 + 同一 40 条中文 fixture：`matchEntries` 命中 0/40。此前报告
 * 的「40/40」是隔离模型**看完整目录后选工具**，不是检索命中，口径错误。
 *
 * ## 硬约束
 *
 * 1. **每个词条必须含汉字**（CJK）。纯 ASCII 词条（`patch`/`shell`/`url`/`cd`/
 *    `skill`/`mcp`）对中文检索零收益，却会让英文子串跟着漂移：`dispatch` 命中
 *    `apply_patch`、`abcd`/`cdx` 命中 `working_directory`、`shellshock` 命中
 *    `bash`、`urlencode` 命中 `web_fetch`、`skillful` 命中 `skill`。因此表里
 *    不允许任何纯 ASCII 词条，`tests/search-english-invariance.test.js` 用性质
 *    对照（一批英文/伪随机 ASCII 查询）保证「不含 CJK 的查询命中集合与旧算法
 *    完全一致」。
 * 2. **只覆盖可证明真实存在的内置工具名**。键集与
 *    `tests/fixtures/catalog-toolset.json`（从已安装实现自动提取）**双向一致**，
 *    多一个死键或少一个真实工具都会变红。
 * 3. **原型链不可达**：查表用 `Object.hasOwn`，不直接下标取——`STATIC_LEXICON`
 *    本身是 null 原型对象，且 `constructor` / `__proto__` / `toString` 这类工具名
 *    必须安全返回空词条（工具名来自实时注册表，MCP 可注册任意名字）。
 * 4. **运行时纯净**：不读旧 `catalog.json`、不调 LLM、不写缓存、不建索引、无计时器。
 * 5. **词条是词义单元**（「读取」「终端」「磁盘」「停下」），不是基准或 holdout
 *    的完整查询——两个测试文件都逐条断言词条 ≠ 任何完整查询。
 *
 * ## 已知限制（重要）
 *
 * 本表是**静态快照**，与 `catalog-queries.json` 的 40 条基准**部分同源**：40 条
 * 里 24 条 verbatim 逐字取自旧翻译缓存的 `cnKeywords`，本表约 65% 词条也来自同一
 * 份缓存。因此 40/40 只说明「词表覆盖了自己见过的说法」，**不代表泛化率**。
 * 泛化由独立 holdout（`tests/fixtures/catalog-holdout.json`，
 * `tests/search-holdout.test.js`）度量。
 *
 * @module dsh-tool-registry/static-lexicon
 */

/** 空词条数组（冻结复用，避免每次命中都新建对象）。 */
const NONE = Object.freeze([]);

/**
 * 内置工具名 → 中文别名/关键词。
 *
 * 词条取舍原则：短（2–4 字为主）、可复用、贴近中文用户真实说法；同一工具可有多
 * 个近义说法；跨工具通用的名词（「文件」「任务」）允许重复出现——匹配只用于
 * 「把候选工具召回给模型」，最终选择仍由模型看描述决定。
 *
 * **每条都必须含汉字**：ASCII 词条会污染英文检索（见模块头的反例）。
 */
export const STATIC_LEXICON = Object.freeze(Object.assign(Object.create(null), {
  // ---- 文件读写 ----
  read: Object.freeze([
    "读取", "查看", "阅读", "打开", "文件内容", "文本内容", "看看",
    "代码文件", "看文件", "读文件", "行号", "配置", "看一下", "读一下", "文字",
  ]),
  write: Object.freeze([
    "写入", "新建", "创建文件", "写文件", "保存文件", "覆盖文件", "输出文件",
    "写点东西", "写到", "存成", "保存成", "落盘", "磁盘", "导出", "生成文件",
  ]),
  edit: Object.freeze([
    "修改", "替换", "编辑", "改动", "改一下", "文字", "局部更新", "改文本",
    "删掉", "删除几行", "改文案", "调整内容", "修正",
  ]),
  read_image: Object.freeze([
    "图片", "图像", "看图", "读图", "截图", "照片", "发的图", "图里", "画面",
  ]),
  inspect_image: Object.freeze([
    "图片", "图像", "截图", "看图", "识图", "识别文字", "检查图片", "视觉",
    "发的图", "图里", "画面", "照片",
  ]),

  // ---- 文件检索 / 命令 ----
  glob: Object.freeze([
    "查找文件", "找文件", "文件列表", "列出文件", "列出", "通配", "模式",
    "匹配文件", "路径", "有哪些文件", "所有文件", "测试文件", "找出来", "定位文件",
  ]),
  grep: Object.freeze([
    "搜索内容", "搜索文件", "正则", "匹配", "代码搜索", "找代码", "代码", "检索",
    "搜一下", "搜这个词", "查找文本", "定位代码",
  ]),
  bash: Object.freeze([
    "运行", "执行", "终端", "命令", "脚本", "跑一下", "系统命令", "进程", "复制",
    "后台跑", "命令行", "执行一下",
  ]),

  // ---- 网页 ----
  web_search: Object.freeze([
    "搜索", "联网", "上网", "网上", "查资料", "最新信息", "新闻", "检索网页",
    "搜一下网上", "网络",
  ]),
  web_fetch: Object.freeze([
    "网页", "网址", "抓取", "链接", "页面", "下载网页", "抓下来", "网页内容",
  ]),

  // ---- 后台任务 ----
  job_output: Object.freeze([
    "输出", "结果", "日志", "任务结果", "跑完", "后台任务", "作业输出", "任务输出",
  ]),
  job_list: Object.freeze([
    "后台任务", "任务列表", "列出任务", "状态", "运行状态", "作业", "后台", "还在跑",
  ]),
  job_kill: Object.freeze([
    "停止", "取消", "终止", "中断任务", "杀掉", "停止作业", "停掉",
  ]),

  // ---- 计划 / 交付 ----
  todo_write: Object.freeze([
    "待办", "清单", "任务列表", "计划", "待办事项", "进度", "列出要做的",
    "要做的事", "记下来", "待办清单",
  ]),
  present: Object.freeze([
    "交付", "成果", "成品", "最终文件", "展示文件", "下载文件", "交给你",
    "交付文件",
  ]),
  working_directory: Object.freeze([
    "工作目录", "当前目录", "切换目录", "目录", "路径", "哪个目录", "所在目录",
  ]),
  skill: Object.freeze(["技能", "技能说明", "技能指南", "技能列表"]),
  ask_user_question: Object.freeze([
    "确认", "询问", "提问", "问你", "问一下", "补充信息", "等你回答", "核一下",
    "请确认",
  ]),

  // ---- 定时任务 ----
  schedule_create: Object.freeze([
    "定时", "提醒", "周期", "日程", "预约", "每天", "定时任务", "重复", "闹钟",
    "叫我", "每天定时",
  ]),
  schedule_list: Object.freeze([
    "定时任务", "计划任务", "任务列表", "日程", "列出定时", "所有定时",
  ]),
  schedule_view: Object.freeze(["定时任务", "任务详情", "查看计划", "日程", "任务信息"]),
  schedule_edit: Object.freeze([
    "定时任务", "修改计划", "暂停", "恢复", "删除任务", "调整计划", "取消定时",
  ]),

  // ---- 子代理 / 编排 ----
  subagent: Object.freeze([
    "子代理", "委派", "分派", "研究", "专项", "独立任务", "代做", "派个人",
    "派一个", "助手", "调研",
  ]),
  subagent_fork: Object.freeze([
    "子代理", "分叉", "继承上下文", "派生", "延续对话", "助手", "接着说",
  ]),
  list_agents: Object.freeze([
    "子代理", "代理列表", "列出代理", "代理状态", "任务进度", "助手", "几个助手",
  ]),
  send_message: Object.freeze([
    "发消息", "通知代理", "发送指令", "继续对话", "反馈", "助手", "消息",
  ]),
  interrupt_agent: Object.freeze([
    "中断", "停止代理", "取消子代理", "暂停代理", "终止", "助手", "停下来",
    "停下", "别做了", "停一下", "先停",
  ]),
  workflow: Object.freeze([
    "工作流", "编排", "批量", "并行", "多代理", "自动化流程", "多个任务",
  ]),
  exit_plan_mode: Object.freeze([
    "计划模式", "提交计划", "方案审批", "批准计划", "退出计划", "计划阶段",
  ]),

  // ---- 记忆（dsh-honcho-memory 常驻插件）----
  memory_store: Object.freeze([
    "记忆", "保存", "存储", "记录", "记住", "写入事实", "知识库", "记到", "整理进",
  ]),
  memory_search: Object.freeze([
    "记忆", "结论", "历史", "检索知识", "查旧决策", "回忆", "知识库", "讨论过",
    "说过什么", "之前说",
  ]),
  memory_context: Object.freeze([
    "记忆", "背景", "上下文", "画像", "知识表示", "会话背景", "会话历史",
  ]),
  memory_reason: Object.freeze(["记忆", "推理", "综合", "推演", "多视角"]),
  memory_profile: Object.freeze([
    "画像", "用户画像", "档案", "知识快照", "偏好", "习惯", "记住我",
  ]),
  memory_dream: Object.freeze(["整理记忆", "归纳", "去重", "后台整理", "更新画像"]),
  memory_status: Object.freeze(["记忆状态", "健康检查", "队列", "诊断", "自动写入"]),

  // ---- 目标 ----
  get_goal: Object.freeze(["目标", "查看目标", "当前目标", "目标状态", "目标是什么"]),
  create_goal: Object.freeze(["目标", "创建目标", "长期目标", "设定目标", "立一个"]),
  update_goal: Object.freeze([
    "目标", "更新目标", "目标进度", "完成目标", "标记为完成", "目标完成",
  ]),

  // ---- MCP 资源 / 模型 / 插件 ----
  list_mcp_resources: Object.freeze(["资源", "资源列表", "列出资源", "服务器资源", "可用资源"]),
  list_mcp_resource_templates: Object.freeze(["资源模板", "模板列表", "模板", "资源"]),
  read_mcp_resource: Object.freeze(["读取资源", "资源内容", "读资源"]),
  list_subagent_models: Object.freeze([
    "模型", "模型列表", "子代理模型", "可用模型", "推理强度", "有哪些模型",
  ]),
  plugin_manager: Object.freeze([
    "插件", "插件管理", "安装插件", "启用插件", "禁用插件", "装一个", "卸载插件",
  ]),
}));

/**
 * 取某个工具的静态中文词条。
 *
 * 用 `Object.hasOwn` 而非直接下标：`STATIC_LEXICON[key]` 会走原型链，
 * `constructor` 返回 `Object` 构造函数、`toString` 返回函数，随后调用方
 * （`lexiconMatches`）在 `terms.length` / `for…of` 上抛 TypeError。工具名来自
 * 实时注册表，MCP 与第三方可注册任意名字，所以这必须防。
 * @param {string} toolName - 工具名（大小写不敏感）。
 * @returns {readonly string[]} 词条数组；表外工具恒为空数组。
 */
export function lexiconTerms(toolName) {
  const key = String(toolName ?? "").toLowerCase();
  return Object.hasOwn(STATIC_LEXICON, key) ? STATIC_LEXICON[key] : NONE;
}

/**
 * 判断一个已小写化的查询串是否命中某内置工具的中文词条。
 *
 * 单向子串：查询包含词条即命中（「读取文本文件」⊃「读取」）。不做「词条包含
 * 查询」的反向匹配——反向方向在基准里从未单独生效，只会让过短查询把一堆工具
 * 拉进候选。单字符查询不参与词条命中：一个汉字太容易撞上任何描述，宁可不召回
 * （模型仍可用空查询浏览目录）。
 *
 * @param {string} toolName - 工具名。
 * @param {string} needle - 已 `trim().toLowerCase()` 的查询串。
 * @returns {boolean} 是否命中静态词表。
 */
export function lexiconMatches(toolName, needle) {
  return longestLexiconMatch(toolName, needle) > 0;
}

/**
 * 取该工具在查询里命中的**最长词条长度**（0 = 未命中）。
 *
 * ## 为什么需要「最长」而不是「有没有」
 *
 * `lexiconMatches` 只回答「命中了吗」，所有命中同分。但词条长度是**具体性**的
 * 直接度量：「整理进」（3 字，memory_store 独占）比「记忆」（2 字，三个工具共享）
 * 具体得多。实测（2026-12-02）：查询「把刚刚的结论整理进记忆」时，
 * `memory_store` 命中「整理进」、`memory_search` 只命中「记忆」，
 * 二者同分 → 排序被向量相似度接管，期望工具被挤到第 2 位。
 * 按最长词长加权后，「整理进」胜出。
 *
 * ## 口径
 *
 * - 只统计**词表里的词条**（`lexiconTerms(toolName)`），不引入外部词表。
 * - 命中判定是**子串包含**（与 `lexiconMatches` 同口径），不是分词后整词相等。
 * - 返回**长度**而不是布尔，是为了让调用方能把它折算成分数。
 *
 * @param {string} toolName 工具名。
 * @param {string} needle 已 `trim().toLowerCase()` 的查询串。
 * @returns {number} 最长命中词条的长度（0 = 未命中）。
 */
export function longestLexiconMatch(toolName, needle) {
  const terms = lexiconTerms(toolName);
  if (terms.length === 0 || needle.length < 2) return 0;
  let longest = 0;
  for (const term of terms) {
    if (term.length > longest && needle.includes(term)) longest = term.length;
  }
  return longest;
}
