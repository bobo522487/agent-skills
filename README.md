# bobo522487/agent-skills (`sdd-forge`)

> 内核与宿主机解耦的 SDD 工作流：零依赖纯 ESM 确定性内核（`core/`）+ 一等双宿主适配器（Antigravity & DeepSeek Harness Cordis）+ 极简双入口（`/grill-with-docs` → `/implement`）+ 物理只读双轴审查。

## 30 秒安装 / 升级（纯 Node CLI，零第三方依赖）

前置：`node >= 20`、`git`（安装 Antigravity 时另需 `agy` CLI）。

```bash
# 安装 / 升级 Antigravity 宿主（默认）
npx github:bobo522487/agent-skills install --host antigravity

# 安装 DeepSeek Harness (DSH) Cordis 插件
npx github:bobo522487/agent-skills install --host dsh

# 同时安装双宿主 + 脚手架当前仓库文档
npx github:bobo522487/agent-skills install --host all --init

# 仅在当前 Git 仓库补齐 3 份工程文档模板（存在即跳过，永不覆盖）
npx github:bobo522487/agent-skills init
```

- **结构化行为补丁**：安装器使用 `core/lib/frontmatter.mjs` 精确移除 6 个日常 `mattpocock/skills` 技能中的 `disable-model-invocation` 并执行写后断言（失败即中止，绝不静默退化）。
- **原子组装校验**：安装 Antigravity 时仅把 `core/` + `adapters/antigravity/` + `shared/` 组装到临时目录，通过 `agy plugin validate --strict` 后再替换。

## 日常界面：只记两类动作

1. **极小微调**：恰好 1 文件、≤1 hunk、不改契约/行为、不碰高危路径（DB 迁移 / 鉴权 / API 契约 / 敏感文件 / CI）；直接改完跑局部快测，不敲斜杠命令。
2. **动脑需求**：唯一双入口 `/grill-with-docs` → `/implement`（人工闸门只有一个：「开工 / 可以」）。

## 仓库结构

```text
package.json                        # sdd-forge CLI 入口与 ESM exports
core/                               # 纯确定性内核（零宿主耦合）
  lib/{git-status,frontmatter}.mjs
  {workspace-index,review-scope,stop-gate,update-check}.mjs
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
