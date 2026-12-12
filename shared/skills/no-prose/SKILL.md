---
name: no-prose
description: 审计仓库中写给 Agent 看的自然语言文档负债（AGENTS.md / Rules / Skills），将可机械化的规则下沉为工程约束并删文，对存疑规则设计消融实验决定去留。
disable-model-invocation: true
---

# No Prose

> 非结构化自然语言规则是一种**文档负债（Prose Debt）**：它消耗上下文、容易过时冲突、稀释真正关键的指令。

## 执行步骤

1. **盘点资产与预算基线**：
   - 若仓库存在 `core/prose-audit.mjs`（或 `sdd-forge check`），先运行确定性审计获取行数、字节数、常驻条目数及指针断链报告。
   - 收集所有面向 Agent 的自然语言文件（`AGENTS.md`、`CLAUDE.md`、`shared/rules/*`、`docs/coding-standards.md`、自定义 Skills）。
2. **逐条四分类审计**：
   对每条自然语言规则给出唯一归宿：
   - **直接删除（Code Already Speaks）**：代码结构、目录命名或默认工具行为已清晰表达，属于废话或已过时规则。
   - **下沉工程约束（Convert to Gate）**：可改写为类型约束、Lint、架构检查或自动化测试；完成下沉后立即删除对应文字。
   - **去重为指针（Deduplicate to Pointer）**：正文已在单一真源处完整表述，本处只保留指向真源的一行指针。
   - **待消融验证（Candidate for Ablation）**：无法机械化、但怀疑对输出质量无净增益或反而束缚判断的规则。
3. **消融实验（针对高疑规则）**：
   - 选取 1–2 个代表性真实开发任务，在同一干净基线对比「保留该规则」与「移除该规则」的 Agent 产出（以客观测试通过率、返修轮次、改动最小度为判据）。
   - 若移除后质量无下降甚至提升，直接删除该规则。
4. **输出清理报告并执行**：
   - 展示「审计前 vs 审计后」行数/字节数/条目数对比表及逐条处置理由，经用户确认后执行删改并运行 `npm run verify`（或项目门禁）验证零漂移。
