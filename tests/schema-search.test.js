/**
 * Task 1：参数 schema 的规范化检索文本抽取 + 目录传输。
 *
 * 契约（design「数据与接口」）：
 * - `extractSchemaSearch(parameters)` 返回 `{ text, anchors, valueAnchors }`；`text` 键排序、
 *   空白规范化、受节点/深度/字符上限约束；`anchors` 只取属性名、title、enum、
 *   const、examples 中的高精度词；`valueAnchors` 只取 title/enum/const/examples 的
 *   **值**（不含属性名）——检索独立准入只能消费值锚点，否则 `path`/`offset` 这类
 *   通用参数名会被小目录误判成专指词。参数 description 只进 `text`，不进任何锚点。
 * - 坏输入（环、抛错 getter、`__proto__`、非对象、超限）一律降级，绝不抛错。
 * - `ShadowRegistry.catalogTools()` 的 Map 值为
 *   `{ description, schemaText, schemaAnchors, schemaValueAnchors }`，名称键、reserved 过滤、
 *   `managedNames()` 与准入 allow 集合不变。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SCHEMA_MAX_ANCHOR_LENGTH,
  SCHEMA_MAX_ANCHORS,
  SCHEMA_MAX_DEPTH,
  SCHEMA_MAX_NODES,
  SCHEMA_TEXT_MAX_LENGTH,
  extractSchemaSearch,
} from "../lib/schema-search.js";
import { ShadowRegistry } from "../lib/shadow.js";

/** 设计里点名的最小样例：`format: enum ['pdf','csv']`。 */
function pdfSchema() {
  return {
    type: "object",
    properties: {
      format: {
        type: "string",
        title: "Format",
        enum: ["pdf", "csv"],
        description: "输出文件格式",
      },
    },
  };
}

test("format: enum ['pdf','csv'] 产出字面 text 与 anchors；description 只进 text", () => {
  const { text, anchors } = extractSchemaSearch(pdfSchema());
  assert.equal(
    text,
    '{"properties":{"format":{"description":"输出文件格式","enum":["pdf","csv"],'
      + '"title":"Format","type":"string"}},"type":"object"}',
  );
  // 属性名 format、title Format（小写后与属性名同词）、enum 值 pdf/csv；
  // description 的「输出文件格式」不得出现在 anchors 里。
  assert.deepEqual(anchors, ["csv", "format", "pdf"]);
});

test("键顺序不影响 text 与 anchors（规范序）", () => {
  const reordered = {
    properties: {
      format: {
        description: "输出文件格式",
        enum: ["pdf", "csv"],
        title: "Format",
        type: "string",
      },
    },
    type: "object",
  };
  assert.deepEqual(extractSchemaSearch(reordered), extractSchemaSearch(pdfSchema()));
});

test("参数语义变化改变 text 与 anchors", () => {
  const png = {
    type: "object",
    properties: { format: { type: "string", title: "Format", enum: ["png"] } },
  };
  const before = extractSchemaSearch(pdfSchema());
  const after = extractSchemaSearch(png);
  assert.notEqual(after.text, before.text);
  assert.notDeepEqual(after.anchors, before.anchors);
  assert.deepEqual(after.anchors, ["format", "png"]);
});

test("空白规范化：换行与连续空白折叠成单空格", () => {
  const parameters = {
    type: "object",
    properties: { path: { type: "string", description: "Output   path\nfor\tthe file" } },
  };
  const { text } = extractSchemaSearch(parameters);
  assert.equal(
    text,
    '{"properties":{"path":{"description":"Output path for the file","type":"string"}},'
      + '"type":"object"}',
  );
  assert.equal(text.includes("\n"), false);
});

test("title / const / examples 进入 anchors", () => {
  const parameters = {
    type: "object",
    properties: { quality: { const: "High", examples: ["ultra", "max"] } },
  };
  assert.deepEqual(extractSchemaSearch(parameters).anchors, ["high", "max", "quality", "ultra"]);
});

test("valueAnchors 只收 title/enum/const/examples 的值，属性名只留在 anchors", () => {
  const { anchors, valueAnchors } = extractSchemaSearch({
    type: "object",
    properties: {
      destination: { type: "string", title: "Target file", enum: ["pdf", "csv"] },
      mode: { const: "screenshot" },
      samples: { examples: ["annotated"] },
      path: { type: "string" },
    },
  });
  // anchors 保持 Task 1 契约：属性名 + 关键字值。
  assert.deepEqual(
    anchors,
    ["annotated", "csv", "destination", "mode", "path", "pdf", "samples", "screenshot", "target file"],
  );
  // valueAnchors 只有能力值：属性名 destination/mode/samples/path 一个都不在里面。
  assert.deepEqual(valueAnchors, ["annotated", "csv", "pdf", "screenshot", "target file"]);
});

