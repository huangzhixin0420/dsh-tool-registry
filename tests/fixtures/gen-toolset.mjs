/**
 * 生成 tests/fixtures/catalog-toolset.json：**44 条**真实目录条目快照。
 *
 * ## 来源
 *
 * 全部从本机已安装实现**自动提取**，不手写描述：
 * - 仓库内 `node_modules/@deepseek-ai` 下各 `dsh-tool-xxx` 包的 `lib/index.js`（DSH 内置工具）；
 * - `dsh-tool-goal`（get_goal/create_goal/update_goal）、`dsh-plan-mode`
 *   （exit_plan_mode）、`dsh-mcp-resources`（MCP 资源三件套）、
 *   `dsh-plugin-manager/lib/types/tools.js`（plugin_manager）；
 * - `~/.dsh/profiles/web/node_modules/dsh-honcho-memory/honcho-memory.js`（memory_*）；
 * - `~/.dsh/profiles/web/node_modules/dsh-auto-vision-bridge/lib/inspect-image.js`
 *   （inspect_image）。
 *
 * 工具面（44 个）与生产 web profile 的目录快照
 * `~/.dsh/storages/tool-registry/catalog.json` 的「非 mcp__」清单双向核对，
 * 但**只读工具名清单**，描述一律从源码/运行时取值。
 *
 * ## fix round 2 修正了什么
 *
 * fix round 1 用正则 ``/`([\s\S]*?)`;/`` 抓模板字面量，遇到**转义反引号**就提前
 * 截断，且 `bash` 那条把 `\`` 原样留在快照里。现在：
 *
 * 1. {@link parseTemplateLiteral} 按 ECMAScript 模板字面量语义逐字符扫描，正确处理
 *    `` \` ``、`\${`、`\\` 与真实插值 `${expr}`，**不做正则截断**；
 * 2. 分支选择按 **web profile 的实际配置**显式给定（{@link WEB_PROFILE_CONFIG}）：
 *    `todo_write` 取 `allowParallelInProgress: true`、`ask_user_question` 取
 *    `legacy`、`subagent` 取 `modelSelection: true`；
 * 3. 拼接式描述（subagent / todo / bash）由**运行时同款的分段常量**拼出，不再手写。
 *
 * 正确性最终由 `tests/gen-toolset.test.js` 用「真实注册插件后读
 * `definition.description`」逐字比对来保证——那个测试是唯一权威。
 *
 * 运行：`node gen-toolset.mjs`（在仓库根或脚本目录均可）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 仓库根。本文件位于 `tests/fixtures/`，所以向上两级。
 *
 * M-1（review round 3）：生成器原在 `.superpowers/sdd/.../`（不受版本控制），
 * 打包前移入 `tests/fixtures/`，与它生成的快照同目录、同受版本控制。
 */
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const DSH = path.join(REPO, "node_modules/@deepseek-ai");
const PROFILE = path.join(os.homedir(), ".dsh/profiles/web/node_modules");
const PROD_CATALOG = path.join(os.homedir(), ".dsh/storages/tool-registry/catalog.json");

/**
 * web profile 的实际配置（来源：`dsh-web-app/presets/standard.patch.yml` 与本机
 * `~/.dsh/profiles/web/cordis.patch.yml`）。分支选择必须按它来，不能猜。
 */
export const WEB_PROFILE_CONFIG = Object.freeze({
  /** `standard.patch.yml:114-117` 与本机 base patch 都是 true。 */
  todoAllowParallelInProgress: true,
  /** `standard.patch.yml:112-113` 未配 mode → 插件默认 legacy。 */
  askUserMode: "legacy",
  /** `standard.patch.yml:94-100` + 本机 profile `cordis.patch.yml:66-70`。 */
  subagentModelSelection: true,
  /** `standard.patch.yml:101-105`：fork 实例不传 modelSelection。 */
  subagentForkModelSelection: false,
  /** `standard.patch.yml:31-33` + 本机 base patch：`sampleOverCapGlobResults: false`。 */
  fsSearchSampleOverCap: false,
});

