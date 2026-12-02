/**
 * 模型镜像源：从「单个 tar.gz 整包」安装 ONNX 权重。
 *
 * ## 为什么需要它
 *
 * 默认源（0.9.1 起）= 官方分发仓 `<镜像根>/<presetId>.tar.gz`（本模块负责）；
 * 显式把 `vectorModelMirror` 清空才会退回旧的逐文件路线
 * `https://hf-mirror.com/{repo}/resolve/{revision}/{path}`。内网机器常常访问不到
 * hf-mirror / huggingface.co，但能访问公开的 GitHub Release（`dsh-onnx-models`
 * 之类）。那里的资产是**整包** `<presetId>.tar.gz`，包内结构：
 *
 * ```text
 * manifest.json      —— 包清单（presetId / model / dimensions / files[path,size,sha256]）
 * LICENSE
 * model/             —— 真正的模型文件（`model/config.json`、`model/onnx/model.onnx` …）
 * ```
 *
 * 因此这里做两件事：**流式解包**（`zlib.createGunzip` + 手写 tar 解析，零新依赖）
 * 与**逐文件 SHA-256 核对**（哈希一律取插件清单 `lib/onnx/model-manifest.js`，
 * 包内 `manifest.json` 只用来交叉核对 presetId，不构成第二真相）。
 *
 * ## 不变量
 *
 * - **不把整包读进内存**：解包按 512 字节头 + 成员数据流式写盘（bge-m3 解压后
 *   2.3 GB，任何一次性 `gunzipSync` 都会把进程打死）；
 * - **路径安全**：成员名校验拒绝绝对路径、`..`、反斜杠、NUL，以及符号链接/
 *   硬链接/设备/FIFO 等非普通文件；写入前再用 `path.relative` 复核一次不出根；
 * - **校验不削弱**：每个成员一边写盘一边算 SHA-256，写完立刻比对清单哈希；
 *   尺寸不符、缺文件、重复成员、gzip 损坏、tar 头校验和不符都直接失败；
 * - **失败清理**：完整性类失败会删掉归档与已解出的半成品（否则下次续传只会
 *   再次撞同一份坏包）；用户主动取消（`AbortError`）保留归档，续传才有意义。
 *
 * 下载本身（HTTP + Range 续传 + 原子发布）仍由 `ModelDownloadManager` 负责，
 * 本模块只提供「URL 怎么拼」与「归档怎么装进临时目录」。
 *
 * @module dsh-tool-registry/onnx/mirror-source
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { ModelDownloadError } from "../model-downloader.js";
import { normalizeMirrorBase } from "../vector-config.js";

/** tar 头/数据对齐块长。 */
const TAR_BLOCK_BYTES = 512;

/** 归档内模型文件的前缀（打包时把权重放在 `model/` 下）。 */
export const MIRROR_MODEL_PREFIX = "model/";

/** 归档内清单文件名（用于交叉核对 presetId）。 */
export const MIRROR_MANIFEST_NAME = "manifest.json";

/** 扩展头/清单这类小成员的内存上限（正常只有几 KB）。 */
const MAX_SMALL_MEMBER_BYTES = 1024 * 1024;

/** 解包时每写入这么多字节检查一次取消信号。 */
const ABORT_CHECK_BYTES = 4 * 1024 * 1024;

/** 解包读流的高水位：比默认 64 KB 大一些，减少迭代次数。 */
const READ_CHUNK_BYTES = 256 * 1024;

/** 抛一个带错误码的模型下载错误（`code` 供 API/日志区分）。 */
function fail(message, code, status = 502) {
  throw new ModelDownloadError(message, { code, status });
}

/** 取消信号对应的错误（与下载器共用 `AbortError` 语义）。 */
function abortError() {
  return Object.assign(new Error("解包已取消"), { name: "AbortError" });
}

/**
 * 读 tar 头里的 NUL 结尾 ASCII/UTF-8 字段。
 * @param {Buffer} block 头块。
 * @param {number} offset 起始偏移。
 * @param {number} length 字段长度。
 * @returns {string} 去掉尾部 NUL 与空白的文本。
 */
