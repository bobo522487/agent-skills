# System Architecture（系统架构与模块职责）

> 最近核对：`REPLACE_ME`（建议标注日期或 `@commit`）；过时设计标 `superseded`，勿假装文档永远同步代码。

## 1. 产品目标与非目标（Scope & Non-Goals）
- **核心能力与用户**：`REPLACE_ME`（说明面向谁、提供哪 2–3 项核心能力）
- **明确非目标（Non-Goals）**：`REPLACE_ME`（明确不做的边界，防止过度设计或越界扩展）

## 2. 技术栈与质量门禁
- **语言与运行时**：`REPLACE_ME`
- **核心框架与存储**：`REPLACE_ME`
- **质量门禁命令**：见根目录 `AGENTS.md` 与 `.sdd-forge.json`

## 3. 总体分层与单向依赖规则
```text
REPLACE_ME（例：entry/app → domain/features → core → shared）
```
- 禁止反向依赖与循环依赖；跨模块只能通过模块公开入口导入，禁止深导内部私有实现。

## 4. 核心模块职责表
| 模块路径 | 核心职责 | 公开入口 | 明确不负责（边界） |
| --- | --- | --- | --- |
| `REPLACE_ME` | `REPLACE_ME` | `REPLACE_ME` | `REPLACE_ME` |

## 5. 高危路径与变更边界
- 涉及以下路径的改动需格外谨慎并强制双轴审查：`REPLACE_ME`（如 DB 迁移、鉴权、对外 API 契约、支付/资金、CI 发布配置）
