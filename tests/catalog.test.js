import assert from "node:assert/strict";
import { test } from "node:test";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

import {
  readConfig,
  normalizeConfig,
  isVolatileRef,
  DEFAULT_LIMIT,
  DEFAULT_SUMMARY_LENGTH,
  MAX_LIMIT,
} from "../lib/catalog.js";
import {
  tokenize,
  isEmptyQuery,
  nameParts,
  scoreEntry,
  searchEntries,
  STOP_WORDS,
} from "../lib/indexer.js";
import { CatalogStore, fingerprint, CACHE_VERSION } from "../lib/catalog-store.js";
import {
  buildPrompt,
  chunkTools,
  currentRoute,
  parseTranslation,
  MAX_BATCH,
} from "../lib/translator.js";

// ============================================================
// 配置解包
// ============================================================

test("readConfig 解包字段级 volatile 引用", () => {
  const config = {
    enabled: { get: () => true },
    summaryLength: { get: () => 80 },
    defaultLimit: { get: () => 5 },
    autoTranslate: { get: () => false },
  };
  assert.deepEqual(readConfig(config), {
    enabled: true,
    summaryLength: 80,
    defaultLimit: 5,
    autoTranslate: false,
  });
});

test("readConfig 解包整份 Config 的顶层 volatile", () => {
  const config = {
    get: () => ({ enabled: true, summaryLength: 60, defaultLimit: 3, autoTranslate: true }),
  };
  assert.deepEqual(readConfig(config), {
    enabled: true,
    summaryLength: 60,
    defaultLimit: 3,
    autoTranslate: true,
  });
});

test("readConfig 对普通对象与空值都给出默认值", () => {
  assert.deepEqual(readConfig(undefined), {
    enabled: false,
    summaryLength: DEFAULT_SUMMARY_LENGTH,
    defaultLimit: DEFAULT_LIMIT,
    autoTranslate: true,
  });
  assert.deepEqual(readConfig({ enabled: true }), {
    enabled: true,
    summaryLength: DEFAULT_SUMMARY_LENGTH,
    defaultLimit: DEFAULT_LIMIT,
    autoTranslate: true,
  });
});

test("normalizeConfig 夹紧越界的数值", () => {
  const result = normalizeConfig({ summaryLength: 9999, defaultLimit: 9999 });
  assert.equal(result.summaryLength, 500);
  assert.equal(result.defaultLimit, MAX_LIMIT);
});

test("normalizeConfig 把非法数值退回默认", () => {
  const result = normalizeConfig({ summaryLength: 0, defaultLimit: -3 });
  assert.equal(result.summaryLength, DEFAULT_SUMMARY_LENGTH);
  assert.equal(result.defaultLimit, DEFAULT_LIMIT);
});

test("isVolatileRef 只认带 get() 的对象", () => {
  assert.equal(isVolatileRef({ get: () => 1 }), true);
  assert.equal(isVolatileRef({ get: 1 }), false);
  assert.equal(isVolatileRef(null), false);
  assert.equal(isVolatileRef("x"), false);
});

// ============================================================
// 分词
// ============================================================

test("tokenize 切英文词与下划线", () => {
  const tokens = tokenize("read_file Write-File");
  assert.ok(tokens.includes("read_file"));
  assert.ok(tokens.includes("write"));
  assert.ok(tokens.includes("file"));
});

test("tokenize 切中文单字与相邻二元组", () => {
  const tokens = tokenize("读取文件");
  assert.ok(tokens.includes("读"));
  assert.ok(tokens.includes("读取"));
  assert.ok(tokens.includes("文件"));
  assert.ok(tokens.includes("取文"));
});

test("tokenize 对空值安全", () => {
  assert.deepEqual(tokenize(undefined), []);
  assert.deepEqual(tokenize(""), []);
});

test("isEmptyQuery 识别全停用词与空查询", () => {
  assert.equal(isEmptyQuery(tokenize("")), true);
  assert.equal(isEmptyQuery(tokenize("的 了 和")), true);
  assert.equal(isEmptyQuery(tokenize("读文件")), false);
});

test("nameParts 按非字母数字切工具名", () => {
  assert.deepEqual(nameParts("mcp__weibo__weibo_post_status"), ["mcp", "weibo", "weibo", "post", "status"]);
  assert.deepEqual(nameParts("read"), ["read"]);
});

