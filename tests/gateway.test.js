import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { createScope } from "@deepseek-ai/dsh-scope";
import { installOnAgent } from "../index.js";
import { createRuntime, makeTool, mountRuntime } from "./helpers/runtime-030.js";
import { ToolStep } from "@deepseek-ai/dsh-tools/pipeline";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 兼容性契约（Task 5）：配置对象里残留的旧 YAML 字段
// （autoTranslate / summaryLength / defaultLimit，来自 0.1.x 的配置）必须被
// 服务端**忽略**——不展示、不使用、不改变行为，也不能让插件崩掉。
// 旧字段继续留在 SETTINGS 里正是为了固定这一点；新配置只写 enabled。
const SETTINGS = {
  enabled: true,
  autoTranslate: false,
  summaryLength: 120,
  defaultLimit: 10,
};

/**
 * 造一个带 root 工具 + agent scope 网关的最小运行时。
 *
 * 0.3.0 的执行根（native root）由共享运行时挂好；本插件**不接管** root，
 * 所以这里不需要任何 executor 装置。
 *
 * @param {string[]} [rootToolNames] - root 层工具名。
 * @returns {Promise<object>} 运行时。
 */
async function harness(rootToolNames = ["read", "write", "bash"]) {
  return createRuntime({
    rootToolNames,
    onAgentScope: (gatewayCtx) => {
      const dispose = installOnAgent(gatewayCtx, SETTINGS);
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
}

test("catalog 是近者覆盖后的注册全集，不受 restriction 影响；view 仍是可见与执行准入", async () => {
  const { ctx, agent, step, callTool, scope, visibleNames, executable } = await harness(["read"]);
  const { toolStep } = await step();
  void scope;

  // catalog 含被掩蔽的 read 与两个目录工具，不受未激活 restriction 影响。
  const catalog = new Map(ctx.tools.catalog(agent).map((definition) => [definition.name, definition]));
  assert.deepEqual([...catalog.keys()].sort(), ["read", "tool_activate", "tool_search"].sort());
  assert.ok(catalog.get("read")?.description === "tool read");

  // 而 view 仍按准入掩蔽，未激活的 read 不进可见集。
  assert.equal(visibleNames().includes("read"), false, "catalog 授予检索信息，不授予可见性");
  assert.equal(executable("read", agent, toolStep), undefined, "catalog 不授予执行权");
  const activated = await callTool("tool_activate", { names: ["read"] }, toolStep);
  assert.deepEqual(activated.activated, ["read"]);
  const second = await step();
  assert.equal(second.assembly.tools.find((tool) => tool.name === "read")?.description, "tool read", "激活后执行核心 view 里的真实 definition");
});

test("未激活的工具既不进入模型可见集也调不到", async () => {
  const { step, callTool } = await harness();
  const { toolStep, assembly } = await step();
  assert.deepEqual(assembly.tools.map((t) => t.name).sort(), ["tool_activate", "tool_search"]);
  assert.equal(await callTool("write", {}, toolStep), undefined);
  assert.equal(await callTool("bash", {}, toolStep), undefined);
});

test("tool_search 能搜到未激活的工具并标出激活状态", async () => {
  const { step, callTool } = await harness();
  const { toolStep } = await step();

  const result = await callTool("tool_search", { query: "write" }, toolStep);
  assert.equal(result.total, 1);
  assert.equal(result.hits[0].name, "write");
  assert.equal(result.hits[0].activated, false);
});

test("tool_activate 后下一步该工具才可见可调", async () => {
  const { step, callTool } = await harness();
  const first = await step();
  assert.equal(first.assembly.tools.some((t) => t.name === "write"), false);

  const activated = await callTool("tool_activate", { names: ["write"] }, first.toolStep);
  assert.deepEqual(activated.activated, ["write"]);
  assert.deepEqual(activated.unknown, []);

  const second = await step();
  assert.equal(second.assembly.tools.some((t) => t.name === "write"), true);
  assert.equal(second.assembly.tools.some((t) => t.name === "bash"), false);
  assert.deepEqual(await callTool("write", {}, second.toolStep), { ok: "write" });
});

test("tool_activate 忽略未知工具名", async () => {
  const { step, callTool } = await harness();
  const { toolStep } = await step();
  const result = await callTool("tool_activate", { names: ["nope", "read"] }, toolStep);
  assert.deepEqual(result.activated, ["read"]);
  assert.deepEqual(result.unknown, ["nope"]);
});

test("目录工具自身不受激活状态影响", async () => {
  const { step, visibleNames } = await harness();
  const { toolStep } = await step();
  const names = visibleNames();
  assert.equal(names.includes("tool_search"), true);
  assert.equal(names.includes("tool_activate"), true);
  assert.equal(toolStep.declarations.some((d) => d.name === "tool_search"), true);
});

test("root 视图不受影响：全局工具仍可见", async () => {
  const { ctx } = await harness();
  const rootVisible = ctx.tools.getAll().map((definition) => definition.name);
  assert.ok(rootVisible.includes("read"));
  assert.ok(rootVisible.includes("write"));
});

test("MCP 重连后代理指向新 definition（描述随之更新）", async () => {
  const { ctx, step, callTool, rootDisposers } = await harness(["read"]);
  const first = await step();
  await callTool("tool_activate", { names: ["read"] }, first.toolStep);

  // 注销旧代，注册新代（模拟 MCP 重连：unregister → register 新 definition）
  rootDisposers.get("read")();
  ctx.tools.register(makeTool("read", "tool read (v2)"));

  // 步首同步会刷新代理指向的 definition
  const second = await step();
  const visible = second.assembly.tools.find((t) => t.name === "read");
  assert.equal(visible?.description, "tool read (v2)");
  assert.deepEqual(await callTool("read", {}, second.toolStep), { ok: "read" });
});

test("root 工具被注销后，对应代理也随之撤除", async () => {
  const { ctx, agent, step, rootDisposers, callTool } = await harness(["read", "write"]);
  const { toolStep } = await step();
  rootDisposers.get("write")();

  // 目录工具执行时会同步代理
  const result = await callTool("tool_search", { query: "" }, toolStep);
  assert.equal(result.hits.some((h) => h.name === "write"), false);
  assert.equal(result.hits.some((h) => h.name === "read"), true);
  void agent;
});

test("未激活的工具在新机制下既不可见也不可调（含绕过 toolStep 的直调）", async () => {
  const { agent, step, visibleNames, executable } = await harness(["read"]);
  const { toolStep } = await step();
  // 新机制用 `tools.restrict()` 掩蔽继承层：未激活的工具根本不进可见集，
  // 所以「模型凭记忆按名字调」也拿不到 definition——比旧代理抛错更严。
  assert.equal(visibleNames().includes("read"), false, "未激活工具不得出现在可见集里");
  assert.equal(executable("read", agent, toolStep), undefined, "带步骤声明也不得可调");
  assert.equal(executable("read", agent), undefined, "绕过步骤声明也不得可调");
  void toolStep;
});

test("tool_search 结果含 activated 标记（已激活的工具）", async () => {
  const { step, callTool } = await harness(["read", "write"]);
  const first = await step();
  await callTool("tool_activate", { names: ["read"] }, first.toolStep);

  const second = await step();
  const result = await callTool("tool_search", { query: "tool" }, second.toolStep);
  const byName = Object.fromEntries(result.hits.map((h) => [h.name, h.activated]));
  assert.equal(byName.read, true);
  assert.equal(byName.write, false);
});

test("tool_search 的 limit 参数生效", async () => {
  const { step, callTool } = await harness(["read", "write", "bash"]);
  const { toolStep } = await step();
  const result = await callTool("tool_search", { query: "tool", limit: 2 }, toolStep);
  assert.equal(result.hits.length, 2);
  assert.equal(result.total, 3);
  assert.equal(result.nextOffset, 2, "还有下一页时 nextOffset 是下一页起点");
});

// ============================================================
// executor 安装顺序：必须发生在目录工具注册与准入 sync 之后
// ============================================================

test("网关安装：目录工具注册与首次 sync 之后即可执行，且卸载后重装不冲突", async () => {
  const ctx = await mountRuntime();
  ctx.tools.register(makeTool("read"));

  const agent = { id: "order-1" };
  const scope = createScope(ctx, agent);

  // 行为面：0.3.0 的执行根由部署挂好（native root），本插件**不接管** root。
  // 网关装上后目录工具必须真的可执行（root 在位即为证据）。
  const gateway = scope.ctx.plugin({
    name: "gateway-order",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, { enabled: true });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await gateway;

  const signal = new AbortController().signal;
  const toolStep = ToolStep.capture(ctx.tools, agent);
  const batch = await ctx.tools.execute({
    calls: [{ type: "tool-call", id: "x", name: "tool_search", arguments: JSON.stringify({ query: "" }) }],
    agent,
    signal,
    toolStep,
  });
  assert.equal(batch.results?.length ?? 0, 1, "root 在位时目录工具必须可执行");

  // 卸载不留痕，重装不冲突。
  await gateway.dispose();
  const retry = scope.ctx.plugin({
    name: "gateway-retry",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, { enabled: true });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await retry;
  assert.equal(ctx.tools.getAll(agent).some((d) => d.name === "tool_search"), true, "重试后网关必须装上");

  await retry.dispose();
  await ctx.fiber.dispose();
});

test("index.js 源码顺序：首次 shadows.sync(ctx) 必须写在两个 register 之后（防复发）", () => {
  // 0.3.0 没有 executor effect 了：准入刷新点只剩「两个目录工具注册之后」的
  // 首次 `shadows.sync(ctx)`。用源码静态断言固定书写顺序——cordis 的 effect
  // 工厂在 apply 同步栈立即执行，effect 的书写位置就是执行位置。
  const source = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");
  const idxRegister = source.indexOf("  tools.register(searchTool);");
  const idxActivate = source.indexOf("  tools.register(activateTool);");
  // 安装点的那次 sync（最后一次出现）；前面的 sync 在文档与注释里。
  const idxSync = source.lastIndexOf("  shadows.sync(ctx);");
  assert.ok(idxRegister !== -1 && idxActivate !== -1 && idxSync !== -1, "关键语句必须存在");
  assert.ok(
    idxRegister < idxSync && idxActivate < idxSync,
    `tools.register(searchTool/activateTool) 必须写在首次 shadows.sync(ctx) 之前（register@${idxRegister}/${idxActivate}, sync@${idxSync}）`,
  );
  // 0.2.2 代际仍要能补 delegate（peer 区间覆盖 0.2.2、0.3.x 与 0.4.x），
  // 但 0.3.0 路径**不能**静态 import `dsh-tool-executor-native`——该包在 0.3.0
  // 不存在，静态 import 会让插件连加载都做不到（ERR_MODULE_NOT_FOUND）。
  assert.equal(
    /^import .*dsh-tool-executor-native/m.test(source),
    false,
    "0.3.0 下不能静态 import dsh-tool-executor-native（包不存在），必须动态 import",
  );
  assert.equal(source.includes("loadNativeToolExecutor"), true, "0.2.2 代际用动态 import 取 native executor");
});

test("目录工具注册失败时安装失败不外泄，冲突解除后重试可成功", async () => {
  const ctx = await mountRuntime();
  ctx.tools.register(makeTool("read"));

  const agent = { id: "order-2" };
  const scope = createScope(ctx, agent);

  let release = () => {};
  const squatter = scope.ctx.plugin({
    name: "squatter",
    inject: ["tools"],
    apply(scopeCtx) {
      release = scopeCtx.tools.register(makeTool("tool_search", "被占用"));
    },
  });
  await squatter;

  let failedInstall;
  try {
    const fiber = scope.ctx.plugin({
      name: "gateway-fail",
      inject: ["tools", "systemPrompt"],
      apply(gatewayCtx) {
        const dispose = installOnAgent(gatewayCtx, { enabled: true });
        gatewayCtx.effect(() => dispose, "test: 清理");
      },
    });
    await fiber;
  } catch (error) {
    failedInstall = error;
  }
  assert.match(
    String(failedInstall),
    /already registered/,
    "目录工具名被占时安装必须失败",
  );

  // 失败后不得残留目录工具注册（cordis 会回滚抛错 apply 内注册的 effect）：
  // 被占用的 "tool_search" 必须仍然是占位者那一份，而不是本插件的目录工具。
  const squatterTool = ctx.tools.get("tool_search", agent);
  assert.equal(
    squatterTool?.description,
    "被占用",
    "失败的安装不得留下本插件的目录工具注册",
  );

  // 冲突解除后重试安装必须成功。
  release();
  const retry = scope.ctx.plugin({
    name: "gateway-retry",
    inject: ["tools", "systemPrompt"],
    apply(gatewayCtx) {
      const dispose = installOnAgent(gatewayCtx, { enabled: true });
      gatewayCtx.effect(() => dispose, "test: 清理");
    },
  });
  await retry;
  const visible = ctx.tools.getAll(agent).map((definition) => definition.name);
  assert.equal(visible.includes("tool_activate"), true, "重试后网关必须真的装上");

  await retry.dispose();
  await squatter.dispose();
  await ctx.fiber.dispose();
});

// ============================================================
// 提示词契约（0.2.3）：激活最小必要集 + Bash 优先
//
// 这些断言检查的是**语义**：description / footer 必须把「最小必要」「立即调用」
// 「bash 足够时只激活 bash」说清楚，而不是只检查长度或某个关键词的裸存在。
// 每条断言都绑定到一个具体的、可被模型误读的失败模式。
// ============================================================

/** 取某个目录工具在模型上下文里的 description（即 defineTool 里的声明）。 */
async function toolDescription(assembly, name) {
  return assembly.tools.find((tool) => tool.name === name)?.description ?? "";
}

test("tool_search 提示：声明「只在任务缺能力时搜索」与「只要必需工具」", async () => {
  const { step } = await harness();
  const desc = await toolDescription((await step()).assembly, "tool_search");

  // 失败模式：模型把目录当「逛一圈看看有什么」，于是先搜一堆再挑。
  assert.match(desc, /only (when|if)[^.]*need/i, "必须说明「只在缺能力时才搜索」");
  assert.match(desc, /(essential|required|needed) (tools?|capabilit)/i, "必须限定「只考虑必需工具」");
});

test("tool_search 提示：声明最小必要集、不预激活、不叠加重叠工具", async () => {
  const { step } = await harness();
  const desc = await toolDescription((await step()).assembly, "tool_search");

  // 失败模式：模型为了「备用」把功能重叠的工具一起激活。
  assert.match(desc, /smallest|minimal|fewest/i, "必须声明激活「最小」集合");
  assert.match(desc, /(do not|don't|never)[^.]*(pre-?activate|for later|backup|spare)/i,
    "必须明确禁止预先/备用激活");
  assert.match(desc, /(do not|don't|never)[^.]*overlap/i,
    "必须明确禁止叠加功能重叠的工具");
});

test("tool_search 提示：声明 Bash 足够时只激活 Bash", async () => {
  const { step } = await harness();
  const desc = await toolDescription((await step()).assembly, "tool_search");

  // 这是用户本次提出的核心规则：能命令行解决就不要激活专用工具。
  assert.match(desc, /bash/i, "必须点名 bash");
  assert.match(desc, /only[^.]*bash|bash[^.]*only|bash is (enough|sufficient)/i,
    "必须说明「bash 足够时只激活 bash」");
});

test("tool_activate 提示：只激活马上要调用的最小集合，禁止批量/投机", async () => {
  const { step } = await harness();
  const desc = await toolDescription((await step()).assembly, "tool_activate");

  assert.match(desc, /smallest|minimal|fewest/i, "必须声明「最小集合」");
  assert.match(desc, /(about to|immediately|next)[^.]*(call|use)/i, "必须要求「只激活马上要调用的」");
  assert.match(desc, /(do not|don't|never)[^.]*(speculat|batch|ahead|in advance|everything)/i,
    "必须禁止批量/投机激活");
  assert.match(desc, /bash/i, "必须点名 bash 的优先情形");
});

test("tool_search 末页 footer 带一句简短提醒，且不输出长篇规则", async () => {
  const { ctx, agent, step, callTool } = await harness(["read", "write"]);
  const { toolStep } = await step();
  const result = await callTool("tool_search", { query: "" }, toolStep);

  // 走真实渲染路径：execute 只返回数据，footer 在 output.render 里生成。
  const definition = ctx.tools.get("tool_search", agent);
  const text = definition.output.render({}, result).map((block) => block.text ?? "").join("\n");

  // 目录非空且默认 limit=8 → 这一页就是末页（nextOffset=null），应带短提醒。
  assert.equal(result.nextOffset, null, "前置条件：应当是末页");
  assert.match(text, /only the tools you (need|will use)/i, "末页必须有「只激活需要的」短提醒");
  assert.match(text, /Activate/i, "末页提醒必须指明是激活动作");

  // 不能变成规则墙：提醒应当是**一句**，不堆叠多条规则。
  const reminderLine = text.split("\n").find((line) => /only the tools you/i.test(line)) ?? "";
  assert.ok(reminderLine.length < 200, `末页提醒应简短（<200 字符），实际 ${reminderLine.length}`);
  assert.doesNotMatch(
    reminderLine,
    /(pre-?activate|speculat|overlap)/i,
    "末页不应重复完整规则（那些属于 description，不该每次输出）",
  );
});
