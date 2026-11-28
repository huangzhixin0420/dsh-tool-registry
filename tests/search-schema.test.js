/**
 * Schema 能力检索：参数 JSON Schema 里的能力词（`pdf`、`csv`、`screenshot`）
 * 必须能通过中英文查询被 `matchEntries` 召回。
 *
 * ## 为什么单开一个文件（与 `schema-search.test.js` 的分工）
 *
 * `schema-search.test.js` 守的是 Task 1 的**抽取层**契约
 * （`extractSchemaSearch` → `{text, anchors}` 与目录传输）。
 * 本文件守的是 Task 2 的**匹配层**行为：真实 `matchEntries` 是否消费
 * `schemaText` / `schemaAnchors`，以及误召回控制。
 *
 * 条目一律用真实抽取器 `extractSchemaSearch` 构造，避免手写 schemaText
 * 让测试脱离生产形状。
 *
 * ## 断言口径（design「检索与误召回控制」）
 *
 * - 稀有 anchor（在实时目录里只出现在少数工具）可**独立准入**，包括中文混合
 *   查询里动作词未命中的情况；
 * - 泛词（`path` / `format` / `content` 这类几乎每个工具都有的参数名）与参数
 *   description 只能参与覆盖/低权重排序，**不得独立召回**；
 * - schema 分低于名称与静态英文别名；
 * - schema 字段绝不拼进公开 `description`；
 * - 任何坏 schema 形状都不得让搜索抛错。
 *
 * @module tests/search-schema.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { matchEntries } from "../lib/tool-catalog.js";
import { extractSchemaSearch } from "../lib/schema-search.js";

const names = (hits) => hits.map((entry) => entry.name);

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 真实 44 条目录快照（与 40 条中文基准同一份）。 */
const ENTRIES = JSON.parse(
  fs.readFileSync(path.join(HERE, "fixtures/catalog-toolset.json"), "utf8"),
).entries;

/** 用真实抽取器构造内部条目，形状与 `catalogTools()` 一致。 */
function entry(name, description, parameters) {
  if (parameters === undefined) {
    return { name, description, schemaText: "", schemaAnchors: [], schemaValueAnchors: [] };
  }
  const { text, anchors, valueAnchors } = extractSchemaSearch(parameters);
  return {
    name,
    description,
    schemaText: text,
    schemaAnchors: anchors,
    schemaValueAnchors: valueAnchors,
  };
}

// ============================================================
// 目录：描述里刻意没有任何格式词，能力只写在参数 schema 里
// ============================================================

const OFFICE_CONVERT = entry(
  "office_convert",
  "Convert office documents between types.",
  {
    type: "object",
    properties: {
      path: { type: "string", description: "Source document path." },
      format: { type: "string", enum: ["pdf", "csv", "docx"] },
    },
  },
);

const READ = entry("read", "Read a UTF-8 text file and return line-numbered output.", {
  type: "object",
  properties: { path: { type: "string" }, offset: { type: "integer" } },
});

const WRITE = entry("write", "Create or fully replace a UTF-8 text file.", {
  type: "object",
  properties: { path: { type: "string" }, content: { type: "string" } },
});

const EDIT = entry("edit", "Edit an existing UTF-8 text file by replacing literal text.", {
  type: "object",
  properties: { path: { type: "string" }, content: { type: "string" } },
});

const PDF_MERGE = entry("pdf_merge", "Merge several PDF documents into one.", {
  type: "object",
  properties: { path: { type: "string" }, pages: { type: "string" } },
});

const IMAGE_RESIZE = entry("image_resize", "Resize an image to the requested width.", {
  type: "object",
  properties: {
    path: { type: "string" },
    format: { type: "string", enum: ["png", "jpg"] },
    width: { type: "integer" },
  },
});

const WEB_FETCH = entry("web_fetch", "Fetch a URL and return it as text.", {
  type: "object",
  properties: { url: { type: "string" }, format: { type: "string", enum: ["text", "html"] } },
});

