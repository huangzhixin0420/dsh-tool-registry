/**
 * 工具参数 JSON Schema → 确定性检索文本与高精度锚点。
 *
 * ## 为什么需要这一层
 *
 * `tool_search` 过去只消费名称与描述，而「能导出 pdf/csv」「能截图」这类能力
 * 只写在参数 schema 里（`enum`、`properties` 键、`title`），因此中英文查询都
 * 命中不了。这一层把 schema 折叠成一段**可分词的小写无关文本**加一组
 * **专指锚点**，供目录检索消费；它本身不判断相关性、不读缓存、不调模型。
 *
 * ## 契约
 *
 * - `extractSchemaSearch(parameters)` → `{ text, anchors, valueAnchors }`。
 * - `text`：键按 code unit 升序、无多余空白（字符串值内部的连续空白折叠成
 *   单个空格）的紧凑 JSON 文本；受 {@link SCHEMA_TEXT_MAX_LENGTH}、
 *   {@link SCHEMA_MAX_NODES}、{@link SCHEMA_MAX_DEPTH} 三重上限约束。
 * - `anchors`：只来自 **`properties` 的键名**、`title`、`enum`、`const`、
 *   `examples` 中的字符串；小写、去重、数量与单条长度均设上限。名额按来源
 *   分级（`enum`/`const` → 属性名 → `title` → `examples`），选中集合再按字典序
 *   输出：靠前的小类不会因字典序靠前的海量 `examples` 被挤出上限。
 *   关键字规则只在 **schema 位置**生效：`properties` 的键是参数名，参数名恰为
 *   `title`/`enum`/`const`/`examples` 时按参数名处理。
 *   参数 `description` 进 `text`，**不进 `anchors`**（含 `examples` 等嵌套对象里
 *   的 description）——描述是弱信号，进锚点会让大量无关工具被同一批参数说明词命中。
 * - `valueAnchors`：只有 `title` / `enum` / `const` / `examples` 的**值**，
 *   **不含属性名**；名额分级为 `enum`/`const` → 非同名的 `title` → `examples`，
 *   输出同样按字典序。检索的独立准入只消费它：`path` / `offset` / `limit` 这类
 *   通用参数名在小目录里频率也很低，若参与独立准入会被误判成专指词（实测 44 条
 *   目录里 `offset` 只出现在 3 条工具，旧口径让 `offset` 从 0 命中变 3 条）。
 *   属性名仍留在 `text` 里，可以参与覆盖与低权重排序。这个区分是自动的，不依赖
 *   任何手工词表。
 *   按来源区分同名过滤：`title` 是作者写的参数标签，常与属性名同名
 *   （`format: { title: "Format" }`），这种值不携带任何超出属性名的专指性，
 *   与同一 schema 里任意属性名同名的 **title 值**不进入 `valueAnchors`（仍留在
 *   `text` 与合并 `anchors` 里）；`enum` / `const` / `examples` 的值是真实能力值，
 *   即使与兄弟属性名同名也必须保留并可独立召回（布尔 flag 与 `format` enum
 *   并存是常见 MCP 写法）。
 * - 坏输入一律降级，**绝不抛错**：环 → `"[cycle]"`、读不出的值 →
 *   `"[unreadable]"`、超深 → `"[deep]"`、函数/Symbol 等 → `"[opaque]"`；
 *   非对象根（含数组、字符串、数字、null、undefined）返回空结果。
 * - 只读本地数据：`$ref` 当普通字符串，**不解析、不取远程文档**。
 *
 * ## 为什么用「追加式」而不是「递归拼字符串」
 *
 * 三个上限语义不同，不能共用一个标记：
 *
 * - **字符上限**只让 `text` 停止增长，遍历继续——参数名往往排在键序末尾，
 *   若字符写满就整棵树停手，锚点会随文本预算一起丢，专指词召回直接失效。
 * - **文本节点上限**是真停止：它防的是病态 schema（上千个 enum 值）把目录
 *   搜索拖慢，此时文本保留一条确定的**前缀**。
 * - **锚点扫描预算**是锚点收集的独立预算（每遍 {@link SCHEMA_MAX_ANCHOR_SCAN}
 *   个节点/元素），数组与对象循环在预算耗尽时立即短路。锚点按来源分两遍扫描：
 *   先 `properties` 键名与 `enum`/`const`，再 `title`/`examples`；非目标来源的
 *   关键字子树直接跳过，因此排在前面的巨型 `examples` 既不会拖慢强锚点扫描，
 *   也不会把后面的 `enum`/`const` 挡在预算之外。
 *
 * 递归返回值做不到「丢弃当前节点但保留祖先已写文本」，所以每个片段都 `emit`
 * 进同一个缓冲区，`emit` 按剩余额度安全截断（不切开代理对），输出天然是规范
 * 文本的前缀，也不会留下孤立 surrogate。
 *
 * @module dsh-tool-registry/schema-search
 */

