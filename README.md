# Agent Pulse

**Agent Pulse** 是一款专为 **Antigravity 2.0 桌面端** 打造的免代理、零网络侵入实时性能监控插件（Sidecar 右侧栏面板 + 独立 Web UI + CLI），跨平台支持 **macOS / Windows / Linux**，零第三方 npm 依赖，同时自动汇总本地 **Antigravity**、**DSH (DeepSeek Harness)** 与 **Codex CLI** 的会话指标。

## 核心能力

- **实时状态与秒表**：通过毫秒级 `PreInvocation` / `PostInvocation` / `Stop` 钩子与本地会话文件监听，在模型思考与输出期间实时计时。
- **首字延迟 (TTFT) & 生成吞吐 (TPS)**：同时展示端到端有效 TPS 与剥离首包/工具耗时后的纯解码 TPS，并汇总 P50 等统计指标。
- **上下文与缓存透视**：实时呈现当前上下文长度（`Uncached Input + Cache Read`）、缓存命中率、Token 消耗及每步工具调用明细。
- **零侵入多数据源聚合**：只读解析本地日志，无需修改 API Base URL 或配置 MITM 代理；同时提供可选的本地 OTLP HTTP/JSON 接收端。

## 支持的数据源与采集方式

| Agent / 来源 | 默认本地日志位置 | 指标采集方式 |
| :--- | :--- | :--- |
| **Antigravity** | `~/.gemini/antigravity/brain/<conv>/.system_generated/logs/transcript.jsonl`（同时兼容 Orca 会话目录） | 结合 `hooks.json` 毫秒级生命周期记录与文件 mtime 追踪实测单步总耗时和端到端 TPS；多步时通过 Theil-Sen 稳健回归拆解纯解码 TPS 与单步估算 TTFT |
| **DSH (DeepSeek Harness)** | `~/.dsh/sessions/**/session*.jsonl.zstd` 与投影缓存 | 优先流式调用系统 `zstd`，未安装时自动回退至 Node.js 内置 `zlib.zstdDecompressSync`；直接读取 `stream[0].time` 计算毫秒级实测 TTFT 与纯解码 TPS |
| **Codex CLI** | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`（支持 `CODEX_HOME`） | 读取首个推理/消息块的 `started_at_ms` 作为流式首包时间，并结合 `token_usage_record` / `custom_tool_call_output` 剥离命令执行耗时，计算实测 TTFT 与纯解码 TPS |
| **OTLP HTTP/JSON（可选）** | `http://127.0.0.1:4318`（仅内存缓存最近 200 条 span） | 接收支持 OpenTelemetry 的本地 CLI / Agent 推送的 LLM span |

## 环境要求

- **Node.js ≥ 22.15**（零第三方 npm 依赖；使用内置 `node:zlib` 的 `zstdDecompressSync`，Windows 无需额外安装 Perl 或 `zstd` 即可直接运行）
- **可选**：若系统已安装 `zstd`，解析超大 DSH 日志时会自动启用流式加速。

## 安装与更新

将本仓库克隆到 Antigravity 的全局插件目录：

### macOS / Linux

```bash
git clone https://github.com/xuyuan2024/agent-pulse.git ~/.gemini/config/plugins/agent-pulse
```

### Windows (PowerShell)

```powershell
git clone https://github.com/xuyuan2024/agent-pulse.git "$env:USERPROFILE\.gemini\config\plugins\agent-pulse"
```

安装完成后，在 Antigravity 的 **Customizations / Plugins** 页面确认 **Agent Pulse** 已启用（如果界面尚未刷新出新目录，重启一次 Antigravity 即可）。

### 更新到最新版本

**macOS / Linux**

```bash
git -C ~/.gemini/config/plugins/agent-pulse pull
```

**Windows (PowerShell)**

```powershell
git -C "$env:USERPROFILE\.gemini\config\plugins\agent-pulse" pull
```

## 使用方式

### 1. Antigravity 侧边栏面板（推荐）

