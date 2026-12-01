/**
 * 模型镜像源（tar.gz 整包）的单元测试。
 *
 * 覆盖两件事：
 * 1. **解包器**（`lib/onnx/mirror-source.js`）：真实 tar 结构（ustar 头 + pax 扩展头 +
 *    GNU 长名 + 目录成员）、路径穿越/绝对路径/符号链接拒绝、哈希与尺寸核对、
 *    缺文件、gzip 损坏、包身份核对；
 * 2. **下载器接线**（`ModelDownloadManager` 的 `mirror` 选项）：整包 + Range 续传 +
 *    原子发布 + 归档不进最终目录 + 取消保留 `.part`。
 *
 * 不访问网络：归档在内存里用真实 tar 结构现场拼出来。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import http from "node:http";
import crypto from "node:crypto";
import { Readable } from "node:stream";

import {
  assertSafeMemberPath,
  createMirrorSource,
  mirrorArchiveURL,
  unpackMirrorArchive,
} from "../lib/onnx/mirror-source.js";
import { ModelDownloadManager } from "../lib/model-downloader.js";
import { normalizeMirrorBase } from "../lib/vector-config.js";
import { OnnxVectorRuntime } from "../lib/onnx/runtime.js";

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

// ---- tar 构造（与真实包的形态一致：每个成员前带 pax mtime 头） ----

/** 按 tar 头格式拼一个 512 字节头块。 */
function tarHeader({ name, size, type = "0", linkname = "", usePrefix = false }) {
  const block = Buffer.alloc(512, 0);
  const prefix = usePrefix ? path.posix.dirname(name) : "";
  const base = usePrefix ? path.posix.basename(name) : name;
  block.write(base, 0, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  if (linkname.length > 0) block.write(linkname, 157, "utf8");
  block.write("ustar\0", 257);
  block.write("00", 263);
  if (usePrefix) block.write(prefix, 345, "utf8");
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += block[index];
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

/** 一条 pax 记录（`<字节长度> <键>=<值>\n`，长度包含自身前缀）。 */
function paxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let length = Buffer.byteLength(body) + String(Buffer.byteLength(body)).length + 1;
  for (;;) {
    const candidate = Buffer.from(`${length} ${body}`, "utf8");
    if (candidate.length === length) return candidate;
    length = candidate.length;
  }
}

/** 一个带数据区的成员（自动补齐 512 对齐）。 */
function tarEntry({ name, data = Buffer.alloc(0), type = "0", linkname = "", usePrefix = false, pax = true }) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const parts = [];
  if (pax !== false) {
    const record = paxRecord("mtime", "1796104160.9543457");
    parts.push(tarHeader({ name: "././@PaxHeader", size: record.length, type: "x" }), record);
    const pad = (512 - (record.length % 512)) % 512;
    if (pad > 0) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(tarHeader({ name, size: payload.length, type, linkname, usePrefix }), payload);
  const pad = (512 - (payload.length % 512)) % 512;
  if (pad > 0) parts.push(Buffer.alloc(pad, 0));
  return Buffer.concat(parts);
}

/** 把若干成员拼成 tar（末尾两个全零块）。 */
function buildTar(entries) {
  return Buffer.concat([...entries, Buffer.alloc(1024, 0)]);
}

/** 把 tar 压成 tar.gz。 */
function gzip(buffer) {
  return zlib.gzipSync(buffer);
}

/**
 * 构造一个模型规格 + 与之匹配的归档。
 * @param {object} [options] 选项。
 * @param {object} [options.overrides] 覆盖某个清单文件的哈希/尺寸。
 * @param {string[]} [options.drop] 从归档里删掉的清单文件。
 * @param {object} [options.extraEntries] 追加的自定义成员。
 * @param {object} [options.manifestPatch] 覆盖包内 manifest.json 的字段。
 * @param {boolean} [options.prefixModel] 成员是否带 `model/` 前缀。
 * @returns {{spec: object, archive: Buffer}} 规格与归档。
 */
function makeFixture(options = {}) {
  const files = [
    { path: "config.json", data: Buffer.from('{"hidden_size":512}') },
    { path: "tokenizer.json", data: Buffer.from(`{"vocab":${"x".repeat(4096)}}`) },
    { path: "onnx/model.onnx", data: Buffer.alloc(700 * 1024, 7) },
  ];
  const drop = new Set(options.drop ?? []);
  const overrides = options.overrides ?? {};
  const specFiles = files.map((file) => {
    const override = overrides[file.path] ?? {};
    return {
      path: file.path,
      size: override.size ?? file.data.length,
      sha256: override.sha256 ?? sha256(file.data),
    };
  });
  const prefixModel = options.prefixModel !== false;
  const entries = [];
  if (prefixModel) entries.push(tarEntry({ name: "model/", type: "5" }));
  for (const file of files) {
    if (drop.has(file.path)) continue;
    const name = prefixModel ? `model/${file.path}` : file.path;
    entries.push(tarEntry({ name, data: file.data }));
  }
  const manifest = {
    presetId: "local-bge-small-zh",
    model: "bge-small-zh-v1.5",
    dimensions: 512,
    pooling: "cls",
    target: "onnx-bge-small-zh-v1.5",
    repo: "Xenova/bge-small-zh-v1.5",
    revision: "75c43b069aac4d136ba6bc1122f995fedcfd2781",
    files: specFiles,
    ...(options.manifestPatch ?? {}),
  };
  entries.push(tarEntry({ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest), "utf8") }));
  entries.push(tarEntry({ name: "LICENSE", data: Buffer.from("MIT License\n") }));
  for (const extra of options.extraEntries ?? []) entries.push(extra);
  const spec = {
    id: "local-bge-small-zh",
    presetId: "local-bge-small-zh",
    model: "bge-small-zh-v1.5",
    dimensions: 512,
    pooling: "cls",
    target: "onnx-bge-small-zh-v1.5",
    repo: "Xenova/bge-small-zh-v1.5",
    revision: "75c43b069aac4d136ba6bc1122f995fedcfd2781",
    files: specFiles,
  };
  return { spec, archive: gzip(buildTar(entries)) };
}

