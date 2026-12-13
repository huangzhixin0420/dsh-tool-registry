/**
 * `gen-toolset.mjs` 提取器的 focused 测试：快照描述必须与**运行时**一致。
 *
 * ## 为什么需要这一层
 *
 * 目录快照 `tests/fixtures/catalog-toolset.json` 是检索基准的目录输入，它的描述必须
 * 等于模型在生产里真正看到的文本。fix round 1 的提取器用正则
 * ``/`([\s\S]*?)`;/ `` 抓模板字面量，遇到**转义反引号**就提前截断，于是：
 *
 * | 工具 | 快照 | 运行时 |
 * |---|---|---|
 * | workflow | 341 | 1667 |
 * | subagent | 294 | 767 |
 * | bash | 812 | 795 |
 * | todo_write | 267 | 317 |
 * | ask_user_question | 487 | 281 |
 *
 * 前四个是「截断 / 选错分支」，`bash` 那条更糟：它把模板里的 `\`` 原样留在快照里
 * （字面反斜杠 + 反引号），既不是源码文本也不是运行时文本。
 *
 * ## 断言的形状
 *
 * 1. **提取器单元测试**：转义反引号 `` \` ``、转义插值 `\${`、转义反斜杠 `\\` 必须
 *    按 JavaScript 模板字面量语义反转义，不能截断。
 * 2. **分支测试**：按 web profile 的真实配置选分支——
 *    `todo_write` 走 `allowParallelInProgress: true`、`ask_user_question` 走
 *    `legacy`（未配 mode）、`subagent` 走 `modelSelection: true`。
 * 3. **快照 == 运行时**：在最小 cordis 上下文里**真实注册**这些插件，读
 *    `definition.description` 作为权威真值，与快照逐字比较。
 * 4. **无残留**：快照里不得出现字面 `\`` 或 `\${`。
 *
 * @module tests/gen-toolset.test.js
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/**
 * 生成器路径：`tests/fixtures/gen-toolset.mjs`（受版本控制，M-1 从 .superpowers 移入）。
 * 单一真源——不再有第二份副本，因此这里路径失效会直接让测试红，而不是静默跳过。
 */
const GENERATOR = path.join(HERE, "fixtures/gen-toolset.mjs");
const SNAPSHOT = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures/catalog-toolset.json"), "utf8"));

/** 快照 name → description。 */
const snapshotOf = new Map(SNAPSHOT.entries.map((entry) => [entry.name, entry.description]));

// ============================================================
// 1. 模板字面量解析：转义不截断
// ============================================================

test("parseTemplateLiteral 正确处理转义反引号、转义插值与转义反斜杠", async () => {
  const { parseTemplateLiteral } = await import(GENERATOR);
  assert.equal(typeof parseTemplateLiteral, "function", "gen-toolset.mjs 必须导出 parseTemplateLiteral");

  // 转义反引号：值里是 ` ，不是 \` ；且后面还有内容，不能被截断。
  assert.deepEqual(
    parseTemplateLiteral("`a \\`quoted\\` tail`", 0),
    { value: "a `quoted` tail", end: 18 },
    "转义反引号必须反转义成反引号，且不得在此处结束解析",
  );

  // 转义插值：\${x} 是字面 ${x}，不是表达式求值点。
  assert.equal(
    parseTemplateLiteral("`keep \\${not_a_var} here`", 0).value,
    "keep ${not_a_var} here",
    "转义插值必须是字面 ${...}",
  );

  // 转义反斜杠：\\ → \ 。
  assert.equal(parseTemplateLiteral("`one \\\\ two`", 0).value, "one \\ two", "转义反斜杠必须折叠成一个");

  // 真实插值（未转义）必须保留原样交给调用方替换，不能被当成字面。
  assert.equal(parseTemplateLiteral("`cap ${caps.max} end`", 0).value, "cap ${caps.max} end");

  // 未闭合必须抛错，而不是静默返回半截。
  assert.throws(() => parseTemplateLiteral("`unterminated", 0), /unterminated|未闭合/i);
});

test("提取器解析真实 workflow DESCRIPTION 时不因转义反引号截断", async () => {
  const { buildEntries } = await import(GENERATOR);
  assert.equal(typeof buildEntries, "function", "gen-toolset.mjs 必须导出 buildEntries");
  const entries = buildEntries();
  const workflow = entries.find((entry) => entry.name === "workflow");
  assert.ok(workflow, "buildEntries 必须产出 workflow");
  // 源码里 DESCRIPTION 有 38 个转义反引号；截断版只有 341 字符。
  assert.ok(
    workflow.description.length > 1000,
    `workflow 描述必须完整（源码约 1667 字符），实际 ${workflow.description.length}——疑似遇转义反引号截断`,
  );
  assert.equal(
    workflow.description.includes("\\`"),
    false,
    "workflow 描述不得含字面反斜杠+反引号（必须反转义成 `）",
  );
});

