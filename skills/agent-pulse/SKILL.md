---
name: agent-pulse
description: Opens the Agent Pulse sidecar monitor panel and inspects real-time TTFT (Time to First Token), TPS (Tokens Per Second), step latency, context window usage, and cache hit rates across Antigravity, DSH (DeepSeek Harness), and Codex CLI. Activate when the user asks to view TTFT, TPS, generation speed, token latency, or open the Agent Pulse monitor.
---

# Agent Pulse Monitor

Agent Pulse is a local, proxy-free performance monitor UI plugin (`sidecar://agent-pulse/monitor/`) for Antigravity 2.0 Desktop, with multi-agent support for **Antigravity**, **DSH (DeepSeek Harness)**, and **Codex CLI**.

## Surfacing the Monitor Panel

Whenever the user asks to open the speed/latency monitor or check live TTFT & TPS, include this clickable pill link in your response so they can open the Auxiliary Side Pane with one click:

```markdown
[Agent Pulse](sidecar://agent-pulse/monitor/)
```

## CLI Summary Mode

If the user asks you to summarize or compare recent latency, TTFT, TPS, or cache hit rates directly in chat, run the bundled read-only summary script:

```bash
# macOS / Linux
node ~/.gemini/config/plugins/agent-pulse/sidecars/monitor/cli.mjs
```

```powershell
# Windows (PowerShell)
node "$env:USERPROFILE\.gemini\config\plugins\agent-pulse\sidecars\monitor\cli.mjs"
```
