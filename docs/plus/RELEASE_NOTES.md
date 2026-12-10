# T3 Code Plus v0.1.15-plus.1 Release Notes

基于上游 [pingdotgg/t3code `v0.1.15`](https://github.com/pingdotgg/t3code/releases/tag/v0.1.15)（`origin/main` `fe13da2e`）构建的首个完整 Plus 里程碑版本，整合所有桌面端与服务端增强，并修复增量导入重试与自动更新器限流问题。

---

## 本次版本亮点与修复（Since 上游 v0.1.15）

### 本次新增与修复

- **Antigravity Cloud Code 内嵌 HTTP/2 PING 保活代理**
  - 为 `oauth-personal` 下的 `agy acp` 注入纯 Node.js 本地 HTTP/1.1 → 上游 HTTPS HTTP/2（`ALPN: h2`）转发器，每 10s 发送 `HTTP/2 PING`（15s 单次超时、连续 2 次失败再熔断重建且活跃入站不误杀、空闲 120s 自动回收、502 透出底层错误明细），绕开 `agy` CLI 禁用 HTTP/2 导致长思考在代理侧 ~60s 断流的问题。
  - 完整支持直连、`NO_PROXY`（含 IPv4 CIDR 与 `*.domain` 通配符）、无环境变量时自动回退读取 macOS 系统代理（`scutil --proxy`，遵循 `ExceptionsList` 与回环绕过并在新建会话时动态刷新）、HTTP/HTTPS `CONNECT` 隧道、SOCKS5/SOCKS5h 代理认证、`SSL_CERT_FILE`、`GOAWAY` 优雅切换与 SSE 背压/取消透传；可通过 `T3CODE_ANTIGRAVITY_H2_KEEPALIVE_PROXY=0` 关闭。
- **Antigravity 半路过渡播报早停自动续跑**
  - 当模型仅输出短过渡句（如“正在修改…”）却漏发 `tool_calls` 导致提前 `end_turn` 时，服务端自动在同一 turn 内补推继续执行（默认最多 2 次，可通过 `T3CODE_ANTIGRAVITY_PREMATURE_END_TURN_MAX_ATTEMPTS` 配置，自动排除 `plan` 模式、提问、报错与正常完成总结）。
- **修复 `agentSessions.importSelected` 跨 Provider 历史分叉空转重试**
  - `AgentSessionImportResult` 新增可选字段 `skippedNativeSessionIds`，将 `targetThreads` 中“活跃运行中 / 末尾尚未回复完成”与“原生历史更短、首回合分叉、项目变更/归档/已删除等当前版本固定不可合并”明确区分，防止外部分发器反复投递同一个旧 rollout 文件；普通 `agentSessions.import` 返回结构保持不变。
- **修复本地自动更新器 GitHub API 403 限流**
  - `scripts/plus/update.py` 请求 `releases/latest` 时优先复用 `GITHUB_TOKEN` / `GH_TOKEN` 或本机 `gh auth token`（401 时自动降级匿名重试），并在打包校验与回归测试中加入 `skippedNativeSessionIds`、`antigravity-cloudcode-h2-proxy` 与 `AgentSessionImporter.test.ts`。
- **补齐 Plus 文档与 LaunchAgent 模板**
  - 新增 [`docs/plus/FEATURES.md`](https://github.com/Coldc0/t3code/blob/t3-code-plus/docs/plus/FEATURES.md) 完整梳理全部 Plus 差异化特性与配置说明，以及 [`scripts/plus/local.t3tools.t3code-plus.updater.plist.example`](https://github.com/Coldc0/t3code/blob/t3-code-plus/scripts/plus/local.t3tools.t3code-plus.updater.plist.example) 定时更新器模板。

---

## 全部 T3 Code Plus 增强特性总览（相对上游开源版）

1. **Antigravity 无进展断流自动续跑**：默认 3 分钟无进展自动重启 ACP 会话并在同 turn 内续跑（最多 6 次，支持在「Settings → 维护」调整 `Antigravity 自动续跑上限` 或通过环境变量关闭）。
2. **Antigravity 上下文自动压缩**：支持在 Provider 设置配置 `autoCompactWindow`（50k–1M tokens，默认 200k）与 `idleCompaction`，兼容回合后自动压缩与输入框发送前压缩提示。
3. **Cloud Code HTTP/2 PING 保活转发**：内嵌零额外二进制依赖的 H2 保活代理，防止长思考空闲连接被代理中断。
4. **原生会话增量导入 (`agentSessions.importSelected`)**：支持按原生会话 ID 精确导入或向已有绑定线程安全追加增量回合，配合 `scripts/plus/import-incremental.mjs` 从本地脚本安全调用。
5. **桌面端 T3 Meter 状态栏**：在聊天标题栏实时显示模型剩余额度、上下文用量、生成速度（`tok/s`）与首 token 耗时。
6. **桌面端输入框雪景与冰晶效果**：为输入框边缘提供随鼠标交互与窗口宽度自适应的落雪、积雪与冰晶纹理（遵循 `prefers-reduced-motion`）。
7. **macOS 本地增量重打包与自动更新器**：基于上游正版 arm64 安装包增量替换 `app.asar` 并自动通过本地测试、签名与冒烟检查后原子升级。

---

## 已知边界说明

- **多端同步调度守护进程**：本仓库包含服务端增量导入 RPC 与 `scripts/plus/import-incremental.mjs` 桥接脚本；负责跨端轮询的本地后台调度器涉及个人环境与工作区映射，不包含在公开仓库中。
- **应用签名**：本地重打包后的 `T3 Code Plus.app` 使用 ad-hoc 签名（Bundle ID: `local.t3tools.t3code.agy3m`），仅用于本地源码构建与自用升级。
