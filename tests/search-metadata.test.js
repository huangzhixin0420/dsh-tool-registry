/**
 * 内容签名与多版本双语检索元数据缓存。
 *
 * 约定：本文件所有磁盘状态一律落在 `os.tmpdir()` 的独立临时目录，
 * 绝不读写真实 `~/.dsh` 或仓库内路径。
 *
 * Step 1：签名稳定性、名称/描述/提示版本/参数 schema 区分、多版本共存、
 *         非法数据安全丢弃，以及 `get` 不返回非当前签名的数据。
 * Task 3：签名加入 canonical `schemaText`（键重排不变、语义变化改变），
 *         变体新增 `enKeywords`，旧缓存（无该字段）仍可读。
 * Step 4：并发保存/磁盘预存变体不丢条目、注入 now 的 30 天回收，
 *         以及工程裁决——`prune()` 掉的条目不得在后续 `save()` 合并时复活。
 *
 * @module tests/search-metadata.test.js
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { extractSchemaSearch } from "../lib/schema-search.js";
import {
  METADATA_PROMPT_VERSION,
  MetadataStore,
  metadataSignature,
} from "../lib/search-metadata.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 16, 12, 0, 0);
const NAME = "mcp__weibo__weibo_post_status";
const DESC = "Post a new status to Weibo.";

/** 每个用例独立的临时目录；返回 file 路径与清理函数。 */
function tempFile(label = "tr-search-metadata-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  return {
    dir,
    file: path.join(dir, "nested", "search-metadata.json"),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** 标准合法变体数据（不含 lastSeen，由实现补齐）；`extra` 可覆盖英文同义词等字段。 */
function variant(name, signature, summary = "发布一条微博。", keywords = ["发微博", "发布微博"], extra = {}) {
  return { name, signature, cnSummary: summary, cnKeywords: [...keywords], ...extra };
}

/** 直接读盘，验证真实持久化形状。 */
function readDisk(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** 写入一份带 version 与 tools 的缓存文件。 */
function writeDisk(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof payload === "string" ? payload : JSON.stringify(payload));
}

/** 构造合法的磁盘工具变体（lastSeen 可由调用方覆盖）。 */
function diskVariant(overrides = {}) {
  return {
    cnSummary: "发布一条微博。",
    cnKeywords: ["发微博", "发布微博"],
    lastSeen: new Date(NOW).toISOString(),
    ...overrides,
  };
}
/** 构造完整的缓存文件对象。 */
function diskPayload(tools) {
  return { version: 1, tools };
}

/** 校验 64 位小写十六进制 SHA-256。 */
function assertSha256(value) {
  assert.equal(typeof value, "string");
  assert.match(value, /^[0-9a-f]{64}$/);
}

/** 用固定输入复算 SHA-256，检验签名的输入域。 */
function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ============================================================
// Step 1：内容签名
// ============================================================

test("metadataSignature 对相同输入稳定，并输出 SHA-256 十六进制", () => {
  const a = metadataSignature(NAME, DESC);
  const b = metadataSignature(NAME, DESC);
  assert.equal(a, b);
  assertSha256(a);
});

test("metadataSignature 输入为 版本 + \\0 + name + \\0 + 描述 + \\0 + schemaText", () => {
  const original = metadataSignature(NAME, DESC);
  const preimage = (version, schemaText = "") => `${version}\0${NAME}\0${DESC}\0${schemaText}`;
  assert.equal(original, sha256(preimage(METADATA_PROMPT_VERSION)));
  assert.equal(original, metadataSignature(NAME, DESC, ""), "省略 schemaText 必须等价于空串");
  assert.notEqual(
    original,
    sha256(`${METADATA_PROMPT_VERSION}\0${NAME}\0${DESC}`),
    "Task 3 前的旧 preimage（无 schema 段）不得再成立",
  );
  assert.notEqual(original, sha256(preimage(`${METADATA_PROMPT_VERSION}-next`)), "提示版本变化必须改变签名");
  assert.equal(typeof METADATA_PROMPT_VERSION, "string");
  assert.ok(METADATA_PROMPT_VERSION.length > 0);
});

test("metadataSignature 对名称、描述、schema 任一变化都不同", () => {
  const schemaText = extractSchemaSearch({
    type: "object",
    properties: { format: { type: "string", enum: ["pdf", "csv"] } },
  }).text;
  const original = metadataSignature(NAME, DESC, schemaText);
  assert.notEqual(metadataSignature("mcp__weibo__weibo_send_dm", DESC, schemaText), original, "名称变化");
  assert.notEqual(metadataSignature(NAME, "Send a direct message.", schemaText), original, "描述变化");
  assert.notEqual(metadataSignature(NAME, DESC), original, "schemaText 出现/消失必须改变签名");
  assert.notEqual(metadataSignature(NAME, DESC, "ignored"), original, "第三个参数是 schemaText，必须参与签名");
});

test("metadataSignature 规范化描述空白并容忍非字符串描述", () => {
  const original = metadataSignature(NAME, DESC);
  assert.equal(metadataSignature(NAME, "  Post   a new status \n to Weibo.  "), original);
  assert.equal(metadataSignature(NAME, undefined), metadataSignature(NAME, ""));
  assertSha256(metadataSignature(NAME, undefined));
});

test("metadataSignature 对名字/描述里嵌入 NUL 不会与另一对输入碰撞", () => {
  assert.notEqual(
    metadataSignature("a\0b", "c"),
    metadataSignature("a", "b\0c"),
    "分隔符必须保持输入域单射",
  );
  assert.notEqual(
    metadataSignature("a", "b", "c\0d"),
    metadataSignature("a", "b\0c", "d"),
    "schema 段在 NUL 处不得与描述段混淆",
  );
});

test("metadataSignature 对 canonical schema 键重排与多余空白不敏感", () => {
  const parameters = {
    type: "object",
    properties: {
      format: { type: "string", title: "Output format", enum: ["pdf", "csv"] },
      path: { type: "string" },
    },
  };
  const reordered = {
    properties: {
      path: { type: "string" },
      format: { enum: ["pdf", "csv"], title: "Output format", type: "string" },
    },
    type: "object",
  };
  const canonical = extractSchemaSearch(parameters).text;
  assert.equal(
    extractSchemaSearch(reordered).text,
    canonical,
    "fixture 前置：仅键顺序不同的 schema 必须得到同一 canonical 文本",
  );
  assert.equal(
    metadataSignature(NAME, DESC, extractSchemaSearch(reordered).text),
    metadataSignature(NAME, DESC, canonical),
    "键重排不得触发生成",
  );
  // schemaText 已由提取器规范化；调用方多写的空白同样不得改变签名。
  assert.equal(
    metadataSignature(NAME, DESC, `  ${canonical}\n`),
    metadataSignature(NAME, DESC, canonical),
    "schema 段的多余空白不影响签名",
  );
});

test("metadataSignature 对 schema 语义变化敏感（枚举值、类型、结构）", () => {
  const base = {
    type: "object",
    properties: {
      format: { type: "string", enum: ["pdf", "csv"] },
      path: { type: "string" },
    },
  };
  const signatureOf = (parameters) => metadataSignature(NAME, DESC, extractSchemaSearch(parameters).text);
  const original = signatureOf(base);
  const changedEnum = signatureOf({
    ...base,
    properties: {
      ...base.properties,
      format: { ...base.properties.format, enum: ["pdf", "csv", "xlsx"] },
    },
  });
  assert.notEqual(changedEnum, original, "枚举值变化必须改变签名");

  const changedType = signatureOf({
    ...base,
    properties: { ...base.properties, path: { type: "number" } },
  });
  assert.notEqual(changedType, original, "参数类型变化必须改变签名");

  const changedKey = signatureOf({
    ...base,
    properties: { ...base.properties, target: { type: "string" } },
  });
  assert.notEqual(changedKey, original, "参数名变化必须改变签名");

  const withDescription = signatureOf({
    ...base,
    properties: {
      ...base.properties,
      format: { ...base.properties.format, description: "Target document format." },
    },
  });
  assert.notEqual(withDescription, original, "参数描述变化必须改变签名（语义变化）");
});

// ============================================================
// Step 1：load 容错、多版本共存、非法数据丢弃
// ============================================================

test("load() 同步容错；文件不存在/损坏 JSON/版本不支持都按空缓存处理并告警", () => {
  const t = tempFile();
  const warnings = [];
  try {
    const logger = { warn: (m) => warnings.push(String(m)) };
    const missing = new MetadataStore({ file: t.file, logger });
    const r1 = missing.load();
    assert.ok(!(r1 instanceof Promise), "load 必须同步");
    assert.equal(missing.get(NAME, metadataSignature(NAME, DESC)), undefined);

    writeDisk(t.file, "{ this is not json");
    const broken = new MetadataStore({ file: t.file, logger });
    broken.load();
    assert.equal(broken.get(NAME, metadataSignature(NAME, DESC)), undefined);

    writeDisk(t.file, { version: 999, tools: {} });
    const unsupported = new MetadataStore({ file: t.file, logger });
    unsupported.load();
    assert.equal(unsupported.get(NAME, metadataSignature(NAME, DESC)), undefined);

    assert.ok(warnings.length >= 1, "损坏数据应至少记录一条告警");
  } finally {
    t.cleanup();
  }
});

test("logger.warn 抛错不得破坏 load()；不传 logger 也安全", () => {
  const t = tempFile();
  try {
    writeDisk(t.file, "garbage");
    const loud = new MetadataStore({ file: t.file, logger: { warn: () => { throw new Error("logger down"); } } });
    assert.doesNotThrow(() => loud.load());
    const quiet = new MetadataStore({ file: t.file });
    assert.doesNotThrow(() => quiet.load());
  } finally {
    t.cleanup();
  }
});

test("同名两个签名可同时 get；get 不返回其他签名或过期签名的数据", () => {
  const t = tempFile();
  try {
    const sigA = metadataSignature(NAME, DESC);
    const sigB = metadataSignature(NAME, "Send a direct message.");
    const sigC = metadataSignature(NAME, "Delete a status.");
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [sigA]: diskVariant({ cnSummary: "版本 A", cnKeywords: ["发微博"] }),
          [sigB]: diskVariant({ cnSummary: "版本 B", cnKeywords: ["发私信"] }),
        },
      },
    }));

    const store = new MetadataStore({ file: t.file });
    store.load();

    assert.deepEqual(store.get(NAME, sigA), { cnSummary: "版本 A", cnKeywords: ["发微博"], enKeywords: [] });
    assert.deepEqual(store.get(NAME, sigB), { cnSummary: "版本 B", cnKeywords: ["发私信"], enKeywords: [] });
    assert.equal(store.get(NAME, sigC), undefined, "过期签名之外的数据不得返回");
    assert.equal(store.get("other_tool", sigA), undefined);
    assert.equal(store.get(NAME, "not-a-signature"), undefined);
    assert.equal(store.get(NAME, undefined), undefined);
  } finally {
    t.cleanup();
  }
});

