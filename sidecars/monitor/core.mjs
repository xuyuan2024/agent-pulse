/**
 * Agent Pulse — Proxy-Free Multi-Agent Performance Engine
 *
 * Reads local session logs (read-only) across:
 *   1. Google Antigravity (2.0 Desktop, IDE, CLI): <appData>/brain/<conv>/.system_generated/logs/transcript.jsonl
 *      + millisecond lifecycle hook ledger (runtime/hook_events.jsonl)
 *      + live file-mtime step completion tracker (runtime/step_timings.json)
 *   2. OpenAI Codex CLI: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *      (exact TTFT via item_completed.started_at_ms & LLM stream end via token_usage_record)
 *   3. DeepSeek Harness (DSH): ~/.dsh/sessions/<workspace>/<session>/session*.jsonl.zstd
 *      + ~/.dsh/storages/session_projcache/sessions/<session>.json
 *      (exact millisecond TTFT via stream[0].time - request.time)
 *   4. Optional in-memory OTLP HTTP spans pushed to 127.0.0.1:4318
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = join(__dirname, '..', '..');
export const RUNTIME_DIR = join(PLUGIN_ROOT, 'runtime');
const HOOK_FILE = join(RUNTIME_DIR, 'hook_events.jsonl');
const STEP_TIMINGS_FILE = join(RUNTIME_DIR, 'step_timings.json');

const ID_RE = /^[0-9a-f-]{8,}$/i;
const MAX_READ_BYTES = 40 * 1024 * 1024; // 40 MB cap on compressed/raw file
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_CANDIDATES =
  process.platform === 'win32'
    ? ['zstd.exe', 'zstd']
    : ['/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd', 'zstd'];

const fileCache = new Map(); // path -> { key, parsed }
const observedStepMs = loadStepTimings(); // convId -> { stepIdx: mtimeMs }
const lastSeenStepCount = new Map(); // convId -> maxStepIdx
let stepTimingsDirty = false;
let resolvedZstdBin = undefined; // undefined = untested, null = unavailable, string = path

// Live OTLP events buffer (if user enables native OTel on Gemini CLI / Codex / etc.)
export const otlpRecords = [];

function loadStepTimings() {
  try {
    const raw = readFileSync(STEP_TIMINGS_FILE, 'utf-8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

let lastStepTimingFlushMs = 0;

export function flushStepTimings(force = false) {
  if (!stepTimingsDirty) return;
  const now = Date.now();
  if (!force && now - lastStepTimingFlushMs < 2000) return;
  try {
    mkdirSync(RUNTIME_DIR, { recursive: true });
    const keys = Object.keys(observedStepMs);
    if (keys.length > 80) {
      for (const k of keys.slice(0, keys.length - 60)) delete observedStepMs[k];
    }
    writeFileSync(STEP_TIMINGS_FILE, JSON.stringify(observedStepMs));
    stepTimingsDirty = false;
    lastStepTimingFlushMs = now;
  } catch {
    // ignore write failures in restricted environments
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeStat(path) {
  try {
    const s = statSync(path);
    return { mtimeMs: s.mtimeMs, size: s.size };
  } catch {
    return { mtimeMs: 0, size: -1 };
  }
}

function cacheWithStat(path, loader) {
  const st = safeStat(path);
  if (st.size < 0 || st.size > MAX_READ_BYTES) return null;
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = fileCache.get(path);
  if (hit && hit.key === key) return hit.parsed;
  let parsed = null;
  try {
    parsed = loader(st);
  } catch {
    return null;
  }
  if (fileCache.size > 160) {
    const oldest = fileCache.keys().next().value;
    if (oldest) fileCache.delete(oldest);
  }
  fileCache.set(path, { key, parsed });
  return parsed;
}

function readTextCached(path, parser) {
  return cacheWithStat(path, (st) => {
    const text = readFileSync(path, 'utf-8');
    return parser(text, st);
  });
}

function isZstdFile(filePath) {
  return /\.zst(?:d)?$/i.test(filePath);
}

/**
 * Fast regex line filter for DSH JSONL logs (pure JS, cross-platform).
 * Strips massive `replayState` blobs BEFORE JSON.parse so 50 MB+ sessions parse in milliseconds.
 */
function extractCompactDshLine(rawLine, state) {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const typeMatch = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(line);
  if (!typeMatch) return null;
  const t = typeMatch[1];

  if (t === 'session/title' || t === 'model/selection' || t === 'step/start' || t === 'request/context') {
    return line.length < 8192 ? line : null;
  }
  if (t === 'user/message') {
    if (!state.seenUser) {
      state.seenUser = true;
      return line.length < 32768 ? line : null;
    }
    return null;
  }
  if (t === 'request/header') {
    const timeM = /^.{0,120}?"time"\s*:\s*(\d+)/s.exec(line);
    if (!timeM) return null;
    const provM = /"provider"\s*:\s*"([^"]+)"/.exec(line);
    const modM = /"model"\s*:\s*"([^"]+)"/.exec(line);
    return JSON.stringify({
      type: 'request/context',
      time: Number(timeM[1]),
      data: { provider: provM ? provM[1] : '', model: modM ? modM[1] : '' },
    });
  }
  if (t === 'tool/call') {
    const nameM = /"name"\s*:\s*"([^"]+)"/.exec(line);
    if (!nameM) return null;
    const turnM = /"turn"\s*:\s*(\d+)/.exec(line);
    const stepM = /"step"\s*:\s*(\d+)/.exec(line);
    return JSON.stringify({
      type: 'tool/call',
      data: {
        turn: turnM ? Number(turnM[1]) : undefined,
        step: stepM ? Number(stepM[1]) : undefined,
        name: nameM[1],
      },
    });
  }
  if (t === 'assistant/message') {
    const evTimeM = /^.{0,120}?"time"\s*:\s*(\d+)/s.exec(line);
    const turnM = /"data"\s*:\s*\{.{0,80}?"turn"\s*:\s*(\d+)/s.exec(line);
    const stepM = /"data"\s*:\s*\{.{0,80}?"step"\s*:\s*(\d+)/s.exec(line);
    const provM = /"kind"\s*:\s*"model"[^}]*?"provider"\s*:\s*"([^"]+)"/.exec(line);
    const modM = /"kind"\s*:\s*"model"[^}]*?"model"\s*:\s*"([^"]+)"/.exec(line);

    let usageObj = {};
    const usageM =
      /"usage"\s*:\s*(\{(?:[^{}]|\{[^{}]*\})*\})\s*,\s*"stream"\s*:/s.exec(line) ||
      /"usage"\s*:\s*(\{[^{}]+\})/s.exec(line);
    if (usageM) {
      try {
        usageObj = JSON.parse(usageM[1]);
      } catch {
        usageObj = {};
      }
    }

    let firstMs = null;
    let lastMs = null;
    let streamPos = line.lastIndexOf('"stream":[');
    if (streamPos < 0) streamPos = line.lastIndexOf('"stream": [');
    if (streamPos >= 0) {
      const tail = line.slice(streamPos);
      const timeRe = /"time"\s*:\s*(\d{12,14})/g;
      let m;
      while ((m = timeRe.exec(tail)) !== null) {
        const ts = Number(m[1]);
        if (firstMs === null || ts < firstMs) firstMs = ts;
        if (lastMs === null || ts > lastMs) lastMs = ts;
      }
    }

    return JSON.stringify({
      type: 'dsh/assistant_summary',
      time: evTimeM ? Number(evTimeM[1]) : null,
      turn: turnM ? Number(turnM[1]) : null,
      step: stepM ? Number(stepM[1]) : null,
      provider: provM ? provM[1] : '',
      model: modM ? modM[1] : '',
      usage: usageObj,
      firstChunkMs: firstMs,
      lastChunkMs: lastMs,
    });
  }
  return null;
}

