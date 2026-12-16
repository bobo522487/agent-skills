# bobo522487/agent-skills (`sdd-forge`)

> 内核与宿主机解耦的 SDD 工作流：零依赖纯 ESM 确定性内核（`core/`）+ 六宿主一等适配器（Antigravity / DSH / Gemini / Claude Code / Cursor / Codex）+ 极简双入口（`/grill-with-docs` → `/implement`）+ 物理只读双轴审查。

## 30 秒安装 / 升级（纯 Node CLI，零第三方依赖）

前置：`node >= 20`、`git`（安装 Antigravity 时另需 `agy` CLI；安装 DSH 时需 `dsh` 与 `pnpm` CLI）。

```bash
# 零参数自动探测本机已安装宿主（Antigravity / DSH / Gemini / Claude Code / Cursor / Codex）并安装
npx github:bobo522487/agent-skills install

# 也可显式指定单一宿主或全部宿主（支持 --profile 指定 DSH profile）
npx github:bobo522487/agent-skills install --host antigravity
npx github:bobo522487/agent-skills install --host dsh --profile web
npx github:bobo522487/agent-skills install --host gemini
npx github:bobo522487/agent-skills install --host claude   # 或 --host cursor / --host codex / --host workbuddy
npx github:bobo522487/agent-skills install --host all --init

# 离线 / 内网环境：使用内置 5 核心技能兜底或指定本地上游镜像目录
npx github:bobo522487/agent-skills install --offline

# 仅在当前 Git 仓库补齐 3 份工程文档模板，并自动探测技术栈生成 .sdd-forge.json 门禁（存在即跳过）
npx github:bobo522487/agent-skills init

# 在本地终端或 CI 中一键运行与宿主钩子同源的风险算分 + 物理门禁（失败退出码 1，支持 --json）
npx github:bobo522487/agent-skills check

# 诊断宿主健康状态，或加上 --fix 本地自动修复缺失 bundle 与未补丁技能
npx github:bobo522487/agent-skills doctor --fix

# 干净卸载指定宿主（省略 --host 时自动探测）
npx github:bobo522487/agent-skills uninstall
```

- **分层上游技能**：默认仅安装 5 个最小闭环核心技能（`grill-with-docs`、`domain-modeling`、`implement`、`tdd`、`codebase-design`），降低每轮系统提示上下文税；需要 Issue Tracker 规划链或独立排障/重构/复盘工具时可按需叠加 `--with-planning` 与 `--with-extras`。
- **结构化行为补丁**：安装器使用 `core/lib/frontmatter.mjs` 精确移除 2 个日常 `mattpocock/skills` 技能中的 `disable-model-invocation` 并执行写后断言（失败即中止，绝不静默退化）。
- **原子组装校验**：安装 Antigravity 时仅把 `core/` + `adapters/antigravity/` + `shared/` 组装到临时目录，通过 `agy plugin validate --strict` 后再替换。
- **真实 DSH 注册**：DSH 只加载 profile 的 `dsh.profile.bundles`；安装器复制 bundle 后会调用 `dsh plugin --profile <name> add <abs dir>`，随后校验 profile manifest 确已声明该 bundle，否则报错退出。`sdd-forge doctor --host dsh` 同时报告安装与注册状态。

## 日常界面：只记两类动作

1. **极小微调**：恰好 1 文件、≤1 hunk、不改契约/行为、不碰高危路径（DB 迁移 / 鉴权 / API 契约 / 敏感文件 / CI）；直接改完跑局部快测，不敲斜杠命令。
2. **动脑需求**：显式双入口 `/grill-with-docs` → `/implement`（人工闸门只有一个：「开工 / 可以」），或直接使用统一自然语言入口 `/sdd <需求>` 自动分流。

## 仓库结构

```text
cordis.patch.yml                    # DSH bundle 插件行
locale/{en,zh}.json                 # DSH Plugin Manager 展示元数据
icon.svg                            # DSH 插件图标
package.json                        # sdd-forge CLI 入口、ESM exports 与 DSH bundle 声明
core/                               # 纯确定性内核（零宿主耦合）
  lib/{git-status,frontmatter}.mjs
  {contract,doc-contract,review-scope,stop-gate}.mjs
adapters/
  antigravity/                      # Antigravity stdio hooks + agy-fast 探测
  dsh/                              # DSH Cordis 插件（进程内直调 core/）
shared/
  rules/AGENTS.md
  agents/{standards-reviewer,spec-reviewer}.md
  skills/review-router/SKILL.md
  templates/{constitution,architecture,coding-standards}.md
cli/                                # 零依赖安装与初始化 CLI
tests/                              # node --test 全覆盖
docs/adr/                           # 含 ADR-0005 内核与多宿主解耦决策
GLOSSARY.md
```
