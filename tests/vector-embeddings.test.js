/**
 * OpenAI 兼容 embeddings 客户端契约。
 *
 * 全部用 fake fetch：不联网、不依赖任何真实向量服务。覆盖请求形状、鉴权头、
 * 密钥来源优先级、响应校验（条数/下标/维度/零向量）、L2 归一、超时与取消、
 * 错误消息不含敏感信息。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { EmbeddingClient, EmbeddingError } from "../lib/embeddings.js";

/** 构造一个成功响应。 */
function okResponse(payload, status = 200) {
  return { ok: true, status, json: async () => payload };
}

/** 记录请求并返回给定响应的 fake fetch。 */
function recorder(response) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (typeof response === "function") return response(url, init);
    return response;
  };
  return { fetch, calls };
}

function client(overrides = {}) {
  return new EmbeddingClient({
    baseURL: "https://api.test/v1",
    model: "embed-model",
    fetch: overrides.fetch,
    ...overrides,
  });
}

test("未配置 baseURL 或 model 时 configured=false 且 embed 直接抛错（不发请求）", async () => {
  let calls = 0;
  const noBase = new EmbeddingClient({ model: "m", fetch: async () => { calls += 1; } });
  assert.equal(noBase.configured, false);
  await assert.rejects(() => noBase.embed(["x"]), (error) => {
    assert.ok(error instanceof EmbeddingError);
    assert.match(error.message, /未配置/u);
    return true;
  });
  const noModel = new EmbeddingClient({ baseURL: "https://api.test/v1", fetch: async () => { calls += 1; } });
  assert.equal(noModel.configured, false);
  await assert.rejects(() => noModel.embed(["x"]), EmbeddingError);
  assert.equal(calls, 0, "未配置不得发起请求");
});

test("请求形状：POST {baseURL}/embeddings，JSON body 为 {model,input}", async () => {
  const { fetch, calls } = recorder(okResponse({ data: [{ index: 0, embedding: [1, 0] }] }));
  const subject = client({ fetch });
  await subject.embed(["hello"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.test/v1/embeddings");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.equal(calls[0].init.headers.authorization, undefined, "没有密钥时不带鉴权头");
  assert.deepEqual(JSON.parse(calls[0].init.body), { model: "embed-model", input: ["hello"] });
  assert.ok(calls[0].init.signal, "必须带 AbortSignal");
});

test("baseURL 末尾斜杠不产生双斜杠", async () => {
  const { fetch, calls } = recorder(okResponse({ data: [{ index: 0, embedding: [1, 0] }] }));
  const subject = new EmbeddingClient({ baseURL: "https://api.test/v1///", model: "m", fetch });
  await subject.embed(["x"]);
  assert.equal(calls[0].url, "https://api.test/v1/embeddings");
});

test("字面密钥优先，按 Bearer 头发送", async () => {
  const { fetch, calls } = recorder(okResponse({ data: [{ index: 0, embedding: [1, 0] }] }));
  const subject = client({ fetch, apiKey: "sk-literal", apiKeyEnv: "EMBED_KEY", env: { EMBED_KEY: "env-key" } });
  await subject.embed(["x"]);
  assert.equal(calls[0].init.headers.authorization, "Bearer sk-literal");
});

test("密钥来源优先级：凭据服务 > 环境变量；凭据服务故障回落环境变量", async () => {
  const basic = { data: [{ index: 0, embedding: [1, 0] }] };

  const first = recorder(okResponse(basic));
  const withCredentials = client({
    fetch: first.fetch,
    apiKeyEnv: "EMBED_KEY",
    env: { EMBED_KEY: "env-key" },
    credentials: { resolve: async (ref) => (ref === "EMBED_KEY" ? { value: "vault-key" } : undefined) },
  });
  await withCredentials.embed(["x"]);
  assert.equal(first.calls[0].init.headers.authorization, "Bearer vault-key");

  const second = recorder(okResponse(basic));
  const brokenCredentials = client({
    fetch: second.fetch,
    apiKeyEnv: "EMBED_KEY",
    env: { EMBED_KEY: "env-key" },
    credentials: { resolve: async () => { throw new Error("vault down"); } },
  });
  await brokenCredentials.embed(["x"]);
  assert.equal(second.calls[0].init.headers.authorization, "Bearer env-key", "凭据服务故障必须回落环境变量");

  const third = recorder(okResponse(basic));
  const noKey = client({ fetch: third.fetch, apiKeyEnv: "EMBED_KEY", env: {}, credentials: undefined });
  await noKey.embed(["x"]);
  assert.equal(third.calls[0].init.headers.authorization, undefined, "没有密钥时不带鉴权头（本机服务常无需鉴权）");
});

test("响应按 index 对齐到请求顺序，并做 L2 归一", async () => {
  const payload = {
    data: [
      { index: 1, embedding: [0, 3] },
      { index: 0, embedding: [3, 4] },
    ],
  };
  const { fetch } = recorder(okResponse(payload));
  const subject = client({ fetch });
  const vectors = await subject.embed(["first", "second"]);
  assert.deepEqual(vectors, [[0.6, 0.8], [0, 1]]);
});

test("data 缺 index 时按数组位置对齐", async () => {
  const { fetch } = recorder(okResponse({ data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] }));
  const subject = client({ fetch });
  assert.deepEqual(await subject.embed(["a", "b"]), [[1, 0], [0, 1]]);
});

test("响应校验：条数、下标、重复下标、空向量、非数字、零向量、维度不一致都抛 EmbeddingError", async () => {
  const cases = [
    { payload: { data: [] }, label: "条数不足" },
    { payload: { data: [{ index: 0, embedding: [1] }] }, label: "条数不足（单条）" },
    { payload: { data: [{ index: 2, embedding: [1, 0] }] }, label: "下标越界" },
    { payload: { data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] }, label: "下标重复" },
    { payload: { data: [{ index: 0, embedding: [] }] }, label: "空向量" },
    { payload: { data: [{ index: 0, embedding: ["1", 0] }] }, label: "非数字分量" },
    { payload: { data: [{ index: 0, embedding: [Number.POSITIVE_INFINITY, 0] }] }, label: "非有限分量" },
    { payload: { data: [{ index: 0, embedding: [0, 0] }] }, label: "零向量" },
    { payload: { data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1, 0, 0] }] }, label: "维度不一致" },
    { payload: {}, label: "缺 data" },
    { payload: { data: "nope" }, label: "data 非数组" },
  ];
  for (const testCase of cases) {
    const input = testCase.label === "条数不足（单条）" ? ["a", "b"] : ["a", "b"];
    const { fetch } = recorder(okResponse(testCase.payload));
    const subject = client({ fetch });
    await assert.rejects(() => subject.embed(input), EmbeddingError, testCase.label);
  }
});