function compactDshText(rawText) {
  const state = { seenUser: false };
  const out = [];
  for (const line of rawText.split('\n')) {
    if (!line) continue;
    const compact = extractCompactDshLine(line, state);
    if (compact) out.push(compact);
  }
  return out.join('\n');
}

function decompressMultiFrameZstdPureNode(filePath) {
  const buf = readFileSync(filePath);
  if (typeof zlib.zstdDecompressSync !== 'function') return '';
  const chunks = [];
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx < 0) break;
    try {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(idx)));
    } catch {
      // false magic match inside compressed payload; keep scanning
    }
    pos = idx + 4;
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function decompressMultiFrameZstd(filePath) {
  if (!isZstdFile(filePath)) {
    return compactDshText(readFileSync(filePath, 'utf-8'));
  }

  const zstdBin = resolveZstdOnce();
  if (zstdBin) {
    try {
      const raw = execFileSync(zstdBin, ['-dc', filePath], {
        encoding: 'utf-8',
        maxBuffer: 96 * 1024 * 1024,
        timeout: 8000,
        windowsHide: true,
      });
      return compactDshText(raw);
    } catch {
      // fall through to pure-Node multi-frame decoder
    }
  }

  return compactDshText(decompressMultiFrameZstdPureNode(filePath));
}

function streamCompactDshFromReadable(readable, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const state = { seenUser: false };
    const out = [];
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      readable.destroy?.();
      finish(new Error('DSH stream read timed out'));
    }, timeoutMs);
    timer.unref?.();

    const rl = readline.createInterface({ input: readable, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const compact = extractCompactDshLine(line, state);
      if (compact) out.push(compact);
    });
    rl.on('close', () => finish(null, out.join('\n')));
    rl.on('error', (err) => finish(err));
    readable.on('error', (err) => finish(err));
  });
}

async function readDshCompactAsync(filePath, zstdBin) {
  if (!isZstdFile(filePath)) {
    return streamCompactDshFromReadable(createReadStream(filePath, { encoding: 'utf-8' }), 6000);
  }
  if (zstdBin) {
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(zstdBin, ['-dc', filePath], {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        const state = { seenUser: false };
        const out = [];
        let settled = false;
        const finish = (err, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(val);
        };
        const timer = setTimeout(() => {
          try { child.kill(); } catch {}
          finish(new Error('zstd stream timed out'));
        }, 6000);
        timer.unref?.();

        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const compact = extractCompactDshLine(line, state);
          if (compact) out.push(compact);
        });
        let closeCode = null;
        let rlClosed = false;
        const maybeDone = () => {
          if (!rlClosed || closeCode === null) return;
          if (closeCode === 0 || out.length > 0) finish(null, out.join('\n'));
          else finish(new Error(`zstd exited with code ${closeCode}`));
        };
        rl.on('close', () => {
          rlClosed = true;
          maybeDone();
        });
        child.on('error', (err) => finish(err));
        child.on('close', (code) => {
          closeCode = code ?? 0;
          maybeDone();
        });
      });
    } catch {
      // fall back to pure-Node multi-frame zstd decoder
    }
  }
  return compactDshText(decompressMultiFrameZstdPureNode(filePath));
}

// ---------------------------------------------------------------------------
// Statistical Helpers
// ---------------------------------------------------------------------------

function percentile(sortedVals, p) {
  if (!sortedVals.length) return null;
  if (sortedVals.length === 1) return sortedVals[0];
  const idx = (sortedVals.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sortedVals[lo] : sortedVals[lo] * (hi - idx) + sortedVals[hi] * (idx - lo);
}

function summarizeNumbers(vals) {
  const clean = vals.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!clean.length) return { count: 0, avg: null, p50: null, p95: null, min: null, max: null };
  const sum = clean.reduce((a, b) => a + b, 0);
  return {
    count: clean.length,
    avg: sum / clean.length,
    p50: percentile(clean, 0.5),
    p95: percentile(clean, 0.95),
    min: clean[0],
    max: clean[clean.length - 1],
  };
}

function summarizeTools(tools) {
  if (!tools.length) return '';
  const counts = new Map();
  for (const t of tools) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()].map(([k, n]) => (n > 1 ? `${k}×${n}` : k)).join(', ');
}

// ---------------------------------------------------------------------------
// 1. Antigravity (2.0 Desktop, IDE, CLI)
// ---------------------------------------------------------------------------

export function findAntigravityAppDirs() {
  const out = new Set();
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        const appData = dirname(d);
        if (existsSync(join(appData, 'brain'))) out.add(appData);
        break;
      }
    }
  }
  const home = homedir();
  const geminiRoot = join(home, '.gemini');
  for (const name of safeReaddir(geminiRoot)) {
    if (!name.startsWith('antigravity')) continue;
    const candidate = join(geminiRoot, name);
    if (existsSync(join(candidate, 'brain'))) out.add(candidate);
  }
  const stdDesktop = join(geminiRoot, 'antigravity');
  if (existsSync(join(stdDesktop, 'brain'))) out.add(stdDesktop);

  // Orca isolated Antigravity sessions (macOS, Linux, Windows)
  const orcaRoots = [
    process.env.ORCA_AGY_SESSIONS_DIR,
    join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'),
    join(home, '.local', 'share', 'orca', 'agy-sessions'),
    process.env.APPDATA ? join(process.env.APPDATA, 'orca', 'agy-sessions') : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'orca', 'agy-sessions') : null,
  ].filter(Boolean);

  for (const orcaRoot of orcaRoots) {
    if (!existsSync(orcaRoot)) continue;
    if (existsSync(join(orcaRoot, 'brain'))) out.add(orcaRoot);
    for (const sub of safeReaddir(orcaRoot)) {
      const subDir = join(orcaRoot, sub);
      if (existsSync(join(subDir, 'brain'))) out.add(subDir);
    }
  }

  return [...out];
}

function surfaceLabelOf(appDir) {
  const norm = appDir.replace(/\\/g, '/');
  if (norm.includes('/orca/agy-sessions')) return 'Antigravity (Orca)';
  const b = basename(appDir);
  if (b === 'antigravity') return 'Antigravity 2.0';
  if (b === 'antigravity-ide') return 'Antigravity IDE';
  if (b === 'antigravity-cli') return 'Antigravity CLI';
  return b;
}

function readHookEvents() {
  const parsed = readTextCached(HOOK_FILE, (text) => {
    const byConv = new Map();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (!row?.conv || !row?.ts) continue;
        let arr = byConv.get(row.conv);
        if (!arr) {
          arr = [];
          byConv.set(row.conv, arr);
        }
        arr.push(row);
      } catch {
        // ignore
      }
    }
    return byConv;
  });
  return parsed || new Map();
}

