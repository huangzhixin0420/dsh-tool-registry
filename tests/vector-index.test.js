/**
 * 工具向量索引缓存（VectorStore）与签名/文档文本的契约。
 *
 * 所有磁盘状态都在 `os.tmpdir()` 临时目录：不写真实 `~/.dsh`、不联网。
 * 时钟与内容全部可控，回收/合并/损坏数据都按确定性规则断言。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_VECTOR_DOCUMENT_LENGTH,
  VECTOR_CACHE_VERSION,
  VECTOR_PRUNE_AFTER_MS,
  VectorStore,
  vectorDocument,
  vectorSignature,
} from "../lib/vector-index.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T00:00:00.000Z");

/** 每个用例独立的临时目录。 */
function tempDir(label = "tr-vectors-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  return { dir, file: path.join(dir, "nested", "tool-vectors.json"), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function logger() {
  const warnings = [];
  return { warnings, warn: (line) => warnings.push(String(line)) };
}

/** 单位向量辅助。 */
function unit(values) {
  const norm = Math.hypot(...values);
  return values.map((value) => value / norm);
}

test("vectorSignature 确定性、64 位十六进制，且随模型/名称/描述/schema 变化", () => {
  assert.equal(vectorSignature("m", "read", "Read a file", "schema"), vectorSignature("m", "read", "Read a file", "schema"));
  assert.match(vectorSignature("m", "read", "Read a file"), /^[0-9a-f]{64}$/u);
  const baseline = vectorSignature("m", "read", "Read a file", "schema");
  assert.notEqual(vectorSignature("m2", "read", "Read a file", "schema"), baseline, "换模型必须换签名");
  assert.notEqual(vectorSignature("m", "write", "Read a file", "schema"), baseline, "换名称必须换签名");
  assert.notEqual(vectorSignature("m", "read", "Read two files", "schema"), baseline, "换描述必须换签名");
  assert.notEqual(vectorSignature("m", "read", "Read a file", "schema2"), baseline, "换 schema 必须换签名");
  // 空白/换行归一：仅空白变化不换签名。
  assert.equal(vectorSignature("m", "read", "  Read   a file \n", "schema"), baseline);
});

test("vectorSignature 对空值/非字符串/含 NUL 的输入不抛错且仍可区分", () => {
  assert.match(vectorSignature(undefined, undefined, undefined, undefined), /^[0-9a-f]{64}$/u);
  const first = vectorSignature("m", "a\0b", "c", "");
  const second = vectorSignature("m", "a", "b\0c", "");
  assert.notEqual(first, second, "用 \\0 做分隔符时输入域必须仍是单射（转义后不撞签名）");
});

test("vectorDocument 顺序固定为名称 → 描述 → schema 值锚点，锚点去重", () => {
  assert.equal(
    vectorDocument({ name: "pdf", description: "Convert docs", schemaValueAnchors: ["pdf", "csv", "pdf"] }),
    "pdf\nConvert docs\npdf, csv",
  );
  assert.equal(vectorDocument({ name: "only-name" }), "only-name");
  assert.equal(vectorDocument({ description: "desc only" }), "desc only");
  assert.equal(vectorDocument({}), "");
  assert.equal(vectorDocument(null), "");
  assert.equal(vectorDocument({ name: "x", schemaValueAnchors: "not-an-array" }), "x");
});

test("vectorDocument 截断到上限，不切开代理对", () => {
  const long = vectorDocument({ name: "n", description: "d".repeat(MAX_VECTOR_DOCUMENT_LENGTH * 2) });
  assert.ok(long.length <= MAX_VECTOR_DOCUMENT_LENGTH + 1, `实际长度 ${long.length}`);
  const emoji = vectorDocument({ name: "n", description: "😀".repeat(2000) });
  assert.ok(emoji.length <= MAX_VECTOR_DOCUMENT_LENGTH + 1);
  assert.ok(!emoji.endsWith("\ud83d"), "不得以孤立的高位代理结尾");
});

test("put/get 往返：返回防御性拷贝，签名不符不返回", () => {
  const { file, cleanup } = tempDir();
  const store = new VectorStore({ file, model: "m", now: () => NOW });
  const vector = unit([3, 4]);
  assert.equal(store.put({ name: "read", signature: vectorSignature("m", "read", "d"), vector }), true);
  const first = store.get("read", vectorSignature("m", "read", "d"));
  assert.deepEqual(first, vector);
  first[0] = 999;
  assert.deepEqual(store.get("read", vectorSignature("m", "read", "d")), vector, "get 必须返回拷贝");
  assert.equal(store.get("read", vectorSignature("m", "read", "new description")), undefined, "签名不符不得返回旧向量");
  assert.equal(store.get("missing", vectorSignature("m", "read", "d")), undefined);
  assert.equal(store.has("read", vectorSignature("m", "read", "d")), true);
  assert.equal(store.has("read", vectorSignature("m", "read", "d2")), false);
  cleanup();
});

