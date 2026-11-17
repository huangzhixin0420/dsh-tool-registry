# DSH 全工具统一准入 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让普通内置、MCP、Team 与所有 Agent own 层工具统一经过 dsh-tool-registry 检索、激活和恢复，仅目录工具常驻。

**Architecture:** 在 fork 的 dsh-tools 增加可选 own 层 restriction 与不受掩蔽的只读 catalog；所有可见性和执行继续由 `view()` 派生。插件从私有层遍历迁到公共 catalog，并以同一 allow-list 管理 own/inherited 工具。

**Tech Stack:** TypeScript strict、Node.js >=24.9（核心仓）、Node.js >=20.18（插件）、ES modules、Vitest、node:test、Cordis、pnpm workspace。

**Spec:** `docs/superpowers/specs/2026-11-14-unified-tool-admission.md`（位于 `/Users/leo/Development/dsh-tool-registry`）

## Global Constraints

- 核心默认行为逐字保持上游兼容；只有 `includeOwn: true` 才掩蔽当前 Agent own 层。
- 仅 `tool_search`、`tool_activate` 常驻；`run_code` 不注册、不激活、不进入 restriction。
- 不新增同名代理，不修改 MCP、Team 或 Web 前端，不接管已有 executor。
- 所有功能测试在隔离 home/profile；生产只做部署后健康检查。
- 保留现有未提交改动，不提交、不推送、不公开发布，不执行 reset/clean。
- 核心版本为 `0.2.2-rc.3.unified.1`，插件版本为 `0.3.1`；不得覆盖同版本 artifact。

## Review Focus

- 动态 MCP/Team 注册必须立即出现在 catalog，且在未激活时不可见不可调；Task 1/2 测试。
- own 与 inherited 同名时 catalog 和实际执行都选择 own 定义，且不得重复注册；Task 1/2 测试。
- 已解析 `ResolvedToolSet` 在新 restriction 后不得执行被撤权工具；Task 1 测试。
- 初始同步必须永久放行两个目录工具，恢复旧 allow 时也不能遮蔽它们；Task 2 测试。
- resume 历史中 own 工具已消失、读取失败或 executor 为 PTC 时不得阻断创建或替换 executor；Task 2/3 测试。

---

### Task 1: dsh-tools 可选 own 准入与完整目录

**Files:**
- Modify: `/Users/leo/Development/deepseek-harness/packages/core/tools/src/contracts.ts`
- Modify: `/Users/leo/Development/deepseek-harness/packages/core/tools/src/index.ts`
- Modify: `/Users/leo/Development/deepseek-harness/packages/core/tools/package.json`
- Test: `/Users/leo/Development/deepseek-harness/packages/core/tools/tests/scoped.spec.ts`
- Test: `/Users/leo/Development/deepseek-harness/packages/core/tools/tests/activation.spec.ts`
- Docs: `packages/core/tools/README.md`、`README.zh.md`、`docs/subsystems/tools.md` 及对应中文文档

**Interfaces:**
- Produces: `ToolRestriction.includeOwn?: boolean`，默认 `false`。
- Produces: `ToolsService.catalog(scope?: ScopeKey): readonly ToolDefinition[]`，返回近者覆盖后的注册全集，不受 restriction/when 影响。
- Consumes: 现有 `ToolsService.restrict(filter): () => void` 与 `view()` 派生链。

- [ ] **Step 1: 建立隔离 worktree 并跑基线**
  在 fork 内以 `master` 建立独立 worktree/分支，使用项目级 Node >=24.9，不修改系统 Node。安装必要 workspace 依赖后运行 `pnpm exec vitest run packages/core/tools/tests/scoped.spec.ts packages/core/tools/tests/activation.spec.ts`，记录通过数。