test("STOP_WORDS 同时含中英停用词", () => {
  assert.ok(STOP_WORDS.has("的"));
  assert.ok(STOP_WORDS.has("the"));
});

// ============================================================
// 打分与检索
// ============================================================

/** 构造一条目录条目。 */
const entry = (overrides) => ({
  name: "read",
  enDesc: "Read a UTF-8 text file and return its contents with line numbers.",
  cnSummary: "读取 UTF-8 文本文件，返回带行号的内容",
  cnKeywords: ["读取", "读文件", "查看文件"],
  enKeywords: ["read file", "read text", "open file"],
  ...overrides,
});

test("scoreEntry 名称整段命中权重最高", () => {
  const tokens = tokenize("read");
  const exact = scoreEntry(entry({}), tokens, "read");
  const partial = scoreEntry(entry({ name: "read_image" }), tokens, "read");
  assert.ok(exact > partial, `整段 ${exact} 应大于部分 ${partial}`);
});

test("scoreEntry 中文关键词能命中英文描述的工具", () => {
  const tokens = tokenize("读文件");
  const score = scoreEntry(entry({}), tokens, "读文件");
  assert.ok(score > 0, "中文关键词应命中");
});

test("scoreEntry 英文词组整体命中加分", () => {
  const tokens = tokenize("list files");
  const withPhrase = scoreEntry(entry({ enKeywords: ["find files", "list files"] }), tokens, "list files");
  const withoutPhrase = scoreEntry(entry({ enKeywords: ["files"] }), tokens, "list files");
  assert.ok(withPhrase > 0, "词组命中应得分");
  assert.ok(withPhrase > withoutPhrase, `词组 ${withPhrase} 应大于单词 ${withoutPhrase}`);
});

test("scoreEntry 宽松词组：查询实词按顺序出现在同一关键词里即加分", () => {
  const tokens = tokenize("list files");
  // "list matching files" 里有 list 在前、files 在后，中间跳过 matching
  const loose = scoreEntry(entry({ enKeywords: ["list matching files"] }), tokens, "list files");
  const unrelated = scoreEntry(entry({ enKeywords: ["background tasks"] }), tokens, "list files");
  assert.ok(loose > unrelated, `宽松词组 ${loose} 应大于无关 ${unrelated}`);
});

test("scoreEntry 宽松词组忽略英文虚词", () => {
  const withGlue = tokenize("search in files");
  const withoutGlue = tokenize("search files");
  const entry1 = entry({ enKeywords: ["search file contents"] });
  const a = scoreEntry(entry1, withGlue, "search in files");
  const b = scoreEntry(entry1, withoutGlue, "search files");
  assert.equal(a, b, "\"in\" 不该影响打分");
});

test("scoreEntry 实词被分散覆盖时也加分", () => {
  const tokens = tokenize("post status");
  const covered = scoreEntry(entry({ enKeywords: ["publish post", "status text"] }), tokens, "post status");
  const plain = scoreEntry(entry({ enKeywords: ["unrelated thing"] }), tokens, "post status");
  assert.ok(covered > plain, `全覆盖 ${covered} 应大于无关 ${plain}`);
});

test("searchEntries 中文查询命中正确工具", () => {
  const entries = [
    entry({}),
    entry({
      name: "grep",
      enDesc: "Search file contents with a ripgrep regular expression.",
      cnSummary: "用 ripgrep 正则搜索文件内容",
      cnKeywords: ["搜索代码", "查找字符串"],
      enKeywords: ["search files", "grep content"],
    }),
    entry({
      name: "mcp__weibo__weibo_post_status",
      enDesc: "发布一条微博",
      cnSummary: "发布一条微博",
      cnKeywords: ["发微博", "发布微博"],
      enKeywords: ["post status", "publish post"],
    }),
  ];
  const result = searchEntries(entries, "读文件", 10);
  assert.equal(result.hits[0].name, "read");
  // 微博发布工具与「读文件」无关，不该被算作命中
  assert.equal(result.total, 2);
});

test("searchEntries 微博查询不被内置工具抢走", () => {
  const entries = [
    entry({
      name: "web_search",
      enDesc: "Search the web for current information.",
      cnSummary: "联网搜索当前信息",
      cnKeywords: ["搜网页", "联网搜索"],
      enKeywords: ["search web", "web search"],
    }),
    entry({
      name: "mcp__weibo__weibo_search_posts",
      enDesc: "搜索微博博文",
      cnSummary: "搜索微博博文",
      cnKeywords: ["搜微博", "搜索微博"],
      enKeywords: ["search posts", "search weibo posts"],
    }),
  ];
  const result = searchEntries(entries, "搜索微博", 10);
  assert.equal(result.hits[0].name, "mcp__weibo__weibo_search_posts");
});

