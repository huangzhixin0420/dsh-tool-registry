/**
 * 内置向量模型预设（0.6.0：纯本地）。
 *
 * ## 契约
 *
 * - 四个预设全部指向本机 OpenAI 兼容 embeddings 服务
 *   `http://127.0.0.1:18888/v1`，不需要 API Key、不访问云端。
 * - **预设只是默认字段**：后端永远只按解析后的 `vectorBaseURL` / `vectorModel`
 *   工作；`vectorPreset` 只记录用户点了哪张卡，展示选中态由
 *   `inferVectorPreset(baseURL, model)` 反推，手改字段后回落「自定义」。
 * - 本地服务必须按 `request.model` 路由到对应模型；18888 的
 *   oai2anthropic_proxy 旧版本忽略 `model`，不能靠改模型名冒充切换。未知模型
 *   必须报错，不能静默回 bge-m3。
 * - 只有本机已下载并实测过的模型才写体积：bge-small-zh-v1.5 权重
 *   95,827,648 B。MiniLM 384 / bge-base-zh 768 本机未下载，不写任何文件大小；
 *   本插件也**不自动下载**模型。
 * - 本机已有权重：bge-m3（1024）、bge-small-zh-v1.5（512）。
 *   MiniLM（384）与 bge-base-zh（768）需要部署方自行下载后由本地服务路由。
 *
 * @module dsh-tool-registry/vector-presets
 */

/** 「自定义」预设 id：不覆盖字段，只表示用户选择手填本地端点。 */
export const CUSTOM_PRESET_ID = "custom";

/** 本机 OpenAI 兼容 embeddings 服务基址（请求追加 `/embeddings`）。 */
export const LOCAL_EMBEDDING_BASE_URL = "http://127.0.0.1:18888/v1";

/** 新配置 / 未指定预设时的默认卡片：512 维、体积最小、中文推荐。 */
export const DEFAULT_VECTOR_PRESET = "local-bge-small-zh";

/**
 * 四个内置本地预设，顺序即设置页卡片展示顺序。
 *
 * 字段说明：
 * - `dimensions`：模型原生输出维度，只用于界面提示与文档，不参与检索逻辑。
 * - `description`：维度、语言/定位；只有实测模型写体积。
 * - 预设不携带 API Key/凭据字段；旧 schema 的 `vectorApiKeyEnv` 仍隐藏兼容。
 */
export const VECTOR_PRESETS = Object.freeze([
  Object.freeze({
    id: "local-minilm-multilingual",
    label: "MiniLM 多语言",
    description: "384 维 · 118M 参数 · 多语言轻量",
    baseURL: LOCAL_EMBEDDING_BASE_URL,
    model: "paraphrase-multilingual-MiniLM-L12-v2",
    timeoutMs: 30000,
    dimensions: 384,
  }),
  Object.freeze({
    id: "local-bge-small-zh",
    label: "BGE-small 中文",
    description: "512 维 · 24M 参数 · 实测 95.8MB · 中文默认推荐",
    baseURL: LOCAL_EMBEDDING_BASE_URL,
    model: "bge-small-zh-v1.5",
    timeoutMs: 30000,
    dimensions: 512,
  }),
  Object.freeze({
    id: "local-bge-base-zh",
    label: "BGE-base 中文",
    description: "768 维 · 102M 参数 · 中文均衡",
    baseURL: LOCAL_EMBEDDING_BASE_URL,
    model: "bge-base-zh-v1.5",
    timeoutMs: 30000,
    dimensions: 768,
  }),
  Object.freeze({
    id: "local-bge-m3",
    label: "BGE-M3 多语言",
    description: "1024 维 · 568M 参数 · 多语言长文本",
    baseURL: LOCAL_EMBEDDING_BASE_URL,
    model: "bge-m3",
    timeoutMs: 30000,
    dimensions: 1024,
  }),
]);

/** 全部合法预设 id（含 `custom`），用于配置校验与测试。 */
export const VECTOR_PRESET_IDS = Object.freeze([
  ...VECTOR_PRESETS.map((preset) => preset.id),
  CUSTOM_PRESET_ID,
]);

/** 规范化端点：去首尾空白与尾部斜杠，便于比较。 */
function normalizeBaseURL(value) {
  return typeof value === "string" ? value.trim().replace(/\/+$/u, "") : "";
}

/** 规范化模型名：去首尾空白。 */
function normalizeModel(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 按 id 取内置预设。
 * @param {unknown} id 预设 id。
 * @returns {(typeof VECTOR_PRESETS)[number] | undefined} 预设；未知 id 返回 undefined。
 */
export function findVectorPreset(id) {
  if (typeof id !== "string") return undefined;
  return VECTOR_PRESETS.find((preset) => preset.id === id);
}

/**
 * 判断字段组合是否命中某个内置预设。
 * @param {string} baseURL 当前端点。
 * @param {string} model 当前模型名。
 * @returns {string} 命中的预设 id；都不命中返回 `custom`。
 */
export function inferVectorPreset(baseURL, model) {
  const normalizedURL = normalizeBaseURL(baseURL);
  const normalizedModel = normalizeModel(model);
  if (normalizedURL.length === 0 && normalizedModel.length === 0) return CUSTOM_PRESET_ID;
  for (const preset of VECTOR_PRESETS) {
    if (preset.baseURL === normalizedURL && preset.model === normalizedModel) return preset.id;
  }
  return CUSTOM_PRESET_ID;
}

/**
 * 把任意配置值归一成合法预设 id：未知/缺省先按字段反推，再落回 `custom`。
 *
 * @param {unknown} stored 配置里的 `vectorPreset`（可能是缺省/非法值）。
 * @param {string} baseURL 当前端点。
 * @param {string} model 当前模型名。
 * @returns {string} 合法预设 id（含 `custom`）。
 */
export function resolveVectorPreset(stored, baseURL, model) {
  const inferred = inferVectorPreset(baseURL, model);
  if (typeof stored !== "string") return inferred;
  const preset = findVectorPreset(stored);
  if (preset === undefined) return inferred;
  return preset.baseURL === normalizeBaseURL(baseURL) && preset.model === normalizeModel(model)
    ? preset.id
    : CUSTOM_PRESET_ID;
}