/** 7 条工具的实时目录：`path`(6) / `format`(3) / `content`(2) 是泛词，`pdf` 只属一条。 */
const DIRECTORY = [OFFICE_CONVERT, READ, WRITE, EDIT, PDF_MERGE, IMAGE_RESIZE, WEB_FETCH];

// ============================================================
// Step 1：能力只写在 schema 里也要能被中英文查询召回
// ============================================================

test("schema enum 声明的 pdf/csv 可被英文与大小写变体查询召回", () => {
  for (const query of ["pdf", "PDF", "csv"]) {
    const hits = matchEntries(DIRECTORY, query);
    assert.ok(
      names(hits).includes(OFFICE_CONVERT.name),
      `「${query}」应召回 ${OFFICE_CONVERT.name}，实际=${JSON.stringify(names(hits))}`,
    );
  }
});

test("混合中文查询里动作词未命中时，稀有 anchor 仍能召回目标工具", () => {
  for (const query of ["把报告转成pdf", "把表格转成csv"]) {
    const hits = matchEntries(DIRECTORY, query);
    assert.ok(
      names(hits).includes(OFFICE_CONVERT.name),
      `「${query}」应召回 ${OFFICE_CONVERT.name}，实际=${JSON.stringify(names(hits))}`,
    );
  }
});

test("schema 字段不拼接进公开描述，命中项仍是输入的原始条目", () => {
  const hits = matchEntries(DIRECTORY, "pdf");
  const hit = hits.find((item) => item.name === OFFICE_CONVERT.name);
  assert.equal(hit, OFFICE_CONVERT, "命中项必须是输入里的原对象，不做字段改写");
  assert.equal(
    hit.description,
    "Convert office documents between types.",
    "描述不得因 schema 命中被追加 pdf/csv 等能力词",
  );
});

// ============================================================
// Step 2：泛词与排序控制
// ============================================================

test("泛词 path / format / content 不得靠 schema 独立召回目录里的工具", () => {
  for (const query of ["path", "format"]) {
    const hits = names(matchEntries(DIRECTORY, query));
    assert.deepEqual(hits, [], `泛词「${query}」不得靠 schema 独立召回，实际=${JSON.stringify(hits)}`);
  }
  // `content` 是 read 英文别名 `contents` 的词根，属既有别名命中（与 schema 无关）；
  // 只把 `content` 写在 schema 里的 write/edit 不得因此被召回。
  const contentHits = names(matchEntries(DIRECTORY, "content"));
  for (const schemaOnly of ["write", "edit"]) {
    assert.ok(
      !contentHits.includes(schemaOnly),
      `「content」不得靠 schema 泛词召回 ${schemaOnly}，实际=${JSON.stringify(contentHits)}`,
    );
  }
});

test("稀有 schema 命中排在名称命中之后", () => {
  const hits = names(matchEntries(DIRECTORY, "pdf"));
  const nameRank = hits.indexOf(PDF_MERGE.name);
  const schemaRank = hits.indexOf(OFFICE_CONVERT.name);
  assert.ok(nameRank >= 0, `名称命中 ${PDF_MERGE.name} 必须召回，实际=${JSON.stringify(hits)}`);
  assert.ok(schemaRank >= 0, `schema 命中 ${OFFICE_CONVERT.name} 必须召回，实际=${JSON.stringify(hits)}`);
  assert.ok(
    nameRank < schemaRank,
    `名称命中必须排在 schema 命中之前，实际 ${JSON.stringify(hits)}`,
  );
});