// ============================================================
// 2. 分支选择：按 web profile 真实配置
// ============================================================

test("todo_write 取 allowParallelInProgress: true 分支（web profile 实际配置）", async () => {
  const { buildEntries } = await import(GENERATOR);
  const todo = buildEntries().find((entry) => entry.name === "todo_write");
  assert.ok(todo, "buildEntries 必须产出 todo_write");
  assert.match(
    todo.description,
    /several only when work runs in parallel/,
    "web profile 配了 allowParallelInProgress: true，必须取 DESCRIPTION_PARALLEL 分支",
  );
  assert.doesNotMatch(
    todo.description,
    /keep exactly one todo/,
    "不得取 DESCRIPTION_SINGLE（那是 allowParallelInProgress: false 的分支）",
  );
});

test("ask_user_question 取 legacy 分支（web 未配 mode）", async () => {
  const { buildEntries } = await import(GENERATOR);
  const ask = buildEntries().find((entry) => entry.name === "ask_user_question");
  assert.ok(ask, "buildEntries 必须产出 ask_user_question");
  assert.match(ask.description, /Ask the user a concise question/, "legacy 分支开头");
  assert.doesNotMatch(
    ask.description,
    /no answer batch arrived before the timeout/,
    "不得取 timed 分支（那是 mode: timed 的描述）",
  );
});

test("subagent 取 modelSelection: true 分支（web profile 实际配置）", async () => {
  const { buildEntries } = await import(GENERATOR);
  const subagent = buildEntries().find((entry) => entry.name === "subagent");
  assert.ok(subagent, "buildEntries 必须产出 subagent");
  assert.match(
    subagent.description,
    /Omit `provider`, `model`, and `reasoning_effort`/,
    "web profile 配了 modelSelection: true，描述必须含 model 选择说明",
  );
  assert.match(subagent.description, /This tool starts an independently managed subagent/);
  assert.match(subagent.description, /Use `send_message` to steer it/);
});

// ============================================================
// 3. 快照 == 运行时（真实注册插件后读 definition.description）
// ============================================================

/** 最小 cordis 上下文 + inject 所需服务桩，真实注册插件并返回 name → description。 */
async function runtimeDescriptions(specs) {
  const { Context } = await import("@deepseek-ai/cordis");
  const { ToolsService } = await import("@deepseek-ai/dsh-tools");
  const { SystemPrompt } = await import("@deepseek-ai/dsh-system-prompt");
  const { SessionProjectionRegistry } = await import("@deepseek-ai/dsh-session-projection");
  const { MemorySessionDataService } = await import("@deepseek-ai/dsh-agent-loop-testkit");

  const ctx = new Context();
  // 0.3.0：SystemPrompt 依赖 sessionProjections（后者依赖 sessionData），
  // 挂载顺序必须自底向上。
  await ctx.plugin(MemorySessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolsService);
  // 0.3.0：`getAll()` 走选中的 root registry；没有 root 时 core 抛
  // `ToolRegistryUnavailableError`。挂一个 native root（生产由 dsh-base 提供）。
  const { NativeToolRegistry } = await import("@deepseek-ai/dsh-tool-registry-native");
  ctx.tools.setRoot(new NativeToolRegistry());
  ctx.provide("workflowEngine", { run: async () => ({}) });
  ctx.provide("shell", { resolve: async () => ({}) });
  ctx.provide("shellEnv", { snapshot: () => ({}) });
  ctx.provide("workingDirectory", { get: () => process.cwd(), set: () => {} });
  ctx.provide("userQuestions", { register: () => () => {} });
  // 0.3.0：sessionProjections 由真正的 SessionProjectionRegistry 提供，
  // 这里不再用桩覆盖它。
  const provider = {
    name: "spawn",
    inheritsParentContext: false,
    capabilities: { depthLimit: true, agentOptions: true },
    prepareContinuable: () => ({}),
  };
  ctx.provide("subagents", {
    getProvider: (name) => (name === "spawn" ? provider : undefined),
    resolveMaxDepth: () => 3,
    on: () => {},
  });

  for (const [spec, config] of specs) {
    const mod = await import(spec);
    await ctx.plugin({ name: mod.name, inject: mod.inject, apply: mod.apply, Config: mod.Config }, config);
  }
  // 插件 apply 里可能有 await，给一小段时间让注册落盘。
  await new Promise((resolve) => setTimeout(resolve, 60));

  // 0.3.0：`ctx.tools.layers` 是私有实现，公开面是 `getAll(scope)`
  // （root 当前提供的条目）。
  const out = new Map();
  for (const definition of ctx.tools.getAll()) {
    out.set(definition.name, String(definition.description ?? ""));
  }
  return out;
}