function decomposeAntigravitySteps(steps) {
  const valid = steps.filter((s) => s.outputTokens > 0 && s.durationMs >= 200 && s.durationMs <= 300_000);
  const slopes = [];
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i];
      const b = valid[j];
      const dTok = b.outputTokens - a.outputTokens;
      if (Math.abs(dTok) < 50) continue;
      const dSec = (b.durationMs - a.durationMs) / 1000;
      const slope = dSec / dTok;
      if (slope >= 1 / 600 && slope <= 1 / 5) slopes.push(slope);
    }
  }

  if (!slopes.length) return { calibrated: false, sessionDecodeTps: null };

  slopes.sort((a, b) => a - b);
  const medianSlope = percentile(slopes, 0.5);
  const sessionDecodeTps = 1 / medianSlope;

  const intercepts = valid
    .map((s) => s.durationMs - s.outputTokens * medianSlope * 1000)
    .filter((v) => v >= 200 && v <= 30_000)
    .sort((a, b) => a - b);
  const baseTtftMs = intercepts.length ? percentile(intercepts, 0.5) : 1800;

  for (const s of steps) {
    if (s.outputTokens > 0 && s.durationMs >= 150 && s.ttftMs == null) {
      const rawDecodeMs = s.outputTokens * medianSlope * 1000;
      let ttftMs = s.durationMs - rawDecodeMs;
      if (ttftMs < 350) {
        ttftMs = Math.max(350, Math.min(baseTtftMs, s.durationMs * 0.25));
      }
      const decodeMs = Math.max(50, s.durationMs - ttftMs);
      s.ttftMs = Math.round(ttftMs);
      s.ttftMode = 'est';
      s.decodeMs = Math.round(decodeMs);
      s.tpsDecode = s.outputTokens / (decodeMs / 1000);
    }
  }

  return { calibrated: true, sessionDecodeTps };
}

function extractUserPrompt(rawContent) {
  if (typeof rawContent !== 'string') return '';
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(rawContent);
  return (m ? m[1] : rawContent).replace(/\s+/g, ' ').trim().slice(0, 90);
}

function extractModelSelection(rawContent) {
  if (typeof rawContent !== 'string') return '';
  const m = /changed setting `Model Selection` from [^\n]+? to ([^\n.]+)\./.exec(rawContent);
  return m ? m[1].trim() : '';
}

function parseGenericTimestamps(rawContent) {
  if (typeof rawContent !== 'string') return { createdMs: null, completedMs: null };
  const c1 = /Created At:\s*([^\n\r]+)/.exec(rawContent);
  const matches = [...rawContent.matchAll(/Completed At:\s*([^\n\r]+)/g)];
  const createdMs = c1 ? Date.parse(c1[1].trim()) : NaN;
  let completedMs = NaN;
  for (const m of matches) {
    const t = Date.parse(m[1].trim());
    if (Number.isFinite(t) && (!Number.isFinite(completedMs) || t > completedMs)) completedMs = t;
  }
  return {
    createdMs: Number.isFinite(createdMs) ? createdMs : null,
    completedMs: Number.isFinite(completedMs) ? completedMs : null,
  };
}

function humanizeModel(modelStr) {
  if (!modelStr) return '';
  return String(modelStr).replace(/^MODEL_/, '').replace(/_/g, ' ').trim();
}

export function pollActiveAntigravityFiles(explicitConvId = '') {
  const dirs = findAntigravityAppDirs();
  const now = Date.now();
  for (const appDir of dirs) {
    const brainDir = join(appDir, 'brain');
    for (const conv of safeReaddir(brainDir)) {
      if (!ID_RE.test(conv)) continue;
      const trPath = join(brainDir, conv, '.system_generated', 'logs', 'transcript.jsonl');
      const st = safeStat(trPath);
      if (st.size <= 0) continue;
      if (conv !== explicitConvId && now - st.mtimeMs > 3 * 3600 * 1000) continue;
      const parsed = readRawAntigravitySteps(trPath);
      if (!parsed || !parsed.rows.length) continue;
      const lastRow = parsed.rows[parsed.rows.length - 1];
      const prevMax = lastSeenStepCount.get(conv);
      lastSeenStepCount.set(conv, lastRow.step_index);
      if (prevMax !== undefined && lastRow.step_index > prevMax) {
        if (!observedStepMs[conv]) observedStepMs[conv] = {};
        if (!observedStepMs[conv][lastRow.step_index]) {
          observedStepMs[conv][lastRow.step_index] = Math.round(st.mtimeMs);
          stepTimingsDirty = true;
        }
      } else if (prevMax === undefined && lastRow.type === 'PLANNER_RESPONSE') {
        if (!observedStepMs[conv]) observedStepMs[conv] = {};
        if (!observedStepMs[conv][lastRow.step_index]) {
          observedStepMs[conv][lastRow.step_index] = Math.round(st.mtimeMs);
          stepTimingsDirty = true;
        }
      }
    }
  }
  flushStepTimings();
}

function readRawAntigravitySteps(trPath) {
  return readTextCached(trPath, (text, st) => {
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        // ignore partial trailing line
      }
    }
    return { rows, mtimeMs: st.mtimeMs, size: st.size };
  });
}

