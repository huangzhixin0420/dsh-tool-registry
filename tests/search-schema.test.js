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

import { matchEntries } from "../lib/tool-catalog.js";
import { extractSchemaSearch } from "../lib/schema-search.js";

const names = (hits) => hits.map((entry) => entry.name);

/** 用真实抽取器构造内部条目，形状与 `catalogTools()` 一致。 */
function entry(name, description, parameters) {
  const { text, anchors } = parameters === undefined
    ? { text: "", anchors: [] }
    : extractSchemaSearch(parameters);
  return { name, description, schemaText: text, schemaAnchors: anchors };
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

/** 8 条工具的实时目录：`path`(6) / `format`(3) / `content`(2) 是泛词，`pdf` 只属一条。 */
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
  Object.defineProperty(broken, "schemaAnchors", {
    enumerable: true,
    configurable: true,
    get() { throw new Error("schemaAnchors getter 故障"); },
  });
  const wrongType = { name: "mcp__wrong__schema", description: "Something unrelated.", schemaAnchors: "pdf", schemaText: 42 };
  // 数组元素级 getter 抛错：只丢该元素，不得让整条搜索 reject。
  const elementBoom = ["pdf"];
  Object.defineProperty(elementBoom, 0, {
    enumerable: true,
    configurable: true,
    get() { throw new Error("anchor 元素 getter 故障"); },
  });
  const brokenElement = { name: "mcp__broken__element", description: "Nothing here.", schemaAnchors: elementBoom, schemaText: "" };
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