test("put 只更新内存；save 落盘为 version=1 且 variants[signature] 形状；load 可回读", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    let clock = NOW;
    const store = new MetadataStore({ file: t.file, now: () => clock });
    store.load();
    store.put(variant(NAME, sig, "发布微博", ["发微博", "发博文"]));
    assert.equal(fs.existsSync(t.file), false, "put 不得写盘");

    assert.deepEqual(store.get(NAME, sig), { cnSummary: "发布微博", cnKeywords: ["发微博", "发博文"], enKeywords: [] });
    await store.save();

    const disk = readDisk(t.file);
    assert.equal(disk.version, 1);
    assert.deepEqual(Object.keys(disk.tools), [NAME]);
    assert.deepEqual(Object.keys(disk.tools[NAME].variants), [sig]);
    assert.equal(disk.tools[NAME].variants[sig].cnSummary, "发布微博");
    assert.equal(disk.tools[NAME].variants[sig].lastSeen, new Date(NOW).toISOString());

    const reloaded = new MetadataStore({ file: t.file });
    reloaded.load();
    assert.deepEqual(reloaded.get(NAME, sig), { cnSummary: "发布微博", cnKeywords: ["发微博", "发博文"], enKeywords: [] });

    // get 返回防御性拷贝：调用方改动不得污染内存或磁盘。
    const snapshot = reloaded.get(NAME, sig);
    snapshot.cnKeywords.push("污染");
    snapshot.cnSummary = "污染";
    assert.deepEqual(reloaded.get(NAME, sig), { cnSummary: "发布微博", cnKeywords: ["发微博", "发博文"], enKeywords: [] });
  } finally {
    t.cleanup();
  }
});