- [ ] **Step 2: 写核心失败测试**
  在 `scoped.spec.ts` 覆盖：默认 restrict 仍豁免 own；`includeOwn` allow 只放行白名单 own/inherited；deny 可遮蔽 own；dispose 恢复；动态 own 注册默认被既有 allow 隐藏；catalog 包含被遮蔽与条件工具；同名只返回 own 定义；默认模式命名 own 仍报错而 includeOwn 接受；`run_code` 仍报错。在 `activation.spec.ts` 覆盖 includeOwn 后新 resolve 不含被遮蔽工具，旧 toolSet 也不能执行。

- [ ] **Step 3: 运行 RED**
  Run: `pnpm exec vitest run packages/core/tools/tests/scoped.spec.ts packages/core/tools/tests/activation.spec.ts`
  Expected: 新用例因 `catalog` 不存在或 own 未被掩蔽而 FAIL，原有用例保持通过。

- [ ] **Step 4: 最小实现**
  在编译后的 restriction 中保留 `includeOwn`；`ToolLayer` 分开判断继承准入与 own 准入。`ToolView` 增加预掩蔽、近者覆盖后的定义 map；own 仅在 `includeOwn` restriction 拒绝时从 visible/registrations 排除。`catalog()` 只读返回该 map 的值。校验和错误文案在默认模式保持原样，includeOwn 模式使用完整 knownNames。

- [ ] **Step 5: 运行 GREEN 与核心回归**
  Run: `pnpm exec vitest run packages/core/tools/tests/scoped.spec.ts packages/core/tools/tests/activation.spec.ts packages/core/tools/tests/tools.spec.ts packages/core/tools/tests/execution-mode.spec.ts`
  Expected: 全绿。

- [ ] **Step 6: 更新契约与版本**
  更新 JSDoc、包 README 和 tools subsystem 的中英文口径，版本改为 `0.2.2-rc.3.unified.1`。运行相关 doc/type 检查；生成类区域按仓内生成器更新，不手改生成内容。

### Task 2: dsh-tool-registry 使用统一目录与 own 准入

**Files:**
- Modify: `/Users/leo/Development/dsh-tool-registry/lib/shadow.js`
- Modify: `/Users/leo/Development/dsh-tool-registry/index.js`
- Modify: `/Users/leo/Development/dsh-tool-registry/package.json`
- Test: `tests/own-admission.test.js`（新建）
- Test: `tests/integration.test.js`、`tests/scope-conflict.test.js`、`tests/lifecycle.test.js`、`tests/gateway.test.js`
- Docs: `README.md`、`client.js` 中仍描述 own 豁免的文案，以及 `docs/superpowers/specs/2026-11-14-llm-free-catalog-design.md` 的历史边界说明

**Interfaces:**
- Consumes: Task 1 的 `catalog(scope)` 和 `restrict({allow, includeOwn: true})`。
- Produces: `ShadowRegistry.catalogTools(): Map<string,string>` 仍返回受管目录，但来源改为全注册集合并排除 reserved。
- Produces: `ShadowRegistry.sync(ctx): {allow:string[]}`，allow 包含仍注册的目录工具和已激活受管工具。

- [ ] **Step 1: 构建 core tarball 并装入独立插件副本**
  在核心 worktree 使用项目级 Node 24 运行 `pnpm run build:artifacts`，将定制 core `npm pack` 到本任务 SDD artifacts 目录并记录 SHA-256。先在 Development 下创建插件独立副本，复制当前源码、测试与包清单但排除 `.git`、`node_modules` 和产物；在副本按锁文件安装依赖，再用 `npm install --no-save --package-lock=false <tarball>` 安装定制 core。交付文件仍在原插件仓编辑，每次测试前将源码/测试同步到副本且不同步 node_modules；所有安装与测试均以副本为 cwd，禁止在 `/Users/leo/Development/dsh-tool-registry` 执行 `npm install`，副本不得留有独有源码改动。确认副本内运行时导入版本为 `0.2.2-rc.3.unified.1`，且 core 实际路径不属于原插件、生产 profile 或全局 DSH 安装树。

