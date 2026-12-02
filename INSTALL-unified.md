# dsh-tool-registry 0.10.0 安装

需要 Node.js >= 24.9、npm，以及一个隔离的 DSH profile。不要用旧 rc1 运行根，
也不要先在生产 profile 验证。

## 0.10.0 相对 0.9.1 的变化

- **`tool_search` 分页收紧**：默认页 `DEFAULT_LIMIT` 30 → **8**，上限 `MAX_LIMIT`
  50 → **20**。用仓库自带的 44 条真实工具目录快照实测，平均每行渲染约 129 字符，
  旧默认满页 30 条正文约 **3874 字符**，新默认页 8 条约 **1033 字符/页**（正文口径，
  约 **-73%**；含 footer 的完整渲染实测约 3993 → 1392 字符/页），典型查询命中 0–9 条
  也不会再顶满一页。
- **参数描述改为动态拼接**：`limit` 的描述现在是
  `Page size (1-20, default 8). ... refine the query instead of paging.`，
  避免文档与常量再次漂移。
- **非空查询被截断时追加 refine 提示**：footer 保留原有 `N of M` 结构，只在
  `nextOffset !== null` 且查询非空时追加
  `This result is truncated: refine the query with a more specific term; ...`；
  空查询（浏览目录）文案不变。
- **未改动**：`MAX_DESCRIPTION_LENGTH`（仍 160）、`paginate`、`oneLineSummary`。

## 0.9.1 相对 0.9.0 的变化

- **默认模型源改为官方分发仓**（`https://github.com/huangzhixin0420/dsh-onnx-models/releases/download/v0.8.0`）：
  内网机器访问不到 hf-mirror.com / huggingface.co，按旧默认值装不上 ONNX 权重。
  整包 tar.gz 下载，解包后仍逐文件核对清单 SHA-256；**显式把设置页「模型源」清空
  仍然回退 hf-mirror 逐文件下载**（逃生通道保留）。

## 0.9.0 相对 0.8.x 的变化

- **新增检索消歧层**（`lib/disambiguation.js`）：中文工具检索 Top1 从 96.6%
  提升到 **100%**（基准 40 + 独立 holdout 47 共 87 条，Top3 也 100%）。
  做法是把「独占词 + 易混工具的对比说明 + 用户会用的说法」写进向量文本，
  并按**最长命中词长度**给词表命中加权。消歧文本纳入 `vectorSignature()`，
  签名变化会触发向量缓存全量重算。
- **本地 ONNX 自包含向量后端**（0.8.0 起）：`local-onnx` 不依赖外部嵌入服务，
  transformers.js 在插件子进程内直接算向量。模型可从镜像源一键下载安装；
  镜像 404 自动回退 Hugging Face 官方源。
- **大文件下载自带自动重试与断点续传**（0.8.5）：本机走 mihomo fake-ip 时
  长连接会被掐断（`terminated` / `EADDRNOTAVAIL`），下载器会重试并从
  `.part` 续传，只对连接类错误重试。
- **进度口径修正**（0.8.6）：镜像路线的「已下载」是归档包字节，与清单原始权重
  总量不同量纲，二者混用会让起始百分比失真。
- **`validate` 端点做真实推理自检**（0.8.8）：加载权重跑一次并核对输出维度，
  不再只查「文件在位」。
- **设置页 UI 两义性修复**（0.8.2/0.8.3）：模型卡主体与右侧按钮走同一条路径；
  下载过程的提示（如「连接中断，正在续传」）现在会显示出来。

## 下载并校验发布产物

```bash
mkdir -p "$HOME/Downloads/dsh-unified-0.9.1"
cd "$HOME/Downloads/dsh-unified-0.9.1"

curl -fLO https://github.com/huangzhixin0420/deepseek-harness/releases/download/dsh-tools-v0.2.2-rc.5.unified.1/dsh-tools-0.2.2-rc.5.unified.1.tgz
curl -fLO https://github.com/huangzhixin0420/dsh-tool-registry/releases/download/v0.10.0/dsh-tool-registry-0.10.0.tgz

printf '%s  %s\n' 'bcbcc79882b06b01fbd180a507dc613d2a50d95f3065bddf8dff6b01b487328b' 'dsh-tools-0.2.2-rc.5.unified.1.tgz' | shasum -a 256 -c -
printf '%s  %s\n' 'ddfbb0572331f98fd08bfda7f4d7c44bc30206533924eee065a6f965f2770ca6' 'dsh-tool-registry-0.10.0.tgz' | shasum -a 256 -c -
```

