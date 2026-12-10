# T3 Code Plus 特性总览

`t3-code-plus` 分支基于上游 `pingdotgg/t3code` 构建，聚焦 **Antigravity (`agy acp`) 长程稳定性、上下文治理、本地对话增量同步、桌面实时观测与 macOS 增量打包更新**。

---

## 与上游 `pingdotgg/t3code` 的差异特性

### 1. Antigravity 无进展断流自动续跑（同 Turn 恢复）

- **解决问题**：`agy acp` 在长思考或长工具调用后偶发静默停流、既不报错也不结束回合。
- **实现机制**：
  - 默认 3 分钟无进展触发恢复（长耗时命令与审批等待期间自动暂停计时），最多自动续跑 6 次（`T3CODE_ANTIGRAVITY_IDLE_TIMEOUT_MINUTES`、`T3CODE_ANTIGRAVITY_INACTIVITY_AUTO_RESUME_MAX_ATTEMPTS`）。
  - 优先等待并核对 Antigravity 原生 prompt 结果；超时后自动重启 ACP 运行时、恢复同一原生会话并在当前 turn 内发送续跑指令，避免重载期间重复投影历史记录。
  - 新增**半路过渡播报早停自动续跑**：当模型仅输出一句“正在修改… / 现在继续…”等短过渡句而未发出 `tool_calls` 便提前 `end_turn` 时，自动在当前 turn 内补推续跑（最多 2 次，支持 `T3CODE_ANTIGRAVITY_PREMATURE_END_TURN_MAX_ATTEMPTS`，排除 `plan` 模式、提问与完成总结）。
  - 在「Settings → 维护」提供 `Antigravity 自动续跑上限` 配置项（`antigravityInactivityRetryLimit`，`0` 为关闭，留空沿用启动默认值）。
- **核心文件**：
  - `apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts`
  - `packages/provider-acp/src/server/adapter.ts`
  - `packages/contracts/src/settings.ts`
  - `apps/web/src/components/settings/SettingsPanels.tsx`

### 2. Antigravity 智能压缩与空闲自动压缩

- **解决问题**：Antigravity 会话上下文膨胀过快导致响应变慢或超出窗口。
- **实现机制**：
  - 在 Provider 实例设置新增 `autoCompactWindow`（`50,000`–`1,000,000` tokens，默认 `200,000`，`0` 关闭）与 `idleCompaction`（跟随全局 / 开启 / 关闭）。
  - 回合结束且已用 tokens 达到阈值时，后台 `IdleCompactionService` 自动触发 `/compact`；用户返回聊天输入框发送消息前，Web/共享客户端逻辑同步提供发送前压缩提示，并避免紧邻 `/compact` 重复触发。
- **核心文件**：
  - `packages/contracts/src/settings.ts`
  - `apps/server/src/orchestration-v2/IdleCompaction.ts`
  - `apps/server/src/orchestration-v2/IdleCompactionService.ts`
  - `packages/client-runtime/src/state/contextWindow.ts`
  - `apps/web/src/components/ChatView.tsx`

### 3. Antigravity Cloud Code 内嵌 HTTP/2 PING 保活代理

- **解决问题**：闭源 `agy` CLI 对上游 Cloud Code 禁用 HTTP/2 复用，长思考期间空闲连接易被中间代理在 ~60 秒切断导致静默断流。
- **实现机制**：
  - T3 Server 为 `oauth-personal` 认证模式启动纯 Node.js 标准库实现的本地 HTTP/1.1 → 上游 HTTPS HTTP/2（强制 `ALPN: h2`）转发器，通过 `--cloud_code_endpoint http://127.0.0.1:<port>` 注入 `agy acp`（登录流程 `--login` 不注入），并向子进程 `NO_PROXY`/`no_proxy` 自动追加回环绕过。
  - 默认每 `10s` 发送 `HTTP/2 PING`（单次超时 `15s`，连续 `2` 次失败再熔断重建，且等待期间收到入站响应/数据帧时不误杀；空闲 `120s` 自动关闭会话；502 错误响应与服务端日志透出脱敏后的底层异常原因），完整支持直连、显式代理环境变量优先、无环境变量时自动回退读取 macOS 系统代理（`scutil --proxy`，遵循 `NO_PROXY`、`ExceptionsList`、IPv4 CIDR、通配符与回环绕过并支持建连时动态刷新）、HTTP/HTTPS `CONNECT` 隧道、SOCKS5/SOCKS5h（含认证）代理与 `SSL_CERT_FILE` 自定义 CA，支持 `GOAWAY` 优雅切换、SSE 背压透传与客户端取消传播（`NGHTTP2_CANCEL`）；代理启动失败时自动告警并回退直连。
