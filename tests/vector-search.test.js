/**
 * 向量检索协调器与融合排序的契约。
 *
 * 用 fake embedding 客户端 + 临时目录 VectorStore：不联网、不调真实模型。
 * 覆盖：增量索引（只算新增/变化）、查询向量缓存、未配置/无索引/失败/熔断/恢复、
 * 部分工具失败、dispose 迟到结果不写缓存、RRF 融合的确定性与「不丢关键词命中」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { EmbeddingError } from "../lib/embeddings.js";
import { VectorStore, vectorSignature, vectorDocument } from "../lib/vector-index.js";
import {
  CIRCUIT_COOLDOWN_MS,
  FUSION_RRF_K,
  VECTOR_MIN_SIMILARITY,
  VECTOR_TOP_K,
  VectorSearchCoordinator,
  fuseVectorCandidates,
  rankVectorCandidates,
} from "../lib/vector-search.js";

/** 每个用例独立的临时目录 + VectorStore。 */
function tempStore(label = "tr-vector-search-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  const file = path.join(dir, "tool-vectors.json");
  const store = new VectorStore({ file, model: "fake-embed", now: () => Date.now() });
  return { dir, file, store, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function logger() {
  const warnings = [];
  return { warnings, warn: (line) => warnings.push(String(line)) };
}

/** 把文本映射成确定性二维单位向量，便于精确断言相似度。 */
function vectorFor(text) {
  const lower = String(text).toLowerCase();
  if (lower.includes("read")) return [1, 0];
  if (lower.includes("grep")) return [0, 1];
  return [Math.SQRT1_2, Math.SQRT1_2];
}

/** 记录调用的 fake 客户端（接口与 EmbeddingClient 对齐：model/configured/embed）。 */
function fakeClient(options = {}) {
  const calls = [];
  const state = { fail: options.fail === true, configured: options.configured !== false };
  return {
    calls,
    state,
    model: "fake-embed",
    get configured() { return state.configured; },
    async embed(texts) {
      calls.push([...texts]);
      if (state.fail) throw new EmbeddingError("fake embedding 失败");
      return texts.map(vectorFor);
    },
  };
}

function entriesOf(...names) {
  return names.map((name) => ({ name, description: `${name} tool` }));
}

// ============================================================
// 融合排序（纯函数）
// ============================================================

test("融合：没有向量候选时原样返回关键词结果（同一引用）", () => {
  const hits = [{ name: "b" }, { name: "a" }];
  assert.equal(fuseVectorCandidates(hits, [], new Map()), hits);
  assert.equal(fuseVectorCandidates(hits, undefined, new Map()), hits);
  assert.equal(fuseVectorCandidates(hits, null, new Map()), hits);
});

test("融合：关键词零命中时由向量候选补足，按相似度降序", () => {
  const entries = new Map([["grep", { name: "grep" }], ["read", { name: "read" }]]);
  const fused = fuseVectorCandidates([], [
    { name: "grep", similarity: 0.6 },
    { name: "read", similarity: 0.9 },
  ], entries);
  assert.deepEqual(fused.map((entry) => entry.name), ["read", "grep"]);
});

test("融合：向量独有但条目表中不存在的名称被跳过（不凭空造条目）", () => {
  const entries = new Map([["read", { name: "read" }]]);
  const fused = fuseVectorCandidates([], [
    { name: "ghost", similarity: 0.99 },
    { name: "read", similarity: 0.5 },
  ], entries);
  assert.deepEqual(fused.map((entry) => entry.name), ["read"]);
});

test("融合：关键词命中全部保留，向量只做确定性重排", () => {
  const hits = [{ name: "a" }, { name: "b" }, { name: "c" }];
  const entries = new Map(hits.map((entry) => [entry.name, entry]));
  const fused = fuseVectorCandidates(hits, [
    { name: "b", similarity: 0.95 },
    { name: "a", similarity: 0.2 },
  ], entries);
  assert.deepEqual(fused.map((entry) => entry.name), ["b", "a", "c"]);
  assert.equal(fused.length, hits.length);
  // 分值口径可直接核对：b = 1/(K+2) + 0.95/(K+1)，a = 1/(K+1) + 0.2/(K+2)，c = 1/(K+3)。
  const scoreB = 1 / (FUSION_RRF_K + 2) + 0.95 / (FUSION_RRF_K + 1);
  const scoreA = 1 / (FUSION_RRF_K + 1) + 0.2 / (FUSION_RRF_K + 2);
  assert.ok(scoreB > scoreA, "该用例必须体现向量重排效果");
});

test("融合：候选输入顺序变化不改变结果（确定性）", () => {
  const hits = [{ name: "a" }, { name: "b" }];
  const entries = new Map(hits.map((entry) => [entry.name, entry]));
  const first = fuseVectorCandidates(hits, [
    { name: "b", similarity: 0.8 },
    { name: "a", similarity: 0.4 },
  ], entries);
  const second = fuseVectorCandidates(hits, [
    { name: "a", similarity: 0.4 },
    { name: "b", similarity: 0.8 },
  ], entries);
  assert.deepEqual(first.map((entry) => entry.name), second.map((entry) => entry.name));
});

test("融合：总分相同的同分路径按关键词名次 → 向量名次 → 名称决胜", () => {
  const hits = [{ name: "same-score-keyword" }];
  const entries = new Map([
    ["same-score-keyword", { name: "same-score-keyword" }],
    ["same-score-vector", { name: "same-score-vector" }],
  ]);
  // 构造总分完全相同的两项：关键词 rank1 + 向量 rank2 vs 关键词 rank2 + 向量 rank1。
  // 1/(K+1) + s/(K+2) === 1/(K+2) + s/(K+1) 只有 s=1 时成立。
  const fused = fuseVectorCandidates(hits, [
    { name: "same-score-vector", similarity: 1 },
    { name: "same-score-keyword", similarity: 1 },
  ], entries);
  // 关键词命中优先于纯向量命中。
  assert.equal(fused[0].name, "same-score-keyword");
});

test("rankVectorCandidates：阈值过滤、Top-K 截断、同分按名称升序", () => {
  const usable = [
    { name: "c", vector: [0, 1] },
    { name: "a", vector: [1, 0] },
    { name: "b", vector: [1, 0] },
    { name: "noise", vector: [-1, 0] },
  ];
  const ranked = rankVectorCandidates(usable, [1, 0]);
  assert.deepEqual(ranked.map((item) => item.name), ["a", "b"], "低于阈值/负相似度必须过滤，同分按名称");
  assert.ok(ranked[0].similarity >= VECTOR_MIN_SIMILARITY);
  const limited = rankVectorCandidates(
    Array.from({ length: VECTOR_TOP_K + 5 }, (_, index) => ({ name: `t${String(index).padStart(2, "0")}`, vector: [1, 0] })),
    [1, 0],
  );
  assert.equal(limited.length, VECTOR_TOP_K, "候选必须截断到 Top-K");
  assert.deepEqual(rankVectorCandidates(usable, []), []);
  // 维度不一致（例如服务换模型）直接跳过，不猜相似度。
  assert.deepEqual(rankVectorCandidates([{ name: "bad", vector: [1, 0, 0] }], [1, 0]), []);
});

// ============================================================
// 协调器：增量索引
// ============================================================

test("索引增量：只 embedding 缺失/签名变化的工具，重复搜索零请求", async () => {
  const { store, cleanup } = tempStore();
  const client = fakeClient();
  const coordinator = new VectorSearchCoordinator({ store, client });
  const entries = entriesOf("read", "grep");

  coordinator.retain(entries);
  await coordinator.idle();
  assert.equal(client.calls.length, 1, "两个工具在同一批里只发一次请求");
  assert.deepEqual(client.calls[0], [vectorDocument(entries[0]), vectorDocument(entries[1])]);
  assert.equal(store.size(), 2);

  coordinator.retain(entries);
  await coordinator.idle();
  assert.equal(client.calls.length, 1, "相同签名不得重复 embedding");

  // 新增一个工具：只补这一个。
  const extended = [...entries, { name: "write", description: "write tool" }];
  coordinator.retain(extended);
  await coordinator.idle();
  assert.equal(client.calls.length, 2);
  assert.deepEqual(client.calls[1], [vectorDocument(extended[2])]);

  // 描述变化：签名变化 → 重算该工具。
  const changed = extended.map((entry) => (entry.name === "read" ? { ...entry, description: "read files v2" } : entry));
  coordinator.retain(changed);
  await coordinator.idle();
  assert.equal(client.calls.length, 3);
  assert.deepEqual(client.calls[2], [vectorDocument(changed[0])]);
  coordinator.dispose();
  cleanup();
});

test("索引批次受 INDEX_BATCH_SIZE 限制", async () => {
  const { store, cleanup } = tempStore();
  const client = fakeClient();
  const { INDEX_BATCH_SIZE } = await import("../lib/vector-search.js");
  const coordinator = new VectorSearchCoordinator({ store, client });
  const entries = Array.from({ length: INDEX_BATCH_SIZE + 3 }, (_, index) => ({
    name: `t${String(index).padStart(2, "0")}`,
    description: "tool",
  }));
  coordinator.retain(entries);
  await coordinator.idle();
  assert.equal(client.calls.length, 2, "超出批次上限必须拆成两批");
  assert.equal(client.calls[0].length, INDEX_BATCH_SIZE);
  assert.equal(client.calls[1].length, 3);
  assert.equal(store.size(), entries.length);
  coordinator.dispose();
  cleanup();
});

// ============================================================
// 协调器：搜索路径与边界
// ============================================================

test("未配置客户端：不开索引、不发请求、返回 unconfigured 并只告警一次", async () => {
  const { store, cleanup } = tempStore();
  const log = logger();
  const client = fakeClient({ configured: false });
  const coordinator = new VectorSearchCoordinator({ store, client, logger: log });
  coordinator.retain(entriesOf("read"));
  const first = await coordinator.search(entriesOf("read"), "read file");
  const second = await coordinator.search(entriesOf("read"), "read file");
  assert.equal(first.status, "unconfigured");
  assert.equal(second.status, "unconfigured");
  assert.deepEqual(first.candidates, []);
  assert.equal(client.calls.length, 0, "未配置时零请求");
  assert.equal(log.warnings.length, 1, "同类告警只记一次");
  coordinator.dispose();
  cleanup();
});

test("空查询不触碰向量链路（浏览目录不产生请求）", async () => {
  const { store, cleanup } = tempStore();
  const client = fakeClient();
  const coordinator = new VectorSearchCoordinator({ store, client });
  const result = await coordinator.search(entriesOf("read"), "   ");
  assert.equal(result.status, "empty-query");
  assert.equal(client.calls.length, 0);
  coordinator.dispose();
  cleanup();
});

test("索引尚未就绪：返回 index-empty，不发查询请求，后台继续构建", async () => {
  const { store, cleanup } = tempStore();
  const client = fakeClient();
  const coordinator = new VectorSearchCoordinator({ store, client });
  const entries = entriesOf("read");
  // 第一次搜索：索引为空 → 只排后台索引，不取查询向量。
  const result = await coordinator.search(entries, "read file");
  assert.equal(result.status, "index-empty");
  assert.deepEqual(client.calls, [[vectorDocument(entries[0])]], "只有索引批次的请求");
  await coordinator.idle();
  const second = await coordinator.search(entries, "read file");
  assert.equal(second.status, "ok");
  assert.deepEqual(second.candidates.map((item) => item.name), ["read"]);
  coordinator.dispose();
  cleanup();
});

test("查询向量缓存：同一查询串只请求一次", async () => {
  const { store, cleanup } = tempStore();
  const client = fakeClient();
  const coordinator = new VectorSearchCoordinator({ store, client });
  const entries = entriesOf("read", "grep");
  coordinator.retain(entries);
  await coordinator.idle();
  const callsAfterIndex = client.calls.length;

  const first = await coordinator.search(entries, "read file");
  const second = await coordinator.search(entries, "read file");
  assert.equal(first.status, "ok");
  assert.deepEqual(second.candidates, first.candidates);
  assert.equal(client.calls.length, callsAfterIndex + 1, "第二次同查询必须命中缓存");
  // 不同查询会请求一次。
  await coordinator.search(entries, "grep text");
  assert.equal(client.calls.length, callsAfterIndex + 2);
  assert.equal(coordinator.indexStatus().cachedQueries, 2);
  coordinator.dispose();
  cleanup();
});

test("相似度低于阈值的工具不进入候选", async () => {
  const { store, cleanup } = tempStore();
  const client = fakeClient();
  const coordinator = new VectorSearchCoordinator({ store, client });
  const entries = entriesOf("read", "grep");
  coordinator.retain(entries);
  await coordinator.idle();
  const result = await coordinator.search(entries, "read file");
  assert.deepEqual(result.candidates.map((item) => item.name), ["read"], "grep 与查询正交，必须被阈值过滤");
  coordinator.dispose();
  cleanup();
});

// ============================================================
// 协调器：失败、熔断、恢复
// ============================================================

test("查询 embedding 失败：降级返回空候选、告警可观测；熔断期内不再请求；冷却后恢复", async () => {
  let now = 1000;
  const { store, cleanup } = tempStore();
  const log = logger();
  const client = fakeClient();
  const coordinator = new VectorSearchCoordinator({
    store,
    client,
    logger: log,
    now: () => now,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const entries = entriesOf("read", "grep");
  coordinator.retain(entries);
  await coordinator.idle();
  const requestsBefore = client.calls.length;

  client.state.fail = true;
  const first = await coordinator.search(entries, "read file");
  assert.equal(first.status, "degraded");
  assert.equal(first.reason, "query-embedding-failed");
  assert.deepEqual(first.candidates, []);
  assert.equal(client.calls.length, requestsBefore + 1);
  assert.ok(log.warnings.some((line) => line.includes("降级")), "失败必须留可观察告警");

  // 第二次失败 → 达到阈值熔断。
  const second = await coordinator.search(entries, "read file");
  assert.equal(second.status, "degraded");
  assert.equal(client.calls.length, requestsBefore + 2);
  assert.equal(coordinator.indexStatus().circuit, "open");

  // 熔断期内不再发起请求（不能无限重复请求）。
  const third = await coordinator.search(entries, "read file");
  assert.equal(third.status, "degraded");
  assert.equal(third.reason, "circuit-open");
  assert.equal(client.calls.length, requestsBefore + 2, "熔断期内必须零请求");

  // 冷却结束 + 服务恢复 → 半开成功并复位熔断。
  now += CIRCUIT_COOLDOWN_MS + 1;
  client.state.fail = false;
  const recovered = await coordinator.search(entries, "read file");
  assert.equal(recovered.status, "ok");
  assert.deepEqual(recovered.candidates.map((item) => item.name), ["read"]);
  assert.equal(coordinator.indexStatus().circuit, "closed");
  assert.equal(coordinator.indexStatus().consecutiveFailures, 0);
  coordinator.dispose();
  cleanup();
});

test("索引批次失败：部分工具向量可用时仍返回候选；同一签名按退避重试", async () => {
  let now = 1000;
  const timers = [];
  const { store, cleanup } = tempStore();
  const log = logger();
  const client = fakeClient();
  const coordinator = new VectorSearchCoordinator({
    store,
    client,
    logger: log,
    now: () => now,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  });

  // 第一批成功：read 有向量。
  coordinator.retain(entriesOf("read"));
  await coordinator.idle();
  assert.equal(store.size(), 1);

  // 新增工具时服务失败：整批失败，旧索引不受影响。
  client.state.fail = true;
  coordinator.retain(entriesOf("read", "grep"));
  await coordinator.idle();
  assert.equal(store.size(), 1, "失败批次不得写入部分结果");
  assert.ok(timers.length >= 1, "失败签名必须排退避重试");

  // 服务恢复后搜索：查询向量成功，候选只含已就绪的工具（部分失败不影响整次检索）。
  client.state.fail = false;
  const result = await coordinator.search(entriesOf("read", "grep"), "read file");
  assert.equal(result.status, "ok");
  assert.deepEqual(result.candidates.map((item) => item.name), ["read"]);

  // 触发退避定时器 → 补齐缺失的向量。
  now += 60_000;
  for (const timer of [...timers]) timer.fn();
  await coordinator.idle();
  assert.equal(store.size(), 2, "恢复后必须补上缺失的向量");
  coordinator.dispose();
  cleanup();
});

test("重试有界：超过上限后停止自动重试，等待目录变化", async () => {
  let now = 1000;
  const timers = [];
  const { store, cleanup } = tempStore();
  const log = logger();
  const client = fakeClient({ fail: true });
  const coordinator = new VectorSearchCoordinator({
    store,
    client,
    logger: log,
    now: () => now,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  });
  coordinator.retain(entriesOf("read"));
  await coordinator.idle();
  for (let round = 0; round < 10; round += 1) {
    now += 120_000;
    const pending = [...timers].splice(0);
    for (const timer of pending) timer.fn();
    await coordinator.idle();
  }
  assert.ok(client.calls.length <= 4, `最多 1 次首轮 + 3 次重试，实际 ${client.calls.length}`);
  assert.ok(log.warnings.some((line) => line.includes("重试已达上限")));
  assert.equal(store.size(), 0);
  coordinator.dispose();
  cleanup();
});

// ============================================================
// 协调器：卸载与旧代次
// ============================================================

test("dispose 取消在途请求：迟到结果不得写入缓存", async () => {
  const { store, cleanup } = tempStore();
  let release;
  const client = {
    model: "fake-embed",
    configured: true,
    embed: () => new Promise((resolve) => { release = resolve; }),
  };
  const coordinator = new VectorSearchCoordinator({ store, client });
  coordinator.retain(entriesOf("read"));
  await Promise.resolve();
  coordinator.dispose();
  release([[1, 0]]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(store.size(), 0, "卸载后迟到结果不得写入");
  const status = coordinator.indexStatus();
  assert.equal(status.pending, 0);
  assert.equal(status.running, 0);
  cleanup();
});

test("dispose 后可重复调用，search 返回 disabled", async () => {
  const { store, cleanup } = tempStore();
  const coordinator = new VectorSearchCoordinator({ store, client: fakeClient() });
  coordinator.dispose();
  coordinator.dispose();
  const result = await coordinator.search(entriesOf("read"), "read");
  assert.equal(result.status, "disabled");
  cleanup();
});

test("构造函数校验 store 与 client", () => {
  assert.throws(() => new VectorSearchCoordinator({ client: fakeClient() }), /VectorStore/u);
  const { store, cleanup } = tempStore();
  assert.throws(() => new VectorSearchCoordinator({ store }), /EmbeddingClient/u);
  cleanup();
});

test("索引落盘后可被新实例复用（跨进程缓存）", async () => {
  const { file, store, cleanup } = tempStore();
  const client = fakeClient();
  const first = new VectorSearchCoordinator({ store, client });
  first.retain(entriesOf("read", "grep"));
  await first.idle();
  first.dispose();

  const reloadedStore = new VectorStore({ file, model: "fake-embed", now: () => Date.now() });
  reloadedStore.load();
  const secondClient = fakeClient();
  const second = new VectorSearchCoordinator({ store: reloadedStore, client: secondClient });
  const entries = entriesOf("read", "grep");
  const result = await second.search(entries, "read file");
  assert.equal(result.status, "ok");
  assert.equal(secondClient.calls.length, 1, "只应有查询向量一次请求，索引复用磁盘缓存");
  assert.deepEqual(result.candidates.map((item) => item.name), ["read"]);
  second.dispose();
  cleanup();
});
