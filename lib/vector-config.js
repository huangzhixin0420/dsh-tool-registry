/**
 * 向量检索配置的解包与规范化。
 *
 * 与 `lib/catalog.js` 的 `readConfig()` **刻意分开**：`readConfig()` 的输出契约
 * 是「只有 `enabled` 与 `autoMetadata` 两个布尔字段」，既有基准测试逐字固定它
 * （旧配置字段被忽略、输出键集不变）。向量检索是独立开关，自己的解包器返回
 * 自己的普通对象，两边互不污染，也就不会把老配置的行为改掉。
 *
 * 解包规则与 `readConfig()` 同源：`Config` 的字段带 `.volatile()`，schemastery
 * 把每个 volatile 字段包成 cosmokit 的 volatile 引用（`{get}`）；整份 Config
 * 也可能被顶层 `.volatile()` 包住。两种形态都在这里解开。
 *
 * 规范化口径（全部确定性、无副作用）：
 * - `vectorSearch`：只有严格 `true` 才开；缺省/非法一律 `false`（**默认关闭**，
 *   关闭时插件连向量存储路径都不解析，更不会发任何向量请求）。
 * - `baseURL`：去首尾空白与尾部 `/`；只接受 `http(s)://` 绝对地址，其他形态
 *   归一为空串（显式清空）；字段缺省回落本机 18888。
 * - `model`：去空白；空串回落默认 512 维模型名。
 * - `modelMirror`：模型**下载源**（只影响 ONNX 路线的权重获取，不影响检索请求）。
 *   去首尾空白与尾部 `/`；只接受 `http(s)://` 绝对地址，其他形态归一为空串
 *   （= 不启用镜像源，回落默认 HF 逐文件下载）。默认空串，升级不改既有行为。
 * - `apiKey`：旧字面密钥（`role('secret')`），只去首尾空白，不落日志。
 * - `apiKeyEnv`：旧凭据引用名，必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`；
 *   0.6.0 纯本地默认空串，字段仅用于旧 patch 兼容。
 * - `timeoutMs`：有限正数取整（上限 120000），非法回落默认 30000。
 * - `preset`：输出时按 `vectorPreset` + 端点/模型反推（见
 *   `lib/vector-presets.js` 的 `resolveVectorPreset`）。它只是展示/观测字段，
 *   后端仍以 `baseURL` / `model` 为准；缺省配置反推出默认 512 维本地预设。
 *
 * @module dsh-tool-registry/vector-config
 */

import { isVolatileRef } from "./catalog.js";
import {
  DEFAULT_VECTOR_PRESET,
  LOCAL_EMBEDDING_BASE_URL,
  resolveVectorPreset,
} from "./vector-presets.js";

/** 默认 embedding 模型：新配置默认 512 维本地 BGE-small（与默认预设一致）。 */
export const DEFAULT_VECTOR_MODEL = "bge-small-zh-v1.5";

/** 默认本机 embeddings 服务基址（18888 需按 model 路由到本地模型）。 */
export const DEFAULT_VECTOR_BASE_URL = LOCAL_EMBEDDING_BASE_URL;

/**
 * 默认凭据引用名：0.6.0 纯本地默认空串（本机服务无鉴权）。
 * 字段仍保留，用于兼容旧 patch；后端凭据解析保留但默认不触发。
 */
export const DEFAULT_VECTOR_API_KEY_ENV = "";

/** 默认单次向量请求超时（毫秒）：本机首次请求要懒加载模型，给 30s。 */
export const DEFAULT_VECTOR_TIMEOUT_MS = 30000;

/** 后端 `http`：走 OpenAI 兼容 HTTP 端点（需要外部服务在跑）。 */
export const VECTOR_BACKEND_HTTP = "http";

/** 后端 `local-onnx`：插件自带 ONNX 推理（不依赖任何外部服务、端口或进程）。 */
export const VECTOR_BACKEND_LOCAL_ONNX = "local-onnx";

/** 全部合法后端取值。 */
export const VECTOR_BACKENDS = Object.freeze([VECTOR_BACKEND_HTTP, VECTOR_BACKEND_LOCAL_ONNX]);

/** 官方模型分发仓的 Release 根地址（默认模型源，内网机器也能下载）。 */
export const OFFICIAL_MODEL_MIRROR =
  "https://github.com/huangzhixin0420/dsh-onnx-models/releases/download/v0.8.0";

