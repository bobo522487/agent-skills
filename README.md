# SDD Forge (`sdd`)

面向 **Antigravity、DeepSeek Harness (DSH)、Gemini CLI、Claude Code、Cursor、Codex、WorkBuddy** 七大宿主的内核解耦、零外部运行时依赖 SDD 工作流。

> **架构原则**：核心规则与门禁完全宿主无关（`core/`）；各宿主仅保留薄适配器（`adapters/`、`cli/hosts/`）；CLI 主命令为 `sdd`（保留 `sdd-forge` 兼容别名），零第三方 npm 依赖（Node.js `>= 20`）。

## 快速安装

推荐使用带版本 tag 的安装命令，避免命中陈旧的 `npx` 缓存；若网络拉取上游技能失败，默认自动降级到内置核心技能包（可加 `--strict-upstream` 强制失败）：

```bash
# 锁定版本自动探测本机所有已安装宿主并安装（也可加 --init 一并初始化当前仓库）
npx --yes github:bobo522487/agent-skills#v0.9.0 install

# 安装到指定宿主：antigravity | dsh | gemini | claude | cursor | codex | workbuddy | all
npx --yes github:bobo522487/agent-skills#v0.9.0 install --host claude --init

# 离线/企业内网直接安装内置 5 个核心技能（零网络）
npx --yes github:bobo522487/agent-skills#v0.9.0 install --offline
```

默认安装内置核心技能包（含 2 个日常自动触发核心技能 `/grill-with-docs`、`/implement` 与按需工具技能）。常用安装选项：`--with-planning`（规划技能）、`--with-extras`（完整增强技能）、`--with-deep-modules`（TS 深模块技能）、`--with-fast`（Antigravity 正交加速层 `agy-fast`）、`--strict-upstream`（CI 禁止离线降级）、`--dry-run`（仅预览）。

## 日常使用（`sdd` CLI）

所有子命令默认输出精简人类可读摘要，统一支持 `--json` 输出结构化 JSON 供脚本或 Agent 解析：

| 命令 | 用途 |
| :--- | :--- |
| `sdd init [--cwd <dir>] [--dry-run] [--json]` | 幂等投射 3 份核心文档模板、维护 `AGENTS.md`/`CLAUDE.md` 托管块，并探测生成 `.sdd-forge.json` |
| `sdd change new <name> [--bugfix\|--skip-specs]` | 创建 `.scratch/<name>/` 变更包（Delta Spec `ADDED/MODIFIED/REMOVED` + EARS/GWT，`--skip-specs` 显式声明无行为变更） |
| `sdd change status` / `archive <name>` | 查看活跃变更包进度；归档前强校验 `tasks.md` 勾选状态与 `spec_target` 活体规格同步 |
| `sdd check [--verify] [--ci] [--json]` | 一次输出变更复杂度、文档契约健康度、物理门禁（支持 `scopedGates`）与可选实证验证结果 |
| `sdd audit [--stale-days <n>] [--json]` | 零 Token 确定性仓库熵审计：活体文档断链、陈旧 `.scratch/` 变更包、ADR 编号连续性与规则预算 |
| `sdd doctor [--host <h>] [--fix] [--check-update]` | 离线检查全部宿主健康度；`--fix` 自动重建损坏包并补丁 frontmatter |
| `sdd update [--check-only] [--host <h>] [--dry-run]` | 无状态检查 GitHub 最新稳定版、输出锁版本升级命令，并自动执行本地宿主自检修复 |
| `sdd uninstall [--host <h>] [--dry-run]` | 卸载已安装的宿主插件或技能包 |

### 物理门禁与按需遥测（`.sdd-forge.json`）

- `gate`：默认全局物理门禁命令数组（如 `[["npm", "test"]]`）。
- `scopedGates`：按路径 glob 精准触发局部快检（如 `{ "match": ["core/**"], "cmd": ["node", "--test"] }`），未命中时不空跑无关测试。
- `verify`：仅在 `sdd check --verify` 执行的 L4/L5 端到端实证命令，不拖慢每轮停止门禁。
- `telemetry`：默认关闭；设为 `true` 后在 `.scratch/loop-log.jsonl` 追加记录每次门禁的耗时、失败原因与尝试次数。

## 目录结构

```text
core/                 # 零依赖纯 ESM 确定性内核（doc-contract / change-packet / review-scope / stop-gate / spec-audit / repo-audit / prose-audit / lib/）
shared/               # 跨宿主共享真源：rules/AGENTS.md、agents/（物理只读双轴审查）、skills/、templates/
adapters/             # 宿主运行时适配器：antigravity/、dsh/、gemini/
cli/                  # 零依赖 CLI（index / check / formatters / update-check / upstream-skills / hosts/ / fallback-skills/）
docs/adr/             # 不可变架构决策记录（ADR-0001 ~ ADR-0009）
tests/                # 零依赖 node:test 自动化测试套件
```

## 关键文档与单一真源

- 协议真源：`shared/rules/AGENTS.md` | 审查路由：`shared/skills/review-router/SKILL.md` | 术语表：`GLOSSARY.md`
- 常量与技能清单真源：`core/contract.mjs` | 架构决策：`docs/adr/`

## 开发与验证

```bash
npm test                     # 运行全部零依赖 node:test 自动化测试
npm run verify               # 运行本仓物理门禁（语法、JSON/版本一致性、frontmatter 与 prose-audit）
node ./cli/index.mjs audit   # 运行零 Token 仓库熵审计
```
