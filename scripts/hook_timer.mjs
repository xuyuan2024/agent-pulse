#!/usr/bin/env node
/**
 * Agent Pulse Lifecycle Hook Timer (Cross-platform: macOS, Windows, Linux)
 * Records millisecond timestamps for PreInvocation / PostInvocation / Stop events
 * into <pluginRoot>/runtime/hook_events.jsonl. Never throws or blocks the host agent.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const nowMs = Date.now();
const __dirname = dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = process.env.AGENT_PULSE_RUNTIME_DIR || join(__dirname, '..', 'runtime');
const HOOK_FILE = join(RUNTIME_DIR, 'hook_events.jsonl');
const MAX_LOG_BYTES = 524288; // 512 KiB
const KEEP_TAIL_BYTES = 262144; // 256 KiB

async function readStdinUtf8() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  }
}

const raw = await readStdinUtf8();
let payload = {};
if (raw && raw.trim()) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') payload = parsed;
  } catch {
    // ignore malformed hook payload
  }
}

const event = typeof payload.hookEventName === 'string' ? payload.hookEventName : '';

try {
  mkdirSync(RUNTIME_DIR, { recursive: true });

  if (existsSync(HOOK_FILE)) {
    const size = statSync(HOOK_FILE).size;
    if (size > MAX_LOG_BYTES) {
      const buf = readFileSync(HOOK_FILE);
      const start = Math.max(0, buf.length - KEEP_TAIL_BYTES);
      const nlIdx = buf.indexOf(0x0a, start); // '\n'
      const tail = nlIdx >= 0 ? buf.subarray(nlIdx + 1) : buf.subarray(start);
      writeFileSync(HOOK_FILE, tail);
    }
  }

  const record = {
    ts: nowMs,
    ev: event,
    conv: payload.conversationId || '',
    inv: payload.invocationNum ?? null,
    execNum: payload.executionNum ?? null,
    model: payload.modelName || '',
    stopReason: payload.terminationReason || '',
  };

  appendFileSync(HOOK_FILE, JSON.stringify(record) + '\n', 'utf8');
} catch {
  // Never fail or block the host agent loop on filesystem errors
}

if (event === 'Stop') {
  process.stdout.write('{"decision":"allow_stop"}\n');
} else {
  process.stdout.write('{}\n');
}
process.exit(0);
