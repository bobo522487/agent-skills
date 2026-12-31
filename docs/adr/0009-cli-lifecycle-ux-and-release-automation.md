# ADR-0009: CLI 生命周期体验统一、`sdd` 短命令、弱网离线降级与自动发版

- **Status**: Accepted
- **Date**: 2027-01-01
- **Supersedes (in part)**: [ADR-0004](./0004-release-and-update-workflow.md)（取代会话启动本地缓存与后台刷新更新提示机制）

## Context

`sdd-forge` 在演进至 7 宿主与完整 Spec-Anchored / Harness 闭环后，暴露出四类生命周期摩擦：
1. **命令冗长**：日常高频输入 `sdd-forge` 偏长，用户期望主命令收敛为 `sdd`。
2. **安装弱网脆弱**：默认在线拉取上游技能在代理或离线环境下直接失败，用户需手动记住补 `--offline`。
3. **CLI 输出割裂**：`check` / `audit` 输出精简人类可读摘要并支持 `--json`，其余子命令直接输出原始 JSON；且缺少显式 `update` 命令。
4. **文档与发版漂移**：`ADR-0004` 与 `GLOSSARY.md` 仍描述已废弃的本地缓存/后台刷新更新提示，且仓库缺少 tag 驱动的自动发版流水线。

## Decision

1. **主命令短名 `sdd` + 兼容别名 `sdd-forge`**：`package.json#bin` 以 `sdd` 为主命令并保留 `sdd-forge` 向后兼容别名；现有配置文件 `.sdd-forge.json` 与宿主插件内部标识 `sdd-forge` 保持不变，避免破坏存量仓库与已安装宿主。
2. **安装期网络自动降级**：`installUpstreamSkills` 保留低层默认严格语义，同时提供 `fallbackOnError` 选项；CLI 与宿主适配器默认开启自动降级（网络/超时失败时自动回退至内置 `cli/fallback-skills/` 并显式输出 `fallback: offline` 警告），提供 `--strict-upstream` 供 CI 强制 fail-closed。
3. **统一 CLI 输出与显式 `sdd update`**：新增 `cli/formatters.mjs` 收口所有子命令的默认可读输出与下一步引导，并统一支持 `--json`；新增 `sdd update`（无状态按需检查 GitHub 最新稳定 tag、输出锁版本 `npx --yes github:<repo>#<tag> install` 升级命令，并在非 `--check-only` 模式下执行本地宿主 `doctor --fix`）。正式取代 ADR-0004 的本地缓存与后台刷新更新提示。
4. **确定性自动发版**：在 `scripts/verify-repo.mjs` 中强制校验 `package.json` 与 `plugin.json` 版本一致，并新增 `.github/workflows/release.yml` 在 `v*.*.*` tag 推送时执行三方版本校验、全量测试与门禁、自动创建 GitHub Release 及可选 npm publish。

## Consequences

- 首次安装与日常使用零阻断、终端输出清晰、脚本/Agent 仍可通过 `--json` 稳定解析。
- 零后台进程、零本地更新缓存文件，彻底消除跨平台缓存漂移。
- 任何 `sdd-forge` 旧脚本与 `.sdd-forge.json` 配置继续无缝工作。