/**
 * 按 ECMAScript 模板字面量语义解析一个模板字面量。
 *
 * 逐字符扫描，正确处理：
 * - `` \` `` → 反引号（**不结束**模板）；
 * - `\${` → 字面 `${`（不是插值起点）；
 * - `\\` → 单个反斜杠；
 * - `\n` / `\t` 等常见转义 → 对应控制字符；
 * - 真实插值 `${expr}` → **原样保留**（含 `${` 与 `}`），交给调用方替换。
 *
 * @param {string} source - 源码文本。
 * @param {number} start - 开引号反引号的下标。
 * @returns {{value: string, end: number}} 反转义后的值与结束反引号的下标。
 * @throws {Error} 模板未闭合时抛错（不返回半截字符串）。
 */
export function parseTemplateLiteral(source, start) {
  if (source[start] !== "`") throw new Error(`parseTemplateLiteral: 下标 ${start} 不是反引号`);
  let index = start + 1;
  let value = "";
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      const next = source[index + 1];
      if (next === undefined) throw new Error("parseTemplateLiteral: 源码在模板内结束（未闭合）");
      // 转义插值 `\${`：字面 `${`，跳三字符以免被后续的 `${` 处理误判。
      if (next === "$" && source[index + 2] === "{") {
        value += "${";
        index += 3;
        continue;
      }
      if (next === "`") { value += "`"; index += 2; continue; }
      if (next === "\\") { value += "\\"; index += 2; continue; }
      if (next === "n") { value += "\n"; index += 2; continue; }
      if (next === "t") { value += "\t"; index += 2; continue; }
      if (next === "r") { value += "\r"; index += 2; continue; }
      // 其余转义：JS 语义是「丢掉反斜杠，保留字符」。
      value += next;
      index += 2;
      continue;
    }
    if (char === "`") return { value, end: index };
    // 真实插值：原样保留到匹配的 `}`（花括号计数，容忍嵌套对象字面量）。
    if (char === "$" && source[index + 1] === "{") {
      let depth = 0;
      let cursor = index + 1;
      for (; cursor < source.length; cursor += 1) {
        if (source[cursor] === "{") depth += 1;
        else if (source[cursor] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (cursor >= source.length) throw new Error("parseTemplateLiteral: 插值未闭合");
      value += source.slice(index, cursor + 1);
      index = cursor + 1;
      continue;
    }
    value += char;
    index += 1;
  }
  throw new Error("parseTemplateLiteral: 模板未闭合（未找到结束反引号）");
}

/** 读取源码文件。 */
function readSource(file) {
  return fs.readFileSync(file, "utf8");
}

/**
 * 把模板里的 `${key}` 按 substitutions 替换；未提供的插值原样保留（便于测试发现漏项）。
 * @param {string} template - 已反转义的模板文本。
 * @param {Record<string, unknown>} [substitutions] - 插值替换表。
 * @returns {string} 替换后的文本。
 */
function interpolate(template, substitutions = {}) {
  return Object.entries(substitutions).reduce(
    (text, [key, value]) => text.split("${" + key + "}").join(String(value)),
    template,
  );
}

/** 取 `const <NAME> = "..."` / `` `...` `` 字符串常量（兼容压缩后缀 `$1`）。
 *
 * 模板形态必须走 {@link parseTemplateLiteral}：`DESCRIPTION` 这类常量里有几十个
 * 转义反引号，用 `` /`[^`]*`/ `` 会在第一个 `\`` 处截断（fix round 1 的 workflow
 * 只剩 341 字符就是这么来的）。
 */
export function fromConst(file, constName) {
  const source = readSource(file);
  const escaped = constName.replace(/[$]/g, "\\$");
  // 只定位到 `= ` 后面的字面量起点，再按类型分别解析；不对模板用贪婪/懒惰正则。
  const anchor = source.match(new RegExp(`const ${escaped} =\\s*(?=["'\`])`));
  if (!anchor) throw new Error(`${file} 里找不到字符串常量 ${constName}`);
  const literalStart = anchor.index + anchor[0].length;
  const quote = source[literalStart];
  if (quote === "`") return parseTemplateLiteral(source, literalStart).value;
  if (quote === "\"") {
    const match = source.slice(literalStart).match(/^"((?:[^"\\]|\\.)*)"/);
    if (!match) throw new Error(`${file} 的 ${constName} 双引号字面量未闭合`);
    return JSON.parse(`"${match[1]}"`);
  }
  const match = source.slice(literalStart).match(/^'((?:[^'\\]|\\.)*)'/);
  if (!match) throw new Error(`${file} 的 ${constName} 单引号字面量未闭合`);
  return match[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
}

