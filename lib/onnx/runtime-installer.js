/**
 * 本地 ONNX 推理运行时安装器。
 *
 * 目标：让插件在**不依赖任何外部服务**的前提下自带向量推理能力——
 * 装完即用，不要求用户先跑一个 Python 代理、也不绑定任何端口。
 *
 * 设计取自 `dsh-prime-memory`（npm，0.29.8）的 `dist/store/runtime-installer.js`，
 * 按本插件场景裁剪：
 *
 * - **钉死精确版本**：`@huggingface/transformers@4.2.0`（精确版本，不带 ^ / ~）。
 *   transformers 的 ONNX runtime（onnxruntime-node）随包分发，**零 postinstall 下载**。
 * - **随包 lockfile 锁整棵依赖树**：纯 `install` 只锁直接依赖，传递依赖按 semver
 *   浮动解析，registry 端后续发布/投毒会随安装时间漂移；lockfile 把树冻结在作者侧。
 *   `npm ci` 失败（锁与 package.json 漂移）自动回退 `npm install` 精确版本（可用性优先）。
 * - **安装位置自带 package.json 锚定**：没有它包管理器会向上层目录找最近的
 *   package.json 安装（逃逸事故）。
 * - **sharp 平台原生件检查**：transformers 4.2.0 把 `sharp` 列为**硬依赖**，
 *   缺失时 `import('@huggingface/transformers')` 直接 `ERR_MODULE_NOT_FOUND`
 *   （实测：移除 sharp 目录后 require 即炸）。虽然 feature-extraction 用不到图像
 *   管线，但模块图会加载它，所以就绪判据必须包含 sharp 原生件。
 * - **降级判定**：装完只验「版本匹配 + sharp 原生件在位」，不哈希整棵依赖树
 *   （成本与收益不成比例）。
 *
 * 与 prime-memory 的差异：本插件的向量检索**不需要** sqlite-vec、不需要
 * sharp 的图像能力，因此就绪判据更轻；但保留了同样的「版本漂移即重装」语义。
 *
 * @module dsh-tool-registry/onnx/runtime-installer
 */

import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** 钉死的 transformers.js 精确版本（升级插件时在此变更并重装运行时）。 */
export const PINNED_TRANSFORMERS_VERSION = "4.2.0";

/** 运行时内的模块名（与钉死版本一起构成安装目标）。 */
export const TRANSFORMERS_PACKAGE_NAME = "@huggingface/transformers";

/** 安装超时：npm 卡死不罕见（registry 停滞即永挂）。每次 spawn 独立计时。 */
export const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/** 运行时安装目录名（位于数据目录内）。 */
export const RUNTIME_DIR_NAME = "onnx-runtime";

/**
 * 取随包 lockfile 路径（构建期把 `runtime-package-lock.json` 拷进包内）。
 * @returns {string} lockfile 绝对路径。
 */
export function defaultLockfilePath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "runtime-package-lock.json");
}

/**
 * 本地 ONNX 推理运行时安装器。
 */
export class RuntimeInstaller {
  /** 运行时安装目录绝对路径。 */
  runtimeDir;
  /** 目标版本（精确）。 */
  target;
  /** 日志回调。 */
  logger;
  /** spawn 工厂（测试注入缝）。 */
  spawnImpl;
  /** 随包 lockfile 路径。 */
  lockfileSource;
  /** 包管理器探测（测试注入缝）。 */
  pmProbe;
  /** 探测结果缓存（undefined=未探过，null=探过全缺）。 */
  pm;
  /** 进度快照。 */
  progress;
  /** 当前安装子进程。 */
  child = null;
  /** 当前安装 Promise（忙时并 await 同一次任务）。 */
  current = null;