test("title 与属性名同名时只留在 anchors，不进入独立准入的 valueAnchors", () => {
  // 真实 MCP/第三方 schema 常把参数 label 写成 title 且与属性名同名
  // （`format: { title: "Format" }`）。若这种值进入独立准入锚点，`format` /
  // `path` 这类通用参数名就会借 title 重新变成专指词，绕过 Task 2 的泛词门控。
  const { anchors, valueAnchors } = extractSchemaSearch({
    type: "object",
    properties: {
      format: { type: "string", title: "Format", enum: ["pdf"] },
      path: { type: "string", title: "Path" },
      destination: { type: "string", title: "path" },
    },
  });
  // anchors 仍是「属性名 + 关键字值」的 Task 1 契约，行为不变。
  assert.deepEqual(anchors, ["destination", "format", "path", "pdf"]);
  assert.deepEqual(
    valueAnchors,
    ["pdf"],
    "与任意属性名同名的 title 值只是参数标签，不得成为独立准入锚点",
  );
});

test("enum/const/examples 的值与兄弟属性名同名时必须保留在 valueAnchors", () => {
  // 布尔 flag 与 `format` enum 同时出现是常见 MCP 写法：
  // `pdf` 是 enum 里的真实能力值，不能因为同 schema 里还有一个叫 `pdf` 的
  // 布尔属性名就被挡掉；只有 title 来源的值才按属性名去重。
  const { valueAnchors } = extractSchemaSearch({
    type: "object",
    properties: {
      format: { type: "string", enum: ["pdf", "csv"] },
      pdf: { type: "boolean" },
      csv: { type: "boolean" },
      mode: { const: "pdf" },
      samples: { examples: ["csv"] },
    },
  });
  assert.deepEqual(
    valueAnchors,
    ["csv", "pdf"],
    "enum/const/examples 的专指能力值必须保留，即使与兄弟属性名同名",
  );
});

test("大量字典序靠前的 examples 不得挤掉 enum/const 的能力值", () => {
  // `aaa_samples.examples` 字典序靠前、数量多；`zzz_format.enum` / `zzz_mode.const`
  // 排在后面。候选容量按来源分级、enum/const 优先，能力值必须一条不丢。
  const samples = Array.from({ length: 200 }, (_, index) => `aaa_sample_${index}`);
  const { anchors, valueAnchors } = extractSchemaSearch({
    type: "object",
    properties: {
      samples: { type: "array", examples: samples },
      zzz_format: { type: "string", enum: ["pdf", "csv"] },
      zzz_mode: { const: "screenshot" },
    },
  });
  for (const value of ["pdf", "csv", "screenshot"]) {
    assert.ok(
      valueAnchors.includes(value),
      `valueAnchors 必须保留能力值 ${value}，实际=${JSON.stringify(valueAnchors)}`,
    );
    assert.ok(anchors.includes(value), `anchors 必须保留能力值 ${value}`);
  }
  assert.ok(valueAnchors.length <= 64, "值锚点输出必须仍有界");
  assert.ok(anchors.length <= 64, "合并锚点输出必须仍有界");
  assert.deepEqual(valueAnchors, [...valueAnchors].sort(), "输出必须确定（字典序）");
});

test("锚点扫描预算：超大 examples 在预算内短路，且不丢更靠后的 enum 值", () => {
  let reads = 0;
  const TOTAL = 5000;
  const samples = [];
  for (let index = 0; index < TOTAL; index += 1) {
    Object.defineProperty(samples, index, {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return `sample_value_${index}`;
      },
    });
  }
  const result = extractSchemaSearch({
    type: "object",
    properties: {
      aaa_samples: { type: "array", examples: samples },
      zzz_format: { type: "string", enum: ["pdf"] },
    },
  });
  // 不靠墙钟：用「实际读取元素次数」观测扫描预算是否短路。
  assert.ok(reads < TOTAL / 2, `扫描必须有界并短路，实际读取 ${reads}/${TOTAL}`);
  assert.ok(
    result.valueAnchors.includes("pdf"),
    `预算耗尽不得丢弃更靠后的 enum 值，实际=${JSON.stringify(result.valueAnchors)}`,
  );
});

test("参数名与关键字同名时 valueAnchors 仍为空（属性名不是能力值）", () => {
  const parameters = {
    type: "object",
    properties: { title: { type: "string" }, enum: { type: "string" } },
  };
  const { anchors, valueAnchors } = extractSchemaSearch(parameters);
  assert.deepEqual(anchors, ["enum", "title"]);
  assert.deepEqual(valueAnchors, []);
});

