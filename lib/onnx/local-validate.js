/**
 * 本地 ONNX 权重的维度自检（**不走 HTTP**）。
 *
 * ## 为什么必须有这个
 *
 * `ModelDownloadManager` 的默认 `validate()` 会请求 `{vectorBaseURL}/embeddings`
 * 做维度自检。ONNX 路线**没有外部端点**（向量在插件自己的子进程里算），
 * 走默认实现必然失败，错误信息是「当前没有配置 vectorBaseURL，无法做
 * embedding 维度自检」，并把**已经装好的模型误判成 `failed`**。
 *
 * 实测踩过两次：
 * 1. `lib/onnx/runtime.js` 的下载器（运行时按需下载）没注入本地自检；
 * 2. `index.js` 的下载器（设置页「下载并启用」）也没注入。
 *
 * ⇒ 本模块是**唯一真源**，两处都从这里取，避免再漂移。
 *
 * ## 自检做什么
 *
 * 直接加载本地 ONNX 权重跑一次推理，核对输出维度与清单声明一致。
 * 这同时验证了三件事：权重在位、运行时在位、模型真能出正确维度的向量。
 *
 * @module dsh-tool-registry/onnx/local-validate
 */

import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { findOnnxModelSpec } from "./model-manifest.js";
import { LocalOnnxEmbeddings } from "./embedding-channel.js";

/**
 * 判断模型权重是否已就位（按清单文件的**存在 + 尺寸**，不做哈希）。
 *
 * 尺寸不符说明是半截文件——断点续传中断的残留，必须当成未就位，
 * 否则会把坏权重交给 onnxruntime。
 *
 * @param {object} spec - ONNX 模型规格。
 * @param {string} modelRoot - 模型根目录。
 * @returns {boolean} 是否就位。
 */
export function isOnnxModelInstalled(spec, modelRoot) {
  if (spec === undefined) return false;
  const root = path.join(modelRoot, spec.target);
  return spec.files.every((file) => {
    const full = path.join(root, file.path);
    if (!existsSync(full)) return false;
    try {
      // 尺寸不符 = 半截文件（断点续传中断的残留），当成未就位。
      return statSync(full).size === file.size;
    } catch {
      return false;
    }
  });
}

/**
 * 构造一个「本地维度自检」函数，绑到给定的运行时与模型根目录。
 *
 * @param {object} options - 选项。
 * @param {string} options.runtimeDir - transformers 运行时目录。
 * @param {string} options.modelRoot - 模型根目录。
 * @param {(message: string) => void} [options.logger] - 日志。
 * @returns {(presetId: string) => Promise<object>} 自检实现（参数为 presetId）。
 */
export function createLocalValidator({ runtimeDir, modelRoot, logger }) {
  /**
   * @param {string} presetId - 模型预设 id。
   * @returns {Promise<object>} 自检结果。
   */
  return async function validateLocally(presetId) {
    const spec = findOnnxModelSpec(presetId);
    if (spec === undefined) throw new Error("未知 ONNX 模型预设");
    if (!isOnnxModelInstalled(spec, modelRoot)) throw new Error("模型权重尚未就位");
    const transformerPkg = path.join(runtimeDir, "node_modules", "@huggingface", "transformers", "package.json");
    if (!existsSync(transformerPkg)) throw new Error("推理运行时尚未安装");
    const channel = new LocalOnnxEmbeddings({
      runtimeDir,
      modelDir: path.join(modelRoot, spec.target),
      pooling: spec.pooling,
      dtype: "fp32",
      ...(logger === undefined ? {} : { logger }),
    });
    try {
      const ready = await channel.warmup({ timeoutMs: 180_000 });
      if (!ready) throw new Error("推理子进程预热失败");
      const vectors = await channel.embed(["tool-registry onnx model check"]);
      const dimension = Array.isArray(vectors[0]) ? vectors[0].length : 0;
      if (dimension !== spec.dimensions) {
        throw new Error(`维度自检返回 ${dimension} 维，期望 ${spec.dimensions}`);
      }
      return { ok: true, model: spec.model, dimensions: dimension, baseURL: "local-onnx" };
    } finally {
      channel.dispose();
    }
  };
}