/** 检索文本的硬字符上限。 */
export const SCHEMA_TEXT_MAX_LENGTH = 1200;

/** schema 树的最大深度（根为 0，超出写 `"[deep]"` 占位）。 */
export const SCHEMA_MAX_DEPTH = 12;

/** 单次抽取的最大节点数（超出停止遍历，文本与锚点都保留已得部分）。 */
export const SCHEMA_MAX_NODES = 400;

/** 锚点数量上限（字典序取前 N 条）。 */
export const SCHEMA_MAX_ANCHORS = 64;

/** 单条锚点的最大长度。 */
export const SCHEMA_MAX_ANCHOR_LENGTH = 64;

/** 单个字符串值的最大长度：防止一条超长 description 挤掉全部参数名。 */
const SCHEMA_MAX_VALUE_LENGTH = 200;

/** 单个锚点池的候选上限：按来源分池，一类值不会挤掉另一类。 */
const SCHEMA_MAX_ANCHOR_CANDIDATES = SCHEMA_MAX_ANCHORS * 2;

/**
 * 锚点扫描预算：单遍最多检查多少个 schema 节点/数组元素。
 *
 * `enum`/`const` 与 `title`/`examples` 分两遍扫描、各自计数，因此巨型
 * `examples` 既不会线性扫完，也不会耗尽强锚点的预算。
 */
export const SCHEMA_MAX_ANCHOR_SCAN = 400;

/** `examples` 等锚点来源的最大递归深度（防自引用结构无限展开）。 */
const SCHEMA_MAX_ANCHOR_DEPTH = 4;

/** 环占位符。 */
const CYCLE_MARKER = "[cycle]";
/** 读取抛错（getter/Proxy 陷阱）的占位符。 */
const UNREADABLE_MARKER = "[unreadable]";
/** 超深占位符。 */
const DEPTH_MARKER = "[deep]";
/** 非 JSON 标量（函数、Symbol、BigInt、undefined）的占位符。 */
const OPAQUE_MARKER = "[opaque]";

/**
 * schema 位置上「值是字符串即可作为锚点」的关键字。
 *
 * 只在**非 properties 映射**的对象上生效：`properties` 的键是参数名，不是 schema
 * 关键字。参数名恰为 `title`/`enum`/`const`/`examples` 时若仍套用关键字规则，
 * 它的子 schema（`"string"`、`description` 等）会整片漏进锚点。
 */
const ANCHOR_KEYS = new Set(["title", "enum", "const", "examples"]);

/** 空白折叠：连续空白（含换行、制表）归一成单个空格并去除首尾。 */
function normalizeText(value) {
  return String(value).replace(/\s+/gu, " ").trim();
}

/**
 * 安全截断：不切开代理对。
 * @param {string} text - 原文本。
 * @param {number} limit - 最大长度。
 * @returns {string} 不超过 `limit` 的文本（必要时少 1 个 code unit）。
 */
