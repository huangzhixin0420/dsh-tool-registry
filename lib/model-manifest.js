/**
 * 本地 embedding 模型的下载清单。
 *
 * 0.7.0 只允许内置预设：清单里的仓库名、固定 commit revision、文件相对路径、
 * 大小与 SHA-256 都是常量。HTTP API **不接受** URL 或路径参数，下载器只按
 * 这里的 manifest 拼接 Hugging Face 镜像地址，避免 SSRF/路径穿越。
 *
 * 大权重（LFS）的 SHA-256 来自 Hugging Face revision metadata 的 `lfs.sha256`；
 * 小文件在实现 0.7.0 时从固定 revision 实际下载并计算 SHA-256。两者都可复核：
 * 固定 revision 的同一路径内容不会漂移。
 *
 * 目标目录默认为 `~/models/<target>`，可用 `TOOL_REGISTRY_MODEL_ROOT` 覆盖
 * （只供测试/部署方调整根目录，仍然不允许 UI 传任意路径）。
 *
 * @module dsh-tool-registry/model-manifest
 */

import os from "node:os";
import path from "node:path";

/** 模型根目录环境变量。 */
export const MODEL_ROOT_ENV = "TOOL_REGISTRY_MODEL_ROOT";

/** Hugging Face 镜像基址（本机可访问；正式下载只走这个固定 origin）。 */
export const HF_MIRROR_BASE = "https://hf-mirror.com";

/** 下载清单 schema 版本；写进安装 manifest，换清单结构时可拒绝旧状态。 */
export const MODEL_MANIFEST_VERSION = 1;

/** 安装 manifest 文件名（放在目标目录内；旧目录没有它也能按文件尺寸识别）。 */
export const INSTALL_MANIFEST_NAME = ".tool-registry-install.json";

/** bge-small-zh-v1.5 的必需文件（本机已有权重；按存在+尺寸识别，不每次哈希）。 */
const BGE_SMALL_FILES = [
  { path: "config.json", size: 776 },
  { path: "config_sentence_transformers.json", size: 124 },
  { path: "modules.json", size: 349 },
  { path: "1_Pooling/config.json", size: 190 },
  { path: "sentence_bert_config.json", size: 52 },
  { path: "special_tokens_map.json", size: 125 },
  { path: "tokenizer.json", size: 439125 },
  { path: "tokenizer_config.json", size: 367 },
  { path: "vocab.txt", size: 109540 },
];

/** bge-m3 的必需文件（本机已有权重；2.27GB 权重只 stat 不 hash）。 */
const BGE_M3_FILES = [
  { path: "config.json", size: 687 },
  { path: "config_sentence_transformers.json", size: 123 },
  { path: "modules.json", size: 349 },
  { path: "1_Pooling/config.json", size: 191 },
  { path: "sentence_bert_config.json", size: 54 },
  { path: "special_tokens_map.json", size: 964 },
  { path: "tokenizer.json", size: 17098108 },
  { path: "tokenizer_config.json", size: 444 },
  { path: "sentencepiece.bpe.model", size: 5069051 },
];

/**
 * 内置模型规格：**四个都有可下载 manifest**。
 * - `preinstalled`：本机通常已有该权重，用于 UI/文档提示；缺失时同样允许下载。
 * - `repo`/`revision`/`files`：固定 commit 的完整必需文件、大小与 SHA-256。
 *   512/1024 旧模型目录没有安装 manifest 时，按这些文件的尺寸识别，不重复下载。
 */
