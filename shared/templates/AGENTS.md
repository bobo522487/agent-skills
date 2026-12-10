# Repository Guide（仓库操作手册）

> 保持简短、具体、可验证（建议 ≤ 100 行）。每条规则应对应可执行命令或可核验产物；长架构说明放 `docs/architecture.md`，领域术语放 `GLOSSARY.md`，可复用流程放 Skill。

## 1. 项目一句话概述
- `REPLACE_ME`（一句话说明本仓库做什么、核心运行环境是什么）

## 2. 精确命令（可直接复制执行）
- 安装依赖：`REPLACE_ME`
- 本地运行：`REPLACE_ME`
- 聚焦单测（改单个模块时先跑）：`REPLACE_ME`
- 全量测试：`REPLACE_ME`
- 类型检查 / Lint / 架构边界：`REPLACE_ME`
- 构建 / 再生成产物：`REPLACE_ME`

## 3. 仓库地图与配对护栏（禁止 → 改用）
- `REPLACE_ME/`：核心源码目录
- 禁止手改生成物或构建产物（`REPLACE_ME`）→ 改源文件后运行上方再生成命令。
- 禁止直接提交密钥、Token 或本地凭证 → 使用环境变量或本地 `.env`（已忽略）。
- 禁止未批准执行破坏性命令（删库、强推共享分支、直接发生产）→ 先暂停确认。

## 4. 完成标准（Done Evidence）
- 先跑聚焦单测，再跑全量测试与门禁命令，交付时附上实际执行结果与变更文件路径。
- 若行为或公开契约发生变化，同步新增或更新对应测试。

<!-- sdd-forge:start -->
## SDD Forge 工程文档与工作流导航
- 工程红线 / 架构职责 / 编码标准：`docs/constitution.md`、`docs/architecture.md`（规划前必读）、`docs/coding-standards.md`（Review 必读）
- 领域术语与架构决策：`GLOSSARY.md`、`docs/adr/`（由 `/grill-with-docs` 懒创建维护）
- 变更包与门禁校验：`sdd-forge change new <name> [--bugfix]` / `status` / `archive <name>`、`sdd-forge check`
<!-- sdd-forge:end -->