/**
 * 默认模型源 = 官方分发仓（整包 tar.gz）。
 *
 * 0.9.0 及以前默认空串 = 按清单**逐文件**从 `https://hf-mirror.com` 下载。
 * 内网机器访问不到 hf-mirror / huggingface.co，装不上权重，所以默认改成
 * GitHub Release 整包；解包后仍逐文件核对清单 SHA-256，校验不削弱。
 *
 * **显式空串仍然表示「不要镜像源」**（回退 hf-mirror 逐文件），这条逃生通道
 * 由 `normalizeMirrorBase("")` 保底——设置页把输入框清空写的就是空串。
 */
export const DEFAULT_VECTOR_MODEL_MIRROR = OFFICIAL_MODEL_MIRROR;

/**
 * 默认后端：`http`。
 *
 * 0.8.0 引入 `local-onnx` 后**故意不改默认值**——既有部署正在用 HTTP 路线，
 * 默认值一改就会让升级即行为变更。`local-onnx` 由用户在设置页显式选择。
 */
export const DEFAULT_VECTOR_BACKEND = VECTOR_BACKEND_HTTP;

/** 超时上限：防止配置写成天文数字把一次 `tool_search` 挂死。 */
export const MAX_VECTOR_TIMEOUT_MS = 120_000;

/** 凭据引用名文法（与 `@deepseek-ai/dsh-credentials` 的 REF_PATTERN 一致）。 */
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 只接受 http(s) 绝对地址；其他形态视为未配置。 */
const HTTP_URL_PATTERN = /^https?:\/\//iu;

/**
 * 读取一个字符串字段并去首尾空白。
 * @param {unknown} value 原始值（可能是 volatile 引用）。
 * @param {string} fallback 缺省值。
 * @returns {string} 规范化后的字符串。
 */
function readString(value, fallback = "") {
  let resolved = value;
  try {
    resolved = isVolatileRef(value) ? value.get() : value;
  } catch {
    return fallback;
  }
  if (typeof resolved !== "string") return fallback;
  return resolved.trim();
}

/**
 * 读取一个布尔字段：只有严格 true / false 生效，其他（含 volatile 引用抛错）回落。
 * @param {unknown} value 原始值。
 * @param {boolean} fallback 缺省值。
 * @returns {boolean} 归一后的布尔。
 */
function readBoolean(value, fallback) {
  let resolved = value;
  try {
    resolved = isVolatileRef(value) ? value.get() : value;
  } catch {
    return fallback;
  }
  if (resolved === true) return true;
  if (resolved === false) return false;
  return fallback;
}

/**
 * 读取超时字段：有限正数取整并夹紧上限，其余回落默认值。
 * @param {unknown} value 原始值。
 * @returns {number} 毫秒超时。
 */
function readTimeout(value) {
  let resolved = value;
  try {
    resolved = isVolatileRef(value) ? value.get() : value;
  } catch {
    return DEFAULT_VECTOR_TIMEOUT_MS;
  }
  if (typeof resolved !== "number" || !Number.isFinite(resolved) || resolved <= 0) {
    return DEFAULT_VECTOR_TIMEOUT_MS;
  }
  return Math.min(Math.floor(resolved), MAX_VECTOR_TIMEOUT_MS);
}

/**
 * 读取后端字段：只接受两个合法值，其余（含 volatile 引用抛错）回落默认。
 * @param {unknown} value 原始值。
 * @returns {string} 后端标识。
 */
function readBackend(value) {
  let resolved = value;
  try {
    resolved = isVolatileRef(value) ? value.get() : value;
  } catch {
    return DEFAULT_VECTOR_BACKEND;
  }
  if (typeof resolved !== "string") return DEFAULT_VECTOR_BACKEND;
  const normalized = resolved.trim();
  return VECTOR_BACKENDS.includes(normalized) ? normalized : DEFAULT_VECTOR_BACKEND;
}

/**
 * 规范 baseURL：去空白与尾部斜杠；非 http(s) 绝对地址归为空串（未配置）。
 * @param {string} raw 原始文本。
 * @returns {string} 规范化后的基址。
 */
function normalizeBaseURL(raw) {
  const trimmed = raw.replace(/\/+$/u, "");
  if (trimmed.length === 0 || !HTTP_URL_PATTERN.test(trimmed)) return "";
  return trimmed;
}

/**
 * 规范镜像源地址：去首尾空白与尾部斜杠；只接受 http(s) 绝对地址，
 * 其他形态**一律归一为空串**（= 不启用镜像源，回落默认 HF 逐文件下载）。
 *
 * 不校验地址是否可达：内网地址在服务端也未必能解析到，能拼出合法 URL 即可。
 *
 * @param {unknown} value 原始值（字符串；非字符串归空串）。
 * @returns {string} 规范化后的镜像根地址。
 */