test("put 后两个签名在内存中共存，save 后同时落盘", async () => {
  const t = tempFile();
  try {
    const sigA = metadataSignature(NAME, DESC);
    const sigB = metadataSignature(NAME, "Send a direct message.");
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.put(variant(NAME, sigA, "版本 A", ["发微博"]));
    store.put(variant(NAME, sigB, "版本 B", ["发私信"]));
    await store.save();
    assert.deepEqual(Object.keys(readDisk(t.file).tools[NAME].variants).sort(), [sigA, sigB].sort());
    assert.deepEqual(store.get(NAME, sigA), { cnSummary: "版本 A", cnKeywords: ["发微博"], enKeywords: [] });
    assert.deepEqual(store.get(NAME, sigB), { cnSummary: "版本 B", cnKeywords: ["发私信"], enKeywords: [] });
  } finally {
    t.cleanup();
  }
});

test("损坏的字段类型/超长/超量关键词/非法时间安全丢弃，合法邻居仍可读", () => {
  const t = tempFile();
  try {
    const goodSig = metadataSignature(NAME, DESC);
    const otherSig = metadataSignature(NAME, "Send a direct message.");
    const tools = {
      [NAME]: {
        variants: {
          [goodSig]: diskVariant(),
          bad_tool_type: diskVariant(),          // 非法签名
          [otherSig]: {}                          // 缺字段
        },
      },
      badTool: {
        variants: {
          [metadataSignature("badTool", "x")]: diskVariant({ cnSummary: 42 }),
        },
      },
      types: {
        variants: {
          [metadataSignature("types", "x")]: diskVariant({ cnKeywords: "不是数组" }),
        },
      },
      mixedKeywords: {
        variants: {
          [metadataSignature("mixedKeywords", "x")]: diskVariant({ cnKeywords: ["合法", 7] }),
        },
      },
      tooManyKeywords: {
        variants: {
          [metadataSignature("tooManyKeywords", "x")]: diskVariant({
            cnKeywords: Array.from({ length: 60 }, (_, i) => `词${i}`),
          }),
        },
      },
      tooLongKeyword: {
        variants: {
          [metadataSignature("tooLongKeyword", "x")]: diskVariant({ cnKeywords: ["词".repeat(200)] }),
        },
      },
      tooLongSummary: {
        variants: {
          [metadataSignature("tooLongSummary", "x")]: diskVariant({ cnSummary: "摘".repeat(5000) }),
        },
      },
      badTime: {
        variants: {
          [metadataSignature("badTime", "x")]: diskVariant({ lastSeen: "不是时间" }),
        },
      },
      badTimeType: {
        variants: {
          [metadataSignature("badTimeType", "x")]: diskVariant({ lastSeen: 123 }),
        },
      },
    };
    // 顶层结构污染：数组、null、原型键都不得进入缓存。
    tools.__proto__ = { polluted: true };
    writeDisk(t.file, diskPayload(tools));

    const store = new MetadataStore({ file: t.file });
    store.load();

    assert.deepEqual(store.get(NAME, goodSig), { cnSummary: "发布一条微博。", cnKeywords: ["发微博", "发布微博"], enKeywords: [] });
    assert.equal(store.get(NAME, otherSig), undefined);
    for (const bad of ["badTool", "types", "mixedKeywords", "tooManyKeywords", "tooLongKeyword", "tooLongSummary", "badTime", "badTimeType"]) {
      assert.equal(store.get(bad, metadataSignature(bad, "x")), undefined, `${bad} 必须被丢弃`);
    }
    assert.equal(store.get("constructor", goodSig), undefined, "原型链键不得命中");
  } finally {
    t.cleanup();
  }
});

test("顶层 tools 结构非法（数组/null/字符串、variants 非对象、原型键）安全丢弃", () => {
  const sig = metadataSignature(NAME, DESC);
  const cases = [
    { version: 1, tools: [] },
    { version: 1, tools: null },
    { version: 1, tools: "nope" },
    { version: 1, tools: { [NAME]: { variants: [] } } },
    { version: 1, tools: { [NAME]: { variants: null } } },
    { version: 1, tools: { [NAME]: null } },
    { version: 1, tools: { [NAME]: { variants: { [sig]: null } } } },
    { version: 1, tools: { [NAME]: { variants: { [sig]: [] } } } },
    null,
    [],
    42,
    "plain text",
  ];
  const t = tempFile();
  try {
    for (const payload of cases) {
      writeDisk(t.file, payload === null ? "null" : JSON.stringify(payload));
      const store = new MetadataStore({ file: t.file });
      assert.doesNotThrow(() => store.load());
      assert.equal(store.get(NAME, sig), undefined);
    }
  } finally {
    t.cleanup();
  }
});

test("put 拒绝非法条目；写入的关键词是防御性拷贝", () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    const keywords = ["发微博"];
    store.put(variant(NAME, sig, "发布一条微博。", keywords));
    keywords.push("外部污染");
    assert.deepEqual(store.get(NAME, sig).cnKeywords, ["发微博"]);

    store.put({ name: NAME, signature: sig, cnSummary: "合法", cnKeywords: Array(60).fill("词") });
    assert.equal(store.get(NAME, sig).cnSummary, "发布一条微博。", "非法 put 不得覆盖已有合法条目");
    store.put({ name: "", signature: sig, cnSummary: "空名", cnKeywords: ["词"] });
    assert.equal(store.get("", sig), undefined);
    store.put({ name: NAME, signature: "bad", cnSummary: "坏签名", cnKeywords: ["词"] });
    assert.equal(store.get(NAME, "bad"), undefined);
  } finally {
    t.cleanup();
  }
});

