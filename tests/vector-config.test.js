/**
 * 向量检索配置解析的契约（0.6.0 纯本地）。
 *
 * 覆盖：默认关闭、缺省即 512 维本地预设、字段归一、volatile 解包、
 * 非法值回落、旧 local-bge-m3 patch 原样保留、与 `readConfig()` 键集隔离。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { Config, readConfig } from "../index.js";
import {
  DEFAULT_VECTOR_API_KEY_ENV,
  DEFAULT_VECTOR_BASE_URL,
  DEFAULT_VECTOR_MODEL,
  DEFAULT_VECTOR_TIMEOUT_MS,
  MAX_VECTOR_TIMEOUT_MS,
  OFFICIAL_MODEL_MIRROR,
  defaultVectorConfig,
  isVectorConfigured,
  normalizeMirrorBase,
  readVectorConfig,
} from "../lib/vector-config.js";

const LOCAL_URL = "http://127.0.0.1:18888/v1";

const LOCAL_DEFAULTS = {
  vectorSearch: false,
  backend: "http",
  // 模型源默认 = 官方分发仓（内网可达）；显式空串才是回退 HF 逐文件。
  modelMirror: OFFICIAL_MODEL_MIRROR,
  baseURL: LOCAL_URL,
  model: "bge-small-zh-v1.5",
  apiKey: "",
  apiKeyEnv: "",
  timeoutMs: 30000,
  preset: "local-bge-small-zh",
};

test("缺省/空值：默认 512 维本地预设、30s、无凭据、向量检索关闭", () => {
  assert.deepEqual(readVectorConfig(undefined), LOCAL_DEFAULTS);
  assert.deepEqual(readVectorConfig(null), LOCAL_DEFAULTS);
  assert.deepEqual(readVectorConfig("not-an-object"), LOCAL_DEFAULTS);
  assert.deepEqual(readVectorConfig(42), LOCAL_DEFAULTS);
  assert.deepEqual(readVectorConfig({}), LOCAL_DEFAULTS);
  assert.deepEqual(defaultVectorConfig(), LOCAL_DEFAULTS);
  assert.equal(DEFAULT_VECTOR_BASE_URL, LOCAL_URL);
  assert.equal(DEFAULT_VECTOR_MODEL, "bge-small-zh-v1.5");
  assert.equal(DEFAULT_VECTOR_API_KEY_ENV, "");
  assert.equal(DEFAULT_VECTOR_TIMEOUT_MS, 30000);
});

test("vectorSearch 只认严格 true；其余真值一律按关闭处理", () => {
  assert.equal(readVectorConfig({ vectorSearch: true }).vectorSearch, true);
  assert.equal(readVectorConfig({ vectorSearch: false }).vectorSearch, false);
  assert.equal(readVectorConfig({ vectorSearch: "true" }).vectorSearch, false);
  assert.equal(readVectorConfig({ vectorSearch: 1 }).vectorSearch, false);
  assert.equal(readVectorConfig({ vectorSearch: null }).vectorSearch, false);
});

test("baseURL 去空白与尾部斜杠；显式空串 = 未配置；非 http(s) 归空", () => {
  assert.equal(readVectorConfig({ vectorBaseURL: "http://127.0.0.1:18888/v1/" }).baseURL, LOCAL_URL);
  assert.equal(readVectorConfig({ vectorBaseURL: "  http://127.0.0.1:8080/v1  " }).baseURL, "http://127.0.0.1:8080/v1");
  assert.equal(readVectorConfig({ vectorBaseURL: "" }).baseURL, "");
  assert.equal(readVectorConfig({ vectorBaseURL: "ftp://api.test/v1" }).baseURL, "");
  assert.equal(readVectorConfig({ vectorBaseURL: "api.test/v1" }).baseURL, "");
  assert.equal(readVectorConfig({ vectorBaseURL: 123 }).baseURL, DEFAULT_VECTOR_BASE_URL);
});

test("模型名去空白，空串回落默认 512 模型", () => {
  assert.equal(readVectorConfig({ vectorModel: " bge-m3 " }).model, "bge-m3");
  assert.equal(readVectorConfig({ vectorModel: "  " }).model, DEFAULT_VECTOR_MODEL);
  assert.equal(readVectorConfig({ vectorModel: null }).model, DEFAULT_VECTOR_MODEL);
});

test("旧 secret/凭据字段仍可解析但默认空，不改变本地行为", () => {
  assert.equal(readVectorConfig({ vectorApiKey: "  sk-local  " }).apiKey, "sk-local");
  assert.equal(readVectorConfig({ vectorApiKey: "" }).apiKey, "");
  assert.equal(readVectorConfig({ vectorApiKey: 0 }).apiKey, "");
  assert.equal(readVectorConfig({ vectorApiKeyEnv: "MY_EMBED_KEY" }).apiKeyEnv, "MY_EMBED_KEY");
  assert.equal(readVectorConfig({ vectorApiKeyEnv: "  _EMBED  " }).apiKeyEnv, "_EMBED");
  assert.equal(readVectorConfig({ vectorApiKeyEnv: "BAD-REF" }).apiKeyEnv, "");
  assert.equal(readVectorConfig({ vectorApiKeyEnv: "1ABC" }).apiKeyEnv, "");
  assert.equal(readVectorConfig({ vectorApiKeyEnv: "" }).apiKeyEnv, "");
});

test("timeoutMs 取正数整数、夹紧上限，非法回落 30s", () => {
  assert.equal(readVectorConfig({ vectorTimeoutMs: 8000 }).timeoutMs, 8000);
  assert.equal(readVectorConfig({ vectorTimeoutMs: 1234.9 }).timeoutMs, 1234);
  assert.equal(readVectorConfig({ vectorTimeoutMs: MAX_VECTOR_TIMEOUT_MS * 10 }).timeoutMs, MAX_VECTOR_TIMEOUT_MS);
  assert.equal(readVectorConfig({ vectorTimeoutMs: 0 }).timeoutMs, DEFAULT_VECTOR_TIMEOUT_MS);
  assert.equal(readVectorConfig({ vectorTimeoutMs: -5 }).timeoutMs, DEFAULT_VECTOR_TIMEOUT_MS);
  assert.equal(readVectorConfig({ vectorTimeoutMs: Number.NaN }).timeoutMs, DEFAULT_VECTOR_TIMEOUT_MS);
  assert.equal(readVectorConfig({ vectorTimeoutMs: "9000" }).timeoutMs, DEFAULT_VECTOR_TIMEOUT_MS);
});

test("旧 local-bge-m3 配置原样解析（生产兼容）", () => {
  const old = readVectorConfig({
    enabled: true,
    autoMetadata: true,
    vectorSearch: true,
    vectorPreset: "local-bge-m3",
    vectorBaseURL: LOCAL_URL,
    vectorModel: "bge-m3",
    vectorApiKeyEnv: "",
    vectorTimeoutMs: 30000,
  });
  assert.equal(old.baseURL, LOCAL_URL);
  assert.equal(old.model, "bge-m3");
  assert.equal(old.preset, "local-bge-m3");
  assert.equal(old.timeoutMs, 30000);
  assert.equal(old.apiKeyEnv, "");
  assert.equal(old.vectorSearch, true);
});

test("旧云端自定义配置解析为 custom，不覆盖字段也不自动改写", () => {
  const custom = readVectorConfig({
    vectorPreset: "openai-small",
    vectorBaseURL: "https://custom.test/v1",
    vectorModel: "my-model",
    vectorApiKeyEnv: "MY_KEY",
  });
  assert.equal(custom.baseURL, "https://custom.test/v1");
  assert.equal(custom.model, "my-model");
  assert.equal(custom.preset, "custom");
  assert.equal(custom.apiKeyEnv, "MY_KEY", "旧字段保留但页面不展示");
});

test("解包字段级 volatile 引用与整份配置的顶层 volatile", () => {
  const fieldLevel = {
    vectorSearch: { get: () => true },
    vectorBaseURL: { get: () => LOCAL_URL },
    vectorModel: { get: () => "bge-m3" },
    vectorApiKey: { get: () => "sk-x" },
    vectorApiKeyEnv: { get: () => "EMBED_KEY" },
    vectorTimeoutMs: { get: () => 2500 },
    vectorPreset: { get: () => "local-bge-m3" },
  };
  assert.deepEqual(readVectorConfig(fieldLevel), {
    vectorSearch: true,
    backend: "http",
    modelMirror: OFFICIAL_MODEL_MIRROR,
    baseURL: LOCAL_URL,
    model: "bge-m3",
    apiKey: "sk-x",
    apiKeyEnv: "EMBED_KEY",
    timeoutMs: 2500,
    preset: "local-bge-m3",
  });

  const topLevel = { get: () => ({ vectorSearch: true, vectorBaseURL: LOCAL_URL }) };
  assert.equal(readVectorConfig(topLevel).vectorSearch, true);
  assert.equal(readVectorConfig(topLevel).baseURL, LOCAL_URL);
});

test("volatile 引用抛错时整体回落默认值，不抛错", () => {
  const breaking = { get: () => { throw new Error("boom"); } };
  assert.deepEqual(readVectorConfig({ ...breaking }), defaultVectorConfig());
  assert.deepEqual(
    readVectorConfig({
      vectorSearch: breaking,
      vectorBaseURL: breaking,
      vectorModel: breaking,
      vectorApiKey: breaking,
      vectorApiKeyEnv: breaking,
      vectorTimeoutMs: breaking,
      vectorPreset: breaking,
    }),
    defaultVectorConfig(),
  );
});

test("readConfig 的键集不受向量配置污染（老契约逐字不变）", () => {
  const config = {
    enabled: true,
    autoMetadata: false,
    vectorSearch: true,
    vectorBaseURL: LOCAL_URL,
    vectorModel: "bge-m3",
    vectorApiKey: "sk-x",
    vectorApiKeyEnv: "EMBED_KEY",
    vectorTimeoutMs: 9000,
  };
  assert.deepEqual(readConfig(config), { enabled: true, autoMetadata: false });
  assert.deepEqual(Object.keys(readConfig(config)), ["enabled", "autoMetadata"]);
  assert.deepEqual(readConfig({ autoTranslate: true, summaryLength: 80, defaultLimit: 5 }), {
    enabled: false,
    autoMetadata: true,
  });
});

test("向量配置忽略未知字段，输出键集固定", () => {
  const parsed = readVectorConfig({ vectorSearch: true, autoTranslate: true, mystery: 1 });
  assert.deepEqual(Object.keys(parsed), ["vectorSearch", "backend", "modelMirror", "baseURL", "model", "apiKey", "apiKeyEnv", "timeoutMs", "preset"]);
});

test("Config schema 默认值：本地 512、30s、空凭据、默认预设 512", () => {
  const resolved = Config({});
  const plain = {};
  for (const [key, value] of Object.entries(resolved)) {
    plain[key] = value && typeof value.get === "function" ? value.get() : value;
  }
  assert.equal(plain.vectorSearch, false);
  assert.equal(plain.vectorBaseURL, LOCAL_URL);
  assert.equal(plain.vectorModel, "bge-small-zh-v1.5");
  assert.equal(plain.vectorApiKeyEnv, "");
  assert.equal(plain.vectorTimeoutMs, 30000);
  assert.equal(plain.vectorPreset, "local-bge-small-zh");
  assert.equal(plain.vectorApiKey, undefined);
  const parsed = readVectorConfig(resolved);
  assert.equal(parsed.vectorSearch, false);
  assert.equal(parsed.preset, "local-bge-small-zh");
});

test("Config schema 保留旧 secret/credential-ref 角色，但不含云端 URL/模型", () => {
  const json = JSON.stringify(Config.toJSON());
  assert.ok(json.includes('"role":"secret"'), "vectorApiKey 兼容字段仍在");
  assert.ok(json.includes('"role":"credential-ref"'), "vectorApiKeyEnv 兼容字段仍在");
  assert.ok(!json.includes("text-embedding-3-small"));
  assert.ok(!json.includes("api.openai.com"));
  assert.ok(!json.includes("api.jina.ai"));
  assert.ok(!json.includes("OPENAI_API_KEY"));
  assert.equal(json.includes("DSH_TOOL_REGISTRY_EMBEDDING_KEY"), false);
  assert.ok(json.includes("vectorPreset"));
  assert.ok(!/"vectorPreset"[^}]*"role"/u.test(json));
  assert.ok(!/"role":"secret"[^}]*"default"/u.test(json));
});

test("isVectorConfigured 只看 baseURL 与 model（本地无密钥）", () => {
  assert.equal(isVectorConfigured(undefined), false);
  assert.equal(isVectorConfigured({ baseURL: "", model: "m" }), false);
  assert.equal(isVectorConfigured({ baseURL: "http://127.0.0.1:18888/v1", model: "" }), false);
  assert.equal(isVectorConfigured({ baseURL: "http://127.0.0.1:18888/v1", model: "m" }), true);
  assert.equal(isVectorConfigured(readVectorConfig({})), true, "新配置默认即可用（本地服务在跑时）");
});

// ---- 模型源（镜像） ----

test("vectorModelMirror：默认官方分发仓；显式空串才是回退 hf-mirror", () => {
  assert.equal(readVectorConfig({}).modelMirror, OFFICIAL_MODEL_MIRROR, "缺省 = 官方分发仓");
  assert.equal(readVectorConfig(undefined).modelMirror, OFFICIAL_MODEL_MIRROR);
  // 逃生通道：显式空串必须保持空串（= 不启用镜像源 = 逐文件走 hf-mirror）。
  assert.equal(readVectorConfig({ vectorModelMirror: "" }).modelMirror, "", "显式空串不回落到默认");
  assert.equal(readVectorConfig({ vectorModelMirror: "   " }).modelMirror, "");
  assert.equal(
    readVectorConfig({ vectorModelMirror: " https://github.com/o/r/releases/download/v0.8.0/ " }).modelMirror,
    "https://github.com/o/r/releases/download/v0.8.0",
    "去首尾空白与尾部斜杠",
  );
  assert.equal(readVectorConfig({ vectorModelMirror: "http://10.0.0.2:8080/models" }).modelMirror, "http://10.0.0.2:8080/models");
  for (const bad of ["ftp://x/y", "example.test/x", "/var/models", "file:///tmp/x"]) {
    assert.equal(readVectorConfig({ vectorModelMirror: bad }).modelMirror, "", `非 http(s) 字符串应归一为空串：${bad}`);
  }
  // 非字符串（类型写错）算「没填」而不是「显式清空」：回落默认官方仓，
  // 内网机器上宁可走错的默认源，也不要静默退到不可达的 hf-mirror。
  for (const bad of [123, null, true]) {
    assert.equal(readVectorConfig({ vectorModelMirror: bad }).modelMirror, OFFICIAL_MODEL_MIRROR, `非字符串回落默认：${String(bad)}`);
  }
});

test("vectorModelMirror 解包 volatile 引用；引用抛错时归空串（绝不抛给 apply）", () => {
  assert.equal(readVectorConfig({ vectorModelMirror: { get: () => "https://m.test/v1" } }).modelMirror, "https://m.test/v1");
  const breaking = { get: () => { throw new Error("boom"); } };
  assert.equal(readVectorConfig({ vectorModelMirror: breaking }).modelMirror, OFFICIAL_MODEL_MIRROR, "取值失败回落默认");
  // 整个配置的 volatile 引用仍然只在顶层解一次。
  assert.equal(
    readVectorConfig({ get: () => ({ vectorModelMirror: "https://m.test/v2" }) }).modelMirror,
    "https://m.test/v2",
  );
});

test("normalizeMirrorBase 与服务端 schema 默认值一致", () => {
  assert.equal(normalizeMirrorBase("https://m.test/v1/"), "https://m.test/v1");
  assert.equal(normalizeMirrorBase("  "), "");
  assert.equal(normalizeMirrorBase(null), "");
  const resolved = Config({});
  const field = resolved.vectorModelMirror;
  assert.equal(field && typeof field.get === "function" ? field.get() : field, OFFICIAL_MODEL_MIRROR);
  assert.equal(Config.dict.vectorModelMirror?.meta?.volatile, true, "改镜像源要能触发 runtime 重建");
  assert.equal(readVectorConfig(resolved).modelMirror, OFFICIAL_MODEL_MIRROR);
  // 显式空串在 schema 层也要原样保留，不能被 default 吃掉。
  const cleared = Config({ vectorModelMirror: "" });
  const clearedField = cleared.vectorModelMirror;
  assert.equal(clearedField && typeof clearedField.get === "function" ? clearedField.get() : clearedField, "");
});