test("HTTP 非 2xx 抛 EmbeddingError 且只带状态码", async () => {
  const { fetch } = recorder({ ok: false, status: 401, json: async () => ({}) });
  const subject = client({ fetch });
  await assert.rejects(() => subject.embed(["x"]), (error) => {
    assert.ok(error instanceof EmbeddingError);
    assert.match(error.message, /HTTP 401/u);
    return true;
  });
});

test("响应不是合法 JSON 时抛 EmbeddingError", async () => {
  const { fetch } = recorder({ ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } });
  const subject = client({ fetch });
  await assert.rejects(() => subject.embed(["x"]), /合法 JSON/u);
});

test("输入非法：非数组、空数组、含空白文本都拒绝且不发请求", async () => {
  let calls = 0;
  const subject = client({ fetch: async () => { calls += 1; return okResponse({ data: [] }); } });
  await assert.rejects(() => subject.embed(undefined), EmbeddingError);
  await assert.rejects(() => subject.embed([]), EmbeddingError);
  await assert.rejects(() => subject.embed(["ok", "   "]), EmbeddingError);
  await assert.rejects(() => subject.embed([42]), EmbeddingError);
  assert.equal(calls, 0);
});

test("超时：注入定时器立即触发 abort，归类为「向量请求超时」", async () => {
  let timeoutMs;
  const fetch = (url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const subject = new EmbeddingClient({
    baseURL: "https://api.test/v1",
    model: "m",
    fetch,
    timeoutMs: 1234,
    setTimeout: (fn, ms) => { timeoutMs = ms; fn(); return 1; },
    clearTimeout: () => {},
  });
  await assert.rejects(() => subject.embed(["x"]), (error) => {
    assert.ok(error instanceof EmbeddingError);
    assert.match(error.message, /超时/u);
    return true;
  });
  assert.equal(timeoutMs, 1234, "超时必须使用配置值");
});

test("调用方取消：归类为「向量请求已取消」", async () => {
  const controller = new AbortController();
  const fetch = (url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const subject = client({ fetch });
  const pending = subject.embed(["x"], { signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, (error) => {
    assert.ok(error instanceof EmbeddingError);
    assert.match(error.message, /已取消/u);
    return true;
  });
});

test("错误消息不包含密钥与请求体", async () => {
  const { fetch } = recorder({ ok: false, status: 500, json: async () => ({}) });
  const subject = client({ fetch, apiKey: "sk-super-secret-value" });
  await assert.rejects(() => subject.embed(["secret-prompt-text"]), (error) => {
    assert.ok(!error.message.includes("sk-super-secret-value"), "错误消息不得泄露密钥");
    assert.ok(!error.message.includes("secret-prompt-text"), "错误消息不得泄露请求体");
    return true;
  });
});

test("网络错误只保留截断后的短消息", async () => {
  const { fetch } = recorder(() => { throw new Error(`connect ECONNREFUSED ${"x".repeat(400)}`); });
  const subject = client({ fetch });
  await assert.rejects(() => subject.embed(["x"]), (error) => {
    assert.ok(error instanceof EmbeddingError);
    assert.ok(error.message.length < 200, `消息必须截断，实际 ${error.message.length}`);
    assert.match(error.message, /ECONNREFUSED/u);
    return true;
  });
});

test("model 属性暴露给协调器（向量缓存按模型隔离）", () => {
  assert.equal(client().model, "embed-model");
});