export const MODEL_SPECS = Object.freeze({
  "local-minilm-multilingual": Object.freeze({
    id: "local-minilm-multilingual",
    presetId: "local-minilm-multilingual",
    model: "paraphrase-multilingual-MiniLM-L12-v2",
    dimensions: 384,
    target: "paraphrase-multilingual-MiniLM-L12-v2",
    repo: "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
    revision: "e8f8c211226b894fcb81acc59f3b34ba3efd5f42",
    files: Object.freeze([
      { path: "config.json", size: 645, sha256: "6300193cb75e01cf80c96decef7187dfb33094d97cc1490b7ead6ff134476e4e" },
      { path: "config_sentence_transformers.json", size: 122, sha256: "b8c64b5cece00d8424b4896ea75b512b6008576088497609dfeb6bd63e6d36b8" },
      { path: "modules.json", size: 229, sha256: "8f4b264b80206c830bebbdcae377e137925650a433b689343a63bdc9b3145460" },
      { path: "1_Pooling/config.json", size: 190, sha256: "4be450dde3b0273bb9787637cfbd28fe04a7ba6ab9d36ac48e92b11e350ffc23" },
      { path: "sentence_bert_config.json", size: 53, sha256: "70f4448f31320443fe3557cacea5abf2dcc4915dda8c80646bec9f3bb0aa5a1f" },
      { path: "special_tokens_map.json", size: 239, sha256: "378eb3bf733eb16e65792d7e3fda5b8a4631387ca04d2015199c4d4f22ae554d" },
      { path: "tokenizer.json", size: 9081518, sha256: "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8" },
      { path: "tokenizer_config.json", size: 526, sha256: "5036ea374ffedd706e3bef33e2e0d6953cb868ef8a490e76e32ba0faa37a6b9b" },
      { path: "sentencepiece.bpe.model", size: 5069051, sha256: "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865" },
      { path: "model.safetensors", size: 470641600, sha256: "eaa086f0ffee582aeb45b36e34cdd1fe2d6de2bef61f8a559a1bbc9bd955917b" },
    ]),
  }),
  "local-bge-small-zh": Object.freeze({
    id: "local-bge-small-zh",
    presetId: "local-bge-small-zh",
    model: "bge-small-zh-v1.5",
    dimensions: 512,
    target: "bge-small-zh-v1.5",
    repo: "BAAI/bge-small-zh-v1.5",
    revision: "7999e1d3359715c523056ef9478215996d62a620",
    preinstalled: true,
    files: Object.freeze([
      { path: "config.json", size: 776, sha256: "3853a7979202c348751b753e36f579c41d8da7d36af617d3d907e1fc9b441f2a" },
      { path: "config_sentence_transformers.json", size: 124, sha256: "940d5f50db195fa6e5e6a4f122c095f77880de259d74b14a65779ed48bdd7c56" },
      { path: "modules.json", size: 349, sha256: "84e40c8e006c9b1d6c122e02cba9b02458120b5fb0c87b746c41e0207cf642cf" },
      { path: "1_Pooling/config.json", size: 190, sha256: "aaa8861589f80c961a03cc86c7eeaef7605c1676b9ab55329d33a304738769c6" },
      { path: "sentence_bert_config.json", size: 52, sha256: "84e39fda68ccbff05bfa723ae9c0e70e23e2ec373b76e0f8c6e71af72a693cbf" },
      { path: "special_tokens_map.json", size: 125, sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3" },
      { path: "tokenizer.json", size: 439125, sha256: "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26" },
      { path: "tokenizer_config.json", size: 367, sha256: "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a" },
      { path: "vocab.txt", size: 109540, sha256: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c" },
      { path: "model.safetensors", size: 95827648, sha256: "354763b9b1357bc9c44f62c6be2276321081ed2567773608c0d0785b61d5a026" },
    ]),
  }),
  "local-bge-base-zh": Object.freeze({
    id: "local-bge-base-zh",
    presetId: "local-bge-base-zh",
    model: "bge-base-zh-v1.5",
    dimensions: 768,
    target: "bge-base-zh-v1.5",
    repo: "BAAI/bge-base-zh-v1.5",
    revision: "f03589ceff5aac7111bd60cfc7d497ca17ecac65",
    files: Object.freeze([
      { path: "config.json", size: 998, sha256: "6675c035d945dffc89f77a04a254b87cc193a9185a098bb505fe4963b6ddbac1" },
      { path: "config_sentence_transformers.json", size: 124, sha256: "940d5f50db195fa6e5e6a4f122c095f77880de259d74b14a65779ed48bdd7c56" },
      { path: "modules.json", size: 349, sha256: "84e40c8e006c9b1d6c122e02cba9b02458120b5fb0c87b746c41e0207cf642cf" },
      { path: "1_Pooling/config.json", size: 190, sha256: "c9bef85e8bbf4b2eab4941b3fb62bd33f88686748b478f2e264d256472d9643b" },
      { path: "sentence_bert_config.json", size: 52, sha256: "84e39fda68ccbff05bfa723ae9c0e70e23e2ec373b76e0f8c6e71af72a693cbf" },
      { path: "special_tokens_map.json", size: 125, sha256: "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3" },
      { path: "tokenizer.json", size: 439124, sha256: "7dfbf1966ebf99d471c3796e9b457329d2b2182b817e144f1e904b957745c839" },
      { path: "tokenizer_config.json", size: 366, sha256: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3" },
      { path: "vocab.txt", size: 109540, sha256: "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c" },
      { path: "pytorch_model.bin", size: 409138989, sha256: "731cf5d88ed555a21ff2f2d9fa4db43b10489173ddd9178db3eecfd7a2bae044" },
    ]),
  }),
  "local-bge-m3": Object.freeze({
    id: "local-bge-m3",
    presetId: "local-bge-m3",
    model: "bge-m3",
    dimensions: 1024,
    target: "bge-m3",
    repo: "BAAI/bge-m3",
    revision: "5617a9f61b028005a4858fdac845db406aefb181",
    preinstalled: true,
    files: Object.freeze([
      { path: "config.json", size: 687, sha256: "26159e7ad065073448460117eb24b7a4572f6f4e78eadff65dc0a11c052449fa" },
      { path: "config_sentence_transformers.json", size: 123, sha256: "1eef72430e7194a1e59680e635aed81ffa083f05668dbc5bb1c56c04c0999c38" },
      { path: "modules.json", size: 349, sha256: "84e40c8e006c9b1d6c122e02cba9b02458120b5fb0c87b746c41e0207cf642cf" },
      { path: "1_Pooling/config.json", size: 191, sha256: "e54c164a07274f2eb45bb724f54a79d1efcc90c41573887cd9a29aeee0597352" },
      { path: "sentence_bert_config.json", size: 54, sha256: "eb9b44b13c0f52a3b3685c3b1cbdea1ba8b04bea123b98f61610048940776eb1" },
      { path: "special_tokens_map.json", size: 964, sha256: "8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835" },
      { path: "tokenizer.json", size: 17098108, sha256: "21106b6d7dab2952c1d496fb21d5dc9db75c28ed361a05f5020bbba27810dd08" },
      { path: "tokenizer_config.json", size: 444, sha256: "a62b2b6784f990259fddef5f16388693a8043be4f69179e6a5257eeb3f9abac4" },
      { path: "sentencepiece.bpe.model", size: 5069051, sha256: "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865" },
      { path: "colbert_linear.pt", size: 2100674, sha256: "19bfbae397c2b7524158c919d0e9b19393c5639d098f0a66932c91ed8f5f9abb" },
      { path: "sparse_linear.pt", size: 3516, sha256: "45c93804d2142b8f6d7ec6914ae23a1eee9c6a1d27d83d908a20d2afb3595ad9" },
      { path: "pytorch_model.bin", size: 2271145830, sha256: "b5e0ce3470abf5ef3831aa1bd5553b486803e83251590ab7ff35a117cf6aad38" },
    ]),
  }),
});

/**
 * 解析模型根目录。空值/非字符串回落 `~/models`；相对路径按当前工作目录解析。
 * @param {NodeJS.ProcessEnv|Record<string,string|undefined>} [env] 环境变量。
 * @returns {string} 绝对根目录。
 */
export function resolveModelRoot(env = process.env) {
  const configured = typeof env?.[MODEL_ROOT_ENV] === "string" ? env[MODEL_ROOT_ENV].trim() : "";
  const root = configured.length > 0 ? configured : path.join(os.homedir(), "models");
  return path.resolve(root);
}

/**
 * 按 preset id 取模型规格；非内置 id 返回 `undefined`。
 * @param {unknown} presetId 用户输入。
 * @returns {object|undefined} 规格。
 */
export function findModelSpec(presetId) {
  if (typeof presetId !== "string") return undefined;
  return Object.hasOwn(MODEL_SPECS, presetId) ? MODEL_SPECS[presetId] : undefined;
}

/**
 * 可下载的模型规格；0.7.0 四个内置预设都允许下载（已有模型先按文件识别）。
 * @param {unknown} presetId 用户输入。
 * @returns {object|undefined} 规格。
 */
export function findDownloadSpec(presetId) {
  return findModelSpec(presetId);
}

/**
 * 固定 revision 的下载 URL（只允许 manifest 内的相对路径）。
 * @param {object} spec 模型规格。
 * @param {string} filePath manifest 文件路径。
 * @returns {string} URL。
 */
export function fileURL(spec, filePath) {
  const base = typeof spec.baseUrl === "string" && spec.baseUrl.length > 0 ? spec.baseUrl : HF_MIRROR_BASE;
  return `${base}/${spec.repo}/resolve/${spec.revision}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}

/** 清单总字节数。 */
export function totalBytes(spec) {
  return spec.files.reduce((sum, file) => sum + file.size, 0);
}

/** 安装 manifest 的 schema 形状（测试/文档共用）。 */
export function installManifest(spec) {
  return {
    schema: MODEL_MANIFEST_VERSION,
    presetId: spec.presetId,
    model: spec.model,
    revision: spec.revision,
    files: spec.files.map(({ path: filePath, size, sha256 }) => ({ path: filePath, size, sha256 })),
  };
}
