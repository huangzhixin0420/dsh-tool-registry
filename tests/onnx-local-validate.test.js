/**
 * 本地维度自检（`lib/onnx/local-validate.js`）的契约。
 *
 * **这个模块的存在理由**：ONNX 路线没有外部端点，`ModelDownloadManager`
 * 默认的 `validate()` 会请求 `{vectorBaseURL}/embeddings`，必然失败，
 * 并把**已经装好的模型误判成 `failed`**。
 *
 * 生产上真实踩过两次（设置页下载器与运行时下载器各一次），
 * 所以这里锁死两件事：
 * 1. 本地自检的存在与行为；
 * 2. **两处下载器都注入它**（不许再漂移回默认实现）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalValidator, isOnnxModelInstalled } from "../lib/onnx/local-validate.js";
import { ONNX_MODEL_SPECS, findOnnxModelSpec } from "../lib/onnx/model-manifest.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("isOnnxModelInstalled：未知规格返回 false", () => {
  assert.equal(isOnnxModelInstalled(undefined, "/tmp"), false);
});

test("isOnnxModelInstalled：目录不存在返回 false（不抛）", () => {
  const spec = findOnnxModelSpec("local-bge-small-zh");
  assert.equal(isOnnxModelInstalled(spec, "/tmp/definitely-not-here-onnx"), false);
});

test("本地自检：未知预设抛错", async () => {
  const validate = createLocalValidator({ runtimeDir: "/tmp/x", modelRoot: "/tmp/y" });
  await assert.rejects(() => validate("nope"), /未知 ONNX 模型预设/u);
});

test("本地自检：权重未就位时抛「模型权重尚未就位」而不是问端点", async () => {
  const validate = createLocalValidator({
    runtimeDir: "/tmp/x",
    modelRoot: "/tmp/definitely-not-here-onnx",
  });
  await assert.rejects(() => validate("local-bge-small-zh"), /模型权重尚未就位/u);
});

test("本地自检的错误信息里绝不出现 vectorBaseURL（那是被修掉的旧症状）", async () => {
  const validate = createLocalValidator({
    runtimeDir: "/tmp/x",
    modelRoot: "/tmp/definitely-not-here-onnx",
  });
  await assert.rejects(
    () => validate("local-bge-small-zh"),
    (error) => {
      assert.ok(!String(error?.message ?? "").includes("vectorBaseURL"));
      return true;
    },
  );
});

// 下面两条是**回归防线**：把「两处下载器都注入本地自检」写成源码断言。
// 这类接线错误不会被单测自然覆盖——它只在真机部署时才暴露（生产实测踩过）。

test("回归：runtime.js 的下载器注入了本地自检", () => {
  const source = readFileSync(path.join(ROOT, "lib/onnx/runtime.js"), "utf8");
  assert.match(source, /validate:\s*\(presetId\)\s*=>\s*createLocalValidator\(/u);
  assert.match(source, /from "\.\/local-validate\.js"/u);
});

test("回归：index.js 的设置页下载器也注入了本地自检", () => {
  const source = readFileSync(path.join(ROOT, "index.js"), "utf8");
  assert.match(source, /validate:\s*createLocalValidator\(/u);
  assert.match(source, /from "\.\/lib\/onnx\/local-validate\.js"/u);
  // 两处必须共用同一个模块，不能各写一份。
  assert.match(source, /createLocalValidator\(\{/u);
});

test("回归：两个下载器都不许出现「走 HTTP 端点自检」的旧写法", () => {
  for (const file of ["lib/onnx/runtime.js", "index.js"]) {
    const source = readFileSync(path.join(ROOT, file), "utf8");
    assert.ok(!/validate:\s*undefined/u.test(source), `${file} 不该把 validate 显式置空`);
  }
});

test("ONNX 清单：四个规格的 target 互不相同（安装目录不会撞车）", () => {
  const targets = Object.values(ONNX_MODEL_SPECS).map((spec) => spec.target);
  assert.equal(new Set(targets).size, targets.length);
});