- [ ] **Step 2: 写插件失败测试**
  覆盖：own Team/MCP 形态工具可搜索但初始不可见不可调；激活后下一步可执行；两个目录工具始终可执行；动态新增 own 工具先隐藏再激活；删除后从目录和 allow 消失；同名目录仅一条且执行 own；resume 恢复 own；双向安装顺序不撞名；dispose/HMR 后恢复原生可见性；旧 allow 恢复仍含 reserved；PTC/既有 executor 不被替换。

- [ ] **Step 3: 运行 RED**
  Run: `node --test tests/own-admission.test.js tests/scope-conflict.test.js tests/lifecycle.test.js`
  Expected: own 初始可见、目录缺 own 或 reserved 被遮蔽等断言 FAIL。

- [ ] **Step 4: 最小实现**
  `catalogTools()` 遍历 `tools.catalog(viewKey())`；删除 inheritedNames/originalDefinition 私有层访问。`sync()` 以 catalog 名称过滤 activated，并合并 reserved 后调用 `restrict({allow, includeOwn:true})`。恢复路径使用同样完整集合。resume 无需另建历史机制，继续使用 managedNames 的新全集口径。更新注释、README、设置页与 peer/version。

- [ ] **Step 5: 运行 GREEN 与全量插件回归**
  Run: `npm test && node --test --unhandled-rejections=strict tests/*.test.js`
  Expected: 全部通过；记录实际总数，不为沿用旧数字删增测试。

### Task 3: 固定产物、隔离 E2E、独立复审与生产部署

**Files:**
- Verify: 完整定制 DSH 安装根、core `packages/core/tools` 固定 tarball 与插件 `0.3.1` 固定 tarball
- Create only if needed by existing E2E conventions: `tests/unified-admission.e2e.*`
- Evidence: 两仓 `git status --short`、测试输出与 hash 清单

**Interfaces:**
- Consumes: Task 1/2 全部 GREEN 与冻结产物。
- Produces: 可复现的隔离验收、独立审查结论和生产健康证据。

- [ ] **Step 1: 构建与静态检查**
  在核心 worktree 运行 `pnpm run build:artifacts` 后运行 `pnpm run build:check`，并执行相关 lint/doc/type 检查。打 core tarball，核对版本、exports（含既有 presentation 出口）、catalog/includeOwn 和包内文件 hash。不得把 core 安装进插件当前共享的 node_modules；在独立副本安装 core 后重跑 Task 2 Step 5，再打插件 tarball。

- [ ] **Step 2: 组装完整并行运行根**
  以同一 rc3/unified release train 组装 CLI、官方 bundle、全部 peer 和定制 core 的完整 DSH 安装根，禁止只替换现有 rc1 树的 dsh-tools。运行根先落在 Development 的隔离目录；保留现有 rc1 安装，不写全局 bin 或 launchd。

- [ ] **Step 3: 隔离真实组合 E2E**
  用 Step 2 运行根、临时 DSH_HOME/profile 和固定 tarball 启动独立实例，覆盖新会话仅两个目录工具、普通/bash 激活执行、MCP/Team own 检索激活、动态注册、同名覆盖、resume、HMR/dispose、PTC。需要模型时只使用隔离 mock/测试凭据，不连接生产 3080，不读生产会话。记录实际检查数与失败项。

- [ ] **Step 4: 独立全量复审**
  新 reviewer 对照 spec 审查核心 diff、插件 diff、测试真实性、完整运行根和部署产物；Critical/Important 必须回到所属 Task 修复并重跑对应 RED/GREEN 与 E2E。

- [ ] **Step 5: 生产切换**
  仅在复审通过后把冻结的完整运行根部署到并行路径，安装固定 plugin 产物，保持 `enabled=true` 和固定 tarball，不恢复开发目录直链。保留旧 rc1 根与 plist 备份，仅把 launchd 的 dsh 入口切到并行 bin，做一次受控重启；不提交、不推送、不公开发布。

- [ ] **Step 6: 生产健康核验**
  记录运行根、core/plugin 版本与 sha256、PID、last exit、3080 HTTP 状态、开发目录句柄数。不得为验证功能在生产新建会话或调用工具；明确保留这一验证边界。
