/**
 * Agent Pulse Sidecar Server (Antigravity 2.0 Auxiliary Pane + Standalone HTTP)
 * Never calls process.exit on code changes — uses in-memory ESM hot-import so SidecarApp port stays alive!
 */
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CORE_PATH = join(__dirname, 'core.mjs');
const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};
const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0, private',
  Pragma: 'no-cache',
  Expires: '0',
};

let coreMod = await import('./core.mjs');
let lastCoreMtime = safeMtime(CORE_PATH);
let activeConvHint = '';
let lastApiPollMs = Date.now();
const otlpStatus = { listening: false, port: Number(process.env.AGENT_PULSE_OTLP_PORT || 4318), receivedCount: 0 };

function safeMtime(p) {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

async function getCore() {
  const cur = safeMtime(CORE_PATH);
  if (cur && cur !== lastCoreMtime) {
    lastCoreMtime = cur;
    try {
      coreMod = await import(`./core.mjs?v=${cur}`);
      coreMod.refreshExternalSessionsAsync?.();
    } catch (err) {
      console.error('[agent-pulse] hot reload error:', err);
    }
  }
  return coreMod;
}

const FORCE_STANDALONE = process.argv.includes('--standalone');

function parseIdleExitMs(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let raw = null;
    if (arg.startsWith('--idle-exit=')) {
      raw = arg.slice('--idle-exit='.length);
    } else if (arg === '--idle-exit' && i + 1 < argv.length) {
      raw = argv[i + 1];
    }
    if (raw !== null) {
      const secs = Number(raw);
      if (Number.isFinite(secs) && secs > 0) {
        return Math.round(secs * 1000);
      }
    }
  }
  return 0;
}

const IDLE_EXIT_MS = FORCE_STANDALONE ? parseIdleExitMs(process.argv) : 0;

// Background watcher for active Antigravity conversation mtimes (sleep in standalone when UI idle >60s)
const watchTimer = setInterval(() => {
  if (FORCE_STANDALONE && Date.now() - lastApiPollMs > 60_000) return;
  try {
    coreMod.pollActiveAntigravityFiles(activeConvHint);
  } catch {
    // ignore transient FS race
  }
}, 500);
watchTimer.unref?.();

// Background 4s non-blocking refresh of external DSH & Codex sessions (paused when UI idle >60s)
const extTimer = setInterval(() => {
  if (Date.now() - lastApiPollMs > 60_000) return;
  getCore().then((c) => c.refreshExternalSessionsAsync?.()).catch(() => {});
}, 4000);
extTimer.unref?.();
setTimeout(() => coreMod.refreshExternalSessionsAsync?.(), 80).unref?.();

// Optional read-only local OTLP HTTP/JSON listener (127.0.0.1:4318)
function startOptionalOtlpReceiver() {
  if (process.argv.includes('--no-otlp') || !otlpStatus.port) return;
  try {
    const srv = createServer((req, res) => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'agent-pulse-otlp', count: coreMod.otlpRecords.length }));
        return;
      }
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total <= 2 * 1024 * 1024) chunks.push(c);
      });
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          ingestOtlpPayload(body);
        } catch {
          // ignore non-json
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    srv.on('error', () => {
      otlpStatus.listening = false;
    });
    srv.listen(otlpStatus.port, '127.0.0.1', () => {
      otlpStatus.listening = true;
    });
    srv.unref?.();
  } catch {
    otlpStatus.listening = false;
  }
}

function attrMapOf(attrs) {
  const out = {};
  if (!Array.isArray(attrs)) return out;
  for (const a of attrs) {
    if (!a?.key || !a?.value) continue;
    const v = a.value;
    out[a.key] = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? null;
  }
  return out;
}

function ingestOtlpPayload(body) {
  const now = Date.now();
  const records = coreMod.otlpRecords;
  if (Array.isArray(body?.resourceSpans)) {
    for (const rs of body.resourceSpans) {
      const svc = attrMapOf(rs?.resource?.attributes)['service.name'] || 'otel-agent';
      for (const ss of rs?.scopeSpans || []) {
        for (const sp of ss?.spans || []) {
          const a = attrMapOf(sp?.attributes);
          const t0 = sp.startTimeUnixNano ? Number(BigInt(sp.startTimeUnixNano) / 1000000n) : now;
          const t1 = sp.endTimeUnixNano ? Number(BigInt(sp.endTimeUnixNano) / 1000000n) : now;
          const durMs = Math.max(0, t1 - t0);
          const outTok = Number(a['gen_ai.usage.output_tokens'] || a['llm.usage.completion_tokens'] || 0);
          const ttftSec = Number(a['gen_ai.server.time_to_first_token'] || (a['ttft_ms'] || 0) / 1000 || 0);
          if (outTok > 0 || sp.name?.includes('llm') || sp.name?.includes('chat')) {
            records.push({
              ts: t1,
              service: String(svc),
              name: String(sp.name || 'llm_span'),
              model: String(a['gen_ai.request.model'] || a['model'] || ''),
              durationMs: durMs,
              ttftMs: ttftSec > 0 ? Math.round(ttftSec * 1000) : null,
              inputTokens: Number(a['gen_ai.usage.input_tokens'] || 0),
              outputTokens: outTok,
              tps: durMs > 50 && outTok > 0 ? outTok / (durMs / 1000) : null,
            });
          }
        }
      }
    }
  }
  while (records.length > 200) records.shift();
  otlpStatus.receivedCount = records.length;
}