/** 临时目录。 */
async function tempRoot() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "tr-mirror-"));
}

/** 断言某个 promise 以指定错误码失败。 */
async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.code, code, `期望错误码 ${code}，实际 ${error?.code}（${error?.message}）`);
    return true;
  });
}

// ---- 地址归一与 URL ----

test("镜像源地址归一：只接受 http(s) 绝对值，其他一律归空串", () => {
  assert.equal(normalizeMirrorBase("https://github.com/o/r/releases/download/v0.8.0"), "https://github.com/o/r/releases/download/v0.8.0");
  assert.equal(normalizeMirrorBase("  https://example.test/mirror/  "), "https://example.test/mirror");
  assert.equal(normalizeMirrorBase("http://10.0.0.2:8080/models"), "http://10.0.0.2:8080/models");
  assert.equal(normalizeMirrorBase(""), "");
  assert.equal(normalizeMirrorBase("   "), "");
  assert.equal(normalizeMirrorBase(undefined), "");
  assert.equal(normalizeMirrorBase(123), "");
  assert.equal(normalizeMirrorBase("ftp://example.test/x"), "");
  assert.equal(normalizeMirrorBase("example.test/x"), "");
  assert.equal(normalizeMirrorBase("/var/models"), "");
  assert.equal(normalizeMirrorBase(" http:// "), "");
});

test("归档直链 = <镜像根>/<presetId>.tar.gz", () => {
  const source = createMirrorSource({ base: "https://github.com/o/r/releases/download/v0.8.0/" });
  assert.equal(source.base, "https://github.com/o/r/releases/download/v0.8.0");
  assert.equal(
    source.url({ presetId: "local-bge-small-zh" }),
    "https://github.com/o/r/releases/download/v0.8.0/local-bge-small-zh.tar.gz",
  );
  assert.equal(mirrorArchiveURL("https://h.test/a", "local-bge-m3"), "https://h.test/a/local-bge-m3.tar.gz");
});