test("searchEntries 空查询返回全部条目", () => {
  const entries = [entry({}), entry({ name: "write" }), entry({ name: "grep" })];
  const result = searchEntries(entries, "", 2);
  assert.equal(result.hits.length, 2);
  assert.equal(result.total, 3);
  assert.equal(result.truncated, true);
});

test("searchEntries 纯停用词查询等同空查询", () => {
  const entries = [entry({}), entry({ name: "write" })];
  const result = searchEntries(entries, "的 了", 10);
  assert.equal(result.total, 2);
});

test("searchEntries 无命中时返回空数组", () => {
  const entries = [entry({})];
  const result = searchEntries(entries, "完全不存在的词xyz", 10);
  assert.equal(result.hits.length, 0);
  assert.equal(result.total, 0);
  assert.equal(result.truncated, false);
});

test("searchEntries 超出 limit 时标记 truncated", () => {
  const entries = [
    entry({ name: "a" }), entry({ name: "b" }), entry({ name: "c" }),
  ];
  const result = searchEntries(entries, "read", 2);
  assert.equal(result.hits.length, 2);
  assert.equal(result.truncated, true);
});

// ============================================================
// 缓存存储与增量比对
// ============================================================

/** 建一个临时目录。 */
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "tool-registry-"));

test("CatalogStore 首次读取空缓存", () => {
  const dir = tempDir();
  const store = new CatalogStore({ file: path.join(dir, "catalog.json") });
  assert.equal(store.size, 0);
});

test("CatalogStore 写入后可重新读回", () => {
  const dir = tempDir();
  const file = path.join(dir, "catalog.json");
  const store = new CatalogStore({ file });
  store.applyTranslations([
    { name: "read", description: "Read a file", cnSummary: "读文件", cnKeywords: ["读"], enKeywords: ["read file"] },
  ]);
  store.save();
  const reopened = new CatalogStore({ file });
  assert.equal(reopened.size, 1);
  assert.equal(reopened.entries.get("read").cnSummary, "读文件");
  assert.deepEqual(reopened.entries.get("read").enKeywords, ["read file"]);
});

test("CatalogStore 缓存文件带版本号", () => {
  const dir = tempDir();
  const file = path.join(dir, "catalog.json");
  const store = new CatalogStore({ file });
  store.applyTranslations([{ name: "read", description: "d", cnSummary: "", cnKeywords: [], enKeywords: [] }]);
  store.save();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(parsed.version, CACHE_VERSION);
});

test("CatalogStore 损坏的缓存文件按空缓存处理", () => {
  const dir = tempDir();
  const file = path.join(dir, "catalog.json");
  fs.writeFileSync(file, "{ not json", "utf8");
  const store = new CatalogStore({ file });
  assert.equal(store.size, 0);
});

test("CatalogStore 版本不符的缓存按空缓存处理", () => {
  const dir = tempDir();
  const file = path.join(dir, "catalog.json");
  fs.writeFileSync(file, JSON.stringify({ version: 999, tools: { read: { fp: "x" } } }), "utf8");
  const store = new CatalogStore({ file });
  assert.equal(store.size, 0);
});

test("diff 检出新增工具", () => {
  const dir = tempDir();
  const store = new CatalogStore({ file: path.join(dir, "catalog.json") });
  const diff = store.diff(new Map([["read", "Read a file"]]));
  assert.deepEqual(diff.added, ["read"]);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, []);
});

test("diff 检出退出的工具", () => {
  const dir = tempDir();
  const store = new CatalogStore({ file: path.join(dir, "catalog.json") });
  store.applyTranslations([{ name: "read", description: "Read a file", cnSummary: "", cnKeywords: [], enKeywords: [] }]);
  const diff = store.diff(new Map());
  assert.deepEqual(diff.removed, ["read"]);
  assert.deepEqual(diff.added, []);
});