  /**
   * @param {string} dataDir - 数据目录（运行时装在其 `onnx-runtime/` 子目录）。
   * @param {string} [targetVersion] - 目标 transformers 版本。
   * @param {object} [opts] - 可选项。
   * @param {(message: string) => void} [opts.logger] - 日志。
   * @param {string} [opts.lockfileSource] - 随包 lockfile 路径。
   * @param {Function} [opts.pmProbe] - 包管理器探测（返回候选或 null）。
   * @param {Function} [opts.spawnImpl] - spawn 工厂。
   */
  constructor(dataDir, targetVersion = PINNED_TRANSFORMERS_VERSION, opts = {}) {
    this.runtimeDir = path.join(dataDir, RUNTIME_DIR_NAME);
    this.target = targetVersion;
    this.logger = opts.logger;
    this.lockfileSource = opts.lockfileSource ?? defaultLockfilePath();
    this.pmProbe = opts.pmProbe ?? (() => this.probePackageManager());
    this.spawnImpl = opts.spawnImpl ?? defaultSpawnImpl;
    this.progress = {
      phase: "idle",
      targetVersion: targetVersion,
      installedVersion: null,
      startedAt: 0,
      elapsedMs: 0,
      lastLines: [],
    };
  }

  /** 进度快照（副本，lastLines 也拷贝）。 */
  getProgress() {
    const elapsed = this.progress.phase === "installing" ? Date.now() - this.progress.startedAt : this.progress.elapsedMs;
    return { ...this.progress, lastLines: [...this.progress.lastLines], elapsedMs: elapsed };
  }

  /** transformers 的 package.json 绝对路径。 */
  pkgJsonPath() {
    return path.join(this.runtimeDir, "node_modules", TRANSFORMERS_PACKAGE_NAME, "package.json");
  }

  /**
   * 已就位版本（读 package.json；未安装或损坏返回 null）。
   * @returns {Promise<string|null>} 版本号。
   */
  async installedVersion() {
    try {
      const raw = await fs.readFile(this.pkgJsonPath(), "utf8");
      const parsed = JSON.parse(raw);
      return typeof parsed.version === "string" ? parsed.version : null;
    } catch {
      return null;
    }
  }

  /**
   * 当前平台的 sharp 原生件候选路径。
   *
   * transformers 4.2.0 硬依赖 sharp，缺失时 import 即炸。sharp 的原生 binding
   * 在 `@img/sharp-<os>-<arch>/lib/`；libvips 在 darwin/linux 是独立包
   * `@img/sharp-libvips-<os>-<arch>/lib/`，win32 则与 binding 同目录。
   *
   * @param {string} [platform] - 平台（测试注入）。
   * @param {string} [arch] - 架构（测试注入）。
   * @returns {Array<{binding: string, libvipsDir: string}>} 候选路径。
   */
  sharpNativeCandidates(platform = process.platform, arch = process.arch) {
    const osKeys = platform === "linux" ? ["linux", "linuxmusl"] : platform === "darwin" ? ["darwin"] : ["win32"];
    const img = path.join(this.runtimeDir, "node_modules", "@img");
    const isWin = platform === "win32";
    return osKeys.map((key) => {
      const pkgDir = path.join(img, `sharp-${key}-${arch}`);
      return {
        binding: path.join(pkgDir, "lib", `sharp-${key}-${arch}.node`),
        libvipsDir: isWin ? path.join(pkgDir, "lib") : path.join(img, `sharp-libvips-${key}-${arch}`, "lib"),
      };
    });
  }

  /**
   * 任一候选同时具备 binding 与 libvips 库文件即视为就位。
   * @returns {Promise<boolean>} 是否就位。
   */
  async sharpNativePresent() {
    for (const candidate of this.sharpNativeCandidates()) {
      try {
        await fs.access(candidate.binding);
        const files = await fs.readdir(candidate.libvipsDir);
        if (files.some((file) => file.startsWith("libvips"))) return true;
      } catch {
        /* 该候选不命中，试下一个 */
      }
    }
    return false;
  }

  /**
   * 运行时是否就绪：版本精确匹配 **且** sharp 原生件在位。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async isReady() {
    if ((await this.installedVersion()) !== this.target) return false;
    if (!(await this.sharpNativePresent())) {
      this.logger?.warn("dsh-tool-registry: ONNX 运行时 sharp 原生件缺失（半装状态），触发重装");
      return false;
    }
    return true;
  }

  /**
   * 取包管理器（首次 ensure 探一次即缓存）。
   * @returns {Promise<object|null>} 候选或 null。
   */
  async resolvePm() {
    if (this.pm !== undefined) return this.pm;
    this.pm = await this.pmProbe();
    return this.pm;
  }