/**
 * 取 `function <name>() { … return \`…\`; }` 的模板返回值并做插值。
 * @param {string} file - 源码文件。
 * @param {string} functionName - 函数名。
 * @param {Record<string, unknown>} [substitutions] - 插值替换表。
 * @returns {string} 描述文本。
 */
export function fromTemplateReturn(file, functionName, substitutions = {}) {
  const source = readSource(file);
  const start = source.indexOf(`function ${functionName}(`);
  if (start < 0) throw new Error(`${file} 里找不到 ${functionName}`);
  const body = source.slice(start, source.indexOf("\n}\n", start));
  const returnAt = body.indexOf("return `");
  if (returnAt < 0) throw new Error(`${functionName} 没有 return 模板字面量`);
  const parsed = parseTemplateLiteral(body, returnAt + "return ".length);
  return interpolate(parsed.value, substitutions);
}

/**
 * 解析 `defineTool({ … name: <name>, … description: <expr> })` 里的描述。
 *
 * 支持四种真实形态：字符串字面量、模板字面量、标识符常量、函数调用。
 *
 * 同一文件可能注册**多次同名工具**（`ask_user_question` 有 timed 与 legacy 两次），
 * 由 `occurrence` 指定取第几次（0 起）。分支必须按 profile 实际配置选，不能取第一个。
 *
 * @param {string} file - 源码文件。
 * @param {string|null} name - 工具名；源码用配置变量注册时传 null。
 * @param {Record<string, unknown>} [substitutions] - 模板插值替换表。
 * @param {number} [occurrence] - 同名注册的第几次（0 起）。
 * @returns {string} 运行时描述文本。
 */
export function extractDescription(file, name, substitutions = {}, occurrence = 0) {
  const source = readSource(file);
  let index;
  if (name === null) {
    index = source.indexOf("defineTool({");
  } else {
    index = -1;
    for (let seen = 0; seen <= occurrence; seen += 1) {
      index = source.indexOf(`name: "${name}"`, index + 1);
      if (index < 0) throw new Error(`${file} 里找不到第 ${occurrence + 1} 处 name: "${name}"`);
    }
  }
  if (index < 0) throw new Error(`${file} 里找不到 name: "${name}"`);
  const window = source.slice(index, index + 6000);
  // 两种真实形态：`description: <expr>`，或 ES 简写 `description,`（变量同名，
  // 如 ask_user_question 的 legacy 分支用外层 `const description = "…"`）。
  const match = window.match(
    /description:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[A-Za-z_$][\w$]*(?:\(\))?)|description\s*,/,
  );
  if (!match) throw new Error(`${file} 的 ${name} 没有可解析的描述`);
  if (match[1] === undefined) return fromConst(file, "description");
  const expr = match[1];
  if (expr.startsWith("\"")) return JSON.parse(expr);
  if (expr.startsWith("'")) return expr.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  if (expr.startsWith("`")) return interpolate(parseTemplateLiteral(expr, 0).value, substitutions);
  if (expr.endsWith("()")) return fromTemplateReturn(file, expr.slice(0, -2), substitutions);
  if (/^[A-Za-z_$][\w$]*$/.test(expr)) return fromConst(file, expr);
  throw new Error(`${file} 的 ${name} 描述表达式无法解析：${expr}`);
}

// ============================================================
// 各工具的运行时同款拼接（分段与插件源码一一对应）
// ============================================================

const SUBA = path.join(DSH, "dsh-tool-subagent/lib/index.js");

/**
 * `dsh-tool-subagent` 的 `providerWording()`：两个分支。
 * @param {boolean} inheritsContext - true = fork 实例。
 * @returns {{description: string, promptDescription: string}} 该分支的文案。
 */