test("非法镜像地址构造源头即报错（不静默回落成 hf-mirror）", () => {
  assert.throws(() => createMirrorSource({ base: "" }), (error) => error.code === "bad-mirror");
  assert.throws(() => createMirrorSource({ base: "ftp://x/y" }), (error) => error.code === "bad-mirror");
  assert.throws(() => createMirrorSource({}), (error) => error.code === "bad-mirror");
});

// ---- 正常解包 ----

test("正常解包：model/ 前缀、目录成员、pax 头、清单外成员都正确跳过", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture();
  const archiveFile = path.join(root, "local-bge-small-zh.tar.gz");
  await fsp.writeFile(archiveFile, archive);

  const progress = [];
  const result = await unpackMirrorArchive({
    archive: archiveFile,
    tempDir: temp,
    spec,
    onProgress: (update) => progress.push(update),
  });

  assert.deepEqual(result.files.sort(), ["config.json", "onnx/model.onnx", "tokenizer.json"]);
  assert.equal(result.bytes, spec.files.reduce((sum, file) => sum + file.size, 0));
  assert.equal(fs.readFileSync(path.join(temp, "config.json"), "utf8"), '{"hidden_size":512}');
  assert.equal(fs.statSync(path.join(temp, "onnx/model.onnx")).size, 700 * 1024);
  // 清单外成员（LICENSE）与包清单本身不落到模型目录。
  assert.equal(fs.existsSync(path.join(temp, "LICENSE")), false);
  assert.equal(fs.existsSync(path.join(temp, "manifest.json")), false);
  // 进度回调覆盖多块（700 KB 文件跨多个 256 KB 读块）。
  assert.ok(progress.length > 3);
  assert.equal(progress.at(-1).bytes, result.bytes);
  assert.equal(progress.at(-1).files, 3);

  await fsp.rm(root, { recursive: true, force: true });
});

test("没有 model/ 前缀的包也能装（容忍打包差异）", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture({ prefixModel: false });
  const archiveFile = path.join(root, "flat.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  const result = await unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec });
  assert.equal(result.files.length, 3);
  assert.equal(fs.existsSync(path.join(temp, "onnx/model.onnx")), true);
  await fsp.rm(root, { recursive: true, force: true });
});

test("pax 的 path 覆盖与 GNU 长文件名都能被解析", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const data = Buffer.from("pax-and-gnu");
  const longName = `model/onnx/${"d".repeat(120)}.onnx`;
  const spec = {
    presetId: "p",
    files: [
      { path: "pax.txt", size: data.length, sha256: sha256(data) },
      { path: longName.slice("model/".length), size: data.length, sha256: sha256(data) },
    ],
  };
  // 1) pax path 覆盖：头里的名字是占位，真实名字在 pax 记录里。
  const paxData = Buffer.concat([paxRecord("path", "model/pax.txt"), paxRecord("mtime", "1")]);
  const paxParts = [
    tarHeader({ name: "././@PaxHeader", size: paxData.length, type: "x" }),
    paxData,
    Buffer.alloc((512 - (paxData.length % 512)) % 512, 0),
    tarHeader({ name: "placeholder", size: data.length, type: "0" }),
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512, 0),
  ];
  // 2) GNU 长名：typeflag=L 的成员数据就是下一成员的完整名字。
  const longNameData = Buffer.from(`${longName}\0`, "utf8");
  const gnuParts = [
    tarHeader({ name: "././@LongLink", size: longNameData.length, type: "L" }),
    longNameData,
    Buffer.alloc((512 - (longNameData.length % 512)) % 512, 0),
    tarHeader({ name: `${"d".repeat(90)}.onnx`, size: data.length, type: "0" }),
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512, 0),
  ];
  const manifest = Buffer.from(JSON.stringify({ presetId: "p", files: spec.files }), "utf8");
  const archive = gzip(Buffer.concat([
    ...paxParts,
    ...gnuParts,
    tarHeader({ name: "manifest.json", size: manifest.length, type: "0" }),
    manifest,
    Buffer.alloc((512 - (manifest.length % 512)) % 512, 0),
    Buffer.alloc(1024, 0),
  ]));
  const archiveFile = path.join(root, "names.tar.gz");
  await fsp.writeFile(archiveFile, archive);

  const result = await unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec });
  assert.deepEqual(result.files.sort(), ["pax.txt", longName.slice("model/".length)].sort());
  assert.equal(fs.readFileSync(path.join(temp, "pax.txt"), "utf8"), "pax-and-gnu");
  await fsp.rm(root, { recursive: true, force: true });
});

