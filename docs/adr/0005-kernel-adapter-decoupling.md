# ADR-0005：内核与多宿主解耦（Antigravity + DSH）及纯 Node CLI 安装器

- **日期**：2026-11-29
- **状态**：Accepted

## 背景
`v0.7.0`（`6a2840d`）虽然修复了内容哈希防死循环与 diff 配额问题，但存在三处结构性耦合：
1. `session-start.mjs` 与 `stop-verify.mjs` 将确定性领域逻辑（工作区扫描、变更过滤、2 次拦截状态机）与 Antigravity 协议细节（`injectSteps`、`decision=continue`、`artifactDirectoryPath`、`agy-fast` 与 `GEMINI_HOME` 探测）混写在同一文件，接入 DeepSeek Harness（DSH Cordis 插件）时无法直接复用。
2. 路径解析与过滤口径分散在 4 处，`stop-verify` 的 `isCodePath` 未忽略锁文件，与 `review-scope` 口径冲突。
3. `install.sh` 混合了 Bash 下载、`npx skills`、与 `sed -i.bak` 正则改写上游 `SKILL.md`；一旦上游变更 YAML 格式，`sed` 会静默失效。

## 决策
1. **单仓双层解耦（`core/` + `adapters/`）**：
   - `core/` 为零宿主耦合的纯 ESM 模块，统一 `core/lib/git-status.mjs` 中的 `isEffectiveCodeChange` 过滤谓词，并通过依赖注入接收 `stateStore` 与 `bypassReason`。
   - `adapters/antigravity/` 负责 stdin/stdout 协议转换、`GEMINI_HOME`/`agy-fast` 探测与 `artifactDirectoryPath` 文件状态封装。
   - `adapters/dsh/` 作为 Cordis 插件（`apply(ctx, config)`）在进程内直接 `import` Core ESM 纯函数，使用会话内存 `Map` 存储门禁状态，零子进程冷启动。
2. **显式只读降级契约**：当宿主机不支持物理只读工具白名单子代理时，`review-router` 与 `adapters/dsh` 显式降级为同会话只读阶段，并在输出头部强制标注 `物理只读隔离：未启用（宿主不支持，降级为同会话只读阶段）`。
3. **废弃 `install.sh` 与 `sed`，启用纯 Node CLI**：
   - 通过 `package.json` 的 `bin` 暴露 `sdd-forge`（支持 `npx github:bobo522487/agent-skills install --host antigravity|dsh|all` 与 `init`）。
   - 使用 `core/lib/frontmatter.mjs` 结构化移除 `disable-model-invocation` 并做写后断言，失败即退出（Fail Loudly）。
   - Antigravity 安装时在临时目录组装自包含插件包后送检 `agy plugin validate --strict`，再原子替换。

## 权衡与后果
- **收益**：`core/` 逻辑在 Antigravity 与 DSH 间 100% 复用且全部可用 `node --test` 单测；消灭了 `sed` 静默失效与多处路径硬编码；单仓原子提交无需跨仓库发版对齐。
- **代价**：运行 `sdd-forge` CLI 需要 Node.js `>= 20`（核心运行时仍保持零第三方 npm 依赖）；Antigravity 安装需先经过 `assembleAntigravityBundle` 组装临时目录。