test("browser schema 的 screenshot 不得挤掉 read_image 的既有别名命中", () => {
  const readImage = entry(
    "read_image",
    "Read a PNG/JPEG/WebP/GIF file and return the image itself.",
    { type: "object", properties: { path: { type: "string" }, detail: { enum: ["low", "high"] } } },
  );
  const browserNavigate = entry(
    "browser_navigate",
    "Open a page in a browser tab.",
    {
      type: "object",
      properties: {
        url: { type: "string" },
        action: { type: "string", enum: ["navigate", "screenshot", "click"] },
      },
    },
  );
  const hits = names(matchEntries([browserNavigate, readImage], "screenshot"));
  const aliasRank = hits.indexOf("read_image");
  const schemaRank = hits.indexOf("browser_navigate");
  assert.ok(aliasRank >= 0, `read_image 的 screenshot 别名必须召回，实际=${JSON.stringify(hits)}`);
  assert.ok(schemaRank >= 0, `schema 命中 browser_navigate 必须召回，实际=${JSON.stringify(hits)}`);
  assert.ok(
    aliasRank < schemaRank,
    `静态别名命中必须排在 schema 命中之前，实际 ${JSON.stringify(hits)}`,
  );
});

test("参数 description 只进 schemaText：不得单独召回", () => {
  // `pdf` 只出现在参数 description 里（进 text、不进 anchors），因此只能
  // 参与覆盖/低权重排序，不能独立准入。
  const textOnly = entry("doc_tool", "Process a document.", {
    type: "object",
    properties: {
      mode: { type: "string", description: "Write the result as a pdf file." },
    },
  });
  assert.deepEqual(names(matchEntries([textOnly], "pdf")), [], "schemaText-only 不得独立召回");
});

test("title 与属性名同名不得重新打开泛词通道", () => {
  const titled = entry("office_convert", "Convert office documents between types.", {
    type: "object",
    properties: {
      path: { type: "string", title: "Path" },
      format: { type: "string", title: "Format", enum: ["pdf"] },
      destination: { type: "string", title: "path" },
    },
  });
  const plainRead = entry("read", "Read a UTF-8 text file and return line-numbered output.", {
    type: "object",
    properties: { path: { type: "string" } },
  });
  for (const query of ["path", "format"]) {
    assert.deepEqual(
      names(matchEntries([titled, plainRead], query)),
      [],
      `「${query}」不得靠同名 title 独立召回`,
    );
  }
  assert.deepEqual(
    names(matchEntries([titled, plainRead], "pdf")),
    ["office_convert"],
    "真正的能力值仍可独立召回",
  );
});

test("enum 能力值与兄弟属性名同名时仍可独立召回", () => {
  // 常见 MCP 形状：`format` 的 enum 声明 pdf/csv，另有同名布尔 flag。
  // enum 值是真实能力值，必须能独立召回；布尔属性名本身仍不召回。
  const office = entry("office_convert", "Convert office documents between types.", {
    type: "object",
    properties: {
      format: { type: "string", enum: ["pdf", "csv"] },
      pdf: { type: "boolean" },
      csv: { type: "boolean" },
    },
  });
  const plainRead = entry("read", "Read a UTF-8 text file and return line-numbered output.", {
    type: "object",
    properties: { path: { type: "string" } },
  });
  for (const query of ["pdf", "csv", "PDF"]) {
    assert.deepEqual(
      names(matchEntries([office, plainRead], query)),
      ["office_convert"],
      `「${query}」是 enum 里的真实能力值，必须召回 office_convert`,
    );
  }
  const flagOnly = entry("browser_capture", "Open a page in a browser tab.", {
    type: "object",
    properties: { screenshot: { type: "boolean" } },
  });
  assert.deepEqual(
    names(matchEntries([flagOnly], "screenshot")),
    [],
    "布尔属性名自身仍不得独立召回",
  );
});