- **核心文件**：
  - `apps/server/src/provider/antigravityCloudCodeProxy.ts`
  - `apps/server/src/provider/antigravityAuthSupport.ts`
  - `apps/server/src/provider/Drivers/AntigravityDriver.ts`

### 4. Codex / 原生会话增量选择性导入 (`agentSessions.importSelected`)

- **解决问题**：外部原生客户端与 T3 之间需要按指定会话 ID 精确同步，而不是全量扫描导入整项目，同时避免覆盖或重创已删除会话及混合 Provider 对话。
- **实现机制**：
  - 新增 WS RPC `agentSessions.importSelected`（需 `orchestration:operate` 权限），支持 `expectedWorkspaceRoot` 校验、`nativeSessionIds`（1–100 个）定向过滤及 `targetThreads` 直接追加到已有绑定线程。
  - 扫描器针对 `nativeSessionIds` 仅读取目标 `rollout-*` 文件，跳过扫描全量历史；服务端严格校验项目归属、运行状态、前缀一致性与已删除状态，返回 `importedCount`、`skippedCount`、`matchedNativeSessionIds` 及 `skippedNativeSessionIds`（区分可重试状态与历史短/分叉/已删等当前版本固定跳过状态，防止外部调度器空转重试）。
  - 提供独立桥接脚本 `scripts/plus/import-incremental.mjs`，通过本地 `~/.t3/bin/t3` 签发短期 `orchestration:operate` token 后经 WebSocket 调用 `agentSessions.importSelected`（完成后自动吊销会话）。
- **核心文件**：
  - `packages/contracts/src/agentSessions.ts`
  - `packages/contracts/src/rpc.ts`
  - `apps/server/src/auth/RpcAuthorization.ts`
  - `apps/server/src/ws.ts`
  - `apps/server/src/project/AgentSessionScanner.ts`
  - `apps/server/src/project/AgentSessionImporter.ts`
  - `scripts/plus/import-incremental.mjs`

### 5. 桌面端 T3 Meter 实时状态栏

- **解决问题**：在聊天标题栏直接观测模型额度与生成性能，无需切出窗口。
- **实现机制**：
  - Electron 主进程注册只读 IPC `t3-meter:read`，Preload 在 `[data-chat-header]` 注入 `t3-native-meter` 状态栏（每隔 3 秒轮询，页面隐藏或窗口缩窄时自动降载/隐藏）。
  - 实时展示：**剩余额度（百分比环形指示 + 5h/周窗口）**、**上下文使用率与 token 数**、**模型生成速度（`tok/s`）** 及 **首 token 耗时（`s`）**（分别从本地 Antigravity ACP conversation DB 的 `gen_metadata`、Codex `rollout_*.jsonl` 与本地 T3 WebSocket 只读 snapshot 提取数值字段，不读取提示词与正文内容）；点击状态栏可展开详情 Popover，查看上下文当前占用/总容量/剩余空间、最近一次与本会话加权缓存读取占比（缓存读与新输入拆分及命中次数）、输出思考/正文拆分及全窗口配额倒计时。
- **核心文件**：
  - `apps/desktop/src/main.ts`
  - `apps/desktop/src/preload.ts`
  - `apps/desktop/src/meter/main.mjs`
  - `apps/desktop/src/meter/preload.mjs`
  - `apps/desktop/src/meter/metrics.mjs`
  - `apps/desktop/src/meter/quota.mjs`

### 6. 桌面端输入框雪景与冰晶视觉效果

- **实现机制**：Electron Preload 为输入框表面挂载 `t3-snowfield` 与 `t3-frozen-rim` 双 Canvas，实现随鼠标移动与输入宽度自适应的落雪、积雪堆叠/滑落与边角冰晶纹理，并尊重系统 `prefers-reduced-motion: reduce` 无障碍设置。
- **核心文件**：
  - `apps/desktop/src/preload.ts`
  - `apps/desktop/src/composerSnow.ts`
  - `apps/desktop/src/composerSnow.css`
  - `apps/desktop/src/composerIce.ts`

### 7. macOS 增量重打包、独立身份与本地自动更新器

