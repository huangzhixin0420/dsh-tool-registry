#!/usr/bin/env bash
# 搭出 DSH 0.3.0 的测试依赖树（符号链接到 harness 工作区）。
#
# 0.3.0 的包在 harness 源码仓库里（`/Users/leo/Development/deepseek-harness`），
# 而发布树 `/Users/leo/.local/lib/dsh-unified-0.3.0-rc.1.unified.1` 的
# `dsh-tools` **没有** `catalog(scope)` / `includeOwn`——那两项是同分支
# `feature/unified-tool-admission-030` 的定制 core 才有的。
#
# 本脚本把插件的 `node_modules/@deepseek-ai/*` 指向 harness 工作区的已构建包，
# 让 `npm test` 跑在真实的 0.3.0 组合上。
#
# 用法：
#   bash scripts/setup-030-test-env.sh          # 切到 0.3.0 测试环境
#   bash scripts/setup-030-test-env.sh --restore # 还原到 0.2.2-rc.5 生产树
set -euo pipefail

HARNESS="${DSH_HARNESS:-/Users/leo/Development/deepseek-harness}"
OLD_ROOT="${DSH_OLD_ROOT:-/Users/leo/.local/lib/dsh-unified-0.2.2-rc.3.unified.2}"
PLUGIN="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NM="$PLUGIN/node_modules/@deepseek-ai"

if [ ! -d "$HARNESS/packages/core/tools/lib" ]; then
  echo "找不到 harness 工作区：$HARNESS" >&2
  echo "请先在 harness 仓库构建（pnpm run build:lib），或用 DSH_HARNESS 指定路径。" >&2
  exit 1
fi

mkdir -p "$NM"

link_030() {
  local target="$1" name="$2"
  rm -rf "$NM/$name"
  ln -sfn "$target" "$NM/$name"
}

link_old() {
  local target="$1" name="$2"
  rm -rf "$NM/$name"
  ln -sfn "$target" "$NM/$name"
}

if [ "${1:-}" = "--restore" ]; then
  for p in dsh-tools dsh-scope dsh-session dsh-system-prompt dsh-agent dsh-agent-loop \
           dsh-llm dsh-util-values dsh-session-projection dsh-session-data-persisted \
           dsh-tool-registry-native dsh-session-store dsh-tool-testkit dsh-user-approval \
           dsh-brand dsh-error dsh-session-format dsh-agent-loop-testkit; do
    [ -d "$OLD_ROOT/node_modules/@deepseek-ai/$p" ] && link_old "$OLD_ROOT/node_modules/@deepseek-ai/$p" "$p"
  done
  # 0.2.2 专有：executor 包（0.3.0 下不存在，插件用动态 import）
  link_old "$OLD_ROOT/node_modules/@deepseek-ai/dsh-tool-executor-native" dsh-tool-executor-native
  echo "已还原到 0.2.2 定制 core 运行根（rc.3.unified.2）。"
  exit 0
fi

# 0.3.0：从 harness 工作区取已构建的包
link_030 "$HARNESS/vendor/cordis" cordis
link_030 "$HARNESS/vendor/schemastery" schemastery
link_030 "$HARNESS/vendor/loader" cordis-plugin-loader
link_030 "$HARNESS/packages/core/tools" dsh-tools
link_030 "$HARNESS/packages/core/scope" dsh-scope
link_030 "$HARNESS/packages/core/session" dsh-session
link_030 "$HARNESS/packages/core/system-prompt" dsh-system-prompt
link_030 "$HARNESS/packages/core/agent" dsh-agent
link_030 "$HARNESS/packages/core/agent-loop" dsh-agent-loop
link_030 "$HARNESS/packages/llm/llm" dsh-llm
link_030 "$HARNESS/packages/util/values" dsh-util-values
link_030 "$HARNESS/packages/session/session-projection" dsh-session-projection
link_030 "$HARNESS/packages/session/session-data-persisted" dsh-session-data-persisted
link_030 "$HARNESS/packages/core/tool-registry-native" dsh-tool-registry-native
link_030 "$HARNESS/packages/core/session-store" dsh-session-store
link_030 "$HARNESS/packages/test-support/tool-testkit" dsh-tool-testkit
link_030 "$HARNESS/packages/test-support/agent-loop-testkit" dsh-agent-loop-testkit
link_030 "$HARNESS/packages/interaction/user-approval" dsh-user-approval
link_030 "$HARNESS/packages/util/brand" dsh-brand
link_030 "$HARNESS/packages/util/error" dsh-error
link_030 "$HARNESS/packages/session/session-format" dsh-session-format
# home-paths：0.3.0 发布包里有，无需定制
if [ -d "/Users/leo/.local/lib/dsh-unified-0.3.0-rc.1.unified.1/node_modules/@deepseek-ai/dsh-home-paths" ]; then
  link_030 "/Users/leo/.local/lib/dsh-unified-0.3.0-rc.1.unified.1/node_modules/@deepseek-ai/dsh-home-paths" dsh-home-paths
fi

echo "已切到 DSH 0.3.0 测试环境（harness 工作区：${HARNESS}）。"
echo "运行测试：npm test"