test("大量 examples 不得挤掉 enum 能力值：真实 matcher 仍召回 pdf/csv", () => {
  const samples = Array.from({ length: 200 }, (_, index) => `aaa_sample_${index}`);
  const docs = entry("docs_convert", "Process a document.", {
    type: "object",
    properties: {
      samples: { type: "array", examples: samples },
      zzz_format: { type: "string", enum: ["pdf", "csv"] },
    },
  });
  const plainRead = entry("read", "Read a UTF-8 text file and return line-numbered output.", {
    type: "object",
    properties: { path: { type: "string" } },
  });
  for (const query of ["pdf", "csv"]) {
    assert.deepEqual(
      names(matchEntries([docs, plainRead], query)),
      ["docs_convert"],
      `「${query}」必须召回 docs_convert（examples 不得挤掉 enum 能力值）`,
    );
  }
});

test("纯布尔属性名没有值锚点，不独立召回（已接受的漏召回边界）", () => {
  // 能力只写在布尔属性名里（`screenshot: { type: "boolean" }`）时没有任何
  // title/enum/const/examples 值可锚定。属性名一律不可独立准入，因此这类
  // 能力词无法召回——这是为了不打开泛词通道而**接受**的边界，不加手工词表。
  const toggles = entry("browser_capture", "Open a page in a browser tab.", {
    type: "object",
    properties: {
      screenshot: { type: "boolean" },
      pdf: { type: "boolean" },
    },
  });
  assert.deepEqual(names(matchEntries([toggles], "screenshot")), []);
  assert.deepEqual(names(matchEntries([toggles], "pdf")), []);
  // 工具仍可通过名称/描述检索（`browser`、`capture`）。
  assert.deepEqual(names(matchEntries([toggles], "browser capture")), ["browser_capture"]);
});

test("同一条 anchor 被多数工具共享时不再稀有，不得独立召回", () => {
  const shared = ["alpha", "beta", "gamma"].map((name) => entry(name, "A generic tool.", {
    type: "object",
    properties: { format: { type: "string", enum: ["pdf"] } },
  }));
  assert.deepEqual(
    names(matchEntries(shared, "pdf")),
    [],
    "3/3 工具共享的 anchor 是泛词，不得独立召回",
  );
});

test("中文 schema anchor 支持中文查询", () => {
  const shooter = entry("browser_shot", "Open a page in a browser tab.", {
    type: "object",
    properties: {
      action: { type: "string", enum: ["网页截图", "navigate"] },
    },
  });
  assert.deepEqual(
    names(matchEntries([shooter], "网页截图")),
    ["browser_shot"],
    "enum 里的中文 anchor 必须能被中文查询召回",
  );
});

// ============================================================
// 健壮性与确定性
// ============================================================

test("坏 schema 字段不让搜索抛错，也不影响健康条目", () => {
  const broken = { name: "mcp__broken__schema", description: "Something unrelated." };
  Object.defineProperty(broken, "schemaValueAnchors", {
    enumerable: true,
    configurable: true,
    get() { throw new Error("schemaValueAnchors getter 故障"); },
  });
  const wrongType = {
    name: "mcp__wrong__schema",
    description: "Something unrelated.",
    schemaValueAnchors: "pdf",
    schemaText: 42,
  };
  // 数组元素级 getter 抛错：只丢该元素，不得让整条搜索 reject。
  const elementBoom = ["pdf"];
  Object.defineProperty(elementBoom, 0, {
    enumerable: true,
    configurable: true,
    get() { throw new Error("anchor 元素 getter 故障"); },
  });
  const brokenElement = {
    name: "mcp__broken__element",
    description: "Nothing here.",
    schemaValueAnchors: elementBoom,
    schemaText: "",
  };
  const entries = [broken, wrongType, brokenElement, OFFICE_CONVERT];
  assert.deepEqual(
    names(matchEntries(entries, "pdf")),
    [OFFICE_CONVERT.name],
    "坏字段条目按无 schema 处理，健康条目照常召回",
  );
  assert.doesNotThrow(() => matchEntries(entries, "把报告转成pdf"));
});

