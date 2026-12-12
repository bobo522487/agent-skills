# ADR-0007：蒸馏 `pstack` 原生按需技能与收紧行为补丁

- **日期**：2026-12-12
- **状态**：Accepted
- **相关**：`ADR-0003`（极简人类界面）、`ADR-0006`（规则分层、单一真源与常驻预算）、`GLOSSARY.md`（按需工具技能、约束倒金字塔、文档负债）

## 决策

保持 `mattpocock/skills` 作为唯一外部上游仓库，将 Poteto `pstack` 的核心工程机制蒸馏为 `shared/skills/` 下 5 个宿主无关的原生**按需工具技能**（`reframe`、`sharpen`、`create-verification`、`correct`、`no-prose`），并将安装期「行为补丁」（剥离 `disable-model-invocation`）严格收紧至最小闭环核心（`grill-with-docs`、`implement`），其余规划、复盘、增强与治理类技能一律保留 `disable-model-invocation: true`。

## 权衡与被拒绝的备选方案

- **拒绝接入 `cursor/plugins/pstack` 作为第二上游**：`pstack` 包含 60 个目录且强耦合 Cursor Custom Mode、Grok 模型路由与 `poteto-mode` 总控；跨六宿主（Antigravity / DSH / Gemini / Claude / Cursor / Codex）维护双向方言补丁的成本远高于收益，且其 20+ 单条原则技能与本仓「极简人类界面」冲突。
- **拒绝继续对非核心技能剥离 `disable-model-invocation`**：v0.8.0 对 6 个上游技能剥离该标记会在每轮系统提示中收取常驻上下文税，与 ADR-0006 的常驻预算护栏（N=80 崩溃线）和“零污染上下文”原则相悖；收紧后仅最小双入口保持自动可达，其余技能零常驻税。
- **拒绝彻底废除行为补丁**：完全移除自动触发会破坏 `/sdd` 自动分流与「极简人类界面」的核心体验，因此保留对 `grill-with-docs`、`implement` 两项核心闭环技能的结构化补丁。

## 后果

- `core/contract.mjs` 新增 `NATIVE_ON_DEMAND_SKILLS` 与 `PROSE_BUDGET` 真源常量；`AUTO_INVOKE_SKILLS` 收窄为 `['grill-with-docs', 'implement']`，`EXTRA_SKILLS` 补入上游 `handoff`。
- 新增 `core/prose-audit.mjs` 将 ADR-0006 常驻预算、文档指针断链以及原生按需技能的 `disable-model-invocation: true` 守卫转化为物理门禁，接入 `sdd-forge check` 与 `npm run verify`。
- 存量用户升级后，`to-spec`、`to-tickets`、`retro`、`improve-codebase-architecture` 改为显式触发（或由 `/sdd` 提示触发），不再静默占满系统提示上下文。
