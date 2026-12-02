/**
 * 本地 ONNX 嵌入模型的下载清单（自包含推理路线）。
 *
 * 与 `lib/model-manifest.js`（HTTP 路线）的区别：
 * - HTTP 路线拉的是 **PyTorch 原版权重**（`pytorch_model.bin`），供外部
 *   sentence-transformers 服务加载——Node 侧跑不了；
 * - 本清单拉的是 **`Xenova/*` 的 ONNX 转换版**（`onnx/model.onnx`），
 *   供插件自带的 `@huggingface/transformers` 直接加载。
 *
 * ## 为什么必须 fp32
 *
 * 实测（2026-12-01，`Xenova/bge-base-zh-v1.5`）：
 * - fp32 与 PyTorch sentence-transformers 向量余弦 **1.000000**、检索 Top1 **8/8 一致**；
 * - q8 余弦仅 0.923–0.968，且**改变检索排序**（Top1 掉到 6/8）。
 *
 * 用户看到的是 Top1，量化损失不是可忽略的噪声。代价是权重更大
 * （bge-base：fp32 388.1 MB vs q8 98.1 MB）。本清单只提供 fp32。
 *
 * ## 外部权重格式
 *
 * `Xenova/bge-m3` 的 `onnx/model.onnx` 只有 607,298 B——真正的权重在
 * 同目录的 `onnx/model.onnx_data`（2,266,820,608 B）里，**两者必须成对存在**，
 * onnxruntime 按同目录自动加载。缺任一个都无法推理。
 *
 * ## 安全
 *
 * 只允许内置 preset id；清单里的 repo/revision/文件路径全是常量，
 * HTTP API **不接受** URL 或路径参数（防 SSRF 与路径穿越）。
 *
 * @module dsh-tool-registry/onnx/model-manifest
 */

import os from "node:os";
import path from "node:path";

/** ONNX 模型根目录环境变量（覆盖 `~/models`）。 */
export const ONNX_MODEL_ROOT_ENV = "TOOL_REGISTRY_MODEL_ROOT";

/** Hugging Face 镜像基址（正式下载只走这个固定 origin）。 */
export const HF_MIRROR_BASE = "https://hf-mirror.com";

/** 备用源：官方站点（主源不可达时回退）。 */
export const HF_OFFICIAL_BASE = "https://huggingface.co";

/**
 * 解析 ONNX 模型根目录。空值/非字符串回落 `~/models`。
 * @param {Record<string, string|undefined>} [env] - 环境变量。
 * @returns {string} 绝对根目录。
 */
export function resolveOnnxModelRoot(env = process.env) {
  const configured = typeof env?.[ONNX_MODEL_ROOT_ENV] === "string" ? env[ONNX_MODEL_ROOT_ENV].trim() : "";
  const root = configured.length > 0 ? configured : path.join(os.homedir(), "models");
  return path.resolve(root);
}

/**
 * 内置 ONNX 模型规格。
 *
 * - `repo`/`revision`：固定 commit，权重不会漂移；
 * - `files`：完整必需文件、字节数与 SHA-256；
 * - `pooling`：池化口径（BGE 系 cls，MiniLM/E5 系 mean）；
 * - `dimensions`：模型原生输出维度。
 */