test("schema 命中结果与目录输入顺序无关", () => {
  const forward = names(matchEntries(DIRECTORY, "pdf"));
  const reversed = names(matchEntries([...DIRECTORY].reverse(), "pdf"));
  assert.ok(forward.includes(OFFICE_CONVERT.name), `schema 命中必须先成立，实际=${JSON.stringify(forward)}`);
  assert.deepEqual(reversed, forward, "命中顺序必须只由条目内容决定");
});

// ============================================================
// 真实 44 条目录 + 差异化 schema：通用属性名不得独立召回（fix round 1）
// ============================================================

/**
 * 每工具一份差异化 schema（不是「人人同一份」）：
 *
 * - `path` 只出现在 read / grep / write；
 * - `offset` / `limit` 只出现在 read / grep / web_fetch；
 * - `content` 只出现在 write / present；
 * - 能力值只写在 enum 里（web_fetch 的 pdf/html、present 的 markdown）。
 *
 * 44 条目录里这些属性名只出现 2–3 次，旧实现（属性名参与锚点 + DF 阈值 4）
 * 会把它们判成稀有专指词：`offset` 从 0 命中变 3 条，`path` 新增 3 条。
 * 修复后只有 title/enum/const/examples 的**值**能独立准入，属性名只在
 * schemaText 里参与覆盖/低权重排序。
 */
const DIFFERENTIATED_SCHEMAS = {
  read: {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: "integer" },
      limit: { type: "integer" },
    },
  },
  grep: {
    type: "object",
    properties: {
      path: { type: "string" },
      offset: { type: "integer" },
      limit: { type: "integer" },
    },
  },
  write: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
  },
  present: {
    type: "object",
    properties: {
      content: { type: "string" },
      format: { type: "string", enum: ["text", "markdown"] },
    },
  },
  web_fetch: {
    type: "object",
    properties: {
      url: { type: "string" },
      offset: { type: "integer" },
      limit: { type: "integer" },
      format: { type: "string", enum: ["text", "html", "pdf"] },
    },
  },
};

/** 真实目录快照 → 内部条目（有差异化 schema 的挂上，其余保持无 schema）。 */
function differentiatedEntries() {
  return ENTRIES.map((item) => (DIFFERENTIATED_SCHEMAS[item.name] === undefined
    ? entry(item.name, item.description)
    : entry(item.name, item.description, DIFFERENTIATED_SCHEMAS[item.name])));
}

test("真实 44 条目录 + 差异化 schema：通用属性名不新增任何命中", () => {
  const plain = ENTRIES.map((item) => entry(item.name, item.description));
  const decorated = differentiatedEntries();
  assert.equal(decorated.length, 44, "目录快照固定 44 条");
  assert.ok(
    decorated.every((item) => Array.isArray(item.schemaValueAnchors)),
    "条目必须携带 schemaValueAnchors（否则本用例测不到新字段）",
  );
  const drift = [];
  for (const query of ["path", "offset", "limit", "content", "format", "url"]) {
    const before = names(matchEntries(plain, query));
    const after = names(matchEntries(decorated, query));
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      drift.push(`「${query}」无 schema=${JSON.stringify(before)} 有 schema=${JSON.stringify(after)}`);
    }
  }
  assert.deepEqual(drift, [], `通用属性名被当成专指词独立召回：\n${drift.join("\n")}`);
  // 修复前实测：offset 0→3（read/grep/web_fetch）、path 0→3（grep/read/write）。
  assert.deepEqual(names(matchEntries(plain, "offset")), [], "对照：无 schema 时 offset 零命中");
});

test("真实 44 条目录 + 差异化 schema：enum 值仍可独立召回", () => {
  const decorated = differentiatedEntries();
  assert.deepEqual(names(matchEntries(decorated, "pdf")), ["web_fetch"], "enum 值 pdf 必须召回 web_fetch");
  assert.deepEqual(names(matchEntries(decorated, "markdown")), ["present"], "enum 值 markdown 必须召回 present");
  assert.ok(
    names(matchEntries(decorated, "html")).includes("web_fetch"),
    "enum 值 html 必须召回 web_fetch",
  );
});