// ============================================================
// Task 3：enKeywords 与 schema 敏感的缓存变体
// ============================================================

test("enKeywords 随 put/get/save/load 往返；入参与返回值都是防御性拷贝", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    const english = ["post weibo status", "publish a weibo update"];
    store.put(variant(NAME, sig, "发布微博", ["发微博"], { enKeywords: english }));
    english.push("外部污染");

    assert.deepEqual(store.get(NAME, sig), {
      cnSummary: "发布微博",
      cnKeywords: ["发微博"],
      enKeywords: ["post weibo status", "publish a weibo update"],
    }, "put 必须拷贝入参数组");

    const snapshot = store.get(NAME, sig);
    snapshot.enKeywords.push("污染");
    snapshot.cnKeywords.push("污染");
    assert.deepEqual(
      store.get(NAME, sig).enKeywords,
      ["post weibo status", "publish a weibo update"],
      "get 必须返回拷贝",
    );

    await store.save();
    assert.deepEqual(
      readDisk(t.file).tools[NAME].variants[sig].enKeywords,
      ["post weibo status", "publish a weibo update"],
      "enKeywords 必须落盘",
    );

    const reloaded = new MetadataStore({ file: t.file });
    reloaded.load();
    assert.deepEqual(reloaded.get(NAME, sig), {
      cnSummary: "发布微博",
      cnKeywords: ["发微博"],
      enKeywords: ["post weibo status", "publish a weibo update"],
    }, "load 必须读回 enKeywords");
    const roundTrip = reloaded.get(NAME, sig);
    roundTrip.enKeywords.push("污染");
    assert.deepEqual(
      reloaded.get(NAME, sig).enKeywords,
      ["post weibo status", "publish a weibo update"],
      "读回后仍必须是拷贝",
    );
  } finally {
    t.cleanup();
  }
});

test("旧缓存变体没有 enKeywords：仍可读，读出为空数组，兜底与落盘语义不变", async () => {
  const t = tempFile();
  try {
    const legacySig = metadataSignature(NAME, DESC);
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [legacySig]: {
            cnSummary: "旧摘要",
            cnKeywords: ["旧词", "发微博"],
            lastSeen: new Date(NOW).toISOString(),
          },
        },
      },
    }));

    const store = new MetadataStore({ file: t.file, now: () => NOW, logger: { warn: () => {} } });
    store.load();
    const expected = { cnSummary: "旧摘要", cnKeywords: ["旧词", "发微博"], enKeywords: [] };
    assert.deepEqual(store.get(NAME, legacySig), expected, "旧变体必须可读，enKeywords 归一为空数组");
    assert.deepEqual(store.getLatest(NAME), expected, "同名兜底同样不得因缺字段而失效");

    await store.save();
    assert.deepEqual(
      readDisk(t.file).tools[NAME].variants[legacySig].enKeywords,
      [],
      "缺字段的旧变体按统一形状写回，不产生非法条目",
    );
    const reloaded = new MetadataStore({ file: t.file });
    reloaded.load();
    assert.deepEqual(reloaded.get(NAME, legacySig).enKeywords, [], "写回后仍可读");
  } finally {
    t.cleanup();
  }
});

test("enKeywords 与 cnKeywords 同等校验：非数组/混入非字符串/NUL/超长/超量整条丢弃", () => {
  const t = tempFile();
  try {
    const goodSig = metadataSignature(NAME, DESC);
    const bad = {
      nullValue: null,
      notArray: "post weibo",
      mixed: ["post weibo", 7],
      nul: ["post\0weibo"],
      tooLong: ["x".repeat(41)],
      tooMany: Array.from({ length: 33 }, (_, i) => `keyword ${i}`),
    };
    const tools = {};
    for (const [label, enKeywords] of Object.entries(bad)) {
      const name = `bad_${label}`;
      tools[name] = {
        variants: { [metadataSignature(name, "x")]: diskVariant({ enKeywords }) },
      };
    }
    tools[NAME] = { variants: { [goodSig]: diskVariant() } };
    writeDisk(t.file, diskPayload(tools));

    const store = new MetadataStore({ file: t.file, now: () => NOW, logger: { warn: () => {} } });
    store.load();
    for (const label of Object.keys(bad)) {
      const name = `bad_${label}`;
      assert.equal(store.get(name, metadataSignature(name, "x")), undefined, `${label} 必须整条丢弃`);
    }
    assert.deepEqual(store.get(NAME, goodSig), {
      cnSummary: "发布一条微博。",
      cnKeywords: ["发微博", "发布微博"],
      enKeywords: [],
    }, "合法邻居不受影响");

    // put 使用同一套校验；空数组合法（表示本次没有英文同义词）。
    for (const [label, enKeywords] of Object.entries(bad)) {
      const name = `put_${label}`;
      store.put(variant(name, metadataSignature(name, "x"), "合法", ["词"], { enKeywords }));
      assert.equal(store.get(name, metadataSignature(name, "x")), undefined, `put ${label} 必须拒绝`);
    }
    store.put(variant("put_empty", metadataSignature("put_empty", "x"), "合法", ["词"], { enKeywords: [] }));
    assert.deepEqual(store.get("put_empty", metadataSignature("put_empty", "x")).enKeywords, []);
  } finally {
    t.cleanup();
  }
});

// ============================================================
// Step 4：并发保存、原子写入、磁盘合并、回收与工程裁决
// ============================================================