## 准备完整 rc5 + unified.1 运行根

```bash
RUNROOT="$HOME/.local/lib/dsh-unified-0.2.2-rc.5.unified.1"
npm install --prefix "$RUNROOT" @deepseek-ai/dsh@0.2.2-rc.5
tar -xzf "$HOME/Downloads/dsh-unified-0.9.1/dsh-tools-0.2.2-rc.5.unified.1.tgz" \
  -C "$RUNROOT/node_modules/@deepseek-ai/dsh-tools" --strip-components=1

DSH="$RUNROOT/node_modules/.bin/dsh"
"$DSH" --version
node -p "require('$RUNROOT/node_modules/@deepseek-ai/dsh-tools/package.json').version"
```

预期 CLI 为 `0.2.2-rc.5`，`@deepseek-ai/dsh-tools` 为 `0.2.2-rc.5.unified.1`。
其余官方包保持 `0.2.2-rc.5`，不要把定制 core 覆盖进 rc1/rc3 树。

## 安装到隔离 profile

rc.5 运行时版本（`0.2.2-rc.5`）落在插件声明区间 `>=0.2.2-rc.3.unified.1 <0.3.0`
内，**无需 allow-version 豁免**，直接安装（rc.3 运行根仍需 exact 豁免，见 README）：

```bash
PROFILE=lab
"$DSH" plugin --profile "$PROFILE" add \
  "$HOME/Downloads/dsh-unified-0.9.1/dsh-tool-registry-0.10.0.tgz"
```

在 `$DSH_HOME/profiles/lab/cordis.patch.yml`（未设置 `DSH_HOME` 时为
`~/.dsh/profiles/lab/cordis.patch.yml`）加入：

```yaml
- id: tool-registry
  name: dsh-tool-registry
  config:
    enabled: true
    autoMetadata: true
    vectorSearch: true
    vectorBackend: local-onnx
```

用同一个运行根启动隔离实例：

```bash
"$DSH" --profile "$PROFILE" web --port 3081
```

验证隔离实例后，再决定是否把相同 tarball 部署到长期 profile。

## 开启本地向量检索（可选，0.8.0 起）

在设置页「工具检索」区把后端切成 `local-onnx`，选一个模型预设点
「下载并启用」。权重来自公开镜像仓
`https://github.com/huangzhixin0420/dsh-onnx-models/releases/download/v0.8.0`，
四个预设（384 / 512 / 768 / 1024 维）匿名可下。

**推荐 `local-bge-base-zh`**（768 维）：实测检索 Top1 100%，单次检索延迟
中位数 15ms，权重 404MB。`local-bge-m3`（1024 维）效果相同但权重 2.1GB、
单次 53ms。

## 能力守卫

0.3.5 起插件启动时探测 `tools.catalog` / `restrict(includeOwn)` 能力：官方 core
（不带 unified 补丁）上启用即报明确错误并拒绝启动，不会静默漏掉 own 层工具；
`enabled: false` 时不探测。

## 版本说明

0.3.4 曾于 2026-11-18 以双语 schema 检索形态单独实装，与 main 上的 0.3.4 同号
不同内容；0.3.5 起两条线合一。0.8.0 起的 `local-onnx` 后端与 0.9.0 的消歧层
是同一条线的延续，请以 0.10.0 为准。

## 源码

- 插件：https://github.com/huangzhixin0420/dsh-tool-registry/tree/v0.10.0
- 模型分发仓：https://github.com/huangzhixin0420/dsh-onnx-models/releases/tag/v0.8.0
- 定制 core：https://github.com/huangzhixin0420/deepseek-harness/tree/dsh-tools-v0.2.2-rc.5.unified.1

定制 core 的发布 tarball 使用官方 rc5 发布态 manifest，保留 `./presentation` 出口、
rc5 依赖和 `lib/types/**/*.js`；monorepo 源码 manifest 继续保持仓库统一版本约束，
不直接作为独立安装包使用。
