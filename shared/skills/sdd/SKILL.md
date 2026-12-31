---
name: sdd
description: 统一自然语言开发入口（/sdd <需求>）：读取设计原则与量化目标，按风险三档分流，并由物理门禁与实证验证收尾。
---

# SDD Unified Router

只保留**人类意图对齐 + 机械门禁闭环**，不展开模型已能自主推导的细碎流程步骤。

## 1. 上下文预检（按需读取）

- 读 `docs/constitution.md`（设计原则与量化阈值）、`docs/architecture.md`、`GLOSSARY.md`；若存在 `.scratch/handoff.md`，先续接进度。
- 非微调任务且尚未初始化时，运行 `sdd-forge init` 补齐文档契约与 `.sdd-forge.json`。
- 陌生领域或需要跳出局部优化时，按需调用 `/reframe` 或 `/sharpen`。

## 2. 风险三档分流

1. **极小微调（Direct Edit）**：恰好 1 文件、≤1 hunk、不改契约、不碰高危路径（`db-migration`、`auth`、`api-contract`、`secrets`、`ci-config`）→ 直接修改并跑局部测试。
2. **明确低风险（轻量对齐 → `/implement`）**：边界与异常四态已明确，无高危或跨模块契约变更 → 用 3–5 句复述目标、路线与非目标，无歧义直接按 TDD 推进。
3. **复杂 / 高危 / 边界未明（`/grill-with-docs` → 单一开工闸门 → `/implement`）**：先盘问业务规则与异常四态，将结论沉淀到 `GLOSSARY.md` / `docs/adr/`，获明确确认后再编码；跨会话或中大型改动使用 `sdd-forge change new <name> [--bugfix]` 落盘变更包，交付后 `sdd-forge change archive <name>` 同步活体规格与 L0 文档。

## 3. 机械门禁与实证收尾

- 运行 `node ./core/review-scope.mjs --with-diff` 并按 `review-router` 分派物理只读审查（高危变更须给出 `L1–L5` 安全事实证明）；缺少实证链路时用 `/create-verification` 补齐并运行 `sdd-forge check --verify`。
- 通过 `Stop` 钩子或 `sdd-forge check` 执行 `.sdd-forge.json` 全局与 `scopedGates` 门禁；同一问题连续 2 轮拦截失败时立即停止盲修并推翻前 2 轮共享前提。
- 前端 UI 变更由 `/browser` 实测，仅回传 `文件:行号 | 选择器 | 修复点` 纯文本表。
- 出现返修时用 `/correct` 按约束倒金字塔下沉为确定性检查，定期用 `sdd-forge audit` 与 `/no-prose` 清理文档漂移与负债。