  /**
   * 构造探测候选链：PATH npm → PATH pnpm → 宿主自带 pnpm。
   * @returns {Array<object>} 候选列表。
   */
  buildPmCandidates() {
    const list = [
      { cmd: "npm", argsPrefix: [], pnpmLike: false, label: "npm" },
      { cmd: "pnpm", argsPrefix: [], pnpmLike: true, label: "pnpm" },
    ];
    const host = this.hostPnpmCandidate();
    if (host !== null) list.push(host);
    return list;
  }

  /**
   * 默认探测：逐候选跑 `--version`，取首个退出码 0 者。
   * @returns {Promise<object|null>} 候选或 null。
   */
  async probePackageManager() {
    for (const candidate of this.buildPmCandidates()) {
      const code = await this.runVersion(candidate);
      if (code === 0) return candidate;
    }
    return null;
  }

  /**
   * 探活一次 `<cmd> [prefix] --version`（8s 超时兼启动失败即非 0）。
   * @param {object} pm - 包管理器候选。
   * @returns {Promise<number|null>} 退出码。
   */
  runVersion(pm) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* noop */
        }
        done(null);
      }, 8000);
      const child = this.spawnImpl(pm.cmd, [...pm.argsPrefix, "--version"], this.runtimeDir);
      child.exited.then((code) => done(code));
    });
  }

  /**
   * 宿主自带 pnpm 候选（桌面端无 npm 时的兜底）。
   * @returns {object|null} 候选或 null。
   */
  hostPnpmCandidate() {
    const deps = this.hostDepsDir();
    if (deps === null) return null;
    const nodeExe = path.join(deps, "node", "bin", process.platform === "win32" ? "node.exe" : "node");
    const pnpmCjs = path.join(deps, "pnpm", "bin", "pnpm.cjs");
    if (!existsSync(nodeExe) || !existsSync(pnpmCjs)) return null;
    return { cmd: nodeExe, argsPrefix: [pnpmCjs], pnpmLike: true, label: "pnpm(宿主)" };
  }

  /**
   * 定位宿主依赖目录（DSH Runtime 发 node/pnpm 的那一层）。
   * @returns {string|null} 目录或 null。
   */
  hostDepsDir() {
    const rel = path.join("resources", "runtime", "primary-runtime", "dependencies");
    const roots = [];
    const envRoot = process.env.DSH_RUNTIME_DIR;
    if (envRoot !== undefined && envRoot !== "") roots.push(envRoot);
    let dir = path.dirname(process.execPath);
    for (let i = 0; i < 6; i++) {
      roots.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const root of roots) {
      const deps = path.join(root, rel);
      if (existsSync(path.join(deps, "pnpm", "bin", "pnpm.cjs"))) return deps;
    }
    return null;
  }

  /**
   * 确保运行时就位。版本匹配直接就绪，否则安装（忙时并 await 同一次任务）。
   * @returns {Promise<boolean>} 是否就绪。
   */
  async ensure() {
    if (await this.isReady()) {
      this.progress.phase = "ready";
      this.progress.installedVersion = this.target;
      return true;
    }
    if (this.current !== null) return this.current;
    this.current = this.installOnce();
    try {
      return await this.current;
    } finally {
      this.current = null;
    }
  }

  /**
   * 取消安装（kill 子进程；node_modules 残留无害，npm 幂等重装）。
   * @returns {boolean} 是否真的取消了一个进行中的安装。
   */
  cancel() {
    if (this.progress.phase !== "installing") return false;
    this.progress.phase = "cancelled";
    this.child?.kill();
    return true;
  }

  /**
   * 追加一条进度尾行（保留最近 5 条）。
   * @param {string} line - 文本。
   * @returns {void}
   */
  pushLine(line) {
    const lines = this.progress.lastLines;
    lines.push(line.length > 300 ? `${line.slice(0, 300)}…` : line);
    if (lines.length > 5) lines.splice(0, lines.length - 5);
  }

  /**
   * 跑一次包管理器子进程（采集尾行 + 超时 kill）。
   * @param {object} pm - 包管理器候选。
   * @param {string[]} args - 参数。
   * @returns {Promise<number|null>} 退出码（null=被杀死或启动失败）。
   */
  async runInstall(pm, args) {
    if (this.progress.phase === "cancelled") return null;
    const child = this.spawnImpl(pm.cmd, [...pm.argsPrefix, ...args], this.runtimeDir);
    this.child = child;
    child.onStdout((line) => this.pushLine(line));
    child.onStderr((line) => this.pushLine(line));
    const timeout = setTimeout(() => {
      this.pushLine("安装超时（10 分钟），终止子进程");
      child.kill();
    }, INSTALL_TIMEOUT_MS);
    const code = await child.exited;
    clearTimeout(timeout);
    this.child = null;
    return code;
  }

  /**
   * 无可用包管理器时给一条可直接复制的手工安装命令。
   * @returns {string} 手工命令。
   */
  manualInstallHint() {
    const flags = "install --node-linker=hoisted --ignore-scripts --config.confirmModulesPurge=false";
    const host = this.hostPnpmCandidate();
    if (host !== null) return `"${host.cmd}" "${host.argsPrefix[0]}" ${flags} --dir "${this.runtimeDir}"`;
    return `在 ${this.runtimeDir} 执行: pnpm ${flags}`;
  }

  /**
   * 取消态判定（独立方法，避免跨 await 的属性突变被误读）。
   * @returns {boolean} 是否已取消。
   */
  wasCancelled() {
    return this.progress.phase === "cancelled";
  }

  /**
   * 执行一次安装。
   * @returns {Promise<boolean>} 是否成功。
   */
  async installOnce() {
    // 锚定 package.json（带精确依赖）：没有它包管理器会向上层目录找最近的
    // package.json 安装（逃逸事故）；npm ci 还要求它与 lockfile 根条目一致。
    await fs.mkdir(this.runtimeDir, { recursive: true });
    const manifest = {
      name: "dsh-tool-registry-onnx-runtime",
      private: true,
      dependencies: { [TRANSFORMERS_PACKAGE_NAME]: this.target },
    };
    await fs.writeFile(path.join(this.runtimeDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    const pm = await this.resolvePm();
    this.progress = {
      phase: "installing",
      targetVersion: this.target,
      installedVersion: await this.installedVersion(),
      startedAt: Date.now(),
      elapsedMs: 0,
      lastLines: [],
    };
    if (pm === null) {
      const hint = this.manualInstallHint();
      this.progress.phase = "error";
      this.progress.error = `未找到包管理器（npm/pnpm）：请手工执行后重新启用 → ${hint}`;
      this.pushLine(this.progress.error);
      this.logger?.warn(`dsh-tool-registry: ONNX 运行时安装失败：${this.progress.error}`);
      return false;
    }
    this.pushLine(`包管理器探测: ${pm.label}(${pm.cmd})`);
    this.logger?.info(
      `dsh-tool-registry: ONNX 运行时安装开始: ${TRANSFORMERS_PACKAGE_NAME}@${this.target} → ${this.runtimeDir}（包管理器：${pm.label}）`,
    );

    let code;
    if (!pm.pnpmLike) {
      // npm：首选 ci + 随包 lockfile；ci 失败回退 install 精确版本（可用性优先）。
      code = null;
      let usedCi = false;
      try {
        const lock = await fs.readFile(this.lockfileSource, "utf8");
        await fs.writeFile(path.join(this.runtimeDir, "package-lock.json"), lock);
        this.pushLine(`npm ci（随包 lockfile 锁定依赖树，@${this.target}，--ignore-scripts）`);
        usedCi = true;
        code = await this.runInstall(pm, ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel", "notice"]);
      } catch {
        /* 无随包 lockfile，直接走 install 回退 */
      }
      // ci 阶段被取消不得落入回退分支（那是「ci 失败」语义，会让取消后再白跑一次 install）。
      if (this.wasCancelled()) {
        this.progress.elapsedMs = Date.now() - this.progress.startedAt;
        this.logger?.warn("dsh-tool-registry: ONNX 运行时安装已取消（残留无害，重装幂等）");
        return false;
      }
      if (!usedCi || code !== 0) {
        if (usedCi) {
          this.pushLine("npm ci 失败（lockfile 与钉死版本漂移？），回退 npm install");
          this.logger?.warn("dsh-tool-registry: ONNX 运行时 npm ci 失败，回退 npm install（传递依赖不再受随包 lockfile 锁定）");
        }
        this.pushLine(`npm install ${TRANSFORMERS_PACKAGE_NAME}@${this.target}（--ignore-scripts）`);
        code = await this.runInstall(pm, [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--loglevel",
          "notice",
          `${TRANSFORMERS_PACKAGE_NAME}@${this.target}`,
        ]);
      }
    } else {
      // pnpm（含宿主）：只 install 不 ci（随包锁是 npm 格式，pnpm 吃 pnpm-lock.yaml）。
      // --node-linker=hoisted 必带：默认 isolated 符号链接树下 node_modules/@img
      // 顶层判据路径不存在、原生件加载也不稳。
      this.pushLine(`${pm.label} install（${TRANSFORMERS_PACKAGE_NAME}@${this.target} --ignore-scripts --node-linker=hoisted）`);
      code = await this.runInstall(pm, [
        "install",
        "--node-linker=hoisted",
        "--ignore-scripts",
        "--config.confirmModulesPurge=false",
      ]);
    }

    this.progress.elapsedMs = Date.now() - this.progress.startedAt;
    const version = await this.installedVersion();
    this.progress.installedVersion = version;
    if (this.wasCancelled()) {
      this.logger?.warn("dsh-tool-registry: ONNX 运行时安装已取消（残留无害，重装幂等）");
      return false;
    }
    if (code === 0 && version === this.target && (await this.sharpNativePresent())) {
      this.progress.phase = "ready";
      this.logger?.info(`dsh-tool-registry: ONNX 运行时安装完成: v${version}`);
      return true;
    }
    this.progress.phase = "error";
    this.progress.error = `${pm.label} 退出码 ${code ?? "被杀死"}${version ? `（就位版本 ${version}）` : "（模块未就位）"}`;
    this.logger?.warn(`dsh-tool-registry: ONNX 运行时安装失败：${this.progress.error}`);
    return false;
  }
}

/**
 * 默认 spawn 工厂。
 *
 * Windows 下只有裸命令名（npm/pnpm 的 .cmd shim）需要走 shell；绝对路径的
 * node.exe 直起，避免 shell:true 下带空格的安装路径被 cmd 拆断。
 *
 * @param {string} command - 命令。
 * @param {string[]} args - 参数。
 * @param {string} cwd - 工作目录。
 * @returns {object} 包装后的子进程句柄。
 */
function defaultSpawnImpl(command, args, cwd) {
  const useShell = process.platform === "win32"
    && !/[\\/]/.test(command)
    && !command.toLowerCase().endsWith(".exe");
  const child = spawn(command, args, { cwd, shell: useShell, windowsHide: true });
  const spawned = {
    onStdout(callback) {
      child.stdout?.on("data", (chunk) => String(chunk).split(/\r?\n/).forEach((line) => line && callback(line)));
    },
    onStderr(callback) {
      child.stderr?.on("data", (chunk) => String(chunk).split(/\r?\n/).forEach((line) => line && callback(line)));
    },
    kill() {
      // shell 走的是 cmd.exe，npm/node 孙进程不随 child.kill() 终止——
      // taskkill /T 按进程树杀；非 shell 直起进程裸 kill 即够。
      if (useShell && child.pid !== undefined) {
        const tk = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        tk.on("error", () => child.kill());
      } else {
        child.kill();
      }
    },
    // 'error'（如 ENOENT：PATH 无 npm）只发 error 不发 close——不监听会永挂。
    exited: new Promise((resolve) => {
      child.on("close", (code) => resolve(code));
      child.on("error", () => resolve(null));
    }),
  };
  return spawned;
}