- **实现机制**：
  - `scripts/plus/update.py` 拉取上游已公证签名的 macOS arm64 稳定版本，从独立临时目录合并上游 tag 与 `t3-code-plus` 分支，跑完 Plus 回归单测与 `vp run --filter t3 build` / `vp pack` 后，仅替换 `app.asar` 中的 `apps/server/dist` 与 `apps/desktop/dist-electron`。
  - 重算 `ElectronAsarIntegrity` 哈希、写入 `Resources/plus-build.json`（标记 `tag` / `source` / `upstream`）、设置独立 `CFBundleIdentifier`（`local.t3tools.t3code.agy3m`）与显示名 `T3 Code Plus`、移除上游 `app-update.yml` 并在 `DesktopUpdates.ts` 禁用内置自动更新避免覆盖本地 Plus 构建；通过 `--version` 与孤立端口 HTTP `200` 冒烟校验后再等待应用退出原子替换。
  - 访问 GitHub Releases API 时自动读取 `GITHUB_TOKEN` / `GH_TOKEN` 或本机 `gh auth token`（401 时回退匿名请求），避免定时检查触发匿名 60 次/小时限流。
- **核心文件**：
  - `scripts/plus/update.py`
  - `scripts/plus/local.t3tools.t3code-plus.updater.plist.example`
  - `apps/desktop/src/updates/DesktopUpdates.ts`

---

## 环境变量与配置参考

| 变量名                                                   | 默认值                   | 说明                                                                          |
| -------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------- |
| `T3CODE_ANTIGRAVITY_IDLE_TIMEOUT_MINUTES`                | `3`                      | `agy acp` 无进展续跑判定分钟数（正整数）                                      |
| `T3CODE_ANTIGRAVITY_INACTIVITY_AUTO_RESUME_MAX_ATTEMPTS` | `6`                      | 同 turn 自动续跑最大次数上限（`0` 表示关闭）                                  |
| `T3CODE_ANTIGRAVITY_H2_KEEPALIVE_PROXY`                  | 开启                     | 设为 `0` / `false` / `off` / `no` 可关闭 Cloud Code HTTP/2 保活代理并回退直连 |
| `T3CODE_ANTIGRAVITY_H2_PING_INTERVAL_MS`                 | `10000`                  | 上游 HTTP/2 `PING` 发送间隔（毫秒）                                           |
| `T3CODE_ANTIGRAVITY_H2_PING_TIMEOUT_MS`                  | `15000`                  | 上游 HTTP/2 `PING ACK` 超时时间（毫秒）                                       |
| `T3CODE_ANTIGRAVITY_H2_PING_MAX_FAILURES`                | `2`                      | 连续 `PING` 超时达到该次数后再熔断重建上游 HTTP/2 会话                        |
| `T3CODE_HOME`                                            | `~/.t3`                  | 自定义 T3 运行时数据根目录（供 `import-incremental.mjs` 与 `T3 Meter` 使用）  |
| `GITHUB_TOKEN` / `GH_TOKEN`                              | 自动读取 `gh auth token` | `scripts/plus/update.py` 请求 GitHub Releases API 的可选认证凭据              |

---

## 本地自动更新器部署说明（macOS）

1. 将 `scripts/plus/update.py` 复制到 `~/Library/Application Support/T3 Code Plus/updater/update.py` 并赋予可执行权限（`chmod 700`）。
2. 复制 `scripts/plus/local.t3tools.t3code-plus.updater.plist.example` 到 `~/Library/LaunchAgents/local.t3tools.t3code-plus.updater.plist`，将 `__HOME__` 替换为实际家目录、将 `__REPO_PATH__` 替换为本地 `t3code` 仓库路径。
3. 加载定时任务：
   ```bash
   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.t3tools.t3code-plus.updater.plist
   ```
4. 若当前尚未运行过安装，可先用已下载的上游正版 `.app` 执行一次冷启动安装：
   ```bash
   python3 scripts/plus/update.py --repo /path/to/t3code --stock "/path/to/Upstream T3 Code.app" --tag v0.1.15
   python3 scripts/plus/update.py --repo /path/to/t3code --apply-only
   ```

---

## 仓库边界与已知限制

- **多端调度守护进程不纳入本仓库**：T3 Code Plus 仓库仅提供 `agentSessions.importSelected` RPC 与 `scripts/plus/import-incremental.mjs` 通用 CLI 桥接；用于监听本机 Codex / Antigravity 数据库并自动调度的外部守护进程包含个人工作区与账号配置，保留在用户本机环境，不直接耦合入代码仓库。
- **签名与分发边界**：macOS 本地重打包版本使用 ad-hoc 签名并复用上游原生二进制外壳，仅建议作为个人或内部自编译构建使用；若对外重新分发二进制包，请遵循仓库根目录 `TRADEMARK.md` 中的商标与品牌规范。
