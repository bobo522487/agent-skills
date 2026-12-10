---
name: sdd
description: 统一自然语言开发入口（/sdd <需求>）：按改动规模与风险自动分流极小微调、/grill-with-docs 对抗盘问或 /implement 原地 TDD，并在收尾时自动执行 review-router 与门禁验证。
---

# SDD Unified Router

根据用户自然语言描述自动选择最小必要研发路径，减少每次任务前的路由决策负担。

## 1. 工作区与上下文预检（按需读取，不阻塞）

- 若仓库存在 `docs/architecture.md` 或 `GLOSSARY.md`，先按需读取；若存在 `.scratch/handoff.md`，先读取以恢复上一会话的当前进度与阻塞点。
- 若目标 Git 仓库尚未初始化工程文档且当前属于非微调任务，提示或执行 `sdd-forge init` 补齐文档模板与 `.sdd-forge.json` 门禁。

## 2. 按风险与边界自动分流（三选一）

1. **极小微调（Direct Edit）**：
   - 满足全部条件：恰好 1 个文件、≤1 hunk、不改变外部契约或行为、不触碰高危路径（`db-migration`、`auth`、`api-contract`、`secrets`、`ci-config`）。
   - 动作：直接修改并运行局部测试验证，不展开重型规划链。
2. **明确低风险需求（Direct TDD → `/implement`）**：
   - 满足全部条件：业务边界与异常四态已经明确，且不涉及状态机迁移、并发竞态、高危路径或跨模块契约变更。
   - 动作：直接按 TDD 推进实现（若当前改动涉及 `>3` 个文件或跨模块且已安装 `--with-planning`，按需先经 `to-spec` → `to-tickets` 拆票）。
3. **复杂 / 高危 / 边界未明需求（`/grill-with-docs` → 单一人工闸门 → `/implement`）**：
   - 触发条件：涉及状态机迁移、并发竞态、高危路径、跨模块契约变更，或业务边界/异常四态尚不明确。
   - 动作：先执行 `/grill-with-docs` 对抗式盘问（只问业务规则与异常四态，技术事实自己查；结论沉淀回 `GLOSSARY.md` / `docs/adr/`），在用户明确确认「开工 / 可以」前**不写实现代码**。
   - 可选外部记忆：跨会话或中大型改动可用 `sdd-forge change new <name> [--bugfix]` 在 `.scratch/<name>/` 落盘 `spec.md` 与 `tasks.md`，交付后执行 `sdd-forge change archive <name>` 归档并核对回写 L0 文档。

## 3. 收尾与物理门禁

- 实现完成后运行确定性范围评分与 diff 收集（若已注入脚本路径则直接调用）：
  ```bash
  node ./core/review-scope.mjs --with-diff
  ```
- 按 `review-router` 分派物理只读单轴/双轴审查（高危变更必须给出 `L1–L5` 唯一安全事实证明）。
- 通过 `Stop` 钩子或 `sdd-forge check` 执行 `.sdd-forge.json` / `package.json` 门禁校验；若同一问题返修满 2 轮仍失败，立即停止盲修并推翻前 2 轮共享的隐含前提。
- 前端 UI 变更由内置 `browser` 子代理（`/browser`）实测，仅返回 `文件:行号 | 选择器 | 修复点` 纯文本表，严禁将截图或快照带回主会话。
- 审查 PASS 且出现过返修、并已安装 `--with-extras` 时，可按需触发 `/retro` 沉淀规则（机械规则进门禁，判断类进 `docs/coding-standards.md`）。
