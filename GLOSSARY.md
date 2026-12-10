# Glossary

> 本文件只承载本插件仓库的术语定义。流程真源见 `shared/rules/AGENTS.md` 与 `shared/skills/review-router/SKILL.md`；技能清单真源见 `core/contract.mjs`；各命题的可执行真源统一见下文「单一真源」，本文件不复述规则正文。

## 核心引擎（Core Engine）
位于 `core/` 的零宿主耦合、零第三方依赖纯 ESM 确定性层。只接收工作区路径、注入的 `stateStore` 与可选 `bypassReason`，输出平台无关的领域 JSON，不读取宿主机专属环境变量或协议字段。

## 工作区变更快照（Working-Tree Snapshot）
对当前 Git 工作区变更状态的一次性规范化只读视图，统一收口文件分类、变更统计、按需差异视图与内容指纹，并显式区分真实执行故障与无初始提交状态；为「核心引擎」中的审查范围路由与「零每步阻塞钩子」提供单一事实基础（实现真源见 `core/lib/git-status.mjs`）。

## 宿主适配器（Host Adapter）
位于 `adapters/<host>/`（当前一等支持 `antigravity`、`dsh` 与 `gemini`）的薄翻译层。负责把内核输出映射为宿主生命周期协议（Antigravity stdio hooks / DSH Cordis `apply(ctx)`），并承接宿主专属路径、加速层探测与状态存储实现。

## 静态工程文档契约（Static Engineering Doc Contract）
通用工作流规则由 `shared/rules/AGENTS.md` 加载；`sdd-forge init` 向目标 Git 工作区投射 3 份核心模板（`docs/constitution.md`、`docs/architecture.md`、`docs/coding-standards.md`，已存在不覆盖），无指南时生成 `AGENTS.md`，已有 `AGENTS.md`/`CLAUDE.md` 时幂等追加/更新 `<!-- sdd-forge:start/end -->` 托管块（不进 `CORE_DOCS`）；业务仓的 `GLOSSARY.md` 与 `docs/adr/` 由 `/grill-with-docs` 懒创建维护（实现真源见 `core/doc-contract.mjs`）。

## 宿主原语（Host Primitive）
宿主运行时提供的原生调度、浏览器实测与会话管理原语（如 Antigravity 的 `/browser`、`/rewind`、`/compact`，或 DSH 的 `ctx.subagents` 与 `agent.inject()`），负责调度、真机验证与上下文管理，不拥有仓库业务产物。

## 协议技能（Protocol Skill）
通过 `SKILL.md` 安装的方法论技能（默认仅装 5 项最小闭环 `CORE_SKILLS` 与 `shared/skills/review-router`，规划链 `--with-planning` 与独立工具 `--with-extras` 按需加装，清单真源见 `core/contract.mjs`）；`disable-model-invocation` 的移除只作用于安装副本。

## 物理门禁（Physical Gate）
能触发编译或 CI 红灯的确定性约束（静态类型、Lint、`dependency-cruiser`、自动化测试），优先级严格高于自然语言提醒。

## 零每步阻塞钩子（Zero Per-Step Blocking Hooks）
插件不注册 `PostToolUse` 钩子；默认仅在回合结束门禁（Antigravity `Stop` / DSH `agent/turn-stopping`）且工作区存在有效源码改动（由 `core/lib/git-status.mjs` 的 `isEffectiveCodeChange` 统一判定，已排除锁文件与文档）时执行一次 `lint:boundaries`，同一代码指纹最多连续拦截 2 次防死循环。

## 物理只读代理（Physically Read-Only Reviewer）
通过工具白名单省略文件编辑与 shell 工具、并禁用命令执行的审查子代理；只读性由宿主工具白名单保证，不靠提示词承诺。当宿主机不支持此类隔离时，显式降级为同会话只读阶段并强制标注 `物理只读隔离：未启用（宿主不支持，降级为同会话只读阶段）`。

## 行为补丁（Behavior Patch）
安装期通过 `core/lib/frontmatter.mjs` 对上游技能副本执行的结构化 Frontmatter 变换（移除 `disable-model-invocation` 字段）并附带写后断言（断言失败即中止安装）；上游源文件保持零分叉。

## 正交底层加速层（Orthogonal Fast Layer）
独立仓库、独立安装、独立升级的确定性执行加速组件（当前为 `INK-Q/agy-fast`）。由 `adapters/antigravity/lib/runtime.mjs` 在运行时探测并向内核传入 `bypassReason`，内核自身不包含任何加速层硬编码。