test("两个交错 save()：最终文件不丢任一实例写入的条目", async () => {
  const t = tempFile();
  try {
    const sigA = metadataSignature(NAME, DESC);
    const sigB = metadataSignature(NAME, "Send a direct message.");
    const otherName = "mcp__weibo__weibo_send_dm";
    const sigC = metadataSignature(otherName, "Send a direct message.");

    const storeA = new MetadataStore({ file: t.file, now: () => NOW });
    const storeB = new MetadataStore({ file: t.file, now: () => NOW });
    storeA.put(variant(NAME, sigA, "版本 A", ["发微博"]));
    storeB.put(variant(NAME, sigB, "版本 B", ["发私信"]));
    storeB.put(variant(otherName, sigC, "发送私信", ["发私信"]));

    // 不 await 第一个 Promise 就发起第二个，模拟两个后台批次交错结束。
    const first = storeA.save();
    const second = storeB.save();
    await Promise.all([first, second]);

    const disk = readDisk(t.file);
    assert.equal(disk.version, 1);
    assert.equal(disk.tools[NAME].variants[sigA].cnSummary, "版本 A");
    assert.equal(disk.tools[NAME].variants[sigB].cnSummary, "版本 B");
    assert.equal(disk.tools[otherName].variants[sigC].cnSummary, "发送私信");

    const reread = new MetadataStore({ file: t.file });
    reread.load();
    assert.equal(reread.get(NAME, sigA).cnSummary, "版本 A");
    assert.equal(reread.get(NAME, sigB).cnSummary, "版本 B");
    assert.equal(reread.get(otherName, sigC).cnSummary, "发送私信");
  } finally {
    t.cleanup();
  }
});

test("save() 前重读磁盘：预存变体与本实例新变体合并，不整文件覆盖", async () => {
  const t = tempFile();
  try {
    const existingSig = metadataSignature(NAME, "Delete a status.");
    const freshSig = metadataSignature(NAME, DESC);
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [existingSig]: diskVariant({ cnSummary: "预存变体", cnKeywords: ["删微博"] }) } },
    }));

    // 注意：不调用 load()，模拟本实例只知道自己刚生成的条目。
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.put(variant(NAME, freshSig, "新生成变体", ["发微博"]));
    await store.save();

    const disk = readDisk(t.file);
    assert.equal(disk.tools[NAME].variants[existingSig].cnSummary, "预存变体", "磁盘预存条目不得丢失");
    assert.equal(disk.tools[NAME].variants[freshSig].cnSummary, "新生成变体");
    assert.equal(store.get(NAME, existingSig).cnSummary, "预存变体", "合并结果也进入内存");
  } finally {
    t.cleanup();
  }
});

test("写盘使用同目录唯一临时文件 + 原子 rename，且不残留 .tmp 文件", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    const originalRename = fs.promises.rename;
    const renames = [];
    fs.promises.rename = async (from, to) => {
      renames.push({ from, to });
      return originalRename(from, to);
    };
    try {
      const store = new MetadataStore({ file: t.file, now: () => NOW });
      store.put(variant(NAME, sig));
      await store.save();
    } finally {
      fs.promises.rename = originalRename;
    }

    assert.equal(renames.length, 1);
    assert.equal(renames[0].to, t.file);
    assert.equal(path.dirname(renames[0].from), path.dirname(t.file), "临时文件必须与目标同目录");
    assert.match(path.basename(renames[0].from), /\.tmp$/);
    assert.notEqual(renames[0].from, t.file);
    assert.deepEqual(
      fs.readdirSync(path.dirname(t.file)).filter((entry) => entry.endsWith(".tmp")),
      [],
    );
    assert.deepEqual(readDisk(t.file).tools[NAME].variants[sig].cnKeywords, ["发微博", "发布微博"]);
  } finally {
    t.cleanup();
  }
});

test("rename 失败时 save 不 reject、不残留临时文件，内存结果仍可用", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    const warnings = [];
    const originalRename = fs.promises.rename;
    let observedTmp = null;
    fs.promises.rename = async (from) => {
      observedTmp = from;
      throw Object.assign(new Error("rename EIO"), { code: "EIO" });
    };
    let store;
    try {
      store = new MetadataStore({ file: t.file, now: () => NOW, logger: { warn: (m) => warnings.push(String(m)) } });
      store.put(variant(NAME, sig));
      await assert.doesNotReject(store.save());
    } finally {
      fs.promises.rename = originalRename;
    }
    assert.deepEqual(store.get(NAME, sig), { cnSummary: "发布一条微博。", cnKeywords: ["发微博", "发布微博"], enKeywords: [] });
    assert.ok(warnings.some((m) => m.includes("写入元数据缓存失败")));
    assert.equal(fs.existsSync(observedTmp), false, "失败后临时文件必须清理");
  } finally {
    t.cleanup();
  }
});

test("30 天边界：恰好 30 天不回收，超过 30 天才回收", () => {
  const t = tempFile();
  try {
    const boundarySig = metadataSignature(NAME, "Exactly 30 days.");
    const staleSig = metadataSignature(NAME, "Over 30 days.");
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [boundarySig]: diskVariant({ lastSeen: new Date(NOW - 30 * DAY).toISOString() }),
          [staleSig]: diskVariant({ lastSeen: new Date(NOW - 30 * DAY - 1).toISOString() }),
        },
      },
    }));
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.load();
    assert.equal(store.prune(), 1, "只有超过 30 天的条目被回收");
    assert.ok(store.get(NAME, boundarySig), "恰好 30 天的变体仍可用");
    assert.equal(store.get(NAME, staleSig), undefined);
  } finally {
    t.cleanup();
  }
});

// ============================================================
// 审查修复回归：正确性优先于复杂机制
// ============================================================

test("审查 Critical：新进程 load 陈旧条目后 get 不得刷新 lastSeen，prune 必须回收且 save 不写回", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    const stale = new Date(NOW - 40 * DAY).toISOString();
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: stale }) } },
    }));

    // 模拟新进程：只 load()、get() 一次、prune()，从不 put()。
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.load();
    assert.ok(store.get(NAME, sig), "get 仍可返回内容（不静默隐藏）");
    assert.equal(store.prune(), 1, "get 不得把 40 天旧条目的 lastSeen 刷新成 now");
    assert.equal(store.get(NAME, sig), undefined);

    await store.save();
    assert.equal(readDisk(t.file).tools[NAME], undefined, "陈旧条目不得被 save 持久化复活");

    const fresh = new MetadataStore({ file: t.file, now: () => NOW });
    fresh.load();
    assert.equal(fresh.get(NAME, sig), undefined, "新进程重新加载也应视为空缓存");
  } finally {
    t.cleanup();
  }
});

