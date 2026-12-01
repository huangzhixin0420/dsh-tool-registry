/**
 * 0.7.0 模型下载器：固定 manifest、真实本地 mock HTTP（含 Range/哈希/取消/
 * 单飞/原子发布/路径拒绝）。不访问 Hugging Face，不下载真实权重。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";

import { ModelDownloadManager, ModelDownloadError } from "../lib/model-downloader.js";
import { MODEL_SPECS, findDownloadSpec, findModelSpec, fileURL, resolveModelRoot, totalBytes } from "../lib/model-manifest.js";

const sha = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
/** 测试用 fetch 适配器：直接用 http 请求，避免 undici keep-alive 句柄。 */
async function fetchViaHttp(url, init = {}) {
  const parsed = new URL(url);
  const headers = { ...(init.headers ?? {}) };
  return await new Promise((resolve, reject) => {
    const req = http.request({
      host: parsed.hostname, port: parsed.port, path: `${parsed.pathname}${parsed.search}`,
      method: init.method ?? "GET", headers, agent: false,
    }, (res) => {
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
        body: Readable.toWeb(res),
        async arrayBuffer() {
          const chunks = [];
          for await (const chunk of res) chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks);
        },
        async json() { return JSON.parse((await this.arrayBuffer()).toString("utf8")); },
      });
    });
    req.on("error", reject);
    if (init.signal) {
      const onAbort = () => { req.destroy(new Error("aborted")); };
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal.removeEventListener("abort", onAbort));
    }
    req.end();
  });
}


/** 一个可控的本地文件服务器；记录 Range 请求。 */
function makeFileServer(buffers, options = {}) {
  const hits = [];
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, range: req.headers.range ?? "", ifRange: req.headers["if-range"] ?? "" });
    const pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const name = Object.keys(buffers).find((key) => pathname.endsWith(`/${key}`));
    if (name === undefined) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    const buffer = buffers[name];
    let start = 0;
    if (req.headers.range) {
      hits.push(name);
      const match = /^bytes=(\d+)-/u.exec(req.headers.range);
      if (match) start = Number(match[1]);
    }
    if (start >= buffer.length) {
      res.statusCode = 416;
      res.setHeader("content-range", `bytes */${buffer.length}`);
      res.end();
      return;
    }
    res.statusCode = start > 0 ? 206 : 200;
    res.setHeader("content-length", String(buffer.length - start));
    res.setHeader("etag", options.etag ?? '"fixture-v1"');
    if (start > 0) res.setHeader("content-range", `bytes ${start}-${buffer.length - 1}/${buffer.length}`);
    if (options.slow === true) {
      let offset = start;
      const timer = setInterval(() => {
        if (offset >= buffer.length || res.destroyed) {
          clearInterval(timer);
          res.end();
          return;
        }
        const end = Math.min(buffer.length, offset + options.chunkBytes ?? 256);
        res.write(buffer.subarray(offset, end));
        offset = end;
      }, 15);
      req.on("close", () => clearInterval(timer));
      return;
    }
    res.end(buffer.subarray(start));
  });
  return { server, hits, requests };
}

function specFor(port, id = "test-model", files = null) {
  const a = Buffer.from("A".repeat(12345));
  const b = Buffer.from("B".repeat(6789));
  const selected = files ?? { "a.bin": a, "sub/b.bin": b };
  return {
    spec: {
      id,
      presetId: id,
      model: id,
      dimensions: 2,
      target: id,
      repo: "test/repo",
      revision: "abc123",
      baseUrl: `http://127.0.0.1:${port}`,
      files: Object.entries(selected).map(([filePath, buffer]) => ({ path: filePath, size: buffer.length, sha256: sha(buffer) })),
    },
    buffers: selected,
  };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function tempRoot() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "tr-model-download-"));
}

function managerFor(root, spec, extra = {}) {
  return new ModelDownloadManager({
    root,
    specs: { [spec.presetId]: spec },
    baseURL: "http://127.0.0.1:1/v1",
    fetch: fetchViaHttp,
    validate: async () => ({ ok: true, model: spec.model, dimensions: spec.dimensions }),
    ...extra,
  });
}