startOptionalOtlpReceiver();

async function start() {
  const forceStandalone = FORCE_STANDALONE;
  if (!forceStandalone) {
    try {
      const { SidecarApp, Response } = await import('sidecar_sdk');
      const app = new SidecarApp();

      const jsonNoStore = (obj) =>
        new Response(JSON.stringify(obj), {
          contentType: 'application/json; charset=utf-8',
          headers: NO_STORE_HEADERS,
        });

      app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'));
      for (const [route, [file, contentType]] of Object.entries(STATIC_FILES)) {
        app.api(route, () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType, headers: NO_STORE_HEADERS }), 'GET');
      }
      app.api('/api/snapshot', async (data) => {
        const wasIdle = Date.now() - lastApiPollMs > 10_000;
        lastApiPollMs = Date.now();
        const c = await getCore();
        if (wasIdle) c.refreshExternalSessionsAsync?.();
        const conv = data?.conversationId || app.config?.conversationId || '';
        if (conv) activeConvHint = conv;
        otlpStatus.receivedCount = c.otlpRecords.length;
        const lite = data?.lite === '1' || data?.lite === 'true';
        const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : '';
        const ifNoneMatch = typeof data?.etag === 'string' ? data.etag : '';
        return jsonNoStore(
          c.buildFullSnapshot({
            conversationId: conv,
            otlpStatus,
            nonBlocking: true,
            lite,
            sessionId,
            ifNoneMatch,
          })
        );
      }, 'GET');

      app.run();
      return;
    } catch (err) {
      if (!forceStandalone && process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
        console.error('[agent-pulse] Failed to load sidecar_sdk:', err);
        process.exit(1);
      }
    }
  }

  const port = Number(process.env.PORT || 4789);
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (u.pathname === '/' || u.pathname === '/index.html') {
      lastApiPollMs = Date.now();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(readFileSync(join(__dirname, 'index.html'), 'utf-8'));
      return;
    }
    if (u.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE_HEADERS });
      res.end('/* standalone preload stub */');
      return;
    }
    if (STATIC_FILES[u.pathname]) {
      const [file, contentType] = STATIC_FILES[u.pathname];
      res.writeHead(200, { 'Content-Type': contentType, ...NO_STORE_HEADERS });
      res.end(readFileSync(join(__dirname, file), 'utf-8'));
      return;
    }
    if (u.pathname === '/api/snapshot') {
      const wasIdle = Date.now() - lastApiPollMs > 10_000;
      lastApiPollMs = Date.now();
      const c = await getCore();
      if (wasIdle) c.refreshExternalSessionsAsync?.();
      const conv = u.searchParams.get('conversationId') || '';
      if (conv) activeConvHint = conv;
      otlpStatus.receivedCount = c.otlpRecords.length;
      const lite = u.searchParams.get('lite') === '1' || u.searchParams.get('lite') === 'true';
      const sessionId = u.searchParams.get('sessionId') || '';
      const ifNoneMatch = u.searchParams.get('etag') || '';
      const snap = c.buildFullSnapshot({
        conversationId: conv,
        otlpStatus,
        nonBlocking: true,
        lite,
        sessionId,
        ifNoneMatch,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE_HEADERS });
      res.end(JSON.stringify(snap));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  let idleExitTimer = null;
  let shuttingDown = false;
  const shutdown = (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(watchTimer);
    clearInterval(extTimer);
    if (idleExitTimer) clearInterval(idleExitTimer);
    console.log(`[Agent Pulse] Stopping standalone server (${reason})`);
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref?.();
  };

  if (IDLE_EXIT_MS > 0) {
    const checkMs = Math.min(15_000, Math.max(1_000, Math.floor(IDLE_EXIT_MS / 4)));
    idleExitTimer = setInterval(() => {
      if (Date.now() - lastApiPollMs >= IDLE_EXIT_MS) {
        shutdown(`idle for ${Math.round(IDLE_EXIT_MS / 1000)}s`);
      }
    }, checkMs);
    idleExitTimer.unref?.();
  }

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  srv.listen(port, '127.0.0.1', () => {
    const suffix = IDLE_EXIT_MS > 0 ? ` (idle-exit: ${Math.round(IDLE_EXIT_MS / 1000)}s)` : '';
    console.log(`[Agent Pulse] Standalone UI running at http://127.0.0.1:${port}${suffix}`);
  });
}

start();
