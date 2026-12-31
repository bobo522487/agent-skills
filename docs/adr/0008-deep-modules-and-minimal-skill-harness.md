# ADR-0008: Deep Modules, Minimal Skill Harness & Opt-in Loop Telemetry

- **Status**: Accepted
- **Date**: 2027-01-01

## Context

`sdd-forge` 演进至 Spec-Anchored + Harness Engineering + Loop Engineering 阶段后，源码审计暴露出四处结构性债务：

1. **文档契约缺少量化判据**：L0 模板偏重定性红线，缺少可测量的数值阈值（Project Goals），且 `/sdd` 技能正文保留了模型已能自主推导的细碎步骤。
2. **审计内核局部性受损**：`core/prose-audit.mjs`、`core/repo-audit.mjs`、`core/spec-audit.mjs` 与 `core/change-packet.mjs` 各自重复实现反引号路径扫描与 frontmatter 去引号逻辑。
3. **宿主层存在浅壳透传模块**：`cli/hosts/{claude,cursor,codex,workbuddy}.mjs` 共 4 个 11–17 行文件仅透传配置给 `skill-host.mjs`，未通过 Deletion Test。
4. **门禁模块过重且无循环观测**：`core/stop-gate.mjs` 膨胀至 534 行（混杂配置探测、glob 匹配与状态机执行），且缺少单任务验收成本的轻量遥测。

## Decision

1. **轻量融合 3 元素契约**：保持 3 份模板目录不变，在 `shared/templates/constitution.md` 中并列「设计原则（Design Principles）」与「量化目标（Project Goals）」，同步瘦身 `shared/skills/sdd/SKILL.md`。
2. **抽取内部共享原语（稳定外部 Seam）**：新增 `core/lib/doc-pointers.mjs` 统一文档指针扫描、frontmatter 清洗与保留目录常量，保持所有公开模块导出面零破坏。
3. **声明式收敛标准技能宿主**：在 `cli/hosts/index.mjs` 以 `SKILL_HOST_MANIFEST` 声明 `claude`、`cursor`、`codex`、`workbuddy`，删除 4 个浅壳文件；仅具备独立协议/原生 Hook 的宿主保留独立模块。
4. **拆分门禁内部 Seam + Opt-in 遥测**：将配置解析、默认探测与 `scopedGates` glob 匹配抽离至 `core/lib/gate-config.mjs`；`core/stop-gate.mjs` 仅在配置显式声明 `"telemetry": true` 时向 `.scratch/loop-log.jsonl` 追加单行 JSON 记录，默认零副作用。

## Consequences

- **正面**：减少 4 个浅壳文件并消除多处重复解析代码，提升模块深度与 Locality；`stop-gate.mjs` 职责清晰且可按需采集 Loop 指标供 `/correct` 复盘。
- **权衡**：新增标准技能宿主统一在 `cli/hosts/index.mjs` 登记，测试改从 `HOST_ADAPTERS` 消费而非导入已删除的单文件壳。
- **回退路径**：本决策为双向门，所有外部 CLI 与 `package.json#exports` 契约完全向后兼容。