test("put 拒绝非法条目：坏签名、坏名称、空/非数字/零长度向量", () => {
  const { file, cleanup } = tempDir();
  const log = logger();
  const store = new VectorStore({ file, model: "m", logger: log, now: () => NOW });
  assert.equal(store.put({ name: "read", signature: "not-hex", vector: [1, 0] }), false);
  assert.equal(store.put({ name: "", signature: vectorSignature("m", "x", ""), vector: [1, 0] }), false);
  assert.equal(store.put({ name: "a", signature: vectorSignature("m", "a", ""), vector: [] }), false);
  assert.equal(store.put({ name: "a", signature: vectorSignature("m", "a", ""), vector: [1, Number.NaN] }), false);
  assert.equal(store.size(), 0);
  assert.ok(log.warnings.length >= 1, "非法向量必须有告警");
  cleanup();
});

test("维度由第一条向量确定，不一致的写入被拒绝", () => {
  const { file, cleanup } = tempDir();
  const log = logger();
  const store = new VectorStore({ file, model: "m", logger: log, now: () => NOW });
  store.put({ name: "a", signature: vectorSignature("m", "a", ""), vector: [1, 0] });
  assert.equal(store.dimension, 2);
  assert.equal(store.put({ name: "b", signature: vectorSignature("m", "b", ""), vector: [1, 0, 0] }), false);
  assert.ok(log.warnings.some((line) => line.includes("维度")));
  cleanup();
});

test("save/load 往返：磁盘结构含 version/model/dim，模型一致可回读", async () => {
  const { file, cleanup } = tempDir();
  const store = new VectorStore({ file, model: "m", now: () => NOW });
  store.put({ name: "read", signature: vectorSignature("m", "read", "d"), vector: unit([3, 4]) });
  store.put({ name: "write", signature: vectorSignature("m", "write", "d"), vector: unit([0, 1]) });
  await store.save();
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(disk.version, VECTOR_CACHE_VERSION);
  assert.equal(disk.model, "m");
  assert.equal(disk.dim, 2);
  assert.deepEqual(Object.keys(disk.tools).sort(), ["read", "write"]);
  assert.equal(disk.tools.read.vector.length, 2);
  assert.ok(typeof disk.tools.read.lastSeen === "string");

  const loaded = new VectorStore({ file, model: "m", now: () => NOW });
  loaded.load();
  assert.equal(loaded.size(), 2);
  assert.deepEqual(loaded.get("read", vectorSignature("m", "read", "d")), unit([3, 4]));
  cleanup();
});

test("换模型后整份缓存作废（跨模型相似度没有意义）", () => {
  const { file, cleanup } = tempDir();
  const store = new VectorStore({ file, model: "m1", now: () => NOW });
  store.put({ name: "read", signature: vectorSignature("m1", "read", "d"), vector: [1, 0] });
  return store.save().then(() => {
    const log = logger();
    const other = new VectorStore({ file, model: "m2", logger: log, now: () => NOW });
    other.load();
    assert.equal(other.size(), 0, "模型不符必须整体作废");
    assert.ok(log.warnings.some((line) => line.includes("模型")));
    cleanup();
  });
});

