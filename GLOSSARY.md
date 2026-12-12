# Glossary

> 本文件只承载本仓术语定义。流程真源见 `shared/rules/AGENTS.md` 与 `shared/skills/review-router/SKILL.md`；清单真源见 `core/contract.mjs`。

## 核心引擎（Core Engine）
位于 `core/` 的零宿主耦合、零依赖纯 ESM 确定性层；仅接收工作区路径、注入的 `stateStore` 与可选 `bypassReason`，输出平台无关领域 JSON。

## 工作区变更快照（Working-Tree Snapshot）
对 Git 工作区变更的一次性规范化只读视图，统一收口文件分类、统计、差异与内容指纹，供审查范围路由与停止门禁共享（见 `core/lib/git-status.mjs`）。

## 宿主适配器（Host Adapter）
位于 `adapters/` 与 `cli/hosts/` 的薄翻译层，将内核输出映射为宿主协议并承接宿主路径、加速层探测与状态存储。

## 静态工程文档契约（Static Engineering Doc Contract）
`sdd-forge init` 向目标仓投射 3 份核心模板并幂等维护 `AGENTS.md`/`CLAUDE.md` 的 `<!-- sdd-forge:start/end -->` 托管块；业务仓 `GLOSSARY.md` 与 `docs/adr/` 由 `/grill-with-docs` 懒创建（见 `core/doc-contract.mjs`）。

## 宿主原语（Host Primitive）
宿主运行时提供的原生调度、浏览器实测与会话管理原语（如 `/browser`、`/rewind`、`/compact` 或 DSH `ctx.subagents`），不拥有仓库业务产物。

## 协议技能（Protocol Skill）
通过 `SKILL.md` 分发的方法论技能，分为可自动触发的常驻闭环核心与零常驻上下文税的「按需工具技能」（清单真源见 `core/contract.mjs`）。_Avoid_: 流程模板、提示词包

## 按需工具技能（On-Demand Tool Skill）
显式声明 `disable-model-invocation: true`、仅在用户或路由显式调用时加载、未调用时零上下文消耗的增强或治理类技能（如 `reframe`、`sharpen`、`create-verification`、`correct`、`no-prose`）。_Avoid_: 辅助技能、插件技能

## 行为补丁（Behavior Patch）
安装期通过 `core/lib/frontmatter.mjs` 仅对最小闭环核心（`grill-with-docs`、`implement`）的安装副本移除 `disable-model-invocation` 并做写后断言；上游源文件与所有「按需工具技能」零改动。_Avoid_: 上游魔改、全量自动触发

## 物理门禁（Physical Gate）
能触发编译或 CI 红灯的确定性约束（静态类型、Lint、边界检查、自动化测试），优先级严格高于自然语言提醒。

## 零每步阻塞钩子（Zero Per-Step Blocking Hooks）
不注册 `PostToolUse` 钩子；仅在回合结束门禁且存在有效源码改动（`core/lib/git-status.mjs` 判定）时执行一次门禁，同一指纹最多拦截 2 次防死循环。

## 物理只读代理（Physically Read-Only Reviewer）
通过工具白名单省略编辑与 shell 工具并禁用命令执行的审查子代理；宿主不支持时显式降级为同会话只读阶段并标注降级状态。

## 正交底层加速层（Orthogonal Fast Layer）
独立安装升级的确定性加速组件（如 `INK-Q/agy-fast`），由适配器探测并向内核传入 `bypassReason`，内核零硬编码。

## 浏览器纯文本隔离（Browser Text-Only Isolation）
`/browser` 截图与快照留在独立子代理上下文；回到主编码会话仅允许 `文件:行号 | 选择器 | 修复点` 纯文本表。

## 极简人类界面 / 双入口（Minimal Human Interface / Dual Entry）
用户只需掌握极小微调与 `/grill-with-docs`（对齐业务边界与异常四态）→ `/implement`（开工后执行内部决策树）双入口（或 `/sdd` 自动路由），人工确认仅保留「开工」闸门。

## 自动决策树（Automatic Decision Tree）
`/implement` 内部按 D1 规模/契约、D2 审查路由、D3 异常/UI 收尾三段自动选择技能与代理。

## 异常四态（Four Exceptional States）
拷问阶段必须确认的业务异常分支与前端 Loading / Empty / Error / Normal 四态，确认后写入 `GLOSSARY.md` / `docs/adr/`。

## 极小微调（Micro-Tweak）
恰好 1 文件、≤1 hunk、不改契约/行为、不碰高危路径的改动；直接改完跑局部快测，不启动流程技能。

## 发布真源（Release Source of Truth）
以 SemVer Git Tag 与 GitHub Release 作为面向存量用户的唯一正式发布版本。

## 非阻塞更新提示（Non-Blocking Update Notice）
会话启动时仅读本地缓存提示新版本、绝不阻塞启动且绝不静默改写本地文件的通知机制。

## 单一真源（Single Source of Truth）
同一规则或事实只允许一处完整表述，其余仅留指针。本仓真源：协议=`shared/rules/AGENTS.md`、审查路由=`shared/skills/review-router/SKILL.md`、常量=`core/contract.mjs`、复杂度=`core/review-scope.mjs`、钩子=`adapters/antigravity/hooks.json`（DSH 见 `adapters/dsh/index.mjs`）、发布=`adapters/antigravity/.antigravity-plugin/plugin.json`、决策=`docs/adr/`。

## 文档漂移（Documentation Drift）
代码或配置已变而文档未同步，或同一规则多处互斥；裁决原则为代码即真相，文档向代码对齐，已 Accepted ADR 只追加取代指针。

## 常驻规则预算（Resident Rule Budget）
常驻上下文硬上限：`shared/rules/AGENTS.md` ≤ 50 行 / ≤ 8 KiB，`GLOSSARY.md` ≤ 80 行 / ≤ 8 KiB，常驻规则 ≤ 40 条（见 `docs/adr/0006-rule-layering-and-single-source.md` 与 `core/prose-audit.mjs`）。

## 约束倒金字塔（Constraint Inverted Pyramid）
纠错后沉淀工程约束的严格优先级：架构设计 > 静态类型 > Lint/静态检查 > 自动化测试 > 自然语言文档；禁止跳过前四层直接堆砌文档。_Avoid_: 纠错规则、防错清单

## 文档负债（Prose Debt）
可由代码结构、静态类型、Lint 或自动化测试保证，却仍滞留在 `AGENTS.md`、规范文档或技能正文中的冗余或过时自然语言表述。_Avoid_: 冗余文档、无效提示词

## 变更包（Change Packet）
位于 `.scratch/` 的轻量 L1 变更载体（`spec.md` + `tasks.md`），用于跨会话保持验收边界与进度；交付后经 `sdd-forge change archive` 归档（见 `core/change-packet.mjs`）。