function safeCut(text, limit) {
  if (text.length <= limit) return text;
  let cut = text.slice(0, Math.max(limit, 0));
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/** 文本片段追加：文本写满或遍历被节点上限停止后都不再追加。 */
function emit(state, chunk) {
  if (state.truncated || state.stopped) return;
  const room = SCHEMA_TEXT_MAX_LENGTH - state.text.length;
  if (chunk.length <= room) {
    state.text += chunk;
    return;
  }
  state.text += safeCut(chunk, room);
  state.truncated = true;
}

/**
 * 锚点归一化：小写、单行、长度受限。
 * @param {unknown} raw - 原始候选词。
 * @returns {string} 归一化后的锚点；非法/空值返回空串。
 */
function normalizeAnchor(raw) {
  if (typeof raw !== "string") return "";
  return safeCut(normalizeText(raw).toLowerCase(), SCHEMA_MAX_ANCHOR_LENGTH);
}

/**
 * 追加一条锚点：小写、单行、长度受限、去重。
 * 中间集合达到容量上限后不再增长（遍历顺序由排序后的键与数组顺序决定，
 * 因此「先收满再字典序截取」仍是确定性的）。
 * @param {Set<string>} anchors - 锚点集合。
 * @param {string} raw - 原始候选词。
 */
function addAnchor(anchors, raw) {
  const normalized = normalizeAnchor(raw);
  if (normalized.length === 0) return;
  if (anchors.size >= SCHEMA_MAX_ANCHOR_CANDIDATES) return;
  anchors.add(normalized);
}

/**
 * 从目标关键字子树里收集字符串锚点（`enum` / `const` / `title` / `examples` 的值）。
 *
 * 只读自有可枚举键；任何读取失败都跳过，不影响文本抽取。嵌套对象的
 * `description` 一律跳过：`examples: [{ description: "..." }]` 里的说明同样是
 * 弱信号，只能进 `text`，不能进锚点。
 *
 * 值按来源写入对应锚点池（{@link collectPass} 决定本遍允许哪些来源）；受
 * {@link SCHEMA_MAX_ANCHOR_SCAN} 预算约束，数组与对象循环在预算耗尽时立即短路，
 * 超大 `examples` 不会线性扫完。
 * @param {unknown} value - 候选子树。
 * @param {object} state - 抽取状态（预算与按来源分池的锚点集合）。
 * @param {number} depth - 当前递归深度（关键字子树内部从 0 开始）。
 * @param {"enum"|"const"|"title"|"examples"} kind - 锚点来源。
 */
function collectAnchors(value, state, depth, kind) {
  if (depth > SCHEMA_MAX_ANCHOR_DEPTH) return;
  if (state.anchorScan >= SCHEMA_MAX_ANCHOR_SCAN) return;
  if (value === null || value === undefined) return;
  state.anchorScan += 1;
  const type = typeof value;
  if (type === "string") {
    const pool = kind === "title"
      ? state.titleValues
      : kind === "examples" ? state.examples : state.strongValues;
    addAnchor(pool, value);
    return;
  }
  if (type !== "object") return;
  if (Array.isArray(value)) {
    let length = 0;
    try {
      length = value.length;
    } catch {
      return;
    }
    for (let index = 0; index < length; index += 1) {
      if (state.anchorScan >= SCHEMA_MAX_ANCHOR_SCAN) return;
      let item;
      try {
        item = value[index];
      } catch {
        continue;
      }
      collectAnchors(item, state, depth + 1, kind);
    }
    return;
  }
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return;
  }
  for (const key of keys) {
    if (state.anchorScan >= SCHEMA_MAX_ANCHOR_SCAN) return;
    if (key === "description") continue;
    let item;
    try {
      item = value[key];
    } catch {
      continue;
    }
    collectAnchors(item, state, depth + 1, kind);
  }
}

/**
 * 按来源分两遍遍历 schema，收集锚点与属性名。
 *
 * - `mode === "strong"`：`properties` 键名 + `enum` / `const` 的值；
 * - `mode === "weak"`：`title` / `examples` 的值。
 *
 * 非目标来源的 `ANCHOR_KEYS` 子树**直接跳过**：巨型 `examples` 既不吃强锚点
 * 预算，也不会把它们之后的 `enum`/`const` 挡在预算之外。遍历受
 * {@link SCHEMA_MAX_DEPTH}、{@link SCHEMA_MAX_ANCHOR_SCAN} 与环检测约束；
 * 预算耗尽时数组/对象循环立即短路，输出仍是确定前缀。
 * @param {unknown} value - 当前节点。
 * @param {object} state - 抽取状态。
 * @param {number} depth - 当前深度（根为 0）。
 * @param {"strong"|"weak"} mode - 本遍收集的来源。
 * @param {boolean} isProperties - 当前对象是否是 `properties` 映射（键名即参数名）。
 */
