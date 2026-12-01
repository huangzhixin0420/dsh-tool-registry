/**
 * 内置本地向量模型预设的契约（0.6.0）。
 *
 * 只允许四个纯本地预设，全部指向 18888 本地 OpenAI 兼容服务；不得残留
 * OpenAI/Jina/云端 URL/kind。默认预设为 512 维 bge-small-zh。
 * 只有本机实测过的 bge-small 写文件大小；未下载模型不得编造体积。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CUSTOM_PRESET_ID,
  DEFAULT_VECTOR_PRESET,
  LOCAL_EMBEDDING_BASE_URL,
  VECTOR_PRESETS,
  VECTOR_PRESET_IDS,
  findVectorPreset,
  inferVectorPreset,
  resolveVectorPreset,
} from "../lib/vector-presets.js";
import { readVectorConfig } from "../lib/vector-config.js";

const LOCAL_URL = "http://127.0.0.1:18888/v1";

test("只有四个纯本地预设，顺序固定（384 → 512 → 768 → 1024）", () => {
  assert.deepEqual(VECTOR_PRESETS.map((preset) => preset.id), [
    "local-minilm-multilingual",
    "local-bge-small-zh",
    "local-bge-base-zh",
    "local-bge-m3",
  ]);
  const ids = VECTOR_PRESETS.map((preset) => preset.id);
  assert.equal(new Set(ids).size, ids.length, "预设 id 必须唯一");
  assert.ok(VECTOR_PRESET_IDS.includes(CUSTOM_PRESET_ID));
  assert.equal(DEFAULT_VECTOR_PRESET, "local-bge-small-zh");
  assert.equal(LOCAL_EMBEDDING_BASE_URL, LOCAL_URL);
});

test("四个预设字段结构一致，全部本地、无 kind/云端/鉴权引用", () => {
  const keys = Object.keys(VECTOR_PRESETS[0]).sort();
  for (const preset of VECTOR_PRESETS) {
    assert.deepEqual(Object.keys(preset).sort(), keys, `${preset.id} 字段结构必须一致`);
    assert.equal(preset.baseURL, LOCAL_URL, `${preset.id} 必须走本机 18888`);
    assert.equal(Object.hasOwn(preset, "apiKeyEnv"), false, `${preset.id} 不再携带凭据字段`);
    assert.equal(preset.timeoutMs, 30000);
    assert.equal(typeof preset.dimensions, "number");
    assert.equal(Object.hasOwn(preset, "kind"), false, "0.6.0 不再有 kind");
  }
});

test("维度/模型名/参数说明逐项核对", () => {
  const expected = [
    ["local-minilm-multilingual", "paraphrase-multilingual-MiniLM-L12-v2", 384, /多语言/u],
    ["local-bge-small-zh", "bge-small-zh-v1.5", 512, /中文/u],
    ["local-bge-base-zh", "bge-base-zh-v1.5", 768, /中文/u],
    ["local-bge-m3", "bge-m3", 1024, /多语言/u],
  ];
  for (const [id, model, dimensions, language] of expected) {
    const preset = findVectorPreset(id);
    assert.ok(preset, `${id} 必须存在`);
    assert.equal(preset.model, model);
    assert.equal(preset.dimensions, dimensions);
    assert.match(preset.description, language);
    assert.match(preset.description, new RegExp(`${dimensions} 维`, "u"));
  }
});

test("默认 512 维推荐；local-bge-m3 保持旧 id/端点/model/timeout/dimensions", () => {
  const defaultPreset = findVectorPreset(DEFAULT_VECTOR_PRESET);
  assert.ok(defaultPreset);
  assert.equal(defaultPreset.dimensions, 512);
  assert.equal(defaultPreset.model, "bge-small-zh-v1.5");
  assert.match(defaultPreset.description, /默认推荐/u);

  const m3 = findVectorPreset("local-bge-m3");
  assert.ok(m3);
  assert.equal(m3.id, "local-bge-m3");
  assert.equal(m3.baseURL, LOCAL_URL);
  assert.equal(m3.model, "bge-m3");
  assert.equal(m3.timeoutMs, 30000);
  assert.equal(m3.dimensions, 1024);
});

test("只有实测过的 bge-small 写文件大小；未下载模型不得编造", () => {
  const small = findVectorPreset("local-bge-small-zh");
  assert.match(small.description, /95\.8MB/u, "bge-small 实测 95,827,648 B");
  for (const id of ["local-minilm-multilingual", "local-bge-base-zh", "local-bge-m3"]) {
    const preset = findVectorPreset(id);
    assert.doesNotMatch(preset.description, /\b(?:KB|MB|GB|KiB|MiB)\b/u, `${id} 本机未实测体积，不得写文件大小`);
  }
});

test("源码不含云端预设/URL/API Key 文案", () => {
  const source = readFileSync(new URL("../lib/vector-presets.js", import.meta.url), "utf8");
  for (const banned of ["api.openai.com", "api.jina.ai", "OPENAI_API_KEY", "JINA_API_KEY", "openai-small", "jina-v3"]) {
    assert.equal(source.includes(banned), false, `不得残留云端标识 ${banned}`);
  }
  for (const preset of VECTOR_PRESETS) {
    assert.match(preset.baseURL, /^http:\/\/127\.0\.0\.1:18888\/v1$/u);
    assert.doesNotMatch(preset.model, /sk-/u);
  }
});

test("未知 id 返回 undefined；custom 不是内置预设", () => {
  assert.equal(findVectorPreset("nope"), undefined);
  assert.equal(findVectorPreset(null), undefined);
  assert.equal(findVectorPreset(CUSTOM_PRESET_ID), undefined);
});

test("inferVectorPreset 只认本机端点 + 精确模型名", () => {
  for (const preset of VECTOR_PRESETS) {
    assert.equal(inferVectorPreset(preset.baseURL, preset.model), preset.id);
    assert.equal(inferVectorPreset(`${preset.baseURL}/`, ` ${preset.model} `), preset.id);
  }
  assert.equal(inferVectorPreset(LOCAL_URL, "unknown-model"), CUSTOM_PRESET_ID);
  assert.equal(inferVectorPreset("https://api.openai.com/v1", "text-embedding-3-small"), CUSTOM_PRESET_ID);
  assert.equal(inferVectorPreset("", ""), CUSTOM_PRESET_ID);
});

test("resolveVectorPreset：字段是真相，旧本地预设 id 兼容", () => {
  assert.equal(resolveVectorPreset("local-bge-m3", LOCAL_URL, "bge-m3"), "local-bge-m3");
  assert.equal(resolveVectorPreset("local-bge-m3", LOCAL_URL, "bge-small-zh-v1.5"), CUSTOM_PRESET_ID);
  assert.equal(resolveVectorPreset("openai-small", LOCAL_URL, "bge-small-zh-v1.5"), "local-bge-small-zh");
  assert.equal(resolveVectorPreset("bogus", "http://127.0.0.1:9999/v1", "m"), CUSTOM_PRESET_ID);
  assert.equal(resolveVectorPreset(undefined, LOCAL_URL, "bge-m3"), "local-bge-m3");
});

test("readVectorConfig：缺省即 512 本地；旧 local-bge-m3 配置原样保留", () => {
  const empty = readVectorConfig({});
  assert.equal(empty.baseURL, LOCAL_URL);
  assert.equal(empty.model, "bge-small-zh-v1.5");
  assert.equal(empty.preset, "local-bge-small-zh");
  assert.equal(empty.timeoutMs, 30000);
  assert.equal(empty.apiKeyEnv, "");

  const old = readVectorConfig({
    vectorSearch: true,
    vectorPreset: "local-bge-m3",
    vectorBaseURL: LOCAL_URL,
    vectorModel: "bge-m3",
    vectorApiKeyEnv: "",
    vectorTimeoutMs: 30000,
  });
  assert.equal(old.preset, "local-bge-m3");
  assert.equal(old.baseURL, LOCAL_URL);
  assert.equal(old.model, "bge-m3");
  assert.equal(old.timeoutMs, 30000);
  assert.equal(old.apiKeyEnv, "");
});