test("审查 Important：同名第 65 个变体 put 后仍可 get，且 save/load 不静默丢弃合法数据", async () => {
  const t = tempFile();
  try {
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    const signatures = Array.from({ length: 65 }, (_, i) => metadataSignature(NAME, `描述 ${i}`));
    for (const [i, sig] of signatures.entries()) {
      store.put(variant(NAME, sig, `摘要 ${i}`, [`词${i}`]));
      assert.equal(store.get(NAME, sig).cnSummary, `摘要 ${i}`, `第 ${i + 1} 个 put 必须立即可读`);
    }
    await store.save();
    const onDisk = readDisk(t.file).tools[NAME].variants;
    assert.equal(Object.keys(onDisk).length, 65);
    for (const sig of signatures) assert.ok(onDisk[sig], "磁盘不得静默丢弃任一变体");

    const reloaded = new MetadataStore({ file: t.file, now: () => NOW });
    reloaded.load();
    for (const [i, sig] of signatures.entries()) {
      assert.equal(reloaded.get(NAME, sig).cnSummary, `摘要 ${i}`, `load 后第 ${i + 1} 个变体仍可读`);
    }
  } finally {
    t.cleanup();
  }
});

test("审查 Important（容量）：超过 10000 个工具的合法条目不得被 load 静默截断", () => {
  const t = tempFile();
  try {
    const tools = {};
    const names = [];
    for (let i = 0; i < 10_005; i += 1) {
      const name = `tool_${i}`;
      names.push(name);
      tools[name] = { variants: { [metadataSignature(name, "desc")]: diskVariant() } };
    }
    writeDisk(t.file, diskPayload(tools));
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.load();
    for (const name of names) {
      assert.equal(store.get(name, metadataSignature(name, "desc")).cnSummary, "发布一条微博。", `${name} 不得被静默丢弃`);
    }
  } finally {
    t.cleanup();
  }
});

test("审查 Important：tombstone 记录条目版本，不得删除另一实例在 prune 前确认的新结果", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    let clock = NOW;
    const stale = new Date(NOW - 40 * DAY).toISOString();
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: stale }) } },
    }));

    const oldStore = new MetadataStore({ file: t.file, now: () => clock });
    oldStore.load(); // 旧实例只见过 stale 版本

    // 另一实例在旧实例 prune 之前用更晚的 lastSeen 重新确认同名同签名。
    const freshAt = NOW + 10 * 60 * 1000;
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [sig]: diskVariant({ cnSummary: "另一实例新结果", cnKeywords: ["新词条"], lastSeen: new Date(freshAt).toISOString() }),
        },
      },
    }));

    clock = NOW + DAY;
    assert.equal(oldStore.prune(), 1, "旧实例按自己见过的 stale 版本回收");
    await oldStore.save(); // 合并必须接受不同的新版本，而不是按 prune 时间抹掉

    const onDisk = readDisk(t.file).tools[NAME].variants[sig];
    assert.equal(onDisk.cnSummary, "另一实例新结果", "prune 前的另一实例新结果不得被删除");
    assert.equal(onDisk.lastSeen, new Date(freshAt).toISOString());
    assert.equal(oldStore.get(NAME, sig).cnSummary, "另一实例新结果");

    // 反过来：磁盘仍是被 prune 的同一 stale 版本时，不得复活。
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: stale }) } },
    }));
    const replayStore = new MetadataStore({ file: t.file, now: () => clock });
    replayStore.load();
    assert.equal(replayStore.prune(), 1);
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: stale }) } },
    }));
    await replayStore.save();
    assert.equal(readDisk(t.file).tools[NAME], undefined, "同一 stale 版本仍不得复活");
  } finally {
    t.cleanup();
  }
});

test("审查 Minor：get 只刷新未过期条目的 lastSeen", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    let clock = NOW;
    const recent = new Date(NOW - 29 * DAY).toISOString();
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: recent }) } },
    }));
    const store = new MetadataStore({ file: t.file, now: () => clock });
    store.load();
    clock += DAY;
    store.get(NAME, sig);
    await store.save();
    assert.equal(readDisk(t.file).tools[NAME].variants[sig].lastSeen, new Date(NOW + DAY).toISOString());
    clock += 30 * DAY;
    assert.equal(store.prune(), 0, "活跃变体因 get 刷新而继续存活");
  } finally {
    t.cleanup();
  }
});

test("get 命中刷新 lastSeen：30 天后仍在用的变体不被回收，并持久化刷新后的时间", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    let clock = NOW;
    const stale = new Date(NOW - 5 * DAY).toISOString();
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: stale }) } },
    }));
    const store = new MetadataStore({ file: t.file, now: () => clock });
    store.load();
    clock = NOW + 5 * DAY; // 此时条目已 10 天，仍存活
    store.get(NAME, sig); // 命中即「见过」，刷新 lastSeen
    await store.save();
    assert.notEqual(
      readDisk(t.file).tools[NAME].variants[sig].lastSeen,
      stale,
      "get 命中必须刷新 lastSeen 并由后续 save 持久化",
    );
    clock += 26 * DAY;
    assert.equal(store.prune(), 0, "活跃变体不得回收");
    assert.ok(store.get(NAME, sig));
  } finally {
    t.cleanup();
  }
});

test("未来 lastSeen（时钟漂移）钳制到 now，不会让条目永久无法回收", () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    let clock = NOW;
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: new Date(NOW + 365 * DAY).toISOString() }) } },
    }));
    const store = new MetadataStore({ file: t.file, now: () => clock });
    store.load();
    clock = NOW + 31 * DAY;
    assert.equal(store.prune(), 1);
    assert.equal(store.get(NAME, sig), undefined);
  } finally {
    t.cleanup();
  }
});