test("参数名恰为 title/enum/const/examples/properties 时按参数名处理，不套用关键字规则", () => {
  const parameters = {
    type: "object",
    properties: {
      title: { type: "string", description: "输出文件格式" },
      enum: { type: "string", description: "枚举说明" },
      const: { type: "string" },
      examples: { type: "array", items: { type: "string" } },
      properties: { type: "object", properties: { inner: { type: "string" } } },
    },
  };
  assert.deepEqual(
    extractSchemaSearch(parameters).anchors,
    ["const", "enum", "examples", "inner", "properties", "title"],
  );
});

test("examples 嵌套对象里的 description 不进入 anchors", () => {
  const parameters = {
    type: "object",
    properties: {
      q: { examples: [{ description: "secret example note", label: "visible" }] },
    },
  };
  assert.deepEqual(extractSchemaSearch(parameters).anchors, ["q", "visible"]);
});

test("环引用写入 [cycle] 占位，不递归、不抛错", () => {
  const parameters = { type: "object", properties: { self: {} } };
  parameters.properties.self = parameters;
  const { text, anchors } = extractSchemaSearch(parameters);
  assert.ok(text.includes("[cycle]"), `环应降级为占位符，实际：${text}`);
  assert.deepEqual(anchors, ["self"]);
});

test("抛错 getter 降级为 [unreadable]，同级其他字段不受影响", () => {
  const properties = { good: { type: "string" } };
  Object.defineProperty(properties, "bad", {
    enumerable: true,
    get() {
      throw new Error("boom");
    },
  });
  const { text, anchors } = extractSchemaSearch({ type: "object", properties });
  assert.ok(text.includes('"bad":"[unreadable]"'), `实际：${text}`);
  assert.ok(text.includes('"good":{"type":"string"}'), `实际：${text}`);
  assert.deepEqual(anchors, ["bad", "good"]);
});

test("__proto__ 作为自有键被原样序列化，且不污染原型", () => {
  const parameters = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}');
  const { text, anchors } = extractSchemaSearch(parameters);
  assert.ok(text.includes('"__proto__"'), `实际：${text}`);
  assert.ok(anchors.includes("__proto__"));
  assert.equal({}.type, undefined, "不得把 schema 字段写到 Object.prototype");
  assert.equal(Object.getPrototypeOf(parameters.properties), Object.prototype);
});

test("非对象 / 缺失参数返回空结果，不抛错", () => {
  for (const value of [undefined, null, "", "type", 42, [], true]) {
    assert.deepEqual(
      extractSchemaSearch(value),
      { text: "", anchors: [], valueAnchors: [] },
      String(value),
    );
  }
});

test("上限常量为设计约定的显式值", () => {
  assert.equal(SCHEMA_TEXT_MAX_LENGTH, 1200);
  assert.equal(SCHEMA_MAX_DEPTH, 12);
  assert.equal(SCHEMA_MAX_NODES, 400);
  assert.equal(SCHEMA_MAX_ANCHORS, 64);
  assert.equal(SCHEMA_MAX_ANCHOR_LENGTH, 64);
});

test("字符上限：超长文本截断到上限内且不切开代理对", () => {
  const parameters = { type: "object", properties: {} };
  for (let i = 0; i < 10; i += 1) {
    parameters.properties[`p${i}`] = { type: "string", description: "😀".repeat(2000) };
  }
  const { text } = extractSchemaSearch(parameters);
  assert.ok(text.length <= SCHEMA_TEXT_MAX_LENGTH, `实际长度 ${text.length}`);
  assert.ok(text.startsWith('{"properties":{"p0":{"description":"'));
  const last = text.codePointAt(text.length - 1);
  assert.equal(last >= 0xd800 && last <= 0xdbff, false, "截断点不得留下孤立高位代理");
});

test("节点上限：超大数组在触顶处停止展开", () => {
  const parameters = { type: "object", properties: { flags: { items: { enum: [] } } } };
  parameters.properties.flags.items.enum = Array.from({ length: 1000 }, () => 0);
  const { text } = extractSchemaSearch(parameters);
  assert.ok(text.length <= SCHEMA_TEXT_MAX_LENGTH, `实际长度 ${text.length}`);
  assert.ok(text.length < SCHEMA_TEXT_MAX_LENGTH, "节点上限应先生效，字符远未写满");
  assert.equal(text.endsWith("]"), false, "触顶后数组不再闭合");
});