function scanSchema(value, state, depth, mode, isProperties) {
  if (depth > SCHEMA_MAX_DEPTH) return;
  if (state.anchorScan >= SCHEMA_MAX_ANCHOR_SCAN) return;
  if (value === null || typeof value !== "object") return;
  if (state.ancestors.has(value)) return;
  state.anchorScan += 1;
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let length = 0;
      try {
        length = value.length;
      } catch {
        return;
      }
      for (let index = 0; index < length; index += 1) {
        if (state.anchorScan >= SCHEMA_MAX_ANCHOR_SCAN) return;
        let item;
        try {
          item = value[index];
        } catch {
          continue;
        }
        scanSchema(item, state, depth + 1, mode, false);
      }
      return;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return;
    }
    keys.sort();
    for (const key of keys) {
      if (state.anchorScan >= SCHEMA_MAX_ANCHOR_SCAN) return;
      // 属性名先于取值收集：值读不出来（抛错 getter）时参数名仍是真实 schema
      // 结构的一部分，必须保留在合并锚点与同名过滤里。
      if (isProperties) addAnchor(state.propertyNames, key);
      let child;
      try {
        child = value[key];
      } catch {
        continue;
      }
      // properties 映射的键是参数名：只进合并锚点（不进值锚点），不得再当 schema
      // 关键字展开；参数名恰为 `properties` 时其子 schema 也不是新的 properties 映射。
      if (!isProperties && ANCHOR_KEYS.has(key)) {
        const targeted = mode === "strong"
          ? key === "enum" || key === "const"
          : key === "title" || key === "examples";
        if (targeted) collectAnchors(child, state, 0, key);
        continue;
      }
      scanSchema(child, state, depth + 1, mode, !isProperties && key === "properties");
    }
  } finally {
    state.ancestors.delete(value);
  }
}

/**
 * 跑一遍锚点扫描（每遍独立预算与环检测集合）。
 * @param {unknown} parameters - 参数 schema 根。
 * @param {object} state - 抽取状态。
 * @param {"strong"|"weak"} mode - 本遍收集的来源。
 * @returns {void}
 */
function collectPass(parameters, state, mode) {
  state.anchorScan = 0;
  state.ancestors = new Set();
  scanSchema(parameters, state, 0, mode, false);
}

/**
 * 按来源优先级挑选锚点：前一组先占名额，组内已字典序，输出仍有界且确定。
 * @param {string[][]} groups - 已排序的来源分组（强 → 弱）。
 * @returns {Set<string>} 不超过 {@link SCHEMA_MAX_ANCHORS} 的选择结果。
 */
function pickAnchors(groups) {
  const chosen = new Set();
  for (const group of groups) {
    for (const value of group) {
      if (chosen.size >= SCHEMA_MAX_ANCHORS) return chosen;
      chosen.add(value);
    }
  }
  return chosen;
}

/**
 * 把 schema 写进文本缓冲区。锚点收集由 {@link collectPass} 独立完成：文本节点
 * 预算耗尽只影响文本，不会连带丢掉锚点。
 * @param {object} state - `{ text, nodes, truncated, stopped }`。
 * @param {unknown} value - 当前值。
 * @param {number} depth - 当前深度（根为 0）。
 * @param {Set<object>} ancestors - 当前路径上的对象（环检测）。
 * @param {boolean} isProperties - 当前对象是否是 `properties` 映射（键名即参数名）。
 */