test("工程裁决：prune() 掉的条目不得被后续 save() 的磁盘合并复活", async () => {
  const t = tempFile();
  try {
    const oldSig = metadataSignature(NAME, "Deleted long ago.");
    const freshSig = metadataSignature(NAME, DESC);
    const otherName = "mcp__weibo__weibo_send_dm";
    const otherSig = metadataSignature(otherName, "Send a direct message.");
    let clock = NOW;

    // 磁盘上既有陈旧变体，也有另一实例刚写的新鲜变体。
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [oldSig]: diskVariant({ cnSummary: "陈旧变体", cnKeywords: ["删微博"], lastSeen: new Date(NOW - 40 * DAY).toISOString() }),
          [otherSig]: diskVariant({ cnSummary: "外部新变体", cnKeywords: ["发私信"] }),
        },
      },
      [otherName]: { variants: { [otherSig]: diskVariant({ cnSummary: "另一个工具", cnKeywords: ["发私信"] }) } },
    }));

    const store = new MetadataStore({ file: t.file, now: () => clock });
    store.load();
    clock = NOW + DAY;
    assert.equal(store.prune(), 1, "只回收陈旧变体");
    assert.equal(store.get(NAME, oldSig), undefined);
    store.put(variant(NAME, freshSig, "本实例新生成", ["发微博"]));

    // 保存前即使磁盘在 load 之后又被别的实例改写，陈旧变体也不得回来。
    const diskAfterPrune = readDisk(t.file);
    diskAfterPrune.tools[NAME].variants[oldSig] = diskVariant({
      cnSummary: "并发实例重新写回的陈旧变体",
      cnKeywords: ["删微博"],
      lastSeen: new Date(NOW - 40 * DAY).toISOString(),
    });
    diskAfterPrune.tools[NAME].variants[freshSig] = diskVariant({ cnSummary: "并发实例新变体", cnKeywords: ["并发"] });
    writeDisk(t.file, diskAfterPrune);

    await store.save();
    const final = readDisk(t.file);
    assert.equal(final.tools[NAME].variants[oldSig], undefined, "prune 过的条目不得复活");
    assert.equal(final.tools[NAME].variants[freshSig].cnSummary, "本实例新生成", "本实例已确认变更优先");
    assert.equal(final.tools[otherName].variants[otherSig].cnSummary, "另一个工具", "其他工具条目不得丢失");

    const reread = new MetadataStore({ file: t.file });
    reread.load();
    assert.equal(reread.get(NAME, oldSig), undefined, "重新加载也不得出现陈旧变体");
    assert.equal(reread.get(NAME, freshSig).cnSummary, "本实例新生成");
  } finally {
    t.cleanup();
  }
});

test("工程裁决补充：重复 save() 仍不复活；合法 put 可显式重建同名同签名", async () => {
  const t = tempFile();
  try {
    const oldSig = metadataSignature(NAME, "Deleted long ago.");
    let clock = NOW;
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [oldSig]: diskVariant({ lastSeen: new Date(NOW - 40 * DAY).toISOString() }) } },
    }));
    const store = new MetadataStore({ file: t.file, now: () => clock });
    store.load();
    clock = NOW + DAY;
    assert.equal(store.prune(), 1);
    await store.save();
    await store.save();
    assert.equal(readDisk(t.file).tools[NAME], undefined);

    // 重新生成是预期行为：put 清除该签名墓碑后可以再次落盘。
    store.put(variant(NAME, oldSig, "重新生成", ["发微博"]));
    await store.save();
    assert.equal(readDisk(t.file).tools[NAME].variants[oldSig].cnSummary, "重新生成");
  } finally {
    t.cleanup();
  }
});

test("工程裁决补充：磁盘上后来被重新确认的同签名新结果仍可合并", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, "Deleted long ago.");
    let clock = NOW;
    writeDisk(t.file, diskPayload({
      [NAME]: { variants: { [sig]: diskVariant({ lastSeen: new Date(NOW - 40 * DAY).toISOString() }) } },
    }));
    const store = new MetadataStore({ file: t.file, now: () => clock });
    store.load();
    clock = NOW + DAY;
    assert.equal(store.prune(), 1);

    // 另一实例在回收发生之前（lastSeen 早于 prune 时刻）明确重新确认同名同签名：
    // 这是不同版本，不是陈旧条目复活；按「prune 时间」比较的墓碑会错误地删掉它。
    const refreshedAt = NOW + 10 * 60 * 1000; // < clock = NOW + DAY
    clock = NOW + DAY;
    const refresh = readDisk(t.file);
    refresh.tools[NAME].variants[sig] = diskVariant({
      cnSummary: "其他实例新生成",
      cnKeywords: ["新词条"],
      lastSeen: new Date(refreshedAt).toISOString(),
    });
    writeDisk(t.file, refresh);
    await store.save();

    assert.equal(readDisk(t.file).tools[NAME].variants[sig].cnSummary, "其他实例新生成");
    assert.equal(store.get(NAME, sig).cnSummary, "其他实例新生成");
  } finally {
    t.cleanup();
  }
});

test("磁盘损坏时 save 按内存快照覆盖并记录告警，不破坏内存结果", async () => {
  const t = tempFile();
  try {
    const sig = metadataSignature(NAME, DESC);
    const warnings = [];
    writeDisk(t.file, "{ broken json");
    const store = new MetadataStore({ file: t.file, now: () => NOW, logger: { warn: (m) => warnings.push(String(m)) } });
    store.put(variant(NAME, sig));
    await assert.doesNotReject(store.save());
    assert.equal(readDisk(t.file).tools[NAME].variants[sig].cnSummary, "发布一条微博。");
    assert.ok(warnings.some((m) => m.includes("损坏")));
    assert.ok(store.get(NAME, sig));
  } finally {
    t.cleanup();
  }
});

// ============================================================
// Task 3：同名最近词表临时兜底（getLatest）
// ============================================================