export const ONNX_MODEL_SPECS = Object.freeze({
  "local-minilm-multilingual": Object.freeze({
    id: "local-minilm-multilingual",
    presetId: "local-minilm-multilingual",
    model: "paraphrase-multilingual-MiniLM-L12-v2",
    dimensions: 384,
    pooling: "mean",
    target: "onnx-paraphrase-multilingual-MiniLM-L12-v2",
    repo: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
    revision: "2c4055b12046f11709e9df2c122e59ffbdc2f900",
    files: Object.freeze([
      { path: "config.json", size: 673, sha256: "05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7" },
      { path: "tokenizer.json", size: 17082913, sha256: "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441" },
      { path: "tokenizer_config.json", size: 496, sha256: "3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2" },
      { path: "special_tokens_map.json", size: 280, sha256: "06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f" },
      { path: "onnx/model.onnx", size: 470268510, sha256: "185ae63f47e17a7e8d30d0e6a3cde6a6e4b79bc5b81666ecffc279a6856ca113" },
    ]),
  }),
  "local-bge-small-zh": Object.freeze({
    id: "local-bge-small-zh",
    presetId: "local-bge-small-zh",
    model: "bge-small-zh-v1.5",
    dimensions: 512,
    pooling: "cls",
    target: "onnx-bge-small-zh-v1.5",
    repo: "Xenova/bge-small-zh-v1.5",
    revision: "75c43b069aac4d136ba6bc1122f995fedcfd2781",
    files: Object.freeze([
      { path: "config.json", size: 716, sha256: "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f" },
      { path: "tokenizer.json", size: 439125, sha256: "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26" },
      { path: "tokenizer_config.json", size: 367, sha256: "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a" },
      { path: "special_tokens_map.json", size: 125, sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3" },
      { path: "vocab.txt", size: 109540, sha256: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c" },
      { path: "onnx/model.onnx", size: 94851877, sha256: "69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a" },
    ]),
  }),
  "local-bge-base-zh": Object.freeze({
    id: "local-bge-base-zh",
    presetId: "local-bge-base-zh",
    model: "bge-base-zh-v1.5",
    dimensions: 768,
    pooling: "cls",
    target: "onnx-bge-base-zh-v1.5",
    repo: "Xenova/bge-base-zh-v1.5",
    revision: "71e50dc531959f9e04ebf190ea25b00261a0a186",
    files: Object.freeze([
      { path: "config.json", size: 938, sha256: "855206771223efad2dfb8e212a716b20c4c71c8094309ca2da79d31bacb03276" },
      { path: "tokenizer.json", size: 439124, sha256: "7dfbf1966ebf99d471c3796e9b457329d2b2182b817e144f1e904b957745c839" },
      { path: "tokenizer_config.json", size: 366, sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3" },
      { path: "special_tokens_map.json", size: 125, sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3" },
      { path: "vocab.txt", size: 109540, sha256: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c" },
      { path: "onnx/model.onnx", size: 406953171, sha256: "5e5619f7cca7380b824d329c157dba10bee7cc00d0c139e82fdb7906051b8e4f" },
    ]),
  }),
  "local-bge-m3": Object.freeze({
    id: "local-bge-m3",
    presetId: "local-bge-m3",
    model: "bge-m3",
    dimensions: 1024,
    pooling: "cls",
    target: "onnx-bge-m3",
    repo: "Xenova/bge-m3",
    revision: "4de13258303883538bd53b696b452bf8099f0858",
    files: Object.freeze([
      { path: "config.json", size: 770, sha256: "734a79bf12d388c1467a4e3ab625f45de7f6906cffcfb93a1eca1787504bed95" },
      { path: "tokenizer.json", size: 17082821, sha256: "6710678b12670bc442b99edc952c4d996ae309a7020c1fa0096dd245c2faf790" },
      { path: "tokenizer_config.json", size: 1173, sha256: "7e4c1cc848840aeccdd763458c18dd525eb0f795c992e00ebe9c28554e7db2d4" },
      { path: "special_tokens_map.json", size: 964, sha256: "8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835" },
      // 外部权重格式：model.onnx（607 KB）与 model.onnx_data（2.27 GB）必须成对存在。
      { path: "onnx/model.onnx", size: 607298, sha256: "5d89a0010dd39aa2cfa8b22bb49f06904c5bbf5877135f877da419480f40cde3" },
      { path: "onnx/model.onnx_data", size: 2266820608, sha256: "1eebfb28493f67bba03ce0ef64bfdc7fc5a3bd9d7493f818bb1d78cd798416b4" },
    ]),
  }),
});

/** 全部内置 ONNX preset id。 */
export const ONNX_PRESET_IDS = Object.freeze(Object.keys(ONNX_MODEL_SPECS));

/**
 * 按 preset id 取规格；非内置 id 返回 undefined。
 * @param {unknown} presetId - preset id。
 * @returns {object|undefined} 规格。
 */
export function findOnnxModelSpec(presetId) {
  if (typeof presetId !== "string") return undefined;
  return Object.hasOwn(ONNX_MODEL_SPECS, presetId) ? ONNX_MODEL_SPECS[presetId] : undefined;
}

/**
 * 固定 revision 的下载 URL（只允许 manifest 内的相对路径）。
 * @param {object} spec - 模型规格。
 * @param {string} filePath - manifest 内的相对路径。
 * @param {string} [base] - 源基址。
 * @returns {string} URL。
 */
export function onnxFileURL(spec, filePath, base = HF_MIRROR_BASE) {
  return `${base}/${spec.repo}/resolve/${spec.revision}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * 清单总字节数。
 * @param {object} spec - 模型规格。
 * @returns {number} 字节数。
 */
export function onnxTotalBytes(spec) {
  return spec.files.reduce((sum, file) => sum + file.size, 0);
}