function writeValue(state, value, depth, ancestors, isProperties) {
  if (state.stopped) return;
  state.nodes += 1;
  if (state.nodes > SCHEMA_MAX_NODES) {
    state.stopped = true;
    return;
  }
  if (depth > SCHEMA_MAX_DEPTH) {
    emit(state, JSON.stringify(DEPTH_MARKER));
    return;
  }
  if (value === null) {
    emit(state, "null");
    return;
  }
  const type = typeof value;
  if (type === "string") {
    emit(state, JSON.stringify(safeCut(normalizeText(value), SCHEMA_MAX_VALUE_LENGTH)));
    return;
  }
  if (type === "boolean") {
    emit(state, value ? "true" : "false");
    return;
  }
  if (type === "number") {
    emit(state, Number.isFinite(value) ? String(value) : "null");
    return;
  }
  if (type !== "object") {
    emit(state, JSON.stringify(OPAQUE_MARKER));
    return;
  }
  if (ancestors.has(value)) {
    emit(state, JSON.stringify(CYCLE_MARKER));
    return;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let length = 0;
      try {
        length = value.length;
      } catch {
        emit(state, JSON.stringify(UNREADABLE_MARKER));
        return;
      }
      emit(state, "[");
      for (let index = 0; index < length; index += 1) {
        if (state.stopped) return;
        if (index > 0) emit(state, ",");
        let item;
        try {
          item = value[index];
        } catch {
          item = undefined;
        }
        writeValue(state, item, depth + 1, ancestors, false);
      }
      emit(state, "]");
      return;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      emit(state, JSON.stringify(UNREADABLE_MARKER));
      return;
    }
    keys.sort();
    emit(state, "{");
    let first = true;
    for (const key of keys) {
      if (state.stopped) return;
      if (!first) emit(state, ",");
      first = false;
      emit(state, JSON.stringify(key));
      emit(state, ":");
      let child;
      let readable = true;
      try {
        child = value[key];
      } catch {
        readable = false;
      }
      if (!readable) {
        emit(state, JSON.stringify(UNREADABLE_MARKER));
        continue;
      }
      writeValue(state, child, depth + 1, ancestors, !isProperties && key === "properties");
    }
    emit(state, "}");
  } finally {
    ancestors.delete(value);
  }
}

/**
 * 把工具参数 schema 折叠成检索文本与高精度锚点。
 *
 * 永不抛错：任何读取失败、环、超限都降级为占位符或截断前缀。
 * @param {unknown} parameters - 工具定义里的 JSON Schema（`definition.parameters`）。
 * @returns {{text: string, anchors: string[], valueAnchors: string[]}}
 *   检索文本、合并锚点（属性名 + 关键字值）、值锚点（仅关键字值）。
 */
export function extractSchemaSearch(parameters) {
  if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) {
    return { text: "", anchors: [], valueAnchors: [] };
  }
  const state = {
    text: "",
    nodes: 0,
    truncated: false,
    stopped: false,
    /** 归一化后的属性名集合：与这些值同名的 title 标签不得独立准入。 */
    propertyNames: new Set(),
    /** enum / const 来源的候选（最强：作者声明的能力值）。 */
    strongValues: new Set(),
    /** title 来源的候选：收齐属性名后再过滤同名标签。 */
    titleValues: new Set(),
    /** examples 来源的候选（最容易膨胀，优先级最低）。 */
    examples: new Set(),
    /** 本遍锚点扫描已检查的节点/元素数。 */
    anchorScan: 0,
    /** 本遍锚点扫描的环检测集合。 */
    ancestors: new Set(),
  };
  try {
    writeValue(state, parameters, 0, new Set(), false);
    collectPass(parameters, state, "strong");
    collectPass(parameters, state, "weak");
  } catch {
    // writeValue 内每处读取都已就地降级；这里只是最后一道保险：宁可空 schema
    // 也不能让目录搜索失败。
    return { text: "", anchors: [], valueAnchors: [] };
  }
  const strongSorted = [...state.strongValues].sort();
  const propertySorted = [...state.propertyNames].sort();
  const titleSorted = [...state.titleValues].sort();
  const examplesSorted = [...state.examples].sort();
  // 与属性名同名的 title 标签只留在合并锚点与文本里：把它们当专指词会让
  // `format` / `path` 借 title 绕过泛词门控。enum/const/examples 的值不受此限制。
  const admittedTitle = titleSorted.filter((value) => !state.propertyNames.has(value));
  // 名额按来源分级：enum/const 一定保住，其次属性名，再次 title、examples；
  // 选择后再按字典序输出，因此小 schema 的输出与旧口径逐字相同。
  const anchors = pickAnchors([strongSorted, propertySorted, titleSorted, examplesSorted]);
  const valueAnchors = pickAnchors([strongSorted, admittedTitle, examplesSorted]);
  return {
    text: state.text,
    anchors: [...anchors].sort(),
    valueAnchors: [...valueAnchors].sort(),
  };
}