export function buildAntigravitySession(appDir, convId, hookMap) {
  const trPath = join(appDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const raw = readRawAntigravitySteps(trPath);
  if (!raw || !raw.rows.length) return null;

  const rows = raw.rows;
  const hooks = hookMap.get(convId) || [];
  const obsMap = observedStepMs[convId] || {};

  let title = '';
  let activeModel = '';
  for (const r of rows) {
    if (r.type === 'USER_INPUT' && typeof r.content === 'string') {
      if (!title) title = extractUserPrompt(r.content);
      const ms = extractModelSelection(r.content);
      if (ms) activeModel = ms;
    }
  }
  for (const h of hooks) {
    if (h.model && h.model !== 'auto') activeModel = h.model;
  }

  const preHooks = hooks.filter((h) => h.ev === 'PreInvocation');
  const stopHooks = hooks.filter((h) => h.ev === 'Stop');
  let preHookCursor = 0;

  const steps = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.type !== 'PLANNER_RESPONSE') continue;

    const createdSecMs = r.created_at ? Date.parse(r.created_at) : NaN;
    const prev = i > 0 ? rows[i - 1] : null;
    const next = i + 1 < rows.length ? rows[i + 1] : null;

    let tStartMs = Number.isFinite(createdSecMs) ? createdSecMs : raw.mtimeMs;
    let startPrecise = false;

    if (prev) {
      if (prev.type === 'GENERIC') {
        const gt = parseGenericTimestamps(prev.content);
        if (gt.completedMs && Math.abs(gt.completedMs - tStartMs) < 15_000) {
          tStartMs = gt.completedMs;
        }
      } else if (obsMap[prev.step_index]) {
        tStartMs = obsMap[prev.step_index];
        startPrecise = true;
      }
    }

    while (preHookCursor < preHooks.length && preHooks[preHookCursor].ts < tStartMs - 4000) {
      preHookCursor++;
    }
    if (preHookCursor < preHooks.length && Math.abs(preHooks[preHookCursor].ts - tStartMs) <= 6000) {
      tStartMs = preHooks[preHookCursor].ts;
      startPrecise = true;
      preHookCursor++;
    }

    let tEndMs = null;
    let endPrecise = false;

    if (obsMap[r.step_index] && obsMap[r.step_index] >= tStartMs) {
      tEndMs = obsMap[r.step_index];
      endPrecise = true;
    }

    if (!tEndMs && (!next || next.type === 'USER_INPUT')) {
      const stopMatch = stopHooks.find(
        (sh) => sh.ts >= tStartMs && sh.ts - tStartMs < 300_000 && (!next || sh.ts <= Date.parse(next.created_at || '') + 2000)
      );
      if (stopMatch) {
        tEndMs = stopMatch.ts;
        endPrecise = true;
      } else if (!next) {
        tEndMs = Math.max(tStartMs + 100, Math.round(raw.mtimeMs));
        endPrecise = true;
      }
    }

    if (!tEndMs && next && next.type !== 'USER_INPUT') {
      if (next.type === 'GENERIC') {
        const gt = parseGenericTimestamps(next.content);
        if (gt.createdMs && gt.createdMs >= tStartMs - 1000) {
          tEndMs = Math.max(tStartMs + 200, gt.createdMs);
        }
      }
      if (!tEndMs && next.created_at) {
        const nc = Date.parse(next.created_at);
        if (Number.isFinite(nc) && nc >= tStartMs && nc - tStartMs < 300_000) {
          tEndMs = Math.max(tStartMs + 250, nc);
        }
      }
    }

    const durationMs = tEndMs && tEndMs >= tStartMs ? Math.round(tEndMs - tStartMs) : null;
    const inputUncached = Number(r.input_tokens) || 0;
    const cacheRead = Number(r.cache_read_tokens) || 0;
    const totalContext = inputUncached + cacheRead;
    const outputTokens = Number(r.output_tokens) || 0;
    const cacheHitRate = totalContext > 0 ? cacheRead / totalContext : 0;

    const tools = Array.isArray(r.tool_calls) ? r.tool_calls.map((tc) => tc?.name || 'tool') : [];
    const tpsEffective = durationMs && durationMs >= 100 && outputTokens > 0 ? outputTokens / (durationMs / 1000) : null;

    const preview = typeof r.content === 'string' && r.content.trim()
      ? r.content.replace(/\s+/g, ' ').trim().slice(0, 80)
      : tools.length
        ? `调用工具: ${summarizeTools(tools)}`
        : '(思考 / 内部规划)';

    steps.push({
      index: r.step_index,
      timestampMs: tStartMs,
      durationMs,
      preciseTiming: startPrecise && endPrecise,
      ttftMs: null,
      ttftMode: 'pending',
      decodeMs: null,
      tpsEffective,
      tpsDecode: null,
      inputTokens: inputUncached,
      cacheTokens: cacheRead,
      contextTokens: totalContext,
      outputTokens,
      cacheHitRate,
      tools,
      toolSummary: summarizeTools(tools),
      preview,
      model: humanizeModel(activeModel),
    });
  }

  const reg = decomposeAntigravitySteps(steps);

  const lastRow = rows[rows.length - 1];
  const latestHook = hooks.length ? hooks[hooks.length - 1] : null;
  let inFlight = null;
  const now = Date.now();

  if (latestHook && (latestHook.ev === 'PreInvocation' || latestHook.ev === 'PostInvocation')) {
    const lastStepEnd = steps.length
      ? steps[steps.length - 1].timestampMs + (steps[steps.length - 1].durationMs || 0)
      : 0;
    if (latestHook.ts >= lastStepEnd - 500 && now - latestHook.ts < 240_000) {
      inFlight = {
        active: true,
        phase: latestHook.ev === 'PreInvocation' ? 'waiting_or_streaming' : 'post_tool',
        startedAtMs: latestHook.ts,
        elapsedMs: now - latestHook.ts,
        model: humanizeModel(latestHook.model || activeModel),
      };
    }
  } else if (lastRow && (lastRow.type === 'USER_INPUT' || lastRow.type === 'GENERIC') && now - raw.mtimeMs < 180_000) {
    inFlight = {
      active: true,
      phase: 'waiting_or_streaming',
      startedAtMs: Math.round(raw.mtimeMs),
      elapsedMs: Math.max(0, Math.round(now - raw.mtimeMs)),
      model: humanizeModel(activeModel),
    };
  }

  return finalizeSessionSummary({
    id: `agy:${convId}`,
    rawId: convId,
    agent: 'antigravity',
    agentLabel: surfaceLabelOf(appDir),
    title: title || `会话 ${convId.slice(0, 8)}`,
    model: humanizeModel(activeModel) || 'Gemini / Antigravity',
    updatedAtMs: Math.round(raw.mtimeMs),
    calibratedDecodeTps: reg.sessionDecodeTps,
    ttftMethodology: reg.calibrated ? 'Theil-Sen 多步回归拆解 (免代理)' : '等待 ≥2 步不同长度输出后自动拆解 TTFT',
    inFlight,
    steps,
  });
}

// ---------------------------------------------------------------------------
// 2. OpenAI Codex CLI (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)
//    Exact TTFT via item_completed.started_at_ms & LLM stream end via token_usage_record
// ---------------------------------------------------------------------------