test("ustar prefix 字段的成员也能拼回完整路径", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const data = Buffer.from("prefixed");
  const spec = { presetId: "p", files: [{ path: "onnx/model.onnx", size: data.length, sha256: sha256(data) }] };
  const manifest = Buffer.from(JSON.stringify({ presetId: "p", files: spec.files }), "utf8");
  const archive = gzip(Buffer.concat([
    tarEntry({ name: "model/onnx/model.onnx", data, usePrefix: true, pax: false }),
    tarHeader({ name: "manifest.json", size: manifest.length }),
    manifest,
    Buffer.alloc((512 - (manifest.length % 512)) % 512, 0),
    Buffer.alloc(1024, 0),
  ]));
  const archiveFile = path.join(root, "prefix.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  await unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec });
  assert.equal(fs.readFileSync(path.join(temp, "onnx/model.onnx"), "utf8"), "prefixed");
  await fsp.rm(root, { recursive: true, force: true });
});

// ---- 路径安全 ----

test("成员名安全校验：拒绝穿越/绝对路径/盘符/反斜杠/NUL", () => {
  assert.equal(assertSafeMemberPath("model/config.json"), "model/config.json");
  assert.equal(assertSafeMemberPath("./model/config.json"), "model/config.json");
  for (const bad of [
    "../evil",
    "model/../../evil",
    "/etc/passwd",
    "C:/windows/x",
    "model\\config.json",
    "model/\0config.json",
    "",
    "./",
  ]) {
    assert.throws(() => assertSafeMemberPath(bad), (error) => error.code === "archive-path", `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test("归档里出现 ../ 穿越成员：整包失败，不写任何越界文件", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec } = makeFixture();
  const evil = Buffer.from("pwned");
  const manifest = Buffer.from(JSON.stringify({ presetId: "local-bge-small-zh", files: spec.files }), "utf8");
  const archive = gzip(buildTar([
    tarEntry({ name: "model/../../evil.txt", data: evil }),
    tarHeader({ name: "manifest.json", size: manifest.length }),
    manifest,
    Buffer.alloc((512 - (manifest.length % 512)) % 512, 0),
  ]));
  const archiveFile = path.join(root, "evil.tar.gz");
  await fsp.writeFile(archiveFile, archive);

  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-path");
  assert.equal(fs.existsSync(path.join(root, "evil.txt")), false);
  assert.equal(fs.existsSync(path.join(path.dirname(root), "evil.txt")), false);
  await fsp.rm(root, { recursive: true, force: true });
});

test("归档里出现绝对路径成员：拒绝", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec } = makeFixture();
  const archive = gzip(buildTar([tarEntry({ name: "/tmp/evil-absolute.txt", data: Buffer.from("x") })]));
  const archiveFile = path.join(root, "abs.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-path");
  assert.equal(fs.existsSync("/tmp/evil-absolute.txt"), false);
  await fsp.rm(root, { recursive: true, force: true });
});

test("归档里出现符号链接/硬链接：拒绝（不解引用、不落盘）", async () => {
  const root = await tempRoot();
  const { spec } = makeFixture();
  for (const type of ["2", "1", "3", "4", "6"]) {
    const temp = path.join(root, `install-${type}`);
    await fsp.mkdir(temp, { recursive: true });
    const archive = gzip(buildTar([
      tarEntry({ name: "model/onnx/model.onnx", type, linkname: "/etc/passwd", data: Buffer.alloc(0) }),
    ]));
    const archiveFile = path.join(root, `link-${type}.tar.gz`);
    await fsp.writeFile(archiveFile, archive);
    await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-member-type");
    assert.equal(fs.existsSync(path.join(temp, "onnx/model.onnx")), false);
  }
  await fsp.rm(root, { recursive: true, force: true });
});

// ---- 完整性 ----

test("哈希不符：失败并清掉归档与已解出的文件（不留半成品）", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture({
    overrides: { "onnx/model.onnx": { sha256: "0".repeat(64) } },
  });
  const archiveFile = path.join(root, "bad-hash.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  const source = createMirrorSource({ base: "https://h.test/releases/v1" });

  await rejectsWithCode(source.unpack({ archive: archiveFile, tempDir: temp, spec }), "hash-mismatch");
  assert.equal(fs.existsSync(archiveFile), false, "坏包必须删掉，否则续传只会重撞同一份坏包");
  for (const file of spec.files) {
    assert.equal(fs.existsSync(path.join(temp, file.path)), false, `${file.path} 不应残留`);
  }
  await fsp.rm(root, { recursive: true, force: true });
});

test("尺寸不符（头里声明的大小与清单不同）：失败", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture({ overrides: { "config.json": { size: 999 } } });
  const archiveFile = path.join(root, "bad-size.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-size");
  await fsp.rm(root, { recursive: true, force: true });
});

test("缺文件：包里少了清单要求的成员即失败", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture({ drop: ["tokenizer.json"] });
  const archiveFile = path.join(root, "missing.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-missing");
  await fsp.rm(root, { recursive: true, force: true });
});

test("损坏的 gzip：失败且报 archive-corrupt", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture();
  const broken = Buffer.from(archive);
  // 破坏 gzip 中段：解压流会中途报错。
  broken.fill(0xff, Math.floor(broken.length / 2), Math.floor(broken.length / 2) + 64);
  const archiveFile = path.join(root, "corrupt.tar.gz");
  await fsp.writeFile(archiveFile, broken);
  // gzip 坏在哪个字节是不确定的：只要「明确失败且不发布」即可，错误码必须
  // 落在归档完整性这一类里（不允许静默成功）。
  await assert.rejects(
    unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }),
    (error) => /^(archive-corrupt|archive-checksum|archive-truncated|archive-size|archive-missing)$/u.test(String(error?.code)),
  );
  assert.equal(fs.existsSync(path.join(temp, spec.files[0].path)), false);
  await fsp.rm(root, { recursive: true, force: true });
});

test("截断的归档（只下了半个包）：失败且不发布", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture();
  const archiveFile = path.join(root, "truncated.tar.gz");
  await fsp.writeFile(archiveFile, archive.subarray(0, Math.floor(archive.length / 2)));
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-corrupt");
  await fsp.rm(root, { recursive: true, force: true });
});

test("tar 头校验和不符：失败（手工篡改字节）", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const data = Buffer.from("hello");
  const spec = { presetId: "p", files: [{ path: "hello.txt", size: data.length, sha256: sha256(data) }] };
  const tar = buildTar([tarEntry({ name: "model/hello.txt", data })]);
  // 篡改第一个头块的文件名区域（不改校验和）：解包必须拒绝。
  const headerOffset = 1024; // 前面的 pax 头 + 数据占了两块
  tar[headerOffset] = 0x41;
  const archiveFile = path.join(root, "bad-checksum.tar.gz");
  await fsp.writeFile(archiveFile, gzip(tar));
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-checksum");
  await fsp.rm(root, { recursive: true, force: true });
});

test("包身份核对：manifest.json 的 presetId 不符即失败", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture({ manifestPatch: { presetId: "local-bge-base-zh" } });
  const archiveFile = path.join(root, "wrong-preset.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-manifest");
  await fsp.rm(root, { recursive: true, force: true });
});

test("包内清单与插件清单哈希不一致：失败（不信任任何一方说了算）", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec } = makeFixture();
  const lyingManifest = {
    presetId: "local-bge-small-zh",
    files: [{ path: "config.json", size: spec.files[0].size, sha256: "f".repeat(64) }],
  };
  const manifest = Buffer.from(JSON.stringify(lyingManifest), "utf8");
  const entries = [
    tarEntry({ name: "model/config.json", data: Buffer.from('{"hidden_size":512}') }),
    tarEntry({ name: "model/tokenizer.json", data: Buffer.from(`{"vocab":${"x".repeat(4096)}}`) }),
    tarEntry({ name: "model/onnx/model.onnx", data: Buffer.alloc(700 * 1024, 7) }),
    tarHeader({ name: "manifest.json", size: manifest.length }),
    manifest,
    Buffer.alloc((512 - (manifest.length % 512)) % 512, 0),
  ];
  const archiveFile = path.join(root, "lying.tar.gz");
  await fsp.writeFile(archiveFile, gzip(buildTar(entries)));
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-manifest");
  await fsp.rm(root, { recursive: true, force: true });
});

test("缺 manifest.json：无法核对包身份，失败", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec } = makeFixture();
  const entries = [
    tarEntry({ name: "model/config.json", data: Buffer.from('{"hidden_size":512}') }),
    tarEntry({ name: "model/tokenizer.json", data: Buffer.from(`{"vocab":${"x".repeat(4096)}}`) }),
    tarEntry({ name: "model/onnx/model.onnx", data: Buffer.alloc(700 * 1024, 7) }),
  ];
  const archiveFile = path.join(root, "no-manifest.tar.gz");
  await fsp.writeFile(archiveFile, gzip(buildTar(entries)));
  await rejectsWithCode(unpackMirrorArchive({ archive: archiveFile, tempDir: temp, spec }), "archive-missing-manifest");
  await fsp.rm(root, { recursive: true, force: true });
});

test("取消（AbortError）保留归档，续传才有意义", async () => {
  const root = await tempRoot();
  const temp = path.join(root, "install");
  await fsp.mkdir(temp, { recursive: true });
  const { spec, archive } = makeFixture();
  const archiveFile = path.join(root, "abort.tar.gz");
  await fsp.writeFile(archiveFile, archive);
  const controller = new AbortController();
  controller.abort();
  const source = createMirrorSource({ base: "https://h.test/releases/v1" });
  await assert.rejects(
    source.unpack({ archive: archiveFile, tempDir: temp, spec, signal: controller.signal }),
    (error) => error.name === "AbortError",
  );
  assert.equal(fs.existsSync(archiveFile), true, "用户取消不是坏包，归档必须留着");
  await fsp.rm(root, { recursive: true, force: true });
});

// ---- 下载器接线（整包 + Range 续传 + 原子发布） ----

/** 本地归档服务器：支持 Range，并记录请求。 */
function makeArchiveServer(payload, options = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ range: req.headers.range ?? "" });
    const range = req.headers.range;
    if (options.ignoreRange !== true && typeof range === "string" && range.startsWith("bytes=")) {
      const start = Number(range.slice("bytes=".length).split("-")[0]);
      if (start >= payload.length) {
        res.statusCode = 416;
        res.end();
        return;
      }
      res.statusCode = 206;
      res.setHeader("content-range", `bytes ${start}-${payload.length - 1}/${payload.length}`);
      res.setHeader("content-length", String(payload.length - start));
      res.end(payload.subarray(start));
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-length", String(payload.length));
    res.end(payload);
  });
  return { server, requests };
}

/** 把 fetch 适配到本地 http 服务器（避免 undici keep-alive 句柄）。 */
async function fetchViaHttp(url, init = {}) {
  const parsed = new URL(url);
  return await new Promise((resolve, reject) => {
    const req = http.request({
      host: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: init.method ?? "GET",
      headers: { ...(init.headers ?? {}) },
      agent: false,
    }, (res) => {
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
        body: Readable.toWeb(res),
      });
    });
    req.on("error", reject);
    if (init.signal) {
      const onAbort = () => req.destroy(Object.assign(new Error("aborted"), { name: "AbortError" }));
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal.removeEventListener("abort", onAbort));
    }
    req.end();
  });
}

/** 等待某个预设进入目标状态。 */
async function waitForState(manager, id, state, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const snapshot = await manager.status(id);
    if (snapshot?.state === state) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待 ${id} 进入 ${state} 超时`);
}

test("镜像路线：整包下载 + 解包 + 原子发布，归档不进最终目录", async () => {
  const root = await tempRoot();
  const { spec, archive } = makeFixture();
  const { server, requests } = makeArchiveServer(archive);
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const mirror = createMirrorSource({ base: `http://127.0.0.1:${port}/releases/v0.8.0` });
  const manager = new ModelDownloadManager({
    root,
    specs: { [spec.presetId]: spec },
    fetch: fetchViaHttp,
    mirror,
    validate: async () => ({ ok: true, model: spec.model, dimensions: spec.dimensions }),
  });

  const started = await manager.start(spec.presetId);
  assert.equal(started.state, "downloading");
  const final = await waitForState(manager, spec.presetId, "installed");
  assert.equal(final.percent, 100);
  assert.equal(final.installed, true);

  // 只发了一次请求，且是归档直链（没有任何逐文件 URL）。
  assert.equal(requests.length, 1);
  assert.equal(requests[0].range, "");
  const target = path.join(root, spec.target);
  for (const file of spec.files) {
    const full = path.join(target, file.path);
    assert.equal(fs.existsSync(full), true, `${file.path} 应已发布`);
    assert.equal(sha256(fs.readFileSync(full)), file.sha256);
  }
  assert.equal(fs.existsSync(path.join(target, ".tool-registry-mirror.tar.gz")), false, "归档必须被清掉");
  assert.equal(fs.existsSync(path.join(target, ".tool-registry-install.json")), true);
  assert.equal(fs.existsSync(path.join(root, `${spec.target}.partial`)), false, "临时目录应已原子改名");

  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("镜像路线 Range 续传：已有 .part 只请求剩余范围", async () => {
  const root = await tempRoot();
  const { spec, archive } = makeFixture();
  const { server, requests } = makeArchiveServer(archive);
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const mirror = createMirrorSource({ base: `http://127.0.0.1:${port}/rel` });

  // 预置半个归档（模拟上次取消）。
  const partialDir = path.join(root, `${spec.target}.partial`);
  await fsp.mkdir(partialDir, { recursive: true });
  const half = Math.floor(archive.length / 2);
  await fsp.writeFile(path.join(partialDir, ".tool-registry-mirror.tar.gz.part"), archive.subarray(0, half));

  const manager = new ModelDownloadManager({
    root,
    specs: { [spec.presetId]: spec },
    fetch: fetchViaHttp,
    mirror,
    validate: async () => ({ ok: true, model: spec.model, dimensions: spec.dimensions }),
  });
  await manager.start(spec.presetId);
  const final = await waitForState(manager, spec.presetId, "installed");
  assert.equal(final.installed, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].range, `bytes=${half}-`, "必须从已下载位置续传");
  assert.equal(sha256(fs.readFileSync(path.join(root, spec.target, "onnx/model.onnx"))), spec.files[2].sha256);

  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("镜像路线：服务端忽略 Range 时安全重下整包，不拼接错位", async () => {
  const root = await tempRoot();
  const { spec, archive } = makeFixture();
  const { server } = makeArchiveServer(archive, { ignoreRange: true });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const mirror = createMirrorSource({ base: `http://127.0.0.1:${port}/rel` });
  const partialDir = path.join(root, `${spec.target}.partial`);
  await fsp.mkdir(partialDir, { recursive: true });
  await fsp.writeFile(path.join(partialDir, ".tool-registry-mirror.tar.gz.part"), archive.subarray(0, 1024));

  const manager = new ModelDownloadManager({
    root,
    specs: { [spec.presetId]: spec },
    fetch: fetchViaHttp,
    mirror,
    validate: async () => ({ ok: true, model: spec.model, dimensions: spec.dimensions }),
  });
  await manager.start(spec.presetId);
  const final = await waitForState(manager, spec.presetId, "installed");
  assert.equal(final.installed, true);
  assert.equal(sha256(fs.readFileSync(path.join(root, spec.target, "config.json"))), spec.files[0].sha256);

  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("镜像路线：坏包（哈希不符）失败且不发布目标目录", async () => {
  const root = await tempRoot();
  const { spec, archive } = makeFixture({ overrides: { "config.json": { sha256: "1".repeat(64) } } });
  const { server } = makeArchiveServer(archive);
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const mirror = createMirrorSource({ base: `http://127.0.0.1:${port}/rel` });
  const manager = new ModelDownloadManager({
    root,
    specs: { [spec.presetId]: spec },
    fetch: fetchViaHttp,
    mirror,
    validate: async () => ({ ok: true, model: spec.model, dimensions: spec.dimensions }),
  });
  await manager.start(spec.presetId);
  const failed = await waitForState(manager, spec.presetId, "failed");
  assert.match(failed.error, /SHA-256/u);
  assert.equal(fs.existsSync(path.join(root, spec.target)), false);

  manager.dispose();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

test("镜像路线：下载中取消保留 .part，状态为 cancelled", async () => {
  const root = await tempRoot();
  const { spec, archive } = makeFixture();
  // 慢速服务器：先发一半，不再结束。
  let server;
  const requests = [];
  server = http.createServer((req, res) => {
    requests.push({ range: req.headers.range ?? "" });
    res.statusCode = 200;
    res.setHeader("content-length", String(archive.length));
    res.write(archive.subarray(0, 1024));
    // 故意不 end：等客户端取消。
  });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const mirror = createMirrorSource({ base: `http://127.0.0.1:${port}/rel` });
  const manager = new ModelDownloadManager({
    root,
    specs: { [spec.presetId]: spec },
    fetch: fetchViaHttp,
    mirror,
    validate: async () => ({ ok: true, model: spec.model, dimensions: spec.dimensions }),
  });
  await manager.start(spec.presetId);
  // 等第一个块落盘，再取消。
  const partFile = path.join(root, `${spec.target}.partial`, ".tool-registry-mirror.tar.gz.part");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (!fs.existsSync(partFile) || fs.statSync(partFile).size === 0)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const cancelled = await manager.cancel(spec.presetId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(fs.existsSync(partFile), true, "取消后临时包必须保留，供续传");

  manager.dispose();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(root, { recursive: true, force: true });
});

// ---- ONNX 运行时接线 ----

test("ONNX 运行时：mirrorBase 归一并透传，空串回落默认源", () => {
  const base = new OnnxVectorRuntime({ dataDir: "/tmp/x", modelName: "bge-small-zh-v1.5" });
  assert.equal(base.mirrorBase, "", "默认不启用镜像源");
  const withMirror = new OnnxVectorRuntime({
    dataDir: "/tmp/x",
    modelName: "bge-small-zh-v1.5",
    mirrorBase: "  https://github.com/o/r/releases/download/v0.8.0/  ",
  });
  assert.equal(withMirror.mirrorBase, "https://github.com/o/r/releases/download/v0.8.0");
  const invalid = new OnnxVectorRuntime({
    dataDir: "/tmp/x",
    modelName: "bge-small-zh-v1.5",
    mirrorBase: "ftp://nope/x",
  });
  assert.equal(invalid.mirrorBase, "", "非法地址按未配置处理，回落默认 HF 源");
});
