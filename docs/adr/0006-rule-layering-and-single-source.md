# ADR-0006：规则分层、单一真源与常驻预算

- **日期**：2026-11-29
- **状态**：Accepted
- **细化**：ADR-0001 的「规则载体」与 ADR-0003 的「用户交互层」；不取代二者
- **相关**：`GLOSSARY.md` 的「单一真源」「文档漂移」「常驻规则预算」
- **编号说明**：原为 ADR-0005；ADR-0005 现由「内核与多宿主解耦」占用，本决策顺延为 0006，正文口径按 v0.8.0 路径对齐。

## 背景

Codex、Claude Code、DSH 三套宿主指南在这一点上收敛：规则文件要短、要少、要单一真源。Codex 合并上限默认 32 KiB 并要求 keep it small；Claude Code 目标单文件 < 200 行且明确 `@import` 不降低上下文成本；DSH 每链 65,536 字节、宽泛文件先被省略。受控实验 arXiv:2607.19257 进一步给出上限：同时生效规则数达到 N=80 时，所有模型、格式、位置的完美遵循率归零；markdown 无可靠优势，格式本身带来 +22%~37% token 开销。

决策时（v0.7.0）本仓库 `rules/AGENTS.md` 34 行 / 4338 B、`GLOSSARY.md` 51 行 / 4949 B，体量本身达标，但存在三类结构性浪费：同一规则在 README、rules、GLOSSARY、ADR 四处重复完整表述；三处口径互斥（路由阈值、技能数 12/14、文档契约 six/three）；ADR-0002 的原始决策与后续修订并存，阅读顺序会造成误读。问题不是规则太大，而是同一条规则被付了多次上下文成本、且冲突时无裁决顺序。

## 决策

1. **四层分工**：① **全局常驻**＝`shared/rules/AGENTS.md`，只放每次任务都要遵守的工作协议（导航指针、两类入口、唯一闸门、三段决策树、写后验证、核心铁律），维持 34 行体量；② **项目规则**＝`sdd-forge init` 投射到业务仓的 `docs/constitution.md`、`docs/architecture.md`、`docs/coding-standards.md`，放工程判断类约束，按导航指针按需读取；③ **skill**＝`shared/skills/review-router/SKILL.md` 等按需流程，执行真源在 `core/*.mjs`；④ **memory**＝维持 ADR-0001 决策 6「不引入动态记忆」，跨会话知识只进静态 `GLOSSARY.md` 与 `docs/adr/`。

2. **单一真源映射**：工作协议与流程＝`shared/rules/AGENTS.md`；按需流程＝`shared/skills/review-router/SKILL.md`；技能清单＝`cli/upstream-skills.mjs:10-25`；路由阈值与复杂度＝`core/review-scope.mjs:247-257`；钩子注册＝`adapters/antigravity/hooks.json`（DSH 见 `adapters/dsh/index.mjs`）；发布状态＝`adapters/antigravity/.antigravity-plugin/plugin.json` + GitHub Release；历史决策＝`docs/adr/`。同一命题在两处以上出现完整表述即判为文档漂移，其余位置只允许留指针。

3. **ADR 不可变**：已 Accepted 的 ADR 正文不改写——这是「never break userspace」在文档上的迁移。发现口径漂移时只在状态行或「后续修订」段追加取代指针。具体到现存冲突：ADR-0001 状态行补记「路由阈值以 `core/review-scope.mjs:247-257` 为真源，规则分层与真源由 ADR-0006 约定」；ADR-0002 状态行下补阅读顺序说明「决策段为 2026-11-27 原始方案，当前生效口径见『后续修订（2026-11-28）』」。

4. **常驻预算**：`shared/rules/AGENTS.md` ≤ 50 行 / ≤ 8 KiB，`GLOSSARY.md` ≤ 80 行 / ≤ 8 KiB，常驻规则条数 ≤ 40（80 条崩溃线的半程护栏）。预算是防未来膨胀的护栏，不是本次瘦身指标。新增常驻规则必须给出事故锚点或验证路径，并说明删掉哪一条。

5. **冲突裁决**：代码即真相。内核、CLI 与适配器代码及 manifest 为真源，文档向代码对齐，不改代码迁就文档。本轮据此确认三个待修正口径：路由阈值取 `core/review-scope.mjs:247-257` 的 `≤3 / 4–6 / ≥7 或高危`；技能数取 `cli/upstream-skills.mjs:10-25` 的 12；文档契约取 `sdd-forge init` 的「投射 3 份模板」，插件自身文档不进业务仓。

6. **成功判据**：① 零口径冲突；② 单一真源（一处完整表述、其余指针）；③ 常驻规则体积落在预算内；④ 每条常驻规则有事故锚点或验证路径。

## 权衡与后果

- **收益**：同一规则只付一次上下文成本；冲突时有可执行的裁决顺序；ADR 保留完整决策演化史而不失时效；预算把「越写越长」变成可被门禁拦住的问题。
- **代价**：Reader 需要沿指针跳转才能看到完整表述，单点阅读体验略降；ADR 正文与当前口径并存，需要靠状态行和「后续修订」段辩读；指针本身若失效会制造新的漂移，因此需要防漂移校验兜底。
- **可逆性**：本决策只改 `GLOSSARY.md` 并新增本 ADR；规则文件、脚本与 manifest 的 v0.8.0 路径迁移由 ADR-0005 约定，本决策不额外改动代码。
- **验证**：人工核对三处口径冲突的替换文本与真源行号一致；`GLOSSARY.md` 三个新术语各自含真源指针与可证伪判据；建议后续增加防漂移 CI 测试（比对文档中的数字与 `core/review-scope.mjs`、`cli/upstream-skills.mjs` 常量），本次不实现。