test("getLatest 返回同名 lastSeen 最新的变体（防御性拷贝）；不存在或非法名字返回 undefined", () => {
  const t = tempFile();
  try {
    const sigA = metadataSignature(NAME, DESC);
    const sigB = metadataSignature(NAME, "Send a direct message.");
    assert.notEqual(sigA, sigB);
    // 两条规则必须给出不同结果，但不依赖哈希的字面序：先按实际字典序确定
    // 哪个签名更大，再让「lastSeen 较新者」恰好是字典序更大者。若实现只比
    // 签名字典序，就会错选旧变体。
    const sigLow = sigA < sigB ? sigA : sigB;
    const sigHigh = sigA < sigB ? sigB : sigA;
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [sigLow]: diskVariant({
            cnSummary: "旧变体",
            cnKeywords: ["旧词"],
            lastSeen: new Date(NOW - DAY).toISOString(),
          }),
          [sigHigh]: diskVariant({ cnSummary: "新变体", cnKeywords: ["新词"] }),
        },
      },
    }));
    const store = new MetadataStore({ file: t.file });
    store.load();

    assert.deepEqual(store.getLatest(NAME), { cnSummary: "新变体", cnKeywords: ["新词"], enKeywords: [] },
      "getLatest 必须按 lastSeen 选最新变体，而非签名字典序");

    // 防御性拷贝：调用方改动不得污染内存。
    const snapshot = store.getLatest(NAME);
    snapshot.cnKeywords.push("污染");
    snapshot.cnSummary = "污染";
    snapshot.enKeywords.push("污染");
    assert.deepEqual(store.getLatest(NAME), { cnSummary: "新变体", cnKeywords: ["新词"], enKeywords: [] });

    assert.equal(store.getLatest("no_such_tool"), undefined, "不存在的工具返回 undefined");
    assert.equal(store.getLatest(""), undefined, "空名字非法");
    assert.equal(store.getLatest(null), undefined, "非字符串非法");
    assert.equal(store.getLatest("a\0b"), undefined, "含 NUL 名字非法");
    assert.equal(store.getLatest("x".repeat(201)), undefined, "超长名字非法");
  } finally {
    t.cleanup();
  }
});

test("getLatest：lastSeen 较新但签名字典序更小的变体必须胜出（两种规则分歧即 RED）", () => {
  const t = tempFile();
  try {
    const sigA = metadataSignature(NAME, DESC);
    const sigB = metadataSignature(NAME, "Send a direct message.");
    assert.notEqual(sigA, sigB);
    // 反向 fixture：lastSeen 最新的变体拥有字典序**最小**的签名。
    // 「比 lastSeen」选时间最新者；「比签名字典序」选另一条——只有正确实现才通过。
    const sigLow = sigA < sigB ? sigA : sigB;
    const sigHigh = sigA < sigB ? sigB : sigA;
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [sigLow]: diskVariant({ cnSummary: "时间最新", cnKeywords: ["新词"], lastSeen: new Date(NOW).toISOString() }),
          [sigHigh]: diskVariant({ cnSummary: "字典序最大", cnKeywords: ["旧词"], lastSeen: new Date(NOW - 10 * DAY).toISOString() }),
        },
      },
    }));
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.load();
    assert.deepEqual(store.getLatest(NAME), { cnSummary: "时间最新", cnKeywords: ["新词"], enKeywords: [] },
      "lastSeen 最新者必须胜出，即使其签名字典序最小");
  } finally {
    t.cleanup();
  }
});

test("getLatest 不刷新任何 lastSeen；并列时确定性；过期回收语义不变且陈旧变体仍可兜底", async () => {
  const t = tempFile();
  try {
    const sigA = metadataSignature(NAME, DESC);
    const sigB = metadataSignature(NAME, "Send a direct message.");
    // 40 天前：load 仍保留（陈旧元数据可用于检索增强），getLatest 可兜底，
    // 但绝不能刷新时间，prune 照常回收。
    const tie = new Date(NOW - 40 * DAY).toISOString();
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [sigB]: diskVariant({ cnSummary: "变体 B", cnKeywords: ["词B"], lastSeen: tie }),
          [sigA]: diskVariant({ cnSummary: "变体 A", cnKeywords: ["词A"], lastSeen: tie }),
        },
      },
    }));
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.load();

    const first = store.getLatest(NAME);
    const second = store.getLatest(NAME);
    assert.deepEqual(first, second, "并列（lastSeen 相同）时结果必须确定");
    // 并列按签名十六进制字典序取较大者；测试按同一规则推算期望值。
    const expectedSummary = sigA > sigB ? "变体 A" : "变体 B";
    const expectedKeywords = sigA > sigB ? ["词A"] : ["词B"];
    assert.deepEqual(first, { cnSummary: expectedSummary, cnKeywords: expectedKeywords, enKeywords: [] });

    // save() 串行链内含 prune：陈旧兜底变体不得被 save 写回磁盘，同时
    // save 内部的回收也把它们从内存清掉——这是既有回收语义，不是兜底刷新。
    await store.save();
    assert.equal(readDisk(t.file).tools[NAME], undefined, "陈旧兜底变体不得被 save 写回磁盘");

    assert.equal(store.prune(), 0, "save 内部已按同一过期规则回收（getLatest 从未刷新 lastSeen）");
    assert.equal(store.getLatest(NAME), undefined, "回收后无兜底可返回");

    await store.save();
    assert.equal(readDisk(t.file).tools[NAME], undefined, "prune 后 save 也不得复活陈旧兜底");
  } finally {
    t.cleanup();
  }
});

test("getLatest 命中并存变体后，save 持久化的是原 lastSeen 而非兜底时刻", async () => {
  const t = tempFile();
  try {
    const sigA = metadataSignature(NAME, DESC);
    const sigB = metadataSignature(NAME, "Send a direct message.");
    // 未过期的并列变体：兜底命中后 save 必须原样写回 tie，不得刷成 NOW。
    writeDisk(t.file, diskPayload({
      [NAME]: {
        variants: {
          [sigB]: diskVariant({ cnSummary: "变体 B", cnKeywords: ["词B"], lastSeen: new Date(NOW - DAY).toISOString() }),
          [sigA]: diskVariant({ cnSummary: "变体 A", cnKeywords: ["词A"], lastSeen: new Date(NOW - DAY).toISOString() }),
        },
      },
    }));
    const store = new MetadataStore({ file: t.file, now: () => NOW });
    store.load();
    store.getLatest(NAME);
    store.getLatest(NAME);
    await store.save();
    const disk = readDisk(t.file);
    const expected = new Date(NOW - DAY).toISOString();
    assert.equal(disk.tools[NAME].variants[sigA].lastSeen, expected, "getLatest 不得刷新变体 A 的 lastSeen");
    assert.equal(disk.tools[NAME].variants[sigB].lastSeen, expected, "getLatest 不得刷新变体 B 的 lastSeen");
    assert.equal(store.prune(), 0, "未过期变体不回收");
  } finally {
    t.cleanup();
  }
});