test("损坏/版本不符的磁盘文件按空索引启动并告警，不抛错", () => {
  const { dir, file, cleanup } = tempDir();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{not json");
  const log = logger();
  const store = new VectorStore({ file, model: "m", logger: log, now: () => NOW });
  store.load();
  assert.equal(store.size(), 0);
  assert.equal(log.warnings.length, 1);

  fs.writeFileSync(file, JSON.stringify({ version: 999, model: "m", dim: 2, tools: {} }));
  const log2 = logger();
  new VectorStore({ file, model: "m", logger: log2, now: () => NOW }).load();
  assert.equal(log2.warnings.length, 1);

  // 文件不存在：静默（首次启动的正常状态）。
  const log3 = logger();
  const missing = new VectorStore({ file: path.join(dir, "absent.json"), model: "m", logger: log3, now: () => NOW });
  missing.load();
  assert.equal(log3.warnings.length, 0);
  cleanup();
});

test("磁盘坏条目被逐条丢弃，好条目保留（含 __proto__ 名称）", () => {
  const { dir, file, cleanup } = tempDir();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lastSeen = new Date(NOW).toISOString();
  const tools = {
    good: { signature: vectorSignature("m", "good", ""), vector: [1, 0], lastSeen },
    badSignature: { signature: "nope", vector: [1, 0], lastSeen },
    badVector: { signature: vectorSignature("m", "badVector", ""), vector: [1], lastSeen },
    badTime: { signature: vectorSignature("m", "badTime", ""), vector: [1, 0], lastSeen: "not-a-date" },
  };
  // 用 defineProperty 才能给普通对象加一个名为 "__proto__" 的自有属性
  // （字面量与 Object.assign 都会走原型 setter）。
  Object.defineProperty(tools, "__proto__", {
    value: { signature: vectorSignature("m", "proto", ""), vector: [1, 0], lastSeen },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  fs.writeFileSync(file, JSON.stringify({ version: VECTOR_CACHE_VERSION, model: "m", dim: 2, tools }));
  const store = new VectorStore({ file, model: "m", now: () => NOW });
  store.load();
  assert.equal(store.size(), 2, "好条目 + __proto__ 条目应保留（内部用 Map，不污染原型）");
  assert.ok(store.has("good", vectorSignature("m", "good", "")));
  assert.equal(store.has("badSignature", "nope"), false);
  assert.equal(Object.prototype.signature, undefined, "不得污染对象原型");
  cleanup();
});

test("30 天回收：get 只给存活条目续命，prune 删除过期条目", () => {
  let now = NOW;
  const { file, cleanup } = tempDir();
  const store = new VectorStore({ file, model: "m", now: () => now });
  store.put({ name: "fresh", signature: vectorSignature("m", "fresh", ""), vector: [1, 0] });
  now += VECTOR_PRUNE_AFTER_MS - DAY;
  store.get("fresh", vectorSignature("m", "fresh", "")); // 续命到 now
  now += 2 * DAY;
  assert.equal(store.prune(), 0, "刚续命的条目仍存活");
  now += VECTOR_PRUNE_AFTER_MS + DAY;
  assert.equal(store.prune(), 1, "超过 30 天必须回收");
  assert.equal(store.size(), 0);
  cleanup();
});

test("save 合并另一实例写入的条目，不整文件覆盖丢数据", async () => {
  const { file, cleanup } = tempDir();
  const first = new VectorStore({ file, model: "m", now: () => NOW });
  const second = new VectorStore({ file, model: "m", now: () => NOW });
  first.put({ name: "one", signature: vectorSignature("m", "one", ""), vector: [1, 0] });
  await first.save();
  second.put({ name: "two", signature: vectorSignature("m", "two", ""), vector: [0, 1] });
  await second.save();
  const reloaded = new VectorStore({ file, model: "m", now: () => NOW });
  reloaded.load();
  assert.equal(reloaded.size(), 2, "两次保存必须合并磁盘条目");
  assert.ok(reloaded.has("one", vectorSignature("m", "one", "")));
  assert.ok(reloaded.has("two", vectorSignature("m", "two", "")));
  cleanup();
});

test("save 永不 reject：父路径是不可写文件时只告警，内存索引仍可用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tr-vectors-bad-"));
  const blocker = path.join(dir, "blocker");
  fs.writeFileSync(blocker, "x");
  const log = logger();
  const store = new VectorStore({ file: path.join(blocker, "nested", "tool-vectors.json"), model: "m", logger: log, now: () => NOW });
  store.put({ name: "a", signature: vectorSignature("m", "a", ""), vector: [1, 0] });
  await store.save();
  assert.ok(log.warnings.length >= 1, "写盘失败必须告警");
  assert.equal(store.size(), 1, "内存索引不受写盘失败影响");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("并发 save 按文件串行化，全部完成且内容完整", async () => {
  const { file, cleanup } = tempDir();
  const store = new VectorStore({ file, model: "m", now: () => NOW });
  store.put({ name: "a", signature: vectorSignature("m", "a", ""), vector: [1, 0] });
  const saving = [store.save(), store.save(), store.save()];
  await Promise.all(saving);
  const reloaded = new VectorStore({ file, model: "m", now: () => NOW });
  reloaded.load();
  assert.equal(reloaded.size(), 1);
  cleanup();
});

test("values() 按名称升序返回拷贝，clear() 清空内存", () => {
  const { file, cleanup } = tempDir();
  const store = new VectorStore({ file, model: "m", now: () => NOW });
  store.put({ name: "zeta", signature: vectorSignature("m", "zeta", ""), vector: [1, 0] });
  store.put({ name: "alpha", signature: vectorSignature("m", "alpha", ""), vector: [0, 1] });
  const values = store.values();
  assert.deepEqual(values.map((item) => item.name), ["alpha", "zeta"]);
  values[0].vector[0] = 42;
  assert.deepEqual(store.values()[0].vector, [0, 1], "values 必须返回拷贝");
  store.clear();
  assert.equal(store.size(), 0);
  assert.equal(store.dimension, 0);
  cleanup();
});