export function normalizeMirrorBase(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/\/+$/u, "");
  if (trimmed.length === 0 || !HTTP_URL_PATTERN.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (parsed.hostname.length === 0) return "";
  } catch {
    return "";
  }
  return trimmed;
}

/**
 * 向量检索配置的默认值（`vectorSearch` 默认关闭）。
 * @returns {{vectorSearch: boolean, backend: string, modelMirror: string, baseURL: string, model: string, apiKey: string, apiKeyEnv: string, timeoutMs: number, preset: string}} 默认配置。
 */
export function defaultVectorConfig() {
  return {
    vectorSearch: false,
    backend: DEFAULT_VECTOR_BACKEND,
    modelMirror: DEFAULT_VECTOR_MODEL_MIRROR,
    baseURL: DEFAULT_VECTOR_BASE_URL,
    model: DEFAULT_VECTOR_MODEL,
    apiKey: "",
    apiKeyEnv: DEFAULT_VECTOR_API_KEY_ENV,
    timeoutMs: DEFAULT_VECTOR_TIMEOUT_MS,
    preset: DEFAULT_VECTOR_PRESET,
  };
}

/**
 * 解包并规范化向量检索配置。
 *
 * @param {unknown} config `apply` 收到的第二参数（普通对象或 volatile 引用）。
 * @returns {{vectorSearch: boolean, backend: string, modelMirror: string, baseURL: string, model: string, apiKey: string, apiKeyEnv: string, timeoutMs: number, preset: string}} 普通配置对象。
 */
export function readVectorConfig(config) {
  let source = config;
  try {
    source = isVolatileRef(config) ? config.get() : config;
  } catch {
    return defaultVectorConfig();
  }
  if (source === null || source === undefined || typeof source !== "object") {
    return defaultVectorConfig();
  }
  const baseURL = normalizeBaseURL(readString(source.vectorBaseURL, DEFAULT_VECTOR_BASE_URL));
  const rawModel = readString(source.vectorModel, DEFAULT_VECTOR_MODEL);
  const model = rawModel.length > 0 ? rawModel : DEFAULT_VECTOR_MODEL;
  const rawKeyEnv = readString(source.vectorApiKeyEnv, "");
  // 字段**显式写成空串** = 不要凭据引用（本机预设）；字段缺省、取不到（volatile 抛错）
  // 或非法值才回落默认引用名。
  const rawKeyEnvValue = source.vectorApiKeyEnv;
  let keyEnvExplicitEmpty = false;
  try {
    const resolvedKeyEnv = isVolatileRef(rawKeyEnvValue) ? rawKeyEnvValue.get() : rawKeyEnvValue;
    keyEnvExplicitEmpty = resolvedKeyEnv === "";
  } catch {
    keyEnvExplicitEmpty = false;
  }
  const apiKeyEnv = keyEnvExplicitEmpty
    ? ""
    : CREDENTIAL_REF_PATTERN.test(rawKeyEnv) ? rawKeyEnv : DEFAULT_VECTOR_API_KEY_ENV;
  return {
    vectorSearch: readBoolean(source.vectorSearch, false),
    backend: readBackend(source.vectorBackend),
    modelMirror: normalizeMirrorBase(readString(source.vectorModelMirror, DEFAULT_VECTOR_MODEL_MIRROR)),
    baseURL,
    model,
    apiKey: readString(source.vectorApiKey, ""),
    apiKeyEnv,
    timeoutMs: readTimeout(source.vectorTimeoutMs),
    preset: resolveVectorPreset(readString(source.vectorPreset, DEFAULT_VECTOR_PRESET), baseURL, model),
  };
}

/**
 * 判断向量客户端是否具备发请求的最小配置：需要 baseURL 与 model。
 *
 * 密钥**不参与**这个判定：本机/局域网的 OpenAI 兼容 embedding 服务常常不需要
 * 鉴权，强制要求密钥只会让这种部署白白降级。缺密钥时请求不带 Authorization 头。
 *
 * @param {{baseURL?: string, model?: string} | undefined} settings 规范化后的配置。
 * @returns {boolean} 是否已配置。
 */
export function isVectorConfigured(settings) {
  if (settings === null || settings === undefined) return false;
  // `local-onnx` 后端不需要端点：推理在插件内完成，只要模型名有效即可。
  if (settings.backend === VECTOR_BACKEND_LOCAL_ONNX) {
    return typeof settings.model === "string" && settings.model.length > 0;
  }
  return Boolean(typeof settings.baseURL === "string" && settings.baseURL.length > 0
    && typeof settings.model === "string" && settings.model.length > 0);
}