## 浏览器纯文本隔离（Browser Text-Only Isolation）
`/browser` 的截图与页面快照留在内置 `browser` 子代理的独立上下文；回到主编码会话的只能是 `文件:行号 | 选择器 | 修复点` 纯文本表格。

## 极简人类界面（Minimal Human Interface）
用户只需掌握两类入口：极小微调，以及动脑需求的 `/grill-with-docs` → `/implement`。其余技能、子代理与宿主命令降为内部步骤或环境提供的逃生舱；人工确认只保留「开工」一个闸门。

## 双入口（Dual Entry）
动脑需求的唯一两个显式入口：`/grill-with-docs`（对齐业务边界与异常四态）与 `/implement`（收到「开工」后执行内部三段决策树）。二者之间只有「开工 / 可以」一个人工闸门。

## 自动决策树（Automatic Decision Tree）
`/implement` 内部按 D1 规模/契约、D2 审查路由、D3 异常/UI 收尾三段自动选择技能与代理。

## 异常四态（Four Exceptional States）
拷问阶段唯一必须向用户确认的业务侧异常分支；具体枚举以 `docs/coding-standards.md` 的异常分类与前端 Loading / Empty / Error / Normal 四态为基础，由 `/grill-with-docs` 与用户确认后写入 `GLOSSARY.md` / `docs/adr/`。

## 极小微调（Micro-Tweak）
恰好 1 文件、≤1 hunk、不改契约/行为、不碰高危路径（DB 迁移 / 鉴权 / API 契约 / 敏感文件 / CI）的改动；直接改完跑局部快测，不进入双入口流程。

## 发布真源（Release Source of Truth）
以 SemVer Git Tag 与 GitHub Release 作为面向存量用户的唯一正式发布版本。

## 非阻塞更新提示（Non-Blocking Update Notice）
会话启动时仅读取本地缓存给出新版本提示、绝不阻塞会话启动且绝不静默修改本地文件的通知机制。

## 单一真源（Single Source of Truth）
同一条规则、事实或决策只允许一处完整表述，其余位置只留指向该处的指针，禁止复述正文。本仓库真源映射：工作协议与流程＝`shared/rules/AGENTS.md`；按需流程＝`shared/skills/review-router/SKILL.md`；技能清单＝`core/contract.mjs`；路由阈值＝`core/contract.mjs` 的 `ROUTE_THRESHOLDS`，复杂度计算＝`core/review-scope.mjs` 的 `computeReviewScope`；钩子注册＝`adapters/antigravity/hooks.json`（DSH 见 `adapters/dsh/index.mjs`）；发布状态＝`adapters/antigravity/.antigravity-plugin/plugin.json` 与 GitHub Release；历史决策＝`docs/adr/`（不可变）。判据：改一条规则只需改一处；同一命题在两处以上出现完整表述即判为文档漂移。

## 文档漂移（Documentation Drift）
代码、脚本或配置已变而描述它的文档未同步，或同一规则在多份文档里出现互斥口径。裁决原则是代码即真相：以 `core/`、`cli/`、`adapters/` 下的代码与 manifest 为准，文档向代码对齐；ADR 属历史记录，不改写已 Accepted 的正文，只在状态行或「后续修订」段追加取代指针。反模式：每错补一条规则（应改为档案化）、重复同一句强调（制造漂移）、愿望式规则（应下沉为门禁或钩子）。

## 常驻规则预算（Resident Rule Budget）
每轮必然进入上下文的规则与术语受硬上限约束：`shared/rules/AGENTS.md` ≤ 50 行 / ≤ 8 KiB，`GLOSSARY.md` ≤ 80 行 / ≤ 8 KiB，常驻规则条数 ≤ 40。依据详见 `docs/adr/0006-rule-layering-and-single-source.md`（40 为 80 条崩溃线的半程护栏）。新增常驻规则必须同时给出事故锚点或验证路径，并说明删掉哪一条。

## 变更包（Change Packet）
位于 `.scratch/<name>/` 的轻量 L1 变更载体（`spec.md` + `tasks.md`，支持 Feature 与 `--bugfix` 两种骨架），用于在跨会话或 `/clear` 后保持验收边界与任务进度不丢失；交付后通过 `sdd-forge change archive <name>` 校验未完成项、归档至 `.scratch/archive/` 并提示回写 L0 文档（实现真源见 `core/change-packet.mjs`）。