test("深度上限：超深嵌套降级为 [deep] 占位，兄弟字段仍保留", () => {
  let deep = { leaf: "deep-value" };
  for (let i = 0; i < 40; i += 1) deep = { properties: deep };
  const { text } = extractSchemaSearch({ properties: { nested: deep, sibling: { type: "string" } } });
  assert.ok(text.includes("[deep]"), `实际：${text}`);
  assert.equal(text.includes("deep-value"), false, "超过深度上限的子树不得展开");
  assert.ok(text.includes('"sibling":{"type":"string"}'), `兄弟字段应保留，实际：${text}`);
});

test("锚点上限：数量与单条长度均被夹紧", () => {
  const manyProperties = {};
  for (let i = 0; i < 100; i += 1) manyProperties[`p${i}`] = { type: "string" };
  const many = extractSchemaSearch({ type: "object", properties: manyProperties });
  assert.equal(many.anchors.length, SCHEMA_MAX_ANCHORS);

  const longName = "y".repeat(100);
  const long = extractSchemaSearch({ type: "object", properties: { [longName]: { type: "string" } } });
  assert.deepEqual(long.anchors, ["y".repeat(SCHEMA_MAX_ANCHOR_LENGTH)]);
  assert.ok(long.text.includes(`"${longName}"`), "长参数名在 text 里保留原样，只有锚点被夹紧");
});

// ---- 目录传输：catalogTools() 值升级，名称与准入不变 ----

/** 目录定义：一个带 schema 的受管工具 + 一个 reserved + 一个保留传输名。 */
function catalogDefinitions() {
  return [
    { name: "office_convert", description: "Convert office documents.", parameters: pdfSchema() },
    { name: "bare", parameters: undefined },
    { name: "tool_search", description: "catalog", parameters: { type: "object", properties: {} } },
    { name: "tool_activate", description: "catalog", parameters: { type: "object", properties: {} } },
    { name: "run_code", description: "reserved transport", parameters: { type: "object" } },
  ];
}

test("catalogTools 值为 {description, schemaText, schemaAnchors, schemaValueAnchors}，名称集不变", () => {
  const definitions = catalogDefinitions();
  const shadows = new ShadowRegistry({
    tools: { catalog: () => definitions },
    activated: new Set(),
    reserved: new Set(["tool_search", "tool_activate"]),
    scope: { id: "agent-1" },
  });

  const catalog = shadows.catalogTools();
  assert.deepEqual([...catalog.keys()], ["office_convert", "bare"]);
  assert.deepEqual(catalog.get("office_convert"), {
    description: "Convert office documents.",
    schemaText: extractSchemaSearch(pdfSchema()).text,
    schemaAnchors: ["csv", "format", "pdf"],
    // pdfSchema 的 title 值 "Format" 与属性名同名，只留在合并锚点里；
    // 独立准入的值锚点只有真正的能力值 csv/pdf（Task 4 泛词通道复核）。
    schemaValueAnchors: ["csv", "pdf"],
  });
  assert.deepEqual(catalog.get("bare"), {
    description: "",
    schemaText: "",
    schemaAnchors: [],
    schemaValueAnchors: [],
  });
  assert.deepEqual(shadows.managedNames(), ["office_convert", "bare"]);
});

test("catalogTools 不因坏 schema 抛错：整体降级为空 schema 文本", () => {
  const parameters = {};
  Object.defineProperty(parameters, "type", {
    enumerable: true,
    get() {
      throw new Error("bad schema");
    },
  });
  const shadows = new ShadowRegistry({
    tools: {
      catalog: () => [{ name: "broken", description: "still searchable", parameters }],
    },
    activated: new Set(),
    reserved: new Set(),
    scope: { id: "agent-2" },
  });
  const info = shadows.catalogTools().get("broken");
  assert.equal(info.description, "still searchable");
  assert.ok(info.schemaText.includes("[unreadable]"));
  assert.deepEqual(info.schemaAnchors, []);
  assert.deepEqual(info.schemaValueAnchors, []);
});

test("managedNames 与 sync 的 allow 集合不受 catalogTools 值升级影响", () => {
  const definitions = catalogDefinitions();
  const restrictCalls = [];
  const tools = {
    catalog: () => definitions,
    restrict: (filter) => {
      restrictCalls.push([...filter.allow]);
      return () => {};
    },
  };
  const shadows = new ShadowRegistry({
    tools,
    activated: new Set(["office_convert"]),
    reserved: new Set(["tool_search", "tool_activate"]),
    scope: { id: "agent-3" },
  });

  const { allow } = shadows.sync({ tools });
  assert.deepEqual(allow, ["tool_search", "tool_activate", "office_convert"]);
  assert.deepEqual(restrictCalls, [["tool_search", "tool_activate", "office_convert"]]);
  assert.deepEqual(shadows.managedNames(), ["office_convert", "bare"]);
});
