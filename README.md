# Agent Pulse

**Agent Pulse** 是一款专为 **Antigravity 2.0 桌面端** 打造的免代理、零网络侵入实时性能监控插件（Sidecar 右侧栏面板 + CLI），跨平台支持 **macOS / Windows / Linux**，同时自动扫描本地 **DSH (DeepSeek Harness)** 与 **Codex CLI** 的会话指标。

## 核心能力

- **实时状态与秒表**：通过毫秒级 `PreInvocation` / `Stop` 钩子与本地会话文件监听，在模型思考/生成期间实时跳动计时。
- **首字延迟 (TTFT) & 生成吞吐 (TPS)**：
  - **Antigravity**：100% 免代理，实测毫秒级单步总耗时与端到端 TPS；并基于多步 Theil-Sen 稳健回归拆解纯解码 TPS 与单步估算 TTFT。
  - **DSH (DeepSeek Harness)**：原生解码 `~/.dsh/sessions/**/session*.jsonl.zstd` 多帧流日志与投影缓存（优先流式调用系统 `zstd`，未安装时自动回退至 Node.js 内置 `zlib.zstdDecompressSync`），直接读取 `stream[0].time` 计算毫秒级**实测首包 TTFT** 与纯解码 TPS。
  - **Codex CLI**：精确读取首个推理/消息块的 `started_at_ms` 作为流式首包时间，并用 `token_usage_record` / `custom_tool_call_output` 剥离命令执行耗时，给出真实的实测 TTFT 与纯解码 TPS。
- **上下文与缓存透视**：实时展示当前上下文总长度（`Uncached Input + Cache Read`）、缓存命中率与每一步工具调用明细。

## 环境要求

- **Node.js ≥ 22.15**（零第三方 npm 依赖；内置 `node:zlib` 的 `zstdDecompressSync`，Windows 无需额外安装 Perl 或 `zstd` 即可直接运行）
- 如系统已安装 `zstd`（可选），解析超大 DSH 日志时会自动启用流式加速。

## 安装方式

将本仓库克隆或复制到 Antigravity 的全局插件目录后重启 Antigravity：

**macOS / Linux**
```bash
git clone <your-repo-url> ~/.gemini/config/plugins/agent-pulse
```

**Windows (PowerShell)**
```powershell
git clone <your-repo-url> "$env:USERPROFILE\.gemini\config\plugins\agent-pulse"
```

## 使用方式

- **侧边栏面板**：在 Antigravity 对话中让助手打开监控面板（`sidecar://agent-pulse/monitor/`）。
- **终端快速摘要（CLI）**：
  - macOS / Linux：`node ~/.gemini/config/plugins/agent-pulse/sidecars/monitor/cli.mjs`
  - Windows (PowerShell)：`node "$env:USERPROFILE\.gemini\config\plugins\agent-pulse\sidecars\monitor\cli.mjs"`
- **独立网页模式**：
  - `node sidecars/monitor/main.mjs --standalone`（默认访问 `http://127.0.0.1:4789`）