export function providerWording(inheritsContext) {
  const source = readSource(SUBA);
  const start = source.indexOf("function providerWording(");
  const body = source.slice(start, source.indexOf("\n}", start));
  const pattern = inheritsContext
    ? /inheritsConversation\) return \{\s*description:\s*"((?:[^"\\]|\\.)*)"/
    : /\n\treturn \{\s*description:\s*"((?:[^"\\]|\\.)*)"/;
  const match = body.match(pattern);
  if (!match) throw new Error(`providerWording 里定位不到 inheritsContext=${inheritsContext} 的描述`);
  return { description: JSON.parse(`"${match[1]}"`) };
}

/** `modelSelectionEnabled` 为真时追加的 selectionDescription 两个分支。 */
export function selectionDescription(hasRouteDefaults) {
  const source = readSource(SUBA);
  const start = source.indexOf("const selectionDescription = providerRouteDefaults");
  const segment = source.slice(start, source.indexOf(";", start));
  const branches = [...segment.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
  if (branches.length < 2) throw new Error("selectionDescription 分支定位失败");
  return hasRouteDefaults ? branches[0] : branches[1];
}

/**
 * 组装 subagent / subagent_fork 的运行时描述（与插件 `defineTool` 里的表达式同构）。
 *
 * 0.2.2-rc.5 起这段拼接写在 `defineTool` 的 `description` 表达式里，不再有独立的
 * 常量名；因此这里直接按出现顺序读取该行字符串字面量：
 * ```
 * wording.description
 * + "<starts>"
 * + (prepareContinuable ? "<continuable>" : "<notContinuable>")
 * + (modelSelectionEnabled ? selectionDescription : "")
 * + (modelSelectionEnabled && inheritsParentContext ? " Changing the route …" : "")
 * ```
 * 旧实现把 starts/continuable 写死在提取器里，rc.5 改文案后快照与运行时不符。
 * @param {boolean} inheritsContext - fork 实例为 true。
 * @param {boolean} modelSelection - web profile 的 spawn 实例为 true。
 * @param {boolean} [continuable] - provider 是否声明 `prepareContinuable`（web 的 spawn 声明了）。
 * @returns {string} 运行时描述。
 */
export function subagentDescription(inheritsContext, modelSelection, continuable = true) {
  const wording = providerWording(inheritsContext);
  const source = readSource(SUBA);
  const anchor = source.indexOf("description: wording.description + ");
  if (anchor < 0) throw new Error("subagentDescription 定位不到 description 拼接表达式");
  const segment = source.slice(anchor, source.indexOf("\n", anchor));
  const literals = [...segment.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
  if (literals.length < 3) throw new Error(`subagent 描述拼接只有 ${literals.length} 段字面量，结构已变`);
  const [starts, whenContinuable, whenNotContinuable] = literals;
  let text = wording.description + starts + (continuable ? whenContinuable : whenNotContinuable);
  if (modelSelection) {
    text += selectionDescription(false);
    if (inheritsContext) {
      text += " Changing the route can prevent provider-side reuse of the inherited conversation prefix.";
    }
  }
  return text;
}

/** 从 honcho-memory.js 取 `name: 'memory_x'` 的单引号描述。 */
export function fromHoncho(name) {
  const file = path.join(PROFILE, "dsh-honcho-memory/honcho-memory.js");
  const source = readSource(file);
  const index = source.indexOf(`name: '${name}'`);
  if (index < 0) throw new Error(`honcho-memory.js 里找不到 ${name}`);
  const match = source.slice(index, index + 800).match(/description:\s*'((?:[^'\\]|\\.)*)'/);
  if (!match) throw new Error(`honcho-memory.js 的 ${name} 没有字符串字面量描述`);
  return match[1];
}