function readCString(block, offset, length) {
  const slice = block.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  const end = zero === -1 ? slice.length : zero;
  return slice.subarray(0, end).toString("utf8").replace(/\s+$/u, "");
}

/**
 * 解析 tar 头的八进制数字字段。
 * @param {Buffer} block 头块。
 * @param {number} offset 起始偏移。
 * @param {number} length 字段长度。
 * @param {string} label 字段名（错误文案用）。
 * @returns {number} 数值。
 */
function readOctal(block, offset, length, label) {
  if ((block[offset] & 0x80) !== 0) {
    // GNU base-256 编码：本插件清单里的文件远不到 8 GB，遇到即视为格式不支持。
    fail(`镜像包 tar 头使用了不支持的 base-256 编码（${label}）`, "archive-format");
  }
  const raw = readCString(block, offset, length).trim();
  if (raw.length === 0) return 0;
  if (!/^[0-7]+$/u.test(raw)) {
    fail(`镜像包 tar 头的 ${label} 字段非法：${raw.slice(0, 20)}`, "archive-format");
  }
  return Number.parseInt(raw, 8);
}

/**
 * 校验 tar 头的校验和（损坏/被篡改的归档会在这里就被挡住）。
 * @param {Buffer} block 头块。
 * @returns {void}
 */
function verifyHeaderChecksum(block) {
  const declared = readOctal(block, 148, 8, "chksum");
  let sum = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : block[index];
  }
  if (sum !== declared) {
    fail("镜像包 tar 头校验和不匹配（归档损坏或被篡改）", "archive-checksum");
  }
}

/** 全零块 = 归档结束标记。 */
function isZeroBlock(block) {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

/**
 * 解析 pax 扩展头记录（`<长度> <键>=<值>\n` 的重复序列）。
 * @param {Buffer} buffer 扩展头数据。
 * @returns {Map<string,string>} 键值表。
 */
function parsePaxRecords(buffer) {
  const records = new Map();
  let index = 0;
  while (index < buffer.length) {
    const space = buffer.indexOf(0x20, index);
    if (space === -1) break;
    const lengthText = buffer.subarray(index, space).toString("ascii");
    if (!/^\d+$/u.test(lengthText)) break;
    const length = Number(lengthText);
    // 末尾是换行，记录体在 [space+1, index+length-1)。
    if (!Number.isSafeInteger(length) || length <= 0 || index + length > buffer.length) break;
    const body = buffer.subarray(space + 1, index + length - 1).toString("utf8");
    const equals = body.indexOf("=");
    if (equals > 0) records.set(body.slice(0, equals), body.slice(equals + 1));
    index += length;
  }
  return records;
}

/**
 * 成员名安全校验：拒绝绝对路径、`..`、反斜杠、NUL 与空名。
 *
 * 返回的是**相对路径**（已去掉 `.`/空段），调用方仍需用 `path.relative`
 * 复核一次不出根——两道检查是刻意的：名字层面的规则挡常见攻击，
 * 路径层面的检查兜住平台差异。
 *
 * @param {string} name 归档内成员名。
 * @returns {string} 归一后的相对路径。
 */
export function assertSafeMemberPath(name) {
  if (typeof name !== "string" || name.length === 0) {
    fail("镜像包包含空成员名", "archive-path", 400);
  }
  if (name.includes("\0")) {
    fail(`镜像包成员名包含 NUL：${name.slice(0, 80)}`, "archive-path", 400);
  }
  if (name.includes("\\")) {
    // tar 是 POSIX 格式；出现反斜杠只可能是恶意构造（Windows 绝对路径/穿越）。
    fail(`镜像包成员名包含反斜杠：${name.slice(0, 80)}`, "archive-path", 400);
  }
  if (name.startsWith("/")) {
    fail(`镜像包成员名是绝对路径：${name.slice(0, 80)}`, "archive-path", 400);
  }
  if (/^[A-Za-z]:/u.test(name)) {
    fail(`镜像包成员名是盘符路径：${name.slice(0, 80)}`, "archive-path", 400);
  }
  const segments = name.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      fail(`镜像包成员名包含路径穿越：${name.slice(0, 80)}`, "archive-path", 400);
    }
  }
  const normalized = segments.filter((segment) => segment !== "" && segment !== ".").join("/");
  if (normalized.length === 0) {
    fail("镜像包成员名归一后为空", "archive-path", 400);
  }
  return normalized;
}