async function waitForState(manager, id, state, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const snapshot = await manager.status(id);
    if (snapshot?.state === state) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待 ${id} 进入 ${state} 超时`);
}

test("0.7.0 manifest：四个内置预设、固定 revision、四卡都可下载、512/1024 本机已有", () => {
  assert.equal(Object.keys(MODEL_SPECS).length, 4);
  const mini = findDownloadSpec("local-minilm-multilingual");
  const small = findDownloadSpec("local-bge-small-zh");
  const base = findDownloadSpec("local-bge-base-zh");
  const m3 = findDownloadSpec("local-bge-m3");
  assert.equal(mini.revision, "e8f8c211226b894fcb81acc59f3b34ba3efd5f42");
  assert.equal(small.revision, "7999e1d3359715c523056ef9478215996d62a620");
  assert.equal(base.revision, "f03589ceff5aac7111bd60cfc7d497ca17ecac65");
  assert.equal(m3.revision, "5617a9f61b028005a4858fdac845db406aefb181");
  assert.equal(mini.dimensions, 384);
  assert.equal(small.dimensions, 512);
  assert.equal(base.dimensions, 768);
  assert.equal(m3.dimensions, 1024);
  assert.ok(mini.files.some((file) => file.path === "model.safetensors" && file.size === 470641600));
  assert.ok(small.files.some((file) => file.path === "model.safetensors" && file.size === 95827648));
  assert.ok(base.files.some((file) => file.path === "pytorch_model.bin" && file.size === 409138989));
  assert.ok(m3.files.some((file) => file.path === "pytorch_model.bin" && file.size === 2271145830));
  assert.equal(findModelSpec("local-bge-small-zh").preinstalled, true);
  assert.equal(findModelSpec("local-bge-m3").preinstalled, true);
  assert.equal(findDownloadSpec("local-bge-small-zh").files.every((file) => /^[a-f0-9]{64}$/u.test(file.sha256)), true);
  assert.equal(findDownloadSpec("local-bge-m3").files.every((file) => /^[a-f0-9]{64}$/u.test(file.sha256)), true);
  assert.ok(totalBytes(base) > 400_000_000);
  assert.ok(totalBytes(mini) > 480_000_000);
  assert.ok(totalBytes(m3) > 2_200_000_000);
  for (const spec of Object.values(MODEL_SPECS)) {
    assert.ok(spec.files.every((file) => !path.isAbsolute(file.path) && !file.path.split("/").includes("..")));
  }
  assert.match(fileURL(mini, mini.files[0].path), /^https:\/\/hf-mirror\.com\/sentence-transformers\/paraphrase-multilingual-MiniLM-L12-v2\/resolve\/e8f8c2/);
  assert.equal(resolveModelRoot({ TOOL_REGISTRY_MODEL_ROOT: "/tmp/tr-models" }), path.resolve("/tmp/tr-models"));
  assert.match(resolveModelRoot({}), /models$/u);
});

test("真实本地 HTTP 下载：进度/原子发布/安装 manifest/维度自检通过", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const { server } = makeFileServer(fixture.buffers);
  const port = await listen(server);
  fixture.spec.baseUrl = `http://127.0.0.1:${port}`;
  const manager = managerFor(root, fixture.spec);
  const started = await manager.start(fixture.spec.presetId);
  assert.equal(started.state, "downloading");
  assert.equal(started.totalBytes, 19134);
  const final = await waitForState(manager, fixture.spec.presetId, "installed");
  assert.equal(final.percent, 100);
  assert.equal(final.validation.ok, true);
  assert.equal(fs.existsSync(path.join(root, fixture.spec.target, ".tool-registry-install.json")), true);
  assert.equal(fs.readFileSync(path.join(root, fixture.spec.target, "a.bin")).length, 12345);
  assert.equal(fs.existsSync(path.join(root, fixture.spec.target, ".tool-registry-etags.json")), false);
  const statuses = await manager.statuses();
  assert.equal(JSON.stringify(statuses).includes("Buffer"), false);
  assert.equal((await manager.status(fixture.spec.presetId)).installed, true);
  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("大文件下载中途断流：自动重试并从 .part 续传，不整包重来", async () => {
  // 生产实测：bge-m3（1.27 GB）下载到 61% 时连接被切断
  //（代理 fake-ip 链路中断，undici 报 `terminated` / cause EADDRNOTAVAIL），
  // 整个下载直接判 failed。.part 里已有 811 MB，不该丢。
  const root = await tempRoot();
  const fixture = specFor(1);
  const payload = Buffer.alloc(300000, 0x41);
  fixture.buffers = { "a.bin": payload };
  fixture.spec.files = [{ path: "a.bin", size: payload.length, sha256: sha(payload) }];

  let calls = 0;
  let servedFrom = 0;
  const manager = managerFor(root, fixture.spec, {
    fetch: async (url, init) => {
      calls += 1;
      const range = init?.headers?.Range ?? "";
      const m = /bytes=(\d+)-/u.exec(String(range));
      const from = m ? Number(m[1]) : 0;
      servedFrom = from;
      // 第一次请求：先给 100 KB，再抛错（模拟连接在传输途中被切断）。
      const cut = calls === 1 ? 100000 : payload.length;
      const chunk = payload.subarray(from, Math.min(from + cut, payload.length));
      const isFirst = calls === 1;
      return {
        ok: true,
        status: from > 0 ? 206 : 200,
        headers: {
          get: (name) => {
            const key = String(name).toLowerCase();
            if (key === "content-length") return String(chunk.length);
            if (key === "content-range") return `bytes ${from}-${from + chunk.length - 1}/${payload.length}`;
            return null;
          },
        },
        body: {
          getReader() {
            let step = 0;
            return {
              async read() {
                step += 1;
                if (step === 1) return { done: false, value: chunk };
                if (isFirst) {
                  // 第一次请求：交出 100 KB 后连接被切断。
                  const err = new TypeError("terminated");
                  err.cause = { code: "EADDRNOTAVAIL", message: "read EADDRNOTAVAIL" };
                  throw err;
                }
                return { done: true, value: undefined };
              },
            };
          },
        },
        async arrayBuffer() { return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength); },
      };
    },
  });

  await manager.start(fixture.spec.presetId);
  let st;
  for (let i = 0; i < 200; i += 1) {
    st = await manager.status(fixture.spec.presetId);
    if (st.state === "installed" || st.state === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(st.state, "installed", `应自动续传成功，实际 ${st.state} / ${st.error}`);
  assert.ok(calls >= 2, `应发生重试，实际请求 ${calls} 次`);
  assert.equal(servedFrom, 100000, "第二次请求应从断点续传（Range）");
  assert.equal(fs.readFileSync(path.join(root, fixture.spec.target, "a.bin")).length, payload.length);
  manager.dispose();
  await fsp.rm(root, { recursive: true, force: true });
});

test("镜像源没有该模型资产（HTTP 404）时自动回退到 Hugging Face 官方源", async () => {
  // 生产实测：bge-m3 的资产在 Release tag `v0.8.0-bge-m3`，而镜像源只指向
  // `v0.8.0` → 拼出的直链 404 → 整个下载失败。镜像与官方源应当互为兜底，
  // 不能因为镜像缺一个资产就完全不可用。
  const root = await tempRoot();
  const fixture = specFor(1);
  const { server } = makeFileServer(fixture.buffers);
  const port = await listen(server);
  fixture.spec.baseUrl = `http://127.0.0.1:${port}`;

  let mirrorHits = 0;
  let officialHits = 0;
  const manager = managerFor(root, fixture.spec, {
    // 镜像源：永远 404（模拟资产不在这个 tag 里）。
    mirror: {
      base: "http://127.0.0.1:9/mirror",
      url: () => {
        mirrorHits += 1;
        return "http://127.0.0.1:9/mirror/test-model.tar.gz";
      },
      unpack: async () => { throw new Error("不应走到解包"); },
    },
    fetch: async (url, init) => {
      if (String(url).includes("/mirror/")) {
        mirrorHits += 1;
        return { ok: false, status: 404, headers: { get: () => null }, body: null, async arrayBuffer() { return new ArrayBuffer(0); } };
      }
      officialHits += 1;
      return await fetchViaHttp(url, init);
    },
  });

  const started = await manager.start(fixture.spec.presetId);
  assert.equal(started.state, "downloading");
  const final = await waitForState(manager, fixture.spec.presetId, "installed");
  assert.equal(final.percent, 100);
  assert.equal(final.validation.ok, true);
  assert.ok(mirrorHits > 0, "应先尝试镜像源");
  assert.ok(officialHits > 0, "镜像 404 后应回退到官方源");
  assert.equal(fs.existsSync(path.join(root, fixture.spec.target, "a.bin")), true);
  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("已有合法模型：start 直接 installed，不发起下载，也不重复覆盖", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const target = path.join(root, fixture.spec.target);
  await fsp.mkdir(path.join(target, "sub"), { recursive: true });
  await fsp.writeFile(path.join(target, "a.bin"), fixture.buffers["a.bin"]);
  await fsp.writeFile(path.join(target, "sub/b.bin"), fixture.buffers["sub/b.bin"]);
  let fetchCalls = 0;
  const manager = managerFor(root, fixture.spec, { fetch: async () => { fetchCalls += 1; throw new Error("不应下载"); } });
  const started = await manager.start(fixture.spec.presetId);
  assert.equal(started.state, "installed");
  assert.equal(started.installed, true);
  assert.equal(fetchCalls, 0);
  assert.equal(started.percent, 100);
  manager.dispose();
  await fsp.rm(root, { recursive: true, force: true });
});

test("Range 断点续传：已有 .part 只请求剩余范围，完成后校验通过", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const { server, hits, requests } = makeFileServer(fixture.buffers);
  const port = await listen(server);
  fixture.spec.baseUrl = `http://127.0.0.1:${port}`;
  const temp = path.join(root, `${fixture.spec.target}.partial`);
  await fsp.mkdir(path.join(temp, "sub"), { recursive: true });
  const first = fixture.buffers["a.bin"];
  await fsp.writeFile(path.join(temp, "a.bin.part"), first.subarray(0, 4000));
  await fsp.writeFile(path.join(temp, ".tool-registry-etags.json"), JSON.stringify({ "a.bin": '"fixture-v1"' }));
  const manager = managerFor(root, fixture.spec);
  await manager.start(fixture.spec.presetId);
  const final = await waitForState(manager, fixture.spec.presetId, "installed");
  assert.equal(final.validation.ok, true);
  assert.ok(hits.includes("a.bin"));
  assert.ok(requests.some((request) => request.range !== "" && request.ifRange === '"fixture-v1"'), "续传应带 If-Range ETag");
  assert.ok(fs.readFileSync(path.join(root, fixture.spec.target, "a.bin")).equals(first));
  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("SHA-256 坏包：失败且不发布目标目录，不留假成功", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const badBuffers = { "a.bin": Buffer.from("X".repeat(12345)), "sub/b.bin": fixture.buffers["sub/b.bin"] };
  const { server } = makeFileServer(badBuffers);
  const port = await listen(server);
  fixture.spec.baseUrl = `http://127.0.0.1:${port}`;
  const manager = managerFor(root, fixture.spec);
  await manager.start(fixture.spec.presetId);
  const failed = await waitForState(manager, fixture.spec.presetId, "failed");
  assert.match(failed.error, /SHA-256/u);
  assert.equal(fs.existsSync(path.join(root, fixture.spec.target)), false);
  assert.equal(failed.installed, false);
  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("取消保留 .part，重试从 Range 续传；并发单飞与忙碌拒绝", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const slow = makeFileServer(fixture.buffers, { slow: true, chunkBytes: 128 });
  const port = await listen(slow.server);
  fixture.spec.baseUrl = `http://127.0.0.1:${port}`;
  const manager = managerFor(root, fixture.spec);
  await manager.start(fixture.spec.presetId);
  await waitForState(manager, fixture.spec.presetId, "downloading");
  for (let i = 0; i < 500; i += 1) {
    const current = await manager.status(fixture.spec.presetId);
    if (current.downloadedBytes > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const same = await manager.start(fixture.spec.presetId);
  assert.equal(same.state, "downloading", "同模型重复 start 是单飞");
  const second = specFor(1, "other-model");
  const twoManager = new ModelDownloadManager({
    root: await tempRoot(),
    specs: { [fixture.spec.presetId]: fixture.spec, [second.spec.presetId]: second.spec },
    fetch: fetchViaHttp,
    validate: async () => ({ ok: true, dimensions: 2 }),
  });
  await twoManager.start(fixture.spec.presetId);
  await assert.rejects(() => twoManager.start(second.spec.presetId), (error) => error.code === "download-busy");
  twoManager.dispose();
  const cancelled = await manager.cancel(fixture.spec.presetId);
  assert.equal(cancelled.state, "cancelled");
  assert.ok(fs.existsSync(path.join(root, `${fixture.spec.target}.partial`, "a.bin.part")));
  manager.dispose();
  await new Promise((resolve) => slow.server.close(resolve));

  const fresh = makeFileServer(fixture.buffers);
  const freshPort = await listen(fresh.server);
  fixture.spec.baseUrl = `http://127.0.0.1:${freshPort}`;
  const retry = managerFor(root, fixture.spec);
  await retry.start(fixture.spec.presetId);
  const final = await waitForState(retry, fixture.spec.presetId, "installed");
  assert.equal(final.installed, true);
  assert.ok(fresh.hits.includes("a.bin"));
  retry.dispose();
  await new Promise((resolve) => fresh.server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("服务端忽略 Range 返回 200：安全重下临时文件，不拼接错位", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const originalFetch = fetchViaHttp;
  const { server } = makeFileServer(fixture.buffers);
  const port = await listen(server);
  fixture.spec.baseUrl = `http://127.0.0.1:${port}`;
  const temp = path.join(root, `${fixture.spec.target}.partial`);
  await fsp.mkdir(path.join(temp, "sub"), { recursive: true });
  await fsp.writeFile(path.join(temp, "a.bin.part"), fixture.buffers["a.bin"].subarray(0, 4000));
  const manager = managerFor(root, fixture.spec, {
    fetch: async (url, init) => {
      // 模拟中间层丢掉 Range：对带 Range 的请求返回完整 200。
      const stripped = { ...init, headers: { ...(init.headers ?? {}) } };
      delete stripped.headers.Range;
      delete stripped.headers["If-Range"];
      return originalFetch(url, stripped);
    },
  });
  await manager.start(fixture.spec.presetId);
  const final = await waitForState(manager, fixture.spec.presetId, "installed");
  assert.equal(final.validation.ok, true);
  assert.ok(fs.readFileSync(path.join(root, fixture.spec.target, "a.bin")).equals(fixture.buffers["a.bin"]));
  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("206 但 Content-Range 非法/起点不符：明确 range-invalid，不把部分 body 当全量重写", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const temp = path.join(root, `${fixture.spec.target}.partial`);
  await fsp.mkdir(path.join(temp, "sub"), { recursive: true });
  await fsp.writeFile(path.join(temp, "a.bin.part"), fixture.buffers["a.bin"].subarray(0, 4000));
  const manager = managerFor(root, fixture.spec, {
    fetch: async (url) => ({
      ok: true,
      status: 206,
      headers: { get: (name) => (name.toLowerCase() === "content-range" ? "bytes 9999-12345/12345" : null) },
      body: null,
      async arrayBuffer() { return fixture.buffers["a.bin"].subarray(4000); },
    }),
  });
  await manager.start(fixture.spec.presetId);
  const failed = await waitForState(manager, fixture.spec.presetId, "failed");
  assert.match(failed.error, /Range 响应非法/u);
  assert.equal(fs.existsSync(path.join(root, fixture.spec.target)), false);
  manager.dispose();
  await fsp.rm(root, { recursive: true, force: true });
});

test("目标已存在不覆盖；未知 preset / 路径穿越 / 512 缺失也可下载（无 fetch 时明确报错）", async () => {
  const root = await tempRoot();
  const fixture = specFor(1);
  const target = path.join(root, fixture.spec.target);
  await fsp.mkdir(target, { recursive: true });
  await fsp.writeFile(path.join(target, "keep.txt"), "keep");
  const manager = managerFor(root, fixture.spec);
  await assert.rejects(() => manager.start(fixture.spec.presetId), (error) => error.code === "target-exists");
  assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "keep");
  await assert.rejects(() => manager.start("../../etc"), (error) => error.code === "unknown-preset");
  await assert.rejects(() => manager.start("custom"), (error) => error.code === "unknown-preset");
  assert.throws(() => new ModelDownloadManager({
    root,
    specs: { evil: { ...fixture.spec, files: [{ path: "../escape", size: 1, sha256: sha(Buffer.from("x")) }] } },
  }), (error) => error.code === "bad-manifest");
  const smallSpec = findModelSpec("local-bge-small-zh");
  const bm = new ModelDownloadManager({ root: path.join(root, "empty"), specs: { [smallSpec.presetId]: smallSpec }, fetch: false });
  await assert.rejects(() => bm.start(smallSpec.presetId), (error) => error.code === "no-fetch");
  manager.dispose(); bm.dispose();
  await fsp.rm(root, { recursive: true, force: true });
});

test("缺失/未知模型的下载任务不会假成功；API 只允许内置 preset id 由 model-api 测试覆盖", async () => {
  const root = await tempRoot();
  const manager = new ModelDownloadManager({ root });
  const all = await manager.statuses();
  assert.equal(all.length, 4);
  assert.equal(all.every((snapshot) => typeof snapshot.model === "string" && typeof snapshot.percent === "number"), true);
  assert.equal(all.every((snapshot) => typeof snapshot.state === "string"), true);
  await assert.rejects(() => manager.start("https://evil.example/model.bin"), (error) => error.code === "unknown-preset");
  await assert.rejects(() => manager.start("/Users/leo/models/bge-m3"), (error) => error.code === "unknown-preset");
  manager.dispose();
  await fsp.rm(root, { recursive: true, force: true });
});