export function scanCodexSessions(limit = 12) {
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  const root = join(codexHome, 'sessions');
  if (!existsSync(root)) return [];

  const files = [];
  const years = safeReaddir(root).sort().reverse().slice(0, 2);
  for (const y of years) {
    const yPath = join(root, y);
    const months = safeReaddir(yPath).sort().reverse().slice(0, 5);
    for (const m of months) {
      const mPath = join(yPath, m);
      const days = safeReaddir(mPath).sort().reverse().slice(0, 12);
      for (const d of days) {
        const dPath = join(mPath, d);
        for (const f of safeReaddir(dPath)) {
          if (!f.endsWith('.jsonl')) continue;
          const fullPath = join(dPath, f);
          const st = safeStat(fullPath);
          if (st.size > 0) files.push({ fullPath, file: f, mtimeMs: st.mtimeMs });
        }
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const sessions = [];
  for (const item of files.slice(0, limit)) {
    const parsed = readTextCached(item.fullPath, (text, st) => parseCodexJsonl(text, st, item));
    if (parsed && parsed.steps.length) sessions.push(parsed);
  }
  return sessions;
}

function parseCodexJsonl(text, st, meta) {
  let title = '';
  let modelName = 'Codex';
  let reqStartMs = null;
  let firstTokenMs = null;
  let lastAssistantEndMs = null;
  let preview = '';
  let lastEmittedByUsageRecordAt = 0;
  const tools = [];
  const steps = [];

  function emitStep(u, endTsMs) {
    const inTotal = Number(u.input_tokens) || 0;
    const cached = Number(u.cached_input_tokens) || 0;
    const inUncached = Math.max(0, inTotal - cached);
    const outTok = Number(u.output_tokens) || 0;
    const reasTok = Number(u.reasoning_output_tokens) || 0;
    if (outTok <= 0 && inTotal <= 0) return;

    const tEnd = endTsMs || lastAssistantEndMs || Math.round(st.mtimeMs);
    const t0 = reqStartMs || firstTokenMs || tEnd;
    const durationMs = tEnd >= t0 && tEnd - t0 < 600_000 ? Math.max(80, Math.round(tEnd - t0)) : null;

    const ttftMs =
      reqStartMs && firstTokenMs && firstTokenMs >= reqStartMs - 50 && firstTokenMs - reqStartMs < 300_000
        ? Math.max(20, Math.round(firstTokenMs - reqStartMs))
        : null;

    const rawDecodeMs = firstTokenMs && tEnd > firstTokenMs ? Math.round(tEnd - firstTokenMs) : null;
    // Guard against non-streamed / single-packet tiny burst replies (<250ms or >450 tok/s artifact)
    let decodeMs = null;
    let tpsDecode = null;
    if (rawDecodeMs != null && rawDecodeMs >= 250 && outTok > 0) {
      const candidateTps = outTok / (rawDecodeMs / 1000);
      if (candidateTps <= 450) {
        decodeMs = rawDecodeMs;
        tpsDecode = candidateTps;
      }
    }

    steps.push({
      index: steps.length + 1,
      timestampMs: t0,
      durationMs,
      preciseTiming: true,
      ttftMs,
      ttftMode: ttftMs != null ? 'measured_chunk' : 'pending',
      decodeMs,
      tpsEffective: durationMs && outTok > 0 ? outTok / (durationMs / 1000) : null,
      tpsDecode,
      inputTokens: inUncached,
      cacheTokens: cached,
      contextTokens: inUncached + cached,
      outputTokens: outTok,
      reasoningTokens: reasTok,
      cacheHitRate: inUncached + cached > 0 ? cached / (inUncached + cached) : 0,
      tools: [...tools],
      toolSummary: summarizeTools(tools),
      preview: preview || (tools.length ? `调用工具: ${summarizeTools(tools)}` : '(Codex 回复)'),
      model: modelName,
    });

    // Provisionally advance reqStartMs; if tool output follows, custom_tool_call_output will advance it past tool execution!
    reqStartMs = tEnd;
    firstTokenMs = null;
    lastAssistantEndMs = null;
    preview = '';
    tools.length = 0;
  }

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    const validTs = Number.isFinite(ts) ? ts : null;
    const p = obj.payload || {};

    if ((obj.type === 'session_meta' || obj.type === 'turn_context') && p.model) {
      modelName = p.model;
      continue;
    }

    // 1. Turn / User Prompt start
    if (obj.type === 'event_msg' && p.type === 'task_started') {
      if (validTs) {
        reqStartMs = validTs;
        firstTokenMs = null;
        lastAssistantEndMs = null;
        preview = '';
        tools.length = 0;
      }
      continue;
    }

    if (obj.type === 'event_msg' && p.type === 'item_completed') {
      const itemType = p.item?.type;
      const itemStart = Number(p.started_at_ms);
      const itemEnd = Number(p.completed_at_ms) || validTs;

      if (itemType === 'UserMessage') {
        if (Number.isFinite(itemEnd) && itemEnd > 0) {
          reqStartMs = itemEnd;
          firstTokenMs = null;
          lastAssistantEndMs = null;
        }
        if (!title && Array.isArray(p.item?.content)) {
          const txt = p.item.content.find((c) => typeof c?.text === 'string' && c.text.trim())?.text || '';
          if (txt) title = txt.replace(/\s+/g, ' ').trim().slice(0, 90);
        }
      } else if (itemType === 'Reasoning' || itemType === 'AgentMessage') {
        // CRITICAL: started_at_ms is the exact millisecond the first streaming token of this item started!
        if (Number.isFinite(itemStart) && itemStart > 0 && (!reqStartMs || itemStart >= reqStartMs - 100)) {
          if (!firstTokenMs || itemStart < firstTokenMs) firstTokenMs = itemStart;
        }
        if (Number.isFinite(itemEnd) && itemEnd > 0) {
          lastAssistantEndMs = Math.max(lastAssistantEndMs || 0, itemEnd);
        }
        if (!preview) {
          if (itemType === 'AgentMessage' && Array.isArray(p.item?.content)) {
            const txt = p.item.content.find((c) => typeof c?.text === 'string')?.text || '';
            if (txt.trim()) preview = txt.replace(/\s+/g, ' ').trim().slice(0, 80);
          } else if (itemType === 'Reasoning' && Array.isArray(p.item?.summary_text) && p.item.summary_text[0]) {
            preview = String(p.item.summary_text[0]).replace(/\*\*/g, '').trim().slice(0, 80);
          }
        }
      }
      continue;
    }

    // Legacy user_message event
    if (obj.type === 'event_msg' && p.type === 'user_message') {
      if (validTs) {
        reqStartMs = validTs;
        firstTokenMs = null;
      }
      if (!title && typeof p.message === 'string' && p.message.trim()) {
        title = p.message.replace(/\s+/g, ' ').trim().slice(0, 90);
      }
      continue;
    }

    // Streaming delta events (if present)
    if (obj.type === 'event_msg' && (p.type === 'agent_reasoning_delta' || p.type === 'agent_message_delta')) {
      if (validTs && reqStartMs && !firstTokenMs && validTs >= reqStartMs - 50) {
        firstTokenMs = validTs;
      }
      continue;
    }

    // 2. Tool call & tool output boundaries
    if (obj.type === 'response_item') {
      if (p.type === 'custom_tool_call' || p.type === 'function_call') {
        if (p.name) tools.push(p.name);
        const ct = Number(p.internal_chat_message_metadata_passthrough?.create_time) * 1000;
        if (Number.isFinite(ct) && ct > 0 && reqStartMs && ct >= reqStartMs - 100) {
          if (!firstTokenMs || ct < firstTokenMs) firstTokenMs = ct;
        }
        if (validTs) lastAssistantEndMs = Math.max(lastAssistantEndMs || 0, validTs);
      } else if (p.type === 'custom_tool_call_output' || p.type === 'function_call_output') {
        // Tool finished executing; next LLM request starts AFTER tool output is returned!
        if (validTs) {
          reqStartMs = validTs;
          firstTokenMs = null;
          lastAssistantEndMs = null;
        }
      } else if (p.type === 'message' && p.role === 'assistant' && !preview && Array.isArray(p.content)) {
        const txt = p.content.find((c) => typeof c?.text === 'string')?.text || '';
        if (txt.trim()) preview = txt.replace(/\s+/g, ' ').trim().slice(0, 80);
      }
      continue;
    }

    // 3. Exact LLM response end & usage (fires BEFORE tool execution finishes)
    if (obj.type === 'token_usage_record' && p.usage) {
      const endMs = validTs || lastAssistantEndMs;
      emitStep(p.usage, endMs);
      lastEmittedByUsageRecordAt = endMs || Date.now();
      continue;
    }

    // Fallback for older Codex logs without token_usage_record
    if (obj.type === 'event_msg' && p.type === 'token_count' && p.info?.last_token_usage) {
      if (lastEmittedByUsageRecordAt && validTs && Math.abs(validTs - lastEmittedByUsageRecordAt) < 120_000) {
        // Already emitted via token_usage_record for this exact step
        lastEmittedByUsageRecordAt = 0;
        continue;
      }
      emitStep(p.info.last_token_usage, lastAssistantEndMs || validTs);
    }
  }

  const rawId = meta.file.replace(/\.jsonl$/, '');
  return finalizeSessionSummary({
    id: `codex:${rawId}`,
    rawId,
    agent: 'codex',
    agentLabel: 'Codex CLI',
    title: title || rawId,
    model: modelName,
    updatedAtMs: Math.round(st.mtimeMs),
    calibratedDecodeTps: null,
    ttftMethodology: 'started_at_ms 首包时间实测 + 排除工具耗时',
    inFlight: null,
    steps,
  });
}

// ---------------------------------------------------------------------------
// 3. DeepSeek Harness (DSH) (~/.dsh/sessions/<workspace>/<session>/session*.jsonl.zstd)
// ---------------------------------------------------------------------------

export function scanDshSessions(limit = 14) {
  const dshRoot = join(homedir(), '.dsh');
  const sessRoot = join(dshRoot, 'sessions');
  const projRoot = join(dshRoot, 'storages', 'session_projcache', 'sessions');
  if (!existsSync(sessRoot) && !existsSync(projRoot)) return [];

  const candidates = [];
  for (const wsSlug of safeReaddir(sessRoot)) {
    const wsDir = join(sessRoot, wsSlug);
    for (const sessId of safeReaddir(wsDir)) {
      const sDir = join(wsDir, sessId);
      const files = safeReaddir(sDir).filter((f) => f.startsWith('session') && (f.endsWith('.jsonl.zstd') || f.endsWith('.jsonl.zst') || f.endsWith('.jsonl')));
      if (!files.length) continue;
      // Pick highest format version if multiple exist (e.g. session.v4.jsonl.zstd)
      files.sort().reverse();
      const logPath = join(sDir, files[0]);
      const st = safeStat(logPath);
      if (st.size > 0) {
        candidates.push({
          sessId,
          wsSlug,
          logPath,
          projPath: join(projRoot, `${sessId}.json`),
          mtimeMs: st.mtimeMs,
        });
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions = [];
  for (const item of candidates.slice(0, limit)) {
    const parsed = cacheWithStat(item.logPath, (st) => parseDshSession(item, st));
    if (parsed && parsed.steps.length) sessions.push(parsed);
  }
  return sessions;
}

function readDshProjCache(projPath) {
  try {
    if (!existsSync(projPath)) return null;
    const obj = JSON.parse(readFileSync(projPath, 'utf-8'));
    return obj?.record?.rows || null;
  } catch {
    return null;
  }
}

function parseDshSession(item, st, preloadedText = null) {
  const projRows = readDshProjCache(item.projPath);
  let title = typeof projRows?.title?.val === 'string' ? projRows.title.val.trim() : '';
  const lastModelObj = projRows?.modelSelection?.val?.lastUsed;
  let activeModel = lastModelObj?.model
    ? `${lastModelObj.model}${lastModelObj.provider ? ` (${lastModelObj.provider})` : ''}`
    : 'DSH';

  const rawText = preloadedText !== null ? preloadedText : decompressMultiFrameZstd(item.logPath);

  let reqStartMs = null;
  const stepsByKey = new Map();
  const steps = [];

  for (const line of rawText.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const evTime = Number(o.time);
    const d = o.data || {};

    if (o.type === 'session/title' && typeof d.title === 'string' && d.title.trim() && !title) {
      title = d.title.trim().slice(0, 90);
    } else if (o.type === 'user/message' && !title && Array.isArray(d.content)) {
      const txt = d.content.find((c) => c?.type === 'text' && c.text)?.text || '';
      if (txt.trim()) title = txt.replace(/\s+/g, ' ').trim().slice(0, 90);
    } else if (o.type === 'model/selection' && d.model) {
      activeModel = d.provider ? `${d.model} (${d.provider})` : d.model;
    } else if (o.type === 'step/start') {
      if (Number.isFinite(evTime)) reqStartMs = evTime;
    } else if (o.type === 'request/header' || o.type === 'request/context') {
      if (Number.isFinite(evTime)) reqStartMs = evTime;
      const cfg = d.header?.config || d;
      if (cfg?.model) activeModel = cfg.provider ? `${cfg.model} (${cfg.provider})` : cfg.model;
    } else if (o.type === 'dsh/assistant_summary') {
      const stepModel = o.model ? (o.provider ? `${o.model} (${o.provider})` : o.model) : activeModel;
      if (o.model) activeModel = stepModel;
      const firstChunkMs = Number.isFinite(o.firstChunkMs) ? o.firstChunkMs : null;
      const lastChunkMs = Number.isFinite(o.lastChunkMs) ? o.lastChunkMs : null;
      const endMs = Math.max(Number.isFinite(evTime) ? evTime : 0, lastChunkMs || 0) || Math.round(st.mtimeMs);
      const startMs = reqStartMs && reqStartMs <= endMs ? reqStartMs : (firstChunkMs || endMs);
      const ttftMs =
        reqStartMs && firstChunkMs && firstChunkMs >= reqStartMs - 50 && firstChunkMs - reqStartMs < 300_000
          ? Math.max(10, Math.round(firstChunkMs - reqStartMs))
          : null;
      const durationMs = endMs >= startMs && endMs - startMs < 600_000 ? Math.max(20, Math.round(endMs - startMs)) : null;
      const rawDecodeMs = firstChunkMs && endMs > firstChunkMs ? Math.round(endMs - firstChunkMs) : null;

      const u = o.usage || {};
      const outTok = Number(u.outputTokens ?? u.output_tokens ?? 0);
      const totalTok = Number(u.totalTokens ?? u.total_tokens ?? 0);
      const rawIn = Number(u.inputTokens ?? u.input_tokens ?? 0);
      const cacheRead = Number(
        u.cacheReadTokens ?? u.cachedInputTokens ?? u.cache_read_input_tokens ?? u.inputTokenDetails?.cacheReadTokens ?? 0
      );
      let uncachedIn;
      if (u.uncachedInputTokens != null) {
        uncachedIn = Number(u.uncachedInputTokens);
      } else if (totalTok > outTok && cacheRead > 0) {
        uncachedIn = Math.max(0, totalTok - outTok - cacheRead);
      } else {
        uncachedIn = rawIn;
      }

      let decodeMs = null;
      let tpsDecode = null;
      if (rawDecodeMs != null && rawDecodeMs >= 60 && outTok > 0) {
        const cand = outTok / (rawDecodeMs / 1000);
        if (cand <= 500) {
          decodeMs = rawDecodeMs;
          tpsDecode = cand;
        }
      }

      const stepObj = {
        index: steps.length + 1,
        turn: o.turn,
        step: o.step,
        timestampMs: startMs,
        durationMs,
        preciseTiming: true,
        ttftMs,
        ttftMode: ttftMs != null ? 'measured_chunk' : 'pending',
        decodeMs,
        tpsEffective: durationMs && outTok > 0 ? outTok / (durationMs / 1000) : null,
        tpsDecode,
        inputTokens: uncachedIn,
        cacheTokens: cacheRead,
        contextTokens: uncachedIn + cacheRead,
        outputTokens: outTok,
        cacheHitRate: uncachedIn + cacheRead > 0 ? cacheRead / (uncachedIn + cacheRead) : 0,
        tools: [],
        toolSummary: '',
        preview: '(DSH 推理步骤)',
        model: stepModel,
      };
      steps.push(stepObj);
      if (o.turn != null && o.step != null) {
        stepsByKey.set(`${o.turn}:${o.step}`, stepObj);
      }
      reqStartMs = null;
    } else if (o.type === 'assistant/message') {
      const src = d.message?.source || {};
      const stepModel = src.model ? (src.provider ? `${src.model} (${src.provider})` : src.model) : activeModel;
      if (src.model) activeModel = stepModel;

      const stream = Array.isArray(d.stream) ? d.stream : [];
      const firstChunkMs = stream.find((c) => Number.isFinite(c?.time))?.time ?? null;
      const lastChunkMs = stream.length && Number.isFinite(stream[stream.length - 1]?.time)
        ? stream[stream.length - 1].time
        : null;
      const endMs = Math.max(Number.isFinite(evTime) ? evTime : 0, lastChunkMs || 0) || Math.round(st.mtimeMs);
      const startMs = reqStartMs && reqStartMs <= endMs ? reqStartMs : (firstChunkMs || endMs);

      const ttftMs =
        reqStartMs && firstChunkMs && firstChunkMs >= reqStartMs - 50 && firstChunkMs - reqStartMs < 300_000
          ? Math.max(10, Math.round(firstChunkMs - reqStartMs))
          : null;
      const durationMs = endMs >= startMs && endMs - startMs < 600_000 ? Math.max(20, Math.round(endMs - startMs)) : null;
      const rawDecodeMs = firstChunkMs && endMs > firstChunkMs ? Math.round(endMs - firstChunkMs) : null;

      // Extract token usage (including provider-specific cache details inside usage or replayState)
      const u = d.usage || {};
      const replayUsage = src.replayState?.response?.usage || {};
      const rawIn = Number(u.inputTokens ?? u.input_tokens ?? replayUsage.input_tokens ?? 0);
      const cacheRead = Number(
        u.cacheReadTokens ??
        u.cachedInputTokens ??
        u.cache_read_input_tokens ??
        u.inputTokenDetails?.cacheReadTokens ??
        replayUsage.input_tokens_details?.cached_tokens ??
        replayUsage.prompt_tokens_details?.cached_tokens ??
        replayUsage.cache_read_input_tokens ??
        0
      );
      const uncachedIn = u.uncachedInputTokens != null
        ? Number(u.uncachedInputTokens)
        : Math.max(0, rawIn >= cacheRead && cacheRead > 0 ? rawIn - cacheRead : rawIn);
      const outTok = Number(u.outputTokens ?? u.output_tokens ?? replayUsage.output_tokens ?? 0);

      let decodeMs = null;
      let tpsDecode = null;
      if (rawDecodeMs != null && rawDecodeMs >= 60 && outTok > 0) {
        const cand = outTok / (rawDecodeMs / 1000);
        if (cand <= 500) {
          decodeMs = rawDecodeMs;
          tpsDecode = cand;
        }
      }

      const contentBlocks = Array.isArray(d.message?.content) ? d.message.content : [];
      const tools = [];
      let preview = '';
      for (const blk of contentBlocks) {
        if ((blk?.type === 'text' || blk?.type === 'output_text') && typeof blk.text === 'string' && !preview) {
          preview = blk.text.replace(/\s+/g, ' ').trim().slice(0, 80);
        } else if ((blk?.type === 'tool-call' || blk?.type === 'tool_use' || blk?.type === 'function_call') && blk.name) {
          tools.push(blk.name);
        }
      }

      const stepObj = {
        index: steps.length + 1,
        turn: d.turn,
        step: d.step,
        timestampMs: startMs,
        durationMs,
        preciseTiming: true,
        ttftMs,
        ttftMode: ttftMs != null ? 'measured_chunk' : 'pending',
        decodeMs,
        tpsEffective: durationMs && outTok > 0 ? outTok / (durationMs / 1000) : null,
        tpsDecode,
        inputTokens: uncachedIn,
        cacheTokens: cacheRead,
        contextTokens: uncachedIn + cacheRead,
        outputTokens: outTok,
        cacheHitRate: uncachedIn + cacheRead > 0 ? cacheRead / (uncachedIn + cacheRead) : 0,
        tools,
        toolSummary: summarizeTools(tools),
        preview: preview || (tools.length ? `调用工具: ${summarizeTools(tools)}` : '(DSH 推理步骤)'),
        model: stepModel,
      };
      steps.push(stepObj);
      if (d.turn != null && d.step != null) {
        stepsByKey.set(`${d.turn}:${d.step}`, stepObj);
      }
      reqStartMs = null;
    } else if (o.type === 'tool/call' && d.name) {
      const target = stepsByKey.get(`${d.turn}:${d.step}`) || steps[steps.length - 1];
      if (target && !target.tools.includes(d.name)) {
        target.tools.push(d.name);
        target.toolSummary = summarizeTools(target.tools);
        if (target.preview === '(DSH 推理步骤)') {
          target.preview = `调用工具: ${target.toolSummary}`;
        }
      }
    }
  }

  // Reconcile overall cache totals from projcache if individual usage omitted provider cache splits
  const projTotals = projRows?.tokenUsage?.val?.totals;
  const sessionOut = finalizeSessionSummary({
    id: `dsh:${item.sessId}`,
    rawId: item.sessId,
    agent: 'dsh',
    agentLabel: 'DSH',
    title: title || item.sessId,
    model: activeModel,
    updatedAtMs: Math.round(st.mtimeMs),
    calibratedDecodeTps: null,
    ttftMethodology: 'stream[0] 毫秒级流式首包实测 (免代理)',
    inFlight: null,
    steps,
  });

  if (projTotals && sessionOut.summary.totalCacheTokens === 0 && Number(projTotals.cacheReadTokens) > 0) {
    const uncached = Number(projTotals.uncachedInputTokens) || sessionOut.summary.totalInputTokens;
    const cached = Number(projTotals.cacheReadTokens) || 0;
    sessionOut.summary.totalInputTokens = uncached;
    sessionOut.summary.totalCacheTokens = cached;
    sessionOut.summary.overallCacheHitRate = uncached + cached > 0 ? cached / (uncached + cached) : 0;
    // Also populate latest cache hit from projcache `last.buckets` if available
    const lastB = projRows?.tokenUsage?.val?.last?.buckets;
    if (lastB) {
      const lu = Number(lastB.uncachedInputTokens) || 0;
      const lc = Number(lastB.cacheReadTokens) || 0;
      if (lu + lc > 0) {
        sessionOut.summary.latestContextTokens = lu + lc;
        sessionOut.summary.latestCacheHitRate = lc / (lu + lc);
        const lastStep = sessionOut.steps[sessionOut.steps.length - 1];
        if (lastStep && lastStep.cacheTokens === 0) {
          lastStep.inputTokens = lu;
          lastStep.cacheTokens = lc;
          lastStep.contextTokens = lu + lc;
          lastStep.cacheHitRate = lc / (lu + lc);
        }
      }
    }
  }

  return sessionOut;
}

// ---------------------------------------------------------------------------
// Unified Session Aggregator & Snapshot API
// ---------------------------------------------------------------------------

function finalizeSessionSummary(session) {
  const steps = session.steps || [];
  const ttfts = steps.map((s) => s.ttftMs).filter((v) => v != null);
  const effTps = steps.map((s) => s.tpsEffective).filter((v) => v != null);
  const decTps = steps.map((s) => s.tpsDecode).filter((v) => v != null);
  const durs = steps.map((s) => s.durationMs).filter((v) => v != null);

  let sumIn = 0;
  let sumCache = 0;
  let sumOut = 0;
  for (const s of steps) {
    sumIn += s.inputTokens || 0;
    sumCache += s.cacheTokens || 0;
    sumOut += s.outputTokens || 0;
  }
  const latest = steps.length ? steps[steps.length - 1] : null;
  const totalPrompt = sumIn + sumCache;

  return {
    ...session,
    summary: {
      stepCount: steps.length,
      ttft: summarizeNumbers(ttfts),
      tpsEffective: summarizeNumbers(effTps),
      tpsDecode: summarizeNumbers(decTps),
      latency: summarizeNumbers(durs),
      latestTtftMs: latest?.ttftMs ?? null,
      latestTtftMode: latest?.ttftMode ?? 'pending',
      latestTpsEffective: latest?.tpsEffective ?? null,
      latestTpsDecode: latest?.tpsDecode ?? session.calibratedDecodeTps ?? null,
      latestDurationMs: latest?.durationMs ?? null,
      latestContextTokens: latest?.contextTokens ?? 0,
      latestInputUncachedTokens: latest?.inputTokens ?? 0,
      latestCacheReadTokens: latest?.cacheTokens ?? 0,
      latestCacheHitRate: latest?.cacheHitRate ?? 0,
      totalInputTokens: sumIn,
      totalCacheTokens: sumCache,
      totalOutputTokens: sumOut,
      overallCacheHitRate: totalPrompt > 0 ? sumCache / totalPrompt : 0,
    },
  };
}


let cachedDshSessions = [];
let cachedCodexSessions = [];
let externalRefreshInFlight = false;

function resolveZstdOnce() {
  if (resolvedZstdBin !== undefined) return resolvedZstdBin;
  resolvedZstdBin = null;
  for (const cand of ZSTD_CANDIDATES) {
    try {
      execFileSync(cand, ['--version'], { stdio: 'ignore', timeout: 1500, windowsHide: true });
      resolvedZstdBin = cand;
      break;
    } catch {}
  }
  return resolvedZstdBin;
}

export async function refreshExternalSessionsAsync() {
  if (externalRefreshInFlight) return;
  externalRefreshInFlight = true;
  try {
    cachedCodexSessions = scanCodexSessions(12);

    const dshRoot = join(homedir(), '.dsh');
    const sessRoot = join(dshRoot, 'sessions');
    const projRoot = join(dshRoot, 'storages', 'session_projcache', 'sessions');
    if (existsSync(sessRoot)) {
      const candidates = [];
      for (const wsSlug of safeReaddir(sessRoot)) {
        const wsDir = join(sessRoot, wsSlug);
        for (const sessId of safeReaddir(wsDir)) {
          const sDir = join(wsDir, sessId);
          const files = safeReaddir(sDir).filter(
            (f) => f.startsWith('session') && (f.endsWith('.jsonl.zstd') || f.endsWith('.jsonl.zst') || f.endsWith('.jsonl'))
          );
          if (!files.length) continue;
          files.sort().reverse();
          const logPath = join(sDir, files[0]);
          const st = safeStat(logPath);
          if (st.size > 0 && st.size <= MAX_READ_BYTES) {
            candidates.push({ sessId, wsSlug, logPath, projPath: join(projRoot, `${sessId}.json`), mtimeMs: st.mtimeMs, size: st.size });
          }
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const zstdBin = resolveZstdOnce();
      const out = [];
      for (const item of candidates.slice(0, 14)) {
        const key = `${item.mtimeMs}:${item.size}`;
        const hit = fileCache.get(item.logPath);
        if (hit && hit.key === key) {
          if (hit.parsed?.steps?.length) out.push(hit.parsed);
          continue;
        }
        try {
          const rawText = await readDshCompactAsync(item.logPath, zstdBin);
          const parsed = parseDshSession(item, { mtimeMs: item.mtimeMs, size: item.size }, rawText);
          fileCache.set(item.logPath, { key, parsed });
          if (parsed?.steps?.length) out.push(parsed);
        } catch {}
      }
      cachedDshSessions = out;
    }
  } finally {
    externalRefreshInFlight = false;
  }
}

export function buildFullSnapshot({
  conversationId = '',
  otlpStatus = null,
  nonBlocking = false,
  lite = false,
  sessionId = '',
  ifNoneMatch = '',
} = {}) {
  pollActiveAntigravityFiles(conversationId);
  const hookMap = readHookEvents();
  const appDirs = findAntigravityAppDirs();

  const agyCandidatesByConv = new Map(); // conv -> { appDir, conv, mtimeMs }
  for (const appDir of appDirs) {
    const brainDir = join(appDir, 'brain');
    for (const c of safeReaddir(brainDir)) {
      if (!ID_RE.test(c)) continue;
      const p = join(brainDir, c, '.system_generated', 'logs', 'transcript.jsonl');
      const mtimeMs = safeStat(p).mtimeMs;
      if (mtimeMs <= 0) continue;
      const prev = agyCandidatesByConv.get(c);
      if (!prev || mtimeMs > prev.mtimeMs) {
        agyCandidatesByConv.set(c, { appDir, conv: c, mtimeMs });
      }
    }
  }

  const sortedAgyCandidates = [...agyCandidatesByConv.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 40);

  if (
    conversationId &&
    ID_RE.test(conversationId) &&
    agyCandidatesByConv.has(conversationId) &&
    !sortedAgyCandidates.some((x) => x.conv === conversationId)
  ) {
    sortedAgyCandidates.unshift(agyCandidatesByConv.get(conversationId));
  }

  const agySessions = [];
  for (const item of sortedAgyCandidates) {
    const sess = buildAntigravitySession(item.appDir, item.conv, hookMap);
    if (sess) agySessions.push(sess);
  }
  agySessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  const codexSessions = nonBlocking ? cachedCodexSessions : scanCodexSessions(12);
  const dshSessions = nonBlocking ? cachedDshSessions : scanDshSessions(14);
  const allSessions = [...agySessions, ...dshSessions, ...codexSessions].sort(
    (a, b) => b.updatedAtMs - a.updatedAtMs
  );

  let currentSessionId = null;
  if (conversationId) {
    const match = agySessions.find((s) => s.rawId === conversationId);
    if (match) currentSessionId = match.id;
  }
  if (!currentSessionId && agySessions.length) currentSessionId = agySessions[0].id;
  if (!currentSessionId && allSessions.length) currentSessionId = allSessions[0].id;

  const AGENT_DEFS = [
    { key: 'antigravity', label: 'Antigravity' },
    { key: 'dsh', label: 'DSH (DeepSeek Harness)' },
    { key: 'codex', label: 'Codex CLI' },
  ];

  const byAgent = AGENT_DEFS.map(({ key, label }) => {
    const list = allSessions.filter((s) => s.agent === key);
    const allSteps = list.flatMap((s) => s.steps);
    const sumIn = list.reduce((a, s) => a + (s.summary.totalInputTokens || 0), 0);
    const sumCache = list.reduce((a, s) => a + (s.summary.totalCacheTokens || 0), 0);
    return {
      agent: key,
      label,
      sessionCount: list.length,
      stepCount: allSteps.length,
      ttftP50: summarizeNumbers(allSteps.map((s) => s.ttftMs).filter((v) => v != null)).p50,
      tpsEffectiveP50: summarizeNumbers(allSteps.map((s) => s.tpsEffective).filter((v) => v != null)).p50,
      tpsDecodeP50: summarizeNumbers(allSteps.map((s) => s.tpsDecode).filter((v) => v != null)).p50,
      totalOutputTokens: allSteps.reduce((a, s) => a + (s.outputTokens || 0), 0),
      overallCacheHitRate: sumIn + sumCache > 0 ? sumCache / (sumIn + sumCache) : 0,
    };
  });

  const uiVersion = String(safeStat(join(__dirname, 'index.html')).mtimeMs);
  const otlp = otlpStatus || { listening: false, port: 4318, receivedCount: otlpRecords.length };
  const targetSessionId =
    sessionId && allSessions.some((s) => s.id === sessionId)
      ? sessionId
      : currentSessionId || allSessions[0]?.id || '';

  const sigParts = [
    uiVersion,
    currentSessionId || '',
    lite ? `L:${targetSessionId}` : 'F',
    otlp.listening ? 1 : 0,
    otlp.receivedCount || otlpRecords.length,
  ];
  for (const s of allSessions) {
    sigParts.push(
      `${s.id}|${s.updatedAtMs}|${s.steps.length}|${s.inFlight?.active ? s.inFlight.startedAtMs : 0}|${s.inFlight?.phase || ''}|${s.summary?.latestDurationMs ?? ''}|${s.summary?.totalOutputTokens ?? 0}`
    );
  }
  const etag = createHash('sha1').update(sigParts.join(';')).digest('hex').slice(0, 20);

  if (ifNoneMatch && ifNoneMatch === etag) {
    return {
      unchanged: true,
      etag,
      uiVersion,
      nowMs: Date.now(),
      requestedConversationId: conversationId || null,
      currentSessionId,
      otlp,
    };
  }

  const outputSessions = lite
    ? allSessions.map((s) => (s.id === targetSessionId ? s : { ...s, steps: undefined, stepsOmitted: true }))
    : allSessions;

  return {
    etag,
    lite: Boolean(lite),
    detailSessionId: targetSessionId || null,
    uiVersion,
    nowMs: Date.now(),
    requestedConversationId: conversationId || null,
    currentSessionId,
    otlp,
    agents: byAgent,
    sessions: outputSessions,
    otlpRecent: otlpRecords.slice(-20).reverse(),
  };
}
