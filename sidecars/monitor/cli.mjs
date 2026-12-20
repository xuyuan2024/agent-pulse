#!/usr/bin/env node
/**
 * Agent Pulse CLI — Quick terminal summary of TTFT, TPS, Latency & Cache Hit
 */
import { buildAntigravitySession, buildFullSnapshot } from './core.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const wantJson = args.includes('--json');
const convIdx = args.indexOf('--conv');
const explicitConv = convIdx >= 0 ? (args[convIdx + 1] || '') : '';

const snap = buildFullSnapshot({ conversationId: explicitConv });

// In sandboxed runs where ~/.gemini/antigravity listing is blocked, still load explicitConv directly if given
if (explicitConv && !snap.sessions.some((s) => s.rawId === explicitConv)) {
  const direct = buildAntigravitySession(join(homedir(), '.gemini', 'antigravity'), explicitConv, new Map());
  if (direct) {
    snap.sessions.unshift(direct);
    snap.currentSessionId = direct.id;
  }
}

if (wantJson) {
  console.log(JSON.stringify(snap, null, 2));
  process.exit(0);
}

const fmtMs = (ms) => (ms == null ? '—' : ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);
const fmtTps = (tps) => (tps == null ? '—' : `${tps.toFixed(1)} tok/s`);
const fmtTok = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));

console.log('\n⚡ Agent Pulse — 本地多 Agent 实时性能摘要 (免代理)\n');
for (const a of snap.agents) {
  if (!a.sessionCount) continue;
  console.log(
    `  [${a.label.padEnd(22)}] 会话: ${String(a.sessionCount).padStart(2)} | 步数: ${String(a.stepCount).padStart(3)} | ` +
    `P50 TTFT: ${fmtMs(a.ttftP50).padStart(6)} | P50 解码 TPS: ${fmtTps(a.tpsDecodeP50).padStart(10)} | ` +
    `P50 有效 TPS: ${fmtTps(a.tpsEffectiveP50).padStart(10)} | 缓存命中: ${(a.overallCacheHitRate * 100).toFixed(1)}%`
  );
}

const cur = snap.sessions.find((s) => s.id === snap.currentSessionId) || snap.sessions[0];
if (cur) {
  console.log(`\n📌 当前焦点会话: [${cur.agentLabel}] ${cur.title}`);
  console.log(`   模型: ${cur.model} | 方法: ${cur.ttftMethodology}`);
  console.log(
    `   P50 TTFT: ${fmtMs(cur.summary.ttft.p50)} | P50 纯解码 TPS: ${fmtTps(cur.summary.tpsDecode.p50)} | ` +
    `P50 端到端 TPS: ${fmtTps(cur.summary.tpsEffective.p50)} | 最新上下文: ${fmtTok(cur.summary.latestContextTokens)} (${(cur.summary.latestCacheHitRate * 100).toFixed(1)}% 缓存)`
  );
  console.log('\n   最近 8 步明细:');
  console.log('   Step    TTFT(估/测)   单步耗时    纯解码TPS    端到端TPS    上下文(缓存%)       输出Tok');
  console.log('   ' + '─'.repeat(86));
  for (const st of cur.steps.slice(-8)) {
    const stepStr = `#${st.index}`.padEnd(7);
    const ttftStr = fmtMs(st.ttftMs).padEnd(13);
    const durStr = fmtMs(st.durationMs).padEnd(11);
    const decStr = fmtTps(st.tpsDecode).padEnd(12);
    const effStr = fmtTps(st.tpsEffective).padEnd(12);
    const ctxStr = `${fmtTok(st.contextTokens)} (${Math.round(st.cacheHitRate * 100)}%)`.padEnd(19);
    const outStr = fmtTok(st.outputTokens);
    console.log(`   ${stepStr} ${ttftStr} ${durStr} ${decStr} ${effStr} ${ctxStr} ${outStr}`);
  }
}
console.log('');
