/**
 * 本地 ONNX 向量路线的单元测试。
 *
 * 覆盖：清单契约、运行时安装器判据、后端适配层接口、缓存隔离键。
 * **不跑真实推理**（需要下载权重与 npm 运行时）——推理的真实验证见 README 的实测记录。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  ONNX_MODEL_SPECS,
  ONNX_PRESET_IDS,
  findOnnxModelSpec,
  onnxFileURL,
  onnxTotalBytes,
  resolveOnnxModelRoot,
} from "../lib/onnx/model-manifest.js";
import {
  PINNED_TRANSFORMERS_VERSION,
  RuntimeInstaller,
  TRANSFORMERS_PACKAGE_NAME,
} from "../lib/onnx/runtime-installer.js";
import { readVectorConfig, VECTOR_BACKEND_LOCAL_ONNX, VECTOR_BACKEND_HTTP } from "../lib/vector-config.js";

test("ONNX 模型清单", () => {
  test("四个内置预设齐全，维度覆盖 384/512/768/1024", () => {
    assert.deepEqual(ONNX_PRESET_IDS, [
      "local-minilm-multilingual",
      "local-bge-small-zh",
      "local-bge-base-zh",
      "local-bge-m3",
    ]);
    assert.equal(ONNX_MODEL_SPECS["local-minilm-multilingual"].dimensions, 384);
    assert.equal(ONNX_MODEL_SPECS["local-bge-small-zh"].dimensions, 512);
    assert.equal(ONNX_MODEL_SPECS["local-bge-base-zh"].dimensions, 768);
    assert.equal(ONNX_MODEL_SPECS["local-bge-m3"].dimensions, 1024);
  });

  test("每个规格都有 repo/revision/池化口径与非空文件清单", () => {
    for (const spec of Object.values(ONNX_MODEL_SPECS)) {
      assert.equal(spec.repo.startsWith("Xenova/"), true);
      assert.match(String(spec.revision), /^[a-f0-9]{40}$/u);
      assert.ok(String(["cls", "mean"]).includes(spec.pooling));
      assert.ok(spec.files.length > 0);
      assert.equal(spec.target.startsWith("onnx-"), true);
    }
  });

  test("每个文件都有合法尺寸与 SHA-256", () => {
    for (const spec of Object.values(ONNX_MODEL_SPECS)) {
      for (const file of spec.files) {
        assert.equal(Number.isSafeInteger(file.size), true);
        assert.ok(file.size > 0);
        assert.match(String(file.sha256), /^[a-f0-9]{64}$/u);
      }
    }
  });

  test("bge-m3 是外部权重格式：model.onnx 与 model.onnx_data 必须成对", () => {
    const spec = ONNX_MODEL_SPECS["local-bge-m3"];
    const graph = spec.files.find((file) => file.path === "onnx/model.onnx");
    const data = spec.files.find((file) => file.path === "onnx/model.onnx_data");
    assert.ok(graph !== undefined);
    assert.ok(data !== undefined);
    // 图很小（607 KB），权重在 data 里（2.27 GB）——缺任一都无法推理。
    assert.ok(graph.size < 1_000_000);
    assert.ok(data.size > 1_000_000_000);
  });

  test("只有 fp32 权重：清单里不出现量化变体", () => {
    for (const spec of Object.values(ONNX_MODEL_SPECS)) {
      const onnxFiles = spec.files.filter((file) => file.path.startsWith("onnx/"));
      assert.ok(onnxFiles.length > 0);
      for (const file of onnxFiles) {
        assert.doesNotMatch(String(file.path), /quantized|int8|uint8|q4|fp16|bnb4/u);
      }
    }
  });

  test("未知 preset 返回 undefined", () => {
    assert.equal(findOnnxModelSpec("nope"), undefined);
    assert.equal(findOnnxModelSpec(undefined), undefined);
  });

  test("下载 URL 只拼 manifest 内的相对路径", () => {
    const spec = ONNX_MODEL_SPECS["local-bge-base-zh"];
    const url = onnxFileURL(spec, "onnx/model.onnx");
    assert.equal(url, `https://hf-mirror.com/${spec.repo}/resolve/${spec.revision}/onnx/model.onnx`);
    assert.ok(!String(url).includes(".."));
  });

  test("总字节数等于文件尺寸之和", () => {
    for (const spec of Object.values(ONNX_MODEL_SPECS)) {
      const sum = spec.files.reduce((acc, file) => acc + file.size, 0);
      assert.equal(onnxTotalBytes(spec), sum);
    }
  });

  test("模型根目录可被环境变量覆盖", () => {
    assert.match(String(resolveOnnxModelRoot({})), /models$/u);
    assert.equal(resolveOnnxModelRoot({ TOOL_REGISTRY_MODEL_ROOT: "/tmp/xx" }), "/tmp/xx");
  });
});

test("ONNX 运行时安装器", () => {
  test("钉死精确版本（不带 ^ 或 ~）", () => {
    assert.equal(PINNED_TRANSFORMERS_VERSION, "4.2.0");
    assert.doesNotMatch(String(PINNED_TRANSFORMERS_VERSION), /[\^~]/u);
  });

  test("安装目录在数据目录内且名字固定", () => {
    const installer = new RuntimeInstaller("/tmp/data");
    assert.equal(installer.runtimeDir, "/tmp/data/onnx-runtime");
  });

  test("sharp 原生件候选路径覆盖当前平台的 @img 布局", () => {
    const installer = new RuntimeInstaller("/tmp/data");
    const candidates = installer.sharpNativeCandidates("darwin", "arm64");
    assert.ok(candidates.length > 0);
    assert.ok(String(candidates[0].binding).includes("@img/sharp-darwin-arm64"));
    assert.ok(String(candidates[0].libvipsDir).includes("@img/sharp-libvips-darwin-arm64"));
  });

  test("linux 有 glibc/musl 两个候选，win32 的 libvips 与 binding 同目录", () => {
    const installer = new RuntimeInstaller("/tmp/data");
    const linux = installer.sharpNativeCandidates("linux", "x64");
    assert.equal(linux.length, 2);
    assert.ok(linux[0].binding.includes("sharp-linux-x64"));
    assert.ok(linux[1].binding.includes("sharp-linuxmusl-x64"));
    const win = installer.sharpNativeCandidates("win32", "x64");
    assert.equal(win[0].libvipsDir, win[0].binding.replace(/[\\/][^\\/]+$/u, ""));
  });

  test("未安装时 isReady 为 false", async () => {
    const installer = new RuntimeInstaller("/tmp/does-not-exist-onnx");
    assert.equal(await installer.isReady(), false);
    assert.equal(await installer.installedVersion(), null);
  });

  test("无包管理器时给出可复制的手工安装命令", async () => {
    const installer = new RuntimeInstaller("/tmp/data-2", "4.2.0", { pmProbe: async () => null });
    const ok = await installer.ensure();
    assert.equal(ok, false);
    assert.equal(installer.getProgress().phase, "error");
    assert.ok(String(installer.getProgress().error).includes("手工执行"));
  });

  test("npm 探测走 npm → pnpm 顺序", async () => {
    const installer = new RuntimeInstaller("/tmp/data-3");
    const candidates = installer.buildPmCandidates();
    assert.equal(candidates[0].label, "npm");
    assert.equal(candidates[1].label, "pnpm");
  });

  test("模块名是 transformers", () => {
    assert.equal(TRANSFORMERS_PACKAGE_NAME, "@huggingface/transformers");
  });
});

test("向量后端配置", () => {
  test("默认后端是 http（既有部署不因升级而行为变更）", () => {
    const config = readVectorConfig({ vectorSearch: true });
    assert.equal(config.backend, VECTOR_BACKEND_HTTP);
  });

  test("local-onnx 显式选择生效", () => {
    const config = readVectorConfig({ vectorSearch: true, vectorBackend: "local-onnx" });
    assert.equal(config.backend, VECTOR_BACKEND_LOCAL_ONNX);
  });

  test("非法后端回落默认", () => {
    assert.equal(readVectorConfig({ vectorBackend: "nope" }).backend, VECTOR_BACKEND_HTTP);
    assert.equal(readVectorConfig({ vectorBackend: 123 }).backend, VECTOR_BACKEND_HTTP);
  });

  test("local-onnx 后端不需要 baseURL 就算已配置", () => {
    const config = readVectorConfig({ vectorSearch: true, vectorBackend: "local-onnx", vectorModel: "bge-base-zh-v1.5" });
    assert.equal(config.baseURL, "http://127.0.0.1:18888/v1");
    assert.equal(config.model, "bge-base-zh-v1.5");
  });
});