/** 目标是否落在根目录内（含根本身）。 */
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * 把 tar 成员路径映射成插件清单里的相对路径。
 *
 * 包内是 `model/<清单路径>`；也容忍打包时没带前缀的形态。
 *
 * @param {string} memberPath 归一后的成员路径。
 * @returns {string} 对应的清单相对路径。
 */
function toManifestPath(memberPath) {
  return memberPath.startsWith(MIRROR_MODEL_PREFIX) ? memberPath.slice(MIRROR_MODEL_PREFIX.length) : memberPath;
}

/**
 * 顺序读流的分块读取器：按需凑够 N 字节，或按块消费 N 字节。
 *
 * 之所以不用 `gunzipSync`：bge-m3 解压后 2.3 GB，一次性展开会直接把事件循环
 * 进程打爆。这里让数据「来多少走多少」，内存占用只跟块大小有关。
 */
class ChunkReader {
  /** @type {AsyncIterator<Buffer>} 数据源迭代器。 */
  #iterator;

  /** 尚未消费的字节。 */
  #pending = Buffer.alloc(0);

  /** 数据源是否已耗尽。 */
  #ended = false;

  /**
   * @param {AsyncIterable<Buffer>} iterable 数据源（通常是 gunzip 流）。
   */
  constructor(iterable) {
    this.#iterator = iterable[Symbol.asyncIterator]();
  }

  /** 是否已到流末尾且无残留字节。 */
  get drained() {
    return this.#ended && this.#pending.length === 0;
  }