test("diff 检出描述变更", () => {
  const dir = tempDir();
  const store = new CatalogStore({ file: path.join(dir, "catalog.json") });
  store.applyTranslations([{ name: "read", description: "Read a file", cnSummary: "", cnKeywords: [], enKeywords: [] }]);
  const diff = store.diff(new Map([["read", "Read a file (v2)"]]));
  assert.deepEqual(diff.changed, ["read"]);
  assert.deepEqual(diff.added, []);
});

test("diff 在无变化时返回空", () => {
  const dir = tempDir();
  const store = new CatalogStore({ file: path.join(dir, "catalog.json") });
  store.applyTranslations([{ name: "read", description: "Read a file", cnSummary: "", cnKeywords: [], enKeywords: [] }]);
  const diff = store.diff(new Map([["read", "Read a file"]]));
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, []);
});

test("remove 清掉已退出的工具", () => {
  const dir = tempDir();
  const store = new CatalogStore({ file: path.join(dir, "catalog.json") });
  store.applyTranslations([
    { name: "read", description: "d1", cnSummary: "", cnKeywords: [], enKeywords: [] },
    { name: "write", description: "d2", cnSummary: "", cnKeywords: [], enKeywords: [] },
  ]);
  store.remove(["read"]);
  assert.equal(store.size, 1);
  assert.equal(store.has("read"), false);
  assert.equal(store.has("write"), true);
});

test("fingerprint 对相同描述稳定、对不同描述不同", () => {
  assert.equal(fingerprint("Read a file"), fingerprint("Read a file"));
  assert.notEqual(fingerprint("Read a file"), fingerprint("Read a file (v2)"));
});

// ============================================================
// 翻译器
// ============================================================

test("buildPrompt 列出每个工具的名字与描述", () => {
  const prompt = buildPrompt([{ name: "read", description: "Read a file" }]);
  assert.ok(prompt.includes("read"));
  assert.ok(prompt.includes("Read a file"));
});

test("parseTranslation 解析标准 JSON 数组", () => {
  const parsed = parseTranslation(JSON.stringify([
    { name: "read", cnSummary: "读文件", cnKeywords: ["读取"], enKeywords: ["read file"] },
  ]));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "read");
  assert.deepEqual(parsed[0].cnKeywords, ["读取"]);
});

test("parseTranslation 容忍 JSON 前后的其它文字", () => {
  const parsed = parseTranslation('好的，结果如下：\n[{"name":"read","cnSummary":"x","cnKeywords":[],"enKeywords":[]}]\n以上。');
  assert.equal(parsed.length, 1);
});

test("parseTranslation 对非法 JSON 返回空数组", () => {
  assert.deepEqual(parseTranslation("not json at all"), []);
  assert.deepEqual(parseTranslation("[{broken"), []);
  assert.deepEqual(parseTranslation(""), []);
});

test("parseTranslation 过滤掉没有 name 的条目", () => {
  const parsed = parseTranslation('[{"cnSummary":"x"},{"name":"read","cnSummary":"y","cnKeywords":[],"enKeywords":[]}]');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "read");
});

test("parseTranslation 丢弃非字符串关键词", () => {
  const parsed = parseTranslation('[{"name":"read","cnSummary":"x","cnKeywords":["a",1,null],"enKeywords":[]}]');
  assert.deepEqual(parsed[0].cnKeywords, ["a"]);
});

test("chunkTools 按 MAX_BATCH 切批", () => {
  const tools = Array.from({ length: 70 }, (_, i) => ({ name: `t${i}`, description: "d" }));
  const batches = chunkTools(tools);
  assert.equal(batches.length, 3);
  assert.equal(batches[0].length, MAX_BATCH);
  assert.equal(batches[1].length, MAX_BATCH);
  assert.equal(batches[2].length, 10);
});

test("chunkTools 对空列表返回空数组", () => {
  assert.deepEqual(chunkTools([]), []);
});

test("currentRoute 从 session.requestHeader 取 provider 与 model", () => {
  const agent = {
    session: {
      requestHeader: () => ({ config: { provider: "c2a", model: "deepseek-chat" } }),
    },
  };
  assert.deepEqual(currentRoute(agent), { provider: "c2a", model: "deepseek-chat" });
});

test("currentRoute 在取不到路由时返回 undefined", () => {
  assert.equal(currentRoute(undefined), undefined);
  assert.equal(currentRoute({ session: { requestHeader: () => undefined } }), undefined);
  assert.equal(currentRoute({ session: { requestHeader: () => ({ config: {} }) } }), undefined);
});
