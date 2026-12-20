(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);

  const state = {
    snap: null,
    selectedSessionId: null,
    followWindow: true,
    agentFilter: 'all',
    activeTab: 'session',
    chartWindow: 12,
    stepLimit: 50,
    slowOnly: false,
    selectedStepIdx: null,
    lastDetailKey: '',
    lastChartKey: '',
    seenUiVersion: null,
    etag: '',
    stepsCache: new Map(),
  };

  // Closed/collapsed sidecar iframes stay alive at 0x0 with document.hidden === false
  const isHidden = () =>
    document.hidden || window.innerWidth === 0 || window.innerHeight === 0;
  let pollTimer = 0;
  let pollInFlight = false;
  let forceNextPoll = false;
  let wasHidden = isHidden();

  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #0d1117)';
    document.documentElement.appendChild(probe);
    const col = getComputedStyle(probe).color;
    probe.remove();
    const nums = (col.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = col.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const next = lum > 0.55 ? 'light' : 'dark';
      if (document.documentElement.dataset.theme !== next) {
        document.documentElement.dataset.theme = next;
        state.lastChartKey = '';
      }
    }
  }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const fmtMs = (ms) => {
    if (ms == null || !Number.isFinite(ms)) return '—';
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
  };

  const fmtSecShort = (ms) => {
    if (ms == null || !Number.isFinite(ms)) return '—';
    if (ms >= 10_000) return `${(ms / 1000).toFixed(0)}s`;
    if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
    return `${Math.round(ms)}ms`;
  };

  const fmtTps = (tps) => (tps == null || !Number.isFinite(tps) ? '—' : tps.toFixed(1));
  const fmtTok = (n) => {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(v);
  };

  const fmtClock = (ms) => {
    if (!ms) return '';
    return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };

  const fmtDate = (ms) => {
    if (!ms) return '';
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const fmtDateTime = (ms) => (ms ? `${fmtDate(ms)} ${fmtClock(ms)}` : '');

  const TTFT_WARN_MS = 4000;
  const TTFT_SLOW_MS = 8000;
  const ttftClass = (ms) => {
    if (ms == null) return '';
    if (ms <= TTFT_WARN_MS) return 'good';
    if (ms <= TTFT_SLOW_MS) return 'warn';
    return 'slow';
  };

  const modeLabel = (mode) => {
    if (mode === 'measured_chunk') return '实测首包';
    if (mode === 'measured_block') return '实测首块';
    if (mode === 'est') return '回归拆解';
    return '采集中';
  };

  const currentHostConv = () => window.sidecar?.conversationId || params.get('conversationId') || '';

  async function fetchSnapshot(force = false) {
    const conv = currentHostConv();
    const qs = new URLSearchParams({ lite: '1' });
    if (conv) qs.set('conversationId', conv);
    if (!state.followWindow && state.selectedSessionId) {
      qs.set('sessionId', state.selectedSessionId);
    }
    if (!force && state.etag) qs.set('etag', state.etag);
    const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fetcher(`/api/snapshot?${qs.toString()}`, {
      method: 'GET',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // Tabs
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      document.querySelectorAll('.tab').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      document.querySelectorAll('.panel').forEach((p) => {
        p.classList.toggle('active', p.id === `panel-${state.activeTab}`);
      });
      state.lastChartKey = '';
      state.lastDetailKey = '';
      render();
    });
  });

  // Session selector
  $('session-select').addEventListener('change', (e) => {
    state.selectedSessionId = e.target.value;
    state.followWindow = state.selectedSessionId === state.snap?.currentSessionId;
    state.stepLimit = 50;
    state.selectedStepIdx = null;
    state.lastChartKey = '';
    state.lastDetailKey = '';
    $('follow-current-btn').classList.toggle('on', state.followWindow);
    const cur = activeSession();
    render();
    if (cur && !Array.isArray(cur.steps)) requestImmediatePoll();
  });

  $('follow-current-btn').addEventListener('click', () => {
    state.followWindow = true;
    state.stepLimit = 50;
    if (state.snap?.currentSessionId) state.selectedSessionId = state.snap.currentSessionId;
    state.lastChartKey = '';
    state.lastDetailKey = '';
    $('follow-current-btn').classList.add('on');
    const cur = activeSession();
    render();
    if (cur && !Array.isArray(cur.steps)) requestImmediatePoll();
  });

  // Chart window segmented control (12 / 24 / 40)
  $('chart-window-group').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg');
    if (!btn) return;
    state.chartWindow = Number(btn.dataset.win) || 12;
    document.querySelectorAll('#chart-window-group .seg').forEach((b) => b.classList.toggle('on', b === btn));
    state.lastChartKey = '';
    render();
  });

  // Slow TTFT filter & pagination
  $('slow-filter-btn').addEventListener('click', () => {
    state.slowOnly = !state.slowOnly;
    state.stepLimit = 50;
    state.lastDetailKey = '';
    $('slow-filter-btn').classList.toggle('on', state.slowOnly);
    render();
  });

  $('load-more-btn').addEventListener('click', () => {
    state.stepLimit += 50;
    state.lastDetailKey = '';
    render();
  });

  $('load-all-btn').addEventListener('click', () => {
    state.stepLimit = 10_000;
    state.lastDetailKey = '';
    render();
  });

  // Agent filter pills
  $('agent-filter').addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    state.agentFilter = btn.dataset.agent || 'all';
    document.querySelectorAll('#agent-filter .pill').forEach((p) => p.classList.toggle('active', p === btn));
    renderAgentsTab();
  });

  // Redraw SVG cleanly on panel resize (guarantees crisp 1:1 aspect ratio!)
  let lastWrapWidth = 0;
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect?.width || 0);
      if (w > 0 && Math.abs(w - lastWrapWidth) >= 4) {
        lastWrapWidth = w;
        state.lastChartKey = '';
        const cur = activeSession();
        if (cur && state.activeTab === 'session') renderTrendChart(cur);
      }
    }).observe($('chart-wrap'));
  }

  function activeSession() {
    const sessions = state.snap?.sessions || [];
    if (!sessions.length) return null;
    if (state.followWindow && state.snap.currentSessionId) {
      const hit = sessions.find((s) => s.id === state.snap.currentSessionId);
      if (hit) {
        state.selectedSessionId = hit.id;
        return hit;
      }
    }
    if (state.selectedSessionId) {
      const hit = sessions.find((s) => s.id === state.selectedSessionId);
      if (hit) return hit;
    }
    state.selectedSessionId = sessions[0].id;
    return sessions[0];
  }

  function render() {
    if (!state.snap) return;
    const activeAgents = (state.snap.agents || []).filter((a) => a.sessionCount > 0).length;
    $('agent-count').textContent = String(activeAgents);

    const cur = activeSession();
    updateTopLiveBadge(cur);
    renderSessionDropdown(cur);

    if (state.activeTab === 'session') {
      renderSessionDetail(cur);
    } else if (state.activeTab === 'agents') {
      renderAgentsTab();
    } else if (state.activeTab === 'guide') {
      renderGuideTab();
    }
  }

  function updateTopLiveBadge(cur) {
    const pill = $('live-pill');
    const txt = $('live-text');
    const banner = $('inflight-banner');
    if (cur?.inFlight?.active) {
      const elapsed = ((Date.now() - cur.inFlight.startedAtMs) / 1000).toFixed(1);
      pill.className = 'live-pill busy';
      txt.textContent = `生成中 ${elapsed}s`;
      banner.classList.remove('hidden');
      $('inflight-timer').textContent = `${elapsed}s`;
      $('inflight-sub').textContent = `${cur.model || cur.agentLabel} · 实时计时中`;
    } else {
      pill.className = 'live-pill idle';
      txt.textContent = '实时监听';
      banner.classList.add('hidden');
    }
  }

  setInterval(() => {
    if (isHidden()) return;
    const cur = activeSession();
    if (cur?.inFlight?.active) updateTopLiveBadge(cur);
  }, 250);

  function renderSessionDropdown(cur) {
    const sel = $('session-select');
    const sessions = state.snap?.sessions || [];
    const sig = sessions.map((s) => `${s.id}:${s.summary.stepCount}:${cur?.id === s.id ? 1 : 0}`).join('|');
    if (sel.dataset.sig === sig) return;
    sel.dataset.sig = sig;
    sel.innerHTML = sessions
      .map((s) => {
        const tag = s.id === state.snap.currentSessionId ? '★ ' : '';
        const label = `${tag}[${s.agentLabel}] ${s.title.slice(0, 40)} (${s.summary.stepCount}步)`;
        return `<option value="${esc(s.id)}"${cur && s.id === cur.id ? ' selected' : ''}>${esc(label)}</option>`;
      })
      .join('');
  }

  function renderSessionDetail(cur) {
    if (!cur) {
      $('steps-list').innerHTML = '<div class="empty-msg">暂未发现本地会话记录，发送一条消息即可开始监控。</div>';
      $('steps-pager').classList.add('hidden');
      return;
    }
    const sum = cur.summary;
    const stepsReady = Array.isArray(cur.steps);
    const latest = stepsReady && cur.steps.length ? cur.steps[cur.steps.length - 1] : null;

    // KPI 1: TTFT
    const health = ttftClass(sum.latestTtftMs);
    $('card-ttft').className = `kpi-card ${health}`;
    $('kpi-ttft-badge').textContent = modeLabel(sum.latestTtftMode);
    $('kpi-ttft-badge').className = `mode-badge ${sum.latestTtftMode.startsWith('measured') ? 'emerald' : 'amber'}`;
    $('kpi-ttft-val').textContent = fmtMs(sum.latestTtftMs);
    $('kpi-ttft-sub').textContent = `P50: ${fmtMs(sum.ttft.p50)} · P95: ${fmtMs(sum.ttft.p95)}`;

    // KPI 2: TPS
    const primaryTps = sum.latestTpsDecode ?? sum.latestTpsEffective;
    $('kpi-tps-val').textContent = primaryTps != null ? fmtTps(primaryTps) : '—';
    $('kpi-tps-sub').textContent = `有效: ${fmtTps(sum.latestTpsEffective)} · P50: ${fmtTps(sum.tpsDecode.p50 ?? sum.tpsEffective.p50)}`;

    // KPI 3: Latency
    $('kpi-prec-badge').textContent = latest?.preciseTiming ? '毫秒级' : '实测';
    $('kpi-lat-val').textContent = fmtMs(sum.latestDurationMs);
    $('kpi-lat-sub').textContent = `共 ${sum.stepCount} 步 · P50: ${fmtMs(sum.latency.p50)}`;

    // KPI 4: Total Prompt Input + Cache Split (Crystal clear!)
    const hitPct = Math.round((sum.latestCacheHitRate || 0) * 100);
    const cacheRead = sum.latestCacheReadTokens ?? latest?.cacheTokens ?? 0;
    const uncachedIn = sum.latestInputUncachedTokens ?? latest?.inputTokens ?? 0;
    $('kpi-cache-badge').textContent = `${hitPct}% 缓存命中`;
    $('kpi-ctx-val').textContent = fmtTok(sum.latestContextTokens);
    $('kpi-cache-bar').style.width = `${Math.min(100, Math.max(0, hitPct))}%`;
    $('kpi-ctx-sub').textContent = `缓存读 ${fmtTok(cacheRead)} · 新增 ${fmtTok(uncachedIn)} · 累计出 ${fmtTok(sum.totalOutputTokens)}`;

    $('method-hint').textContent = `${cur.model} · ${cur.ttftMethodology}`;

    if (!stepsReady) {
      $('chart-hover').textContent = '正在按需加载该会话的趋势明细…';
      $('steps-list').innerHTML = '<div class="empty-msg">正在按需加载该会话的步骤明细…</div>';
      $('steps-pager').classList.add('hidden');
      return;
    }

    renderTrendChart(cur);
    renderStepsList(cur);
  }

  // Smooth cubic bezier path through points
  function smoothPath(pts) {
    if (!pts.length) return '';
    if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const cx = ((p0.x + p1.x) / 2).toFixed(1);
      d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
  }

  function renderTrendChart(cur) {
    const wrap = $('chart-wrap');
    const svg = $('trend-svg');
    const W = Math.max(280, Math.round(wrap.clientWidth || 440));
    const H = 162;

    // Filter to steps that have valid TTFT or TPS so no blank gaps appear
    const timedSteps = cur.steps.filter((s) => s.ttftMs != null || s.tpsDecode != null || s.tpsEffective != null);
    const steps = timedSteps.slice(-state.chartWindow);

    const chartKey = `${cur.id}:${cur.steps.length}:${cur.updatedAtMs}:${state.chartWindow}:${W}:${document.documentElement.dataset.theme || ''}`;
    if (state.lastChartKey === chartKey) return;
    state.lastChartKey = chartKey;

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    if (!steps.length) {
      svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="11.5" fill="currentColor" fill-opacity="0.45">等待首个完成步骤后绘制趋势图…</text>`;
      return;
    }

    const padL = 34; // Left axis: TTFT (s)
    const padR = 36; // Right axis: TPS (tok/s)
    const padT = 16;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    // Pure auto-scaling 1-2-5 nice upper bounds (never clips any bar!)
    function niceAxisCeiling(maxVal, minFloor) {
      const target = Math.max(minFloor, maxVal * 1.06);
      const exp = Math.pow(10, Math.floor(Math.log10(target)));
      const norm = target / exp;
      const niceSteps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
      const mult = niceSteps.find((s) => s >= norm) || 10;
      return mult * exp;
    }

    const rawMaxTtftSec = Math.max(0.5, ...steps.map((s) => (s.ttftMs || 0) / 1000));
    const maxTtftAxis = niceAxisCeiling(rawMaxTtftSec, 1) * 1000;

    const warnTtftMs = TTFT_WARN_MS;
    const slowTtftMs = TTFT_SLOW_MS;

    const rawMaxTps = Math.max(10, ...steps.map((s) => s.tpsDecode ?? s.tpsEffective ?? 0));
    const maxTpsAxis = niceAxisCeiling(rawMaxTps, 20);

    const slotW = plotW / steps.length;
    const barW = Math.min(24, Math.max(6, slotW * 0.46));

    // Defs for subtle gradients
    const defs = `
      <defs>
        <linearGradient id="apBarBlue" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#60a5fa" stop-opacity="0.92"/>
          <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.32"/>
        </linearGradient>
        <linearGradient id="apBarAmber" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#fbbf24" stop-opacity="0.95"/>
          <stop offset="100%" stop-color="#f59e0b" stop-opacity="0.35"/>
        </linearGradient>
        <linearGradient id="apBarRose" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#fb7185" stop-opacity="0.95"/>
          <stop offset="100%" stop-color="#f43f5e" stop-opacity="0.38"/>
        </linearGradient>
        <linearGradient id="apTpsArea" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#10b981" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="#10b981" stop-opacity="0.0"/>
        </linearGradient>
      </defs>`;

    // Gridlines + Left (TTFT) & Right (TPS) Y-axis labels
    const ticks = [0, 0.5, 1];
    const gridHtml = ticks.map((f) => {
      const y = (padT + plotH * (1 - f)).toFixed(1);
      const ttftLabel = f === 0 ? '0s' : fmtSecShort(maxTtftAxis * f);
      const tpsLabel = `${Math.round(maxTpsAxis * f)}`;
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="currentColor" stroke-opacity="${f === 0 ? 0.16 : 0.08}" stroke-dasharray="${f === 0 ? 'none' : '3,3'}"/>
        <text x="${padL - 5}" y="${Number(y) + 3.5}" text-anchor="end" font-size="9.5" fill="currentColor" fill-opacity="0.48">${ttftLabel}</text>
        <text x="${W - padR + 5}" y="${Number(y) + 3.5}" text-anchor="start" font-size="9.5" fill="#10b981" fill-opacity="0.78">${tpsLabel}</text>`;
    }).join('');

    let barsHtml = '';
    let hitOverlays = '';
    const linePts = [];
    const labelEvery = steps.length > 24 ? 3 : steps.length > 15 ? 2 : 1;

    steps.forEach((s, idx) => {
      const cx = padL + slotW * idx + slotW / 2;
      const x = cx - barW / 2;
      const ttft = s.ttftMs || 0;
      const barH = ttft > 0 ? Math.max(3, (ttft / maxTtftAxis) * plotH) : 0;
      const barY = padT + plotH - barH;

      const fillUrl = ttft > slowTtftMs ? 'url(#apBarRose)' : ttft > warnTtftMs ? 'url(#apBarAmber)' : 'url(#apBarBlue)';

      barsHtml += `
        <g class="bar-vis" data-pos="${idx}">
          <rect class="hover-band" x="${(cx - slotW / 2 + 1).toFixed(1)}" y="${padT - 4}" width="${Math.max(2, slotW - 2).toFixed(1)}" height="${plotH + 4}" rx="4" fill="currentColor" fill-opacity="0"/>
          ${barH > 0 ? `<rect x="${x.toFixed(1)}" y="${barY.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3.5" fill="${fillUrl}"/>` : ''}
          ${idx % labelEvery === 0 || idx === steps.length - 1 ? `<text x="${cx.toFixed(1)}" y="${H - 5}" text-anchor="middle" font-size="9.5" fill="currentColor" fill-opacity="0.55">#${s.index}</text>` : ''}
        </g>`;

      const tps = s.tpsDecode ?? s.tpsEffective;
      if (tps != null && Number.isFinite(tps)) {
        const clampedTps = Math.min(maxTpsAxis, tps);
        const yTps = padT + plotH - (clampedTps / maxTpsAxis) * plotH;
        linePts.push({ x: cx, y: yTps, tps, idx });
      }

      hitOverlays += `<rect class="hit-col" data-pos="${idx}" x="${(cx - slotW / 2).toFixed(1)}" y="${padT - 6}" width="${slotW.toFixed(1)}" height="${plotH + padB}" fill="transparent" style="cursor:pointer"/>`;
    });

    const curvePath = smoothPath(linePts);
    const areaPath = linePts.length >= 2
      ? `${curvePath} L ${linePts[linePts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${linePts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : '';

    const dotsHtml = linePts.map((p) =>
      `<circle class="tps-dot" data-pos="${p.idx}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.3" fill="#10b981" stroke="var(--ap-bg)" stroke-width="1.6"/>`
    ).join('');

    svg.innerHTML =
      defs +
      gridHtml +
      barsHtml +
      (areaPath ? `<path d="${areaPath}" fill="url(#apTpsArea)"/>` : '') +
      (curvePath ? `<path d="${curvePath}" fill="none" stroke="#10b981" stroke-width="2" stroke-linecap="round"/>` : '') +
      dotsHtml +
      hitOverlays;

    const showStepInfo = (pos, scrollRow = false) => {
      const s = steps[pos];
      if (!s) return;
      svg.querySelectorAll('.hover-band').forEach((el, i) => {
        el.setAttribute('fill-opacity', i === pos ? '0.07' : '0');
      });
      const hit = Math.round((s.cacheHitRate || 0) * 100);
      $('chart-hover').textContent =
        `#${s.index} (${fmtDateTime(s.timestampMs)}) · 首字 ${fmtMs(s.ttftMs)} (${modeLabel(s.ttftMode)}) · 总耗时 ${fmtMs(s.durationMs)} · 解码 ${fmtTps(s.tpsDecode ?? s.tpsEffective)} tok/s · 输入 ${fmtTok(s.contextTokens)} (缓${hit}%) · 输出 ${fmtTok(s.outputTokens)}`;
      if (scrollRow) {
        state.selectedStepIdx = s.index;
        document.querySelectorAll('.step-row').forEach((r) => {
          r.classList.toggle('selected', Number(r.dataset.idx) === s.index);
        });
        const rowEl = document.querySelector(`.step-row[data-idx="${s.index}"]`);
        rowEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    };

    svg.querySelectorAll('.hit-col').forEach((col) => {
      const pos = Number(col.dataset.pos);
      col.addEventListener('mouseenter', () => showStepInfo(pos, false));
      col.addEventListener('click', () => showStepInfo(pos, true));
    });

    // Default bottom caption to newest step
    showStepInfo(steps.length - 1, false);
  }

  function renderStepsList(cur) {
    const allRev = [...cur.steps].reverse();
    const filtered = state.slowOnly ? allRev.filter((s) => (s.ttftMs || 0) >= 8000) : allRev;
    const totalCount = filtered.length;
    const shown = filtered.slice(0, state.stepLimit);

    $('steps-title').textContent = state.slowOnly
      ? `慢首字步骤 (${totalCount} / 共 ${cur.steps.length} 步)`
      : `每步推理明细 (共 ${cur.steps.length} 步)`;

    const detailKey = `${cur.id}:${cur.steps.length}:${cur.updatedAtMs}:${state.stepLimit}:${state.slowOnly}`;
    if (state.lastDetailKey === detailKey) return;
    state.lastDetailKey = detailKey;

    if (!shown.length) {
      $('steps-list').innerHTML = `<div class="empty-msg">${state.slowOnly ? '当前会话没有首字超过 8 秒的慢步骤 🎉' : '暂无步骤记录'}</div>`;
      $('steps-pager').classList.add('hidden');
      return;
    }

    $('steps-list').innerHTML = shown
      .map((s) => {
        const cls = ttftClass(s.ttftMs);
        const hit = Math.round((s.cacheHitRate || 0) * 100);
        const tpsMain = s.tpsDecode != null ? `解码 ${fmtTps(s.tpsDecode)} t/s` : `有效 ${fmtTps(s.tpsEffective)} t/s`;
        const tpsSub = s.tpsDecode != null && s.tpsEffective != null ? `有效 ${fmtTps(s.tpsEffective)} t/s` : '';
        const selCls = state.selectedStepIdx === s.index ? ' selected' : '';
        return `
          <div class="step-row${selCls}" data-idx="${s.index}">
            <div class="step-top">
              <span class="step-idx">#${s.index} ${s.toolSummary ? `· ${esc(s.toolSummary.slice(0, 38))}` : '· 文本回复'}</span>
              <span class="step-time">${esc(fmtClock(s.timestampMs))}</span>
            </div>
            <div class="step-preview">${esc(s.preview)}</div>
            <div class="step-metrics">
              <span class="chip ttft-${cls || 'muted'}">首字 ${fmtMs(s.ttftMs)}</span>
              <span class="chip">耗时 ${fmtMs(s.durationMs)}</span>
              <span class="chip tps">${tpsMain}</span>
              ${tpsSub ? `<span class="chip muted">${tpsSub}</span>` : ''}
              <span class="chip muted" title="本步发给模型的总输入 Token = 缓存读取 ${fmtTok(s.cacheTokens)} + 新增 ${fmtTok(s.inputTokens)}">输入 ${fmtTok(s.contextTokens)} (缓${hit}%)</span>
              <span class="chip muted">输出 ${s.tokensEstimated ? '~' : ''}${fmtTok(s.outputTokens)}</span>
              <span class="step-date">${esc(fmtDate(s.timestampMs))}</span>
            </div>
          </div>`;
      })
      .join('');

    const pager = $('steps-pager');
    if (totalCount > shown.length) {
      pager.classList.remove('hidden');
      const rem = totalCount - shown.length;
      $('load-more-btn').textContent = `加载更多 (+${Math.min(50, rem)})`;
      $('load-all-btn').textContent = `展开全部 (${totalCount} 步)`;
    } else {
      pager.classList.add('hidden');
    }
  }

  function renderAgentsTab() {
    const agents = state.snap?.agents || [];
    $('agent-cards').innerHTML = agents
      .map((a) => {
        if (!a.sessionCount) {
          return `
            <div class="agent-card" style="opacity:0.6">
              <div class="agent-card-top">
                <span class="agent-name">${esc(a.label)}</span>
                <span class="mode-badge">未检测到本地会话</span>
              </div>
            </div>`;
        }
        return `
          <div class="agent-card">
            <div class="agent-card-top">
              <span class="agent-name">${esc(a.label)}</span>
              <span class="mode-badge cyan">${a.sessionCount} 会话 · ${a.stepCount} 步</span>
            </div>
            <div class="agent-stats">
              <div class="stat-cell"><span class="stat-k">P50 首字</span><span class="stat-v">${fmtMs(a.ttftP50)}</span></div>
              <div class="stat-cell"><span class="stat-k">P50 解码TPS</span><span class="stat-v">${fmtTps(a.tpsDecodeP50 ?? a.tpsEffectiveP50)}</span></div>
              <div class="stat-cell"><span class="stat-k">P50 有效TPS</span><span class="stat-v">${fmtTps(a.tpsEffectiveP50)}</span></div>
              <div class="stat-cell"><span class="stat-k">缓存命中</span><span class="stat-v">${(a.overallCacheHitRate * 100).toFixed(0)}%</span></div>
            </div>
          </div>`;
      })
      .join('');

    const filtered = (state.snap?.sessions || []).filter(
      (s) => state.agentFilter === 'all' || s.agent === state.agentFilter
    );
    $('all-sessions-list').innerHTML = filtered.length
      ? filtered
          .map(
            (s) => `
          <div class="session-item" data-sid="${esc(s.id)}">
            <div class="step-top">
              <span class="step-idx">[${esc(s.agentLabel)}] ${esc(s.title.slice(0, 44))}</span>
              <span class="step-time">${esc(fmtDateTime(s.updatedAtMs))}</span>
            </div>
            <div class="step-metrics">
              <span class="chip">P50 首字 ${fmtMs(s.summary.ttft.p50)}</span>
              <span class="chip tps">P50 TPS ${fmtTps(s.summary.tpsDecode.p50 ?? s.summary.tpsEffective.p50)}</span>
              <span class="chip muted">${s.summary.stepCount} 步 · 累计输出 ${fmtTok(s.summary.totalOutputTokens)}</span>
            </div>
          </div>`
          )
          .join('')
      : '<div class="empty-msg">该分类下暂无本地会话日志</div>';

    $('all-sessions-list').querySelectorAll('.session-item').forEach((el) => {
      el.addEventListener('click', () => {
        state.selectedSessionId = el.dataset.sid;
        state.followWindow = false;
        state.stepLimit = 50;
        state.lastChartKey = '';
        state.lastDetailKey = '';
        $('follow-current-btn').classList.remove('on');
        document.querySelector('.tab[data-tab="session"]').click();
        const cur = activeSession();
        if (cur && !Array.isArray(cur.steps)) requestImmediatePoll();
      });
    });
  }

  function renderGuideTab() {
    const otlp = state.snap?.otlp;
    const badge = $('otlp-badge');
    if (otlp?.listening) {
      badge.textContent = `:4318 监听中 (${otlp.receivedCount} 条)`;
      badge.className = 'mode-badge emerald';
    } else {
      badge.textContent = '端口未启用 / 被占用';
      badge.className = 'mode-badge';
    }

    const evs = state.snap?.otlpRecent || [];
    $('otlp-events').innerHTML = evs.length
      ? evs
          .slice(0, 8)
          .map(
            (e) =>
              `<div class="step-row"><div class="step-top"><span class="step-idx">[OTLP] ${esc(e.service)} · ${esc(e.model || e.name)}</span><span class="step-time">${fmtClock(e.ts)}</span></div><div class="step-metrics"><span class="chip">首字 ${fmtMs(e.ttftMs)}</span><span class="chip tps">TPS ${fmtTps(e.tps)}</span><span class="chip muted">耗时 ${fmtMs(e.durationMs)}</span></div></div>`
          )
          .join('')
      : '';
  }

  function hydrateStepsCache(snap) {
    if (!snap?.sessions) return;
    for (const s of snap.sessions) {
      if (Array.isArray(s.steps)) {
        state.stepsCache.set(s.id, { updatedAtMs: s.updatedAtMs, steps: s.steps });
        if (state.stepsCache.size > 20) {
          const oldest = state.stepsCache.keys().next().value;
          if (oldest && oldest !== s.id) state.stepsCache.delete(oldest);
        }
      } else {
        const cached = state.stepsCache.get(s.id);
        if (cached && cached.updatedAtMs === s.updatedAtMs) {
          s.steps = cached.steps;
          s.stepsOmitted = false;
        }
      }
    }
  }

  function schedulePoll(delayMs) {
    clearTimeout(pollTimer);
    pollTimer = 0;
    if (isHidden()) {
      wasHidden = true;
      return;
    }
    pollTimer = setTimeout(pollLoop, delayMs);
  }

  function requestImmediatePoll() {
    forceNextPoll = true;
    state.etag = '';
    if (!pollInFlight && !isHidden()) schedulePoll(0);
  }

  function wakeIfVisible() {
    if (isHidden()) {
      wasHidden = true;
      clearTimeout(pollTimer);
      pollTimer = 0;
      return;
    }
    if (wasHidden) {
      wasHidden = false;
      state.lastChartKey = '';
      if (state.snap) render();
    }
    if (!pollInFlight && !pollTimer) schedulePoll(0);
  }

  document.addEventListener('visibilitychange', wakeIfVisible);
  window.addEventListener('resize', wakeIfVisible);
  window.addEventListener('focus', wakeIfVisible);

  async function pollLoop() {
    clearTimeout(pollTimer);
    pollTimer = 0;
    if (isHidden()) {
      wasHidden = true;
      return;
    }
    if (pollInFlight) return;
    pollInFlight = true;
    const force = forceNextPoll;
    forceNextPoll = false;
    let delayMs = 5000;
    try {
      const nextSnap = await fetchSnapshot(force);
      if (state.seenUiVersion && nextSnap.uiVersion && state.seenUiVersion !== nextSnap.uiVersion) {
        location.reload();
        return;
      }
      if (nextSnap.uiVersion) state.seenUiVersion = nextSnap.uiVersion;
      if (nextSnap.unchanged && state.snap) {
        state.snap.nowMs = nextSnap.nowMs;
        state.snap.otlp = nextSnap.otlp;
        if (nextSnap.currentSessionId && nextSnap.currentSessionId !== state.snap.currentSessionId && state.followWindow) {
          forceNextPoll = true;
          state.etag = '';
        }
        const cur = activeSession();
        updateTopLiveBadge(cur);
        if (state.activeTab === 'guide') renderGuideTab();
        delayMs = cur?.inFlight?.active ? 3000 : 5000;
      } else {
        if (nextSnap.etag) state.etag = nextSnap.etag;
        hydrateStepsCache(nextSnap);
        state.snap = nextSnap;
        render();
        const cur = activeSession();
        delayMs = cur?.inFlight?.active ? 3000 : 5000;
      }
    } catch (err) {
      console.warn('[Agent Pulse] poll error:', err);
      delayMs = 8000;
    } finally {
      pollInFlight = false;
      if (!isHidden()) {
        schedulePoll(forceNextPoll ? 0 : delayMs);
      } else {
        wasHidden = true;
      }
    }
  }

  pollLoop();
})();