  /** 至少凑够 min 字节（流已尽时返回 false）。 */
  async #fill(min) {
    while (this.#pending.length < min && !this.#ended) {
      const { value, done } = await this.#iterator.next();
      if (done) {
        this.#ended = true;
        break;
      }
      if (value === undefined || value === null || value.length === 0) continue;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    }
    return this.#pending.length >= min;
  }

  /**
   * 精确读 N 字节（只用于头块与几 KB 的小成员）。
   * @param {number} count 字节数。
   * @param {string} label 用途（错误文案用）。
   * @returns {Promise<Buffer>} 读到的字节。
   */
  async readExactly(count, label) {
    if (count === 0) return Buffer.alloc(0);
    if (!(await this.#fill(count))) {
      fail(`镜像包被截断：${label}不足 ${count} 字节`, "archive-truncated");
    }
    const out = this.#pending.subarray(0, count);
    this.#pending = this.#pending.subarray(count);
    return out;
  }

  /**
   * 分块消费 N 字节（大成员走这里，不整体进内存）。
   * @param {number} count 字节数。
   * @param {((chunk: Buffer) => Promise<void>|void)} [onChunk] 每块回调。
   * @returns {Promise<void>} 消费完成。
   */
  async consume(count, onChunk) {
    let remaining = count;
    while (remaining > 0) {
      if (this.#pending.length === 0) {
        if (!(await this.#fill(1))) {
          fail("镜像包被截断：成员数据不完整", "archive-truncated");
        }
      }
      const take = Math.min(remaining, this.#pending.length);
      const piece = this.#pending.subarray(0, take);
      this.#pending = this.#pending.subarray(take);
      remaining -= take;
      if (onChunk !== undefined) await onChunk(piece);
    }
  }

  /** 跳过 N 字节。 */
  async skip(count) {
    await this.consume(count);
  }

  /** 跳过成员数据的块对齐填充。 */
  async skipPadding(size) {
    const padding = (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
    if (padding > 0) await this.skip(padding);
  }
}

/** 关闭写流并等待落盘。 */
async function closeWriteStream(stream) {
  if (stream.destroyed) return;
  await new Promise((resolve, reject) => {
    stream.once("finish", resolve);
    stream.once("error", reject);
    stream.end();
  });
}

/** 顺序写一块（callback 形式自带背压，且保证顺序）。 */
async function writeChunk(stream, chunk) {
  await new Promise((resolve, reject) => {
    stream.write(chunk, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * 解包 tar.gz 到临时目录，并逐个核对清单哈希；**任何失败都会清理现场**。
 *
 * 清理包含「删归档」：哈希不符/路径穿越这类问题说明归档本身不可信，
 * 留着它只会让下一次续传重撞同一份坏包。用户主动取消（`AbortError`）
 * 是唯一例外——取消后要能续传。
 *
 * @param {object} options 选项。
 * @param {string} options.archive 归档文件绝对路径。
 * @param {string} options.tempDir 临时目录（必须存在）。
 * @param {object} options.spec 模型规格（`files[path,size,sha256]`）。
 * @param {(progress: {bytes: number, index: number, files: number}) => void} [options.onProgress] 进度回调。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<{files: string[], bytes: number}>} 写出的清单路径与总字节。
 */
export async function unpackMirrorArchive(options) {
  try {
    return await extractTarGz(options);
  } catch (error) {
    await cleanupAfterFailure({
      archive: options.archive,
      tempDir: options.tempDir,
      spec: options.spec,
      error,
    });
    throw error;
  }
}

/**
 * 解包 tar.gz 到临时目录，并逐个核对清单哈希（内部实现，不做清理）。
 *
 * @param {object} options 选项。
 * @param {string} options.archive 归档文件绝对路径。
 * @param {string} options.tempDir 临时目录（必须存在）。
 * @param {object} options.spec 模型规格（`files[path,size,sha256]`）。
 * @param {(progress: {bytes: number, index: number, files: number}) => void} [options.onProgress] 进度回调。
 * @param {AbortSignal} [options.signal] 取消信号。
 * @returns {Promise<{files: string[], bytes: number}>} 写出的清单路径与总字节。
 */
async function extractTarGz({ archive, tempDir, spec, onProgress, signal }) {
  const targets = new Map(spec.files.map((file) => [file.path, file]));
  const seen = new Set();
  const written = [];
  let extractedBytes = 0;
  let sinceAbortCheck = 0;

  const source = fs.createReadStream(archive, { highWaterMark: READ_CHUNK_BYTES });
  const gunzip = zlib.createGunzip();
  source.on("error", (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  const reader = new ChunkReader(gunzip);

  let paxPath = "";
  let paxSize = undefined;
  let gnuLongName = "";
  let manifestBuffer = null;

  try {
    while (!reader.drained) {
      if (signal?.aborted === true) throw abortError();
      const header = await reader.readExactly(TAR_BLOCK_BYTES, "tar 头");
      if (isZeroBlock(header)) break;
      verifyHeaderChecksum(header);

      const typeFlag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
      const headerSize = readOctal(header, 124, 12, "size");
      const ustarPrefix = header.subarray(257, 262).toString("ascii") === "ustar"
        ? readCString(header, 345, 155)
        : "";
      const headerName = readCString(header, 0, 100);
      const joinedName = ustarPrefix.length > 0 ? `${ustarPrefix}/${headerName}` : headerName;

      // pax 扩展头：下一成员的 path/size 覆盖值。
      if (typeFlag === "x" || typeFlag === "X") {
        if (headerSize > MAX_SMALL_MEMBER_BYTES) fail("镜像包 pax 扩展头过大", "archive-format");
        const data = await reader.readExactly(headerSize, "pax 扩展头");
        await reader.skipPadding(headerSize);
        const records = parsePaxRecords(data);
        if (records.has("path")) paxPath = records.get("path");
        if (records.has("size")) paxSize = Number(records.get("size"));
        continue;
      }
      // 全局 pax 头：本插件不消费，跳过。
      if (typeFlag === "g") {
        await reader.skip(headerSize);
        await reader.skipPadding(headerSize);
        continue;
      }
      // GNU 长文件名：数据就是下一成员的完整名字。
      if (typeFlag === "L") {
        if (headerSize > MAX_SMALL_MEMBER_BYTES) fail("镜像包 GNU 长名记录过大", "archive-format");
        const data = await reader.readExactly(headerSize, "GNU 长名记录");
        await reader.skipPadding(headerSize);
        gnuLongName = data.toString("utf8").replace(/\0.*$/su, "");
        continue;
      }
      // GNU 长链接名：只对链接成员有意义，而链接成员一律拒绝，直接跳过。
      if (typeFlag === "K") {
        await reader.skip(headerSize);
        await reader.skipPadding(headerSize);
        continue;
      }

      let size = headerSize;
      if (paxSize !== undefined && Number.isSafeInteger(paxSize) && paxSize >= 0) size = paxSize;
      const declaredName = gnuLongName.length > 0 ? gnuLongName : (paxPath.length > 0 ? paxPath : joinedName);
      paxPath = "";
      paxSize = undefined;
      gnuLongName = "";

      // 目录成员：内容为空，直接跳过（写入时按需建父目录）。
      if (typeFlag === "5") {
        await reader.skip(size);
        await reader.skipPadding(size);
        continue;
      }
      // 只接受普通文件；符号链接/硬链接/设备/FIFO 一律拒绝。
      if (typeFlag !== "0" && typeFlag !== "7") {
        fail(
          `镜像包包含不支持的成员类型（typeflag=${JSON.stringify(typeFlag)}）：拒绝符号链接、硬链接与设备文件`,
          "archive-member-type",
          400,
        );
      }

      const memberPath = assertSafeMemberPath(declaredName);
      const manifestPath = toManifestPath(memberPath);
      const expected = targets.get(manifestPath);

      if (expected === undefined) {
        if (manifestPath === MIRROR_MANIFEST_NAME || memberPath === MIRROR_MANIFEST_NAME) {
          if (size > MAX_SMALL_MEMBER_BYTES) fail("镜像包 manifest.json 过大", "archive-format");
          manifestBuffer = Buffer.from(await reader.readExactly(size, "manifest.json"));
        } else {
          // LICENSE 等清单外成员：丢弃。
          await reader.skip(size);
        }
        await reader.skipPadding(size);
        continue;
      }

      if (seen.has(manifestPath)) {
        fail(`镜像包包含重复成员：${manifestPath}`, "archive-duplicate", 400);
      }
      if (size !== expected.size) {
        fail(`镜像包内 ${manifestPath} 大小 ${size} 字节，与清单 ${expected.size} 字节不符`, "archive-size");
      }
      const target = path.join(tempDir, manifestPath);
      if (!inside(tempDir, target)) {
        fail(`镜像包成员越界：${manifestPath}`, "archive-path", 400);
      }
      await fsp.mkdir(path.dirname(target), { recursive: true });

      const hash = createHash("sha256");
      const out = fs.createWriteStream(target, { flags: "w" });
      let fileBytes = 0;
      try {
        await reader.consume(size, async (chunk) => {
          hash.update(chunk);
          fileBytes += chunk.length;
          if (fileBytes > expected.size) {
            fail(`镜像包内 ${manifestPath} 超出清单大小`, "archive-size");
          }
          await writeChunk(out, chunk);
          extractedBytes += chunk.length;
          sinceAbortCheck += chunk.length;
          if (sinceAbortCheck >= ABORT_CHECK_BYTES) {
            sinceAbortCheck = 0;
            if (signal?.aborted === true) throw abortError();
          }
          onProgress?.({ bytes: extractedBytes, index: seen.size, files: targets.size });
        });
      } finally {
        await closeWriteStream(out);
      }
      await reader.skipPadding(size);

      if (fileBytes !== expected.size) {
        fail(`镜像包内 ${manifestPath} 实际 ${fileBytes} 字节，与清单 ${expected.size} 字节不符`, "archive-size");
      }
      const digest = hash.digest("hex");
      if (digest !== expected.sha256) {
        fail(`镜像包内 ${manifestPath} SHA-256 校验失败`, "hash-mismatch");
      }
      seen.add(manifestPath);
      written.push(manifestPath);
    }
  } catch (error) {
    if (error instanceof ModelDownloadError) throw error;
    if (error?.name === "AbortError") throw error;
    const message = String(error?.message ?? error).replace(/\s+/gu, " ").slice(0, 200);
    fail(`镜像包解析失败（gzip/tar 损坏）：${message}`, "archive-corrupt");
  } finally {
    gunzip.destroy();
    source.destroy();
  }

  // 缺文件：解包成功但没有出现清单要求的所有文件。
  const missing = spec.files.map((file) => file.path).filter((filePath) => !seen.has(filePath));
  if (missing.length > 0) {
    fail(`镜像包缺少清单文件：${missing.join("、")}`, "archive-missing");
  }
  if (manifestBuffer === null) {
    fail("镜像包缺少 manifest.json，无法核对包身份", "archive-missing-manifest");
  }

  // 包内清单只用来交叉核对：presetId 必须一致，同名文件的哈希必须与插件清单逐字相同。
  let declared;
  try {
    declared = JSON.parse(manifestBuffer.toString("utf8"));
  } catch {
    fail("镜像包 manifest.json 不是合法 JSON", "archive-manifest");
  }
  if (declared?.presetId !== spec.presetId) {
    fail(
      `镜像包 manifest.json 的 presetId=${String(declared?.presetId)}，与请求的 ${spec.presetId} 不符`,
      "archive-manifest",
    );
  }
  const declaredFiles = Array.isArray(declared.files) ? declared.files : [];
  for (const file of spec.files) {
    const item = declaredFiles.find((candidate) => candidate?.path === file.path);
    if (item === undefined) continue;
    if (item.sha256 !== file.sha256 || item.size !== file.size) {
      fail(`镜像包 manifest.json 与插件清单不一致：${file.path}`, "archive-manifest");
    }
  }

  return { files: written, bytes: extractedBytes };
}

/**
 * 失败后清理：删掉归档与已解出的半成品，避免下次续传撞同一份坏包。
 *
 * 用户主动取消时**保留归档**——否则断点续传就没有意义了。
 *
 * @param {object} options 选项。
 * @param {string} options.archive 归档路径。
 * @param {string} options.tempDir 临时目录。
 * @param {object} options.spec 模型规格。
 * @param {unknown} options.error 触发清理的错误。
 * @returns {Promise<void>} 清理完成。
 */
async function cleanupAfterFailure({ archive, tempDir, spec, error }) {
  const aborted = error?.name === "AbortError";
  if (!aborted) {
    await fsp.rm(archive, { force: true }).catch(() => {});
    await fsp.rm(`${archive}.part`, { force: true }).catch(() => {});
  }
  for (const file of spec.files) {
    const target = path.join(tempDir, file.path);
    if (!inside(tempDir, target)) continue;
    await fsp.rm(target, { force: true }).catch(() => {});
  }
}

/**
 * 归档直链：`<镜像根>/<presetId>.tar.gz`。
 *
 * 资产名与 presetId 一一对应（发布仓库的约定），查询串/哈希不需要额外解析。
 *
 * @param {string} base 归一后的镜像根地址。
 * @param {string} presetId 模型预设 id。
 * @returns {string} 归档 URL。
 */
export function mirrorArchiveURL(base, presetId) {
  return `${base}/${encodeURIComponent(presetId)}.tar.gz`;
}

/**
 * 创建一个镜像源。
 *
 * @param {object} options 选项。
 * @param {string} options.base 镜像根地址（如 `https://github.com/o/r/releases/download/v0.8.0`）。
 * @returns {{base: string, url: (spec: object) => string, unpack: (ctx: object) => Promise<object>}} 镜像源。
 */
export function createMirrorSource(options) {
  const raw = options?.base;
  const base = normalizeMirrorBase(raw);
  if (base.length === 0) {
    fail("镜像源地址非法：必须是 http(s) 绝对地址", "bad-mirror", 400);
  }

  return {
    base,
    /**
     * 归档直链：`<base>/<presetId>.tar.gz`。
     * @param {object} spec 模型规格。
     * @returns {string} 归档 URL。
     */
    url(spec) {
      return mirrorArchiveURL(base, spec.presetId);
    },
    /**
     * 解包 + 逐文件哈希核对；失败时清理，成功返回写出的文件列表。
     * @param {object} ctx 上下文（archive/tempDir/spec/onProgress/signal）。
     * @returns {Promise<object>} 结果。
     */
    async unpack(ctx) {
      return unpackMirrorArchive(ctx);
    },
  };
}