/** auto-vision-bridge 的 INSPECT_IMAGE_DESCRIPTION（多段字符串拼接）。 */
export function inspectImageDescription() {
  const file = path.join(PROFILE, "dsh-auto-vision-bridge/lib/inspect-image.js");
  const source = readSource(file);
  const start = source.indexOf("export const INSPECT_IMAGE_DESCRIPTION =");
  if (start < 0) throw new Error("inspect-image.js 里找不到 INSPECT_IMAGE_DESCRIPTION");
  const body = source.slice(start, source.indexOf(";\n", start));
  const parts = [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
  if (parts.length === 0) throw new Error("inspect-image.js 的描述没有字符串字面量");
  return parts.join("");
}

/**
 * 构造 44 条目录条目（未排序）。
 * @returns {Array<{name: string, description: string}>} 条目。
 */
export function buildEntries() {
  const FS = path.join(DSH, "dsh-tool-fs/lib/index.js");
  const FSS = path.join(DSH, "dsh-tool-fs-search/lib/index.js");
  const BASH = path.join(DSH, "dsh-tool-bash/lib/index.js");
  const WEB = path.join(DSH, "dsh-tool-web/lib/index.js");
  const JOBS = path.join(DSH, "dsh-tool-jobs/lib/index.js");
  const TODO = path.join(DSH, "dsh-tool-todo/lib/index.js");
  const PRESENT = path.join(DSH, "dsh-tool-present/lib/index.js");
  const WDIR = path.join(DSH, "dsh-tool-working-directory/lib/index.js");
  const SKILL = path.join(DSH, "dsh-tool-skill/lib/index.js");
  const ASK = path.join(DSH, "dsh-tool-ask-user/lib/index.js");
  const SCHED = path.join(DSH, "dsh-tool-schedule/lib/index.js");
  const SUBAC = path.join(DSH, "dsh-tool-subagent-control/lib/index.js");
  const WORKFLOW = path.join(DSH, "dsh-tool-workflow/lib/index.js");
  const PLAN = path.join(DSH, "dsh-plan-mode/lib/index.js");
  const MCPRES = path.join(DSH, "dsh-mcp-resources/lib/index.js");
  const GOAL = path.join(DSH, "dsh-tool-goal/lib/index.js");
  const PLUGIN = path.join(DSH, "dsh-plugin-manager/lib/types/tools.js");

  /**
   * fs-search 的模板插值：`caps.*` 取本机配置（globMaxResults/grepMaxMatches = 200），
   * `overCapDescription` 是源码里的**局部变量**，按 `sampleOverCapGlobResults` 选分支——
   * 它与 glob 的末句文案直接相关，漏替换会在快照里留下字面 `${overCapDescription}`。
   */
  const FSS_CAPS = {
    "caps.maxResults": 200,
    "caps.maxMatches": 200,
    overCapDescription: WEB_PROFILE_CONFIG.fsSearchSampleOverCap
      ? "is sampled across top-level entries"
      : "keeps the first paths",
  };
  /** bash 的 DSH_ENV_PREFIX。 */
  const BASH_SUBS = { DSH_ENV_PREFIX: "DSH_" };

  const todoBranch = WEB_PROFILE_CONFIG.todoAllowParallelInProgress ? "DESCRIPTION_PARALLEL" : "DESCRIPTION_SINGLE";
  /**
   * `ask_user_question` 在 `dsh-tool-ask-user` 里注册两次：
   * - 第 0 处：`registerTimedAskUser()`，仅在 `mode: "timed"` 时启用；
   * - 第 1 处：`apply()` 的默认分支，web profile 未配 mode → `legacy` 走这里。
   * 取错就会拿到 timed 的分支描述（487 字而非 281 字）。
   */
  const ASK_USER_OCCURRENCE = WEB_PROFILE_CONFIG.askUserMode === "timed" ? 0 : 1;

  return [
    // ---- dsh-tool-fs ----
    { name: "read", description: extractDescription(FS, "read") },
    { name: "write", description: extractDescription(FS, "write") },
    { name: "edit", description: extractDescription(FS, "edit") },
    { name: "read_image", description: extractDescription(FS, "read_image") },
    // ---- dsh-tool-fs-search ----
    // 源码模板里 overCapDescription 是**局部变量**（`? "is sampled…" : "keeps the first paths"`），
    // 提取器按 profile 配置解析不出变量值，故用 caps 插值后由运行时测试兜底校验。
    { name: "glob", description: interpolate(extractDescription(FSS, "glob", FSS_CAPS), FSS_CAPS) },
    { name: "grep", description: interpolate(extractDescription(FSS, "grep", FSS_CAPS), FSS_CAPS) },
    // ---- dsh-tool-bash（模板里含 \` 与 \${VAR:?}，必须走正确的模板解析）----
    { name: "bash", description: extractDescription(BASH, "bash", BASH_SUBS) },
    // ---- dsh-tool-web ----
    { name: "web_search", description: extractDescription(WEB, "web_search") },
    { name: "web_fetch", description: extractDescription(WEB, "web_fetch") },
    // ---- dsh-tool-jobs ----
    { name: "job_output", description: extractDescription(JOBS, "job_output") },
    { name: "job_list", description: extractDescription(JOBS, "job_list") },
    { name: "job_kill", description: extractDescription(JOBS, "job_kill") },
    // ---- dsh-tool-todo（分支由 web profile 配置决定）----
    {
      name: "todo_write",
      description: [
        fromConst(TODO, "DESCRIPTION_HEAD"),
        fromConst(TODO, todoBranch),
        fromConst(TODO, "DESCRIPTION_TAIL"),
      ].join(""),
    },
    // ---- present / working_directory / skill ----
    { name: "present", description: extractDescription(PRESENT, "present") },
    { name: "working_directory", description: extractDescription(WDIR, "working_directory") },
    { name: "skill", description: extractDescription(SKILL, "skill") },
    // ---- ask_user_question（web 未配 mode → legacy 分支，是文件里第 2 处注册）----
    {
      name: "ask_user_question",
      description: extractDescription(ASK, "ask_user_question", {}, ASK_USER_OCCURRENCE),
    },
    // ---- dsh-tool-schedule ----
    { name: "schedule_create", description: extractDescription(SCHED, "schedule_create") },
    { name: "schedule_list", description: extractDescription(SCHED, "schedule_list") },
    { name: "schedule_view", description: extractDescription(SCHED, "schedule_view") },
    { name: "schedule_edit", description: extractDescription(SCHED, "schedule_edit") },
    // ---- subagent（spawn，modelSelection: true）与 subagent_fork（fork，无 modelSelection）----
    {
      name: "subagent",
      description: subagentDescription(false, WEB_PROFILE_CONFIG.subagentModelSelection),
    },
    {
      name: "subagent_fork",
      description: subagentDescription(true, WEB_PROFILE_CONFIG.subagentForkModelSelection),
    },
    { name: "list_subagent_models", description: extractDescription(SUBA, "list_subagent_models") },
    // ---- dsh-tool-subagent-control ----
    { name: "list_agents", description: extractDescription(SUBAC, "list_agents") },
    { name: "send_message", description: extractDescription(SUBAC, "send_message") },
    { name: "interrupt_agent", description: extractDescription(SUBAC, "interrupt_agent") },
    // ---- dsh-tool-workflow（DESCRIPTION 含 38 个转义反引号）----
    { name: "workflow", description: extractDescription(WORKFLOW, null) },
    // ---- dsh-plan-mode ----
    { name: "exit_plan_mode", description: fromConst(PLAN, "EXIT_DESCRIPTION") },
    // ---- dsh-mcp-resources ----
    { name: "list_mcp_resources", description: extractDescription(MCPRES, "list_mcp_resources") },
    { name: "list_mcp_resource_templates", description: extractDescription(MCPRES, "list_mcp_resource_templates") },
    { name: "read_mcp_resource", description: extractDescription(MCPRES, "read_mcp_resource") },
    // ---- dsh-tool-goal ----
    { name: "get_goal", description: extractDescription(GOAL, "get_goal") },
    { name: "create_goal", description: extractDescription(GOAL, "create_goal") },
    { name: "update_goal", description: extractDescription(GOAL, "update_goal") },
    // ---- dsh-plugin-manager ----
    { name: "plugin_manager", description: extractDescription(PLUGIN, null) },
    // ---- dsh-honcho-memory（profile 常驻插件，中文描述）----
    { name: "memory_store", description: fromHoncho("memory_store") },
    { name: "memory_search", description: fromHoncho("memory_search") },
    { name: "memory_context", description: fromHoncho("memory_context") },
    { name: "memory_reason", description: fromHoncho("memory_reason") },
    { name: "memory_profile", description: fromHoncho("memory_profile") },
    { name: "memory_dream", description: fromHoncho("memory_dream") },
    { name: "memory_status", description: fromHoncho("memory_status") },
    // ---- dsh-auto-vision-bridge ----
    { name: "inspect_image", description: inspectImageDescription() },
  ];
}

/** 只在作为脚本直接运行时写文件；被测试 import 时无副作用。 */
function main() {
  const entries = buildEntries();

  // 交叉核对：条目集必须与生产目录的「非 mcp__」工具名清单完全一致。
  if (fs.existsSync(PROD_CATALOG)) {
    const prod = JSON.parse(fs.readFileSync(PROD_CATALOG, "utf8"));
    const prodNames = Object.keys(prod.tools).filter((name) => !name.startsWith("mcp__")).sort();
    const entryNames = entries.map((entry) => entry.name).sort();
    const missing = prodNames.filter((name) => !entryNames.includes(name));
    const extra = entryNames.filter((name) => !prodNames.includes(name));
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(`快照与生产工具面不一致：缺 ${missing.join(",") || "无"}；多 ${extra.join(",") || "无"}`);
    }
    console.log(`与生产工具面交叉核对通过（${prodNames.length} 个）`);
  } else {
    console.warn("未找到生产目录快照，跳过交叉核对");
  }

  const names = new Set(entries.map((entry) => entry.name));
  if (names.size !== entries.length) throw new Error("条目名重复");
  if (entries.length !== 44) throw new Error(`必须恰好 44 条，实际 ${entries.length}`);

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const fixture = {
    meta: {
      version: 3,
      created: "2026-11-14",
      purpose: "tests/catalog-baseline.test.js / search-holdout.test.js 的检索目录输入：44 条真实工具的名称与描述快照。",
      derivation: "由 tests/fixtures/gen-toolset.mjs 从本机已安装实现自动提取（模板字面量按 ES 语义反转义、常量回查、运行时同款分段拼接），无任何手写描述。",
      branchConfig: "分支按 web profile 实际配置选定：todo_write=allowParallelInProgress:true、ask_user_question=mode:legacy（未配）、subagent=modelSelection:true、subagent_fork=无 modelSelection。",
      toolSetSource: "node_modules/@deepseek-ai/dsh-tool-*/lib/index.js（DSH 内置）"
        + " + dsh-plugin-manager/lib/types/tools.js（plugin_manager）"
        + " + dsh-plan-mode/lib/index.js（exit_plan_mode）"
        + " + dsh-mcp-resources/lib/index.js（MCP 资源三件套）"
        + " + ~/.dsh/profiles/web/node_modules/dsh-honcho-memory/honcho-memory.js（memory_*）"
        + " + ~/.dsh/profiles/web/node_modules/dsh-auto-vision-bridge/lib/inspect-image.js（inspect_image）",
      toolSetCrossCheck: "条目名清单与生产 ~/.dsh/storages/tool-registry/catalog.json 的 44 个非 mcp__ 工具名双向核对一致（gen-toolset.mjs 运行时强制）。",
      runtimeVerification: "tests/gen-toolset.test.js 在最小 cordis 上下文里真实注册插件，读 definition.description 与快照逐字比对（workflow/bash/todo_write/ask_user_question/subagent）。",
      templateSubstitutions: "glob/grep 的 caps 取本机 config（globMaxResults=200、grepMaxMatches=200）；bash 的 DSH_ENV_PREFIX 取 DSH_。",
      excluded: "apply_patch：本机 web profile 的 dsh-tool-fs 配置 applyPatch=false，工具未注册，故不入快照。",
      snapshot: "静态快照，不随依赖升级自动更新；条目集变化需重新运行 gen-toolset.mjs 并在报告里记录。",
    },
    entries,
  };

  const target = path.join(REPO, "tests/fixtures/catalog-toolset.json");
  fs.writeFileSync(target, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`wrote ${target}（${entries.length} 条）`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main();
}