在 Antigravity 对话中直接向助手发出请求，例如：

- “打开 Agent Pulse 监控面板查看当前会话的首字延迟与 TPS”
- “分析当前会话每一步的耗时、TPS 和缓存命中率”
- “对比最近 Antigravity、DSH 和 Codex 的响应速度”

助手会自动展示可点击的面板入口（`sidecar://agent-pulse/monitor/`），点击即可在右侧栏打开实时监控界面。

### 2. 终端快速摘要（CLI）

**macOS / Linux**

```bash
node ~/.gemini/config/plugins/agent-pulse/sidecars/monitor/cli.mjs
```

**Windows (PowerShell)**

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\agent-pulse\sidecars\monitor\cli.mjs"
```

支持的 CLI 参数：

- `--json`：输出完整快照 JSON，方便脚本处理
- `--conv <conversationId>`：指定某个 Antigravity 会话 ID 作为焦点会话

### 3. 独立网页模式（Standalone Web UI）

不依赖 Antigravity Sidecar，直接启动本地 HTTP 服务（默认 `http://127.0.0.1:4789`）：

```bash
# 基本启动
node sidecars/monitor/main.mjs --standalone

# 无访问 300 秒后自动优雅退出（适合按需拉起）
node sidecars/monitor/main.mjs --standalone --idle-exit 300

# 自定义端口并关闭本地 OTLP 监听
PORT=4800 node sidecars/monitor/main.mjs --standalone --no-otlp
```

支持的参数与信号：

- `--standalone`：以独立本地 HTTP Server 运行
- `--idle-exit <秒>` / `--idle-exit=<秒>`：在 standalone 模式下，页面与 `/api/snapshot` 持续空闲超过指定秒数后自动清理定时器并优雅退出
- `--no-otlp`：禁用本地 `127.0.0.1:4318` OTLP 接收端
- 支持 `SIGINT` / `SIGTERM` 优雅停机

## 环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `4789` | Standalone 模式监听端口（仅绑定 `127.0.0.1`） |
| `AGENT_PULSE_OTLP_PORT` | `4318` | 本地 OTLP HTTP/JSON 接收端口（设为 `0` 可关闭） |
| `AGENT_PULSE_RUNTIME_DIR` | `<plugin>/runtime` | 钩子计时账本与步级时间戳缓存目录 |
| `CODEX_HOME` | `~/.codex` | 自定义 Codex CLI 数据目录 |
| `ORCA_AGY_SESSIONS_DIR` | 自动探测 | 自定义 Orca 管理的 Antigravity 会话目录 |

## 目录结构

```text
agent-pulse/
├── plugin.json                 # Antigravity 插件清单
├── hooks.json                  # PreInvocation / PostInvocation / Stop 计时钩子
├── assets/logo.svg             # 插件图标
├── scripts/
│   └── hook_timer.mjs          # 跨平台毫秒级钩子计时器（写入 runtime/hook_events.jsonl）
├── sidecars/monitor/
│   ├── sidecar.json            # Sidecar 面板定义
│   ├── main.mjs                # Sidecar / Standalone HTTP 服务与可选 OTLP 接收端
│   ├── core.mjs                # 多 Agent 日志解析与 TTFT / TPS 计算引擎
│   ├── cli.mjs                 # 终端摘要命令行工具
│   ├── index.html              # 监控面板前端页面
│   ├── app.js                  # 前端交互与轮询逻辑
│   └── styles.css              # 面板样式
└── skills/agent-pulse/
    └── SKILL.md                # Antigravity Skill 触发与使用指引
```

## 隐私与本地数据

- 所有日志解析均在本地**只读**完成，不拦截网络流量、不请求外部服务、不上传任何会话内容。
- 运行期间仅在插件目录下的 `runtime/` 中写入本地计时缓存（`hook_events.jsonl`、`step_timings.json`），该目录已列入 `.gitignore`，不会提交到 Git 仓库。