test("快照描述与运行时逐字一致（workflow / bash / todo_write / ask_user_question / subagent）", async () => {
  const runtime = await runtimeDescriptions([
    ["@deepseek-ai/dsh-tool-workflow", {}],
    ["@deepseek-ai/dsh-tool-bash", {}],
    ["@deepseek-ai/dsh-tool-todo", { allowParallelInProgress: true }],
    ["@deepseek-ai/dsh-tool-ask-user", {}],
    ["@deepseek-ai/dsh-tool-subagent", { provider: "spawn", toolName: "subagent", modelSelection: true }],
  ]);

  const targets = ["workflow", "bash", "todo_write", "ask_user_question", "subagent"];
  const mismatches = [];
  for (const name of targets) {
    const live = runtime.get(name);
    assert.ok(live !== undefined, `运行时必须注册出 ${name}（桩不足？）`);
    const snap = snapshotOf.get(name);
    assert.ok(snap !== undefined, `快照必须含 ${name}`);
    if (live !== snap) {
      mismatches.push(`${name}: 快照 ${snap.length} 字 / 运行时 ${live.length} 字`);
    }
  }
  assert.deepEqual(mismatches, [], `快照与运行时不符：\n${mismatches.join("\n")}`);
});

// ============================================================
// 4. 无转义残留
// ============================================================

test("快照里不得有字面反斜杠转义残留（\\` 或 \\${）", () => {
  const offenders = [];
  for (const entry of SNAPSHOT.entries) {
    if (entry.description.includes("\\`")) offenders.push(`${entry.name}: 含字面 \\\``);
    if (entry.description.includes("\\${")) offenders.push(`${entry.name}: 含字面 \\\${`);
    if (entry.description.includes("\\n")) offenders.push(`${entry.name}: 含字面 \\n`);
  }
  assert.deepEqual(offenders, [], `快照含未反转义的转义序列：\n${offenders.join("\n")}`);
});

test("快照里不得有未替换的模板插值残留（如 ${overCapDescription}）", () => {
  // 源码里的局部变量（overCapDescription 等）若没被替换，快照会留下字面 `${…}`，
  // 既不是源码文本也不是运行时文本，模型看到的就是占位符。
  // 注意：源码里**转义过**的 `\${…}` 在运行时本来就是字面 `${…}` 文本
  // （bash 描述里就有一处 `\${VAR:?}`），那是合法内容，不算残留。
  // 判别方式：只放过「源码模板里写成 `\${` 的那些」，其余 `${…}` 一律视为漏替换。
  const bashSource = fs.readFileSync(
    path.join(HERE, "../node_modules/@deepseek-ai/dsh-tool-bash/lib/index.js"),
    "utf8",
  );
  const literalInSource = new Set(
    [...bashSource.matchAll(/\\(\$\{[^}]*\})/g)].map((match) => match[1]),
  );

  const offenders = [];
  for (const entry of SNAPSHOT.entries) {
    for (const match of entry.description.matchAll(/\$\{[^}]*\}/g)) {
      if (literalInSource.has(match[0])) continue; // 源码里就是字面量
      offenders.push(`${entry.name}: ${match[0]}`);
    }
  }
  assert.deepEqual(offenders, [], `快照含未替换的插值：\n${offenders.join("\n")}`);
  // 兜底：确认白名单真的只有源码里那一个，避免它变成万能豁免。
  assert.ok(literalInSource.size <= 2, `白名单过大（${literalInSource.size}），可能掩盖真实残留`);
});

test("glob 的采样分支文案按 web profile 的 sampleOverCapGlobResults: false 选定", async () => {
  const { buildEntries, WEB_PROFILE_CONFIG } = await import(GENERATOR);
  assert.equal(WEB_PROFILE_CONFIG.fsSearchSampleOverCap, false, "本机 profile 是 sampleOverCapGlobResults: false");
  const glob = buildEntries().find((entry) => entry.name === "glob");
  assert.ok(glob, "buildEntries 必须产出 glob");
  assert.match(glob.description, /keeps the first paths/, "false 分支必须是 keeps the first paths");
  assert.doesNotMatch(glob.description, /is sampled across top-level entries/, "不得取 sampled 分支");
  assert.match(SNAPSHOT.entries.find((entry) => entry.name === "glob").description, /keeps the first paths/, "快照也必须是 false 分支");
});

test("快照条目的描述与 buildEntries() 输出一致（快照不落后于提取器）", async () => {
  const { buildEntries } = await import(GENERATOR);
  const built = new Map(buildEntries().map((entry) => [entry.name, entry.description]));
  const drift = [];
  for (const [name, description] of snapshotOf) {
    const expected = built.get(name);
    if (expected === undefined) { drift.push(`${name}: 提取器不再产出该工具`); continue; }
    if (expected !== description) drift.push(`${name}: 快照 ${description.length} 字 / 提取器 ${expected.length} 字`);
  }
  assert.deepEqual(drift, [], `快照落后于提取器，需要重新生成：\n${drift.join("\n")}`);
});
