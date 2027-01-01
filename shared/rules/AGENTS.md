# Agent Operating Rules

## 1. 文档导航（按需读取，勿全量塞入上下文）
- 仓库命令与本地边界：根目录 `AGENTS.md`（或 `CLAUDE.md`）
- 工程原则 / 架构职责 / 编码规范：`docs/constitution.md`、`docs/architecture.md`、`docs/coding-standards.md`
- 业务术语与决策：`GLOSSARY.md`、`docs/adr/`（由 `/grill-with-docs` 懒创建维护）

## 2. 入口与分流边界
- **极小微调**：恰好 1 文件、≤1 hunk、不改契约/行为、不碰高危路径（DB 迁移 / 鉴权 / API 契约 / 敏感文件 / CI）；直接改完跑局部测试，不启动流程技能。
- **统一入口 `/sdd <需求>`**：拿不准路径时使用，按规模与风险自动分流。
- **双入口 `/grill-with-docs` → `/implement`**：
  - 涉及**状态机迁移、并发竞态、高危路径、跨模块契约变更**或边界未明时，先走 `/grill-with-docs` 对抗式盘问；仅在用户明确回复「开工 / 可以」后进入 `/implement`。
  - 边界清晰且无上述风险的常规改动直接进入 `/implement`。
  - 审查路由：`/review-router` 按复杂度门控（`≤3` 单轴、`4–6` 双轴、`≥7` 或高危双轴），中/高复杂度放行执行上游 `code-review`（详见 `/review-router` 与 `sdd` 技能）。

## 3. 写后门禁
- 仅在 `Stop` 钩子自动执行一次门禁（`.sdd-forge.json` `gate` → `package.json#sddForge.gate` → `lint:boundaries`），无每步 `PostToolUse` 阻塞；检测到 `agy-fast` 时由同轮内联校验接管。
- `SessionStart` 以 fail-open 脚本注入工作区文档与 `.scratch/` 索引。

## 4. 核心铁律
1. **手术刀式变更**：先定数据结构与关键假设；只写最小解法，不顺手改无关文件。
2. **可逆不卡人，不可逆必停**：可逆操作直接推进；仅对 force-push、部署、删数据、对外发消息暂停确认。
3. **坦诚优于讨好**：给出真实工程判断，不值当直接反对，不盲从。
4. **不问可查事实**：代码、文档与小实验能查清的自己查，提问只留给业务边界与异常四态。
5. **只读证据制**：Review 严禁改码，每条 Blocker/Major 附 `文件:行号` 与触发路径，高危变更必证唯一安全事实。
6. **两轮推翻前提**：同一问题返修满 2 轮仍失败，禁止沿同一前提第 3 次盲修——先写出并推翻共享隐含前提；纠错沉淀按 `/correct` 约束倒金字塔执行，文档负债定期用 `/no-prose` 清理。
7. **去废话与浏览器隔离**：直接给结论、路径与实测依据；`/browser` 实测仅取 `文件:行号 | 选择器 | 修复点` 纯文本表，禁传截图进主会话。
