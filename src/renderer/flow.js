// 流程圖（節點式）：每張卡顯示 排隊→改檔→驗收→重做→存版→完成 的節點串，附時間、token、AI、預估剩餘。
// 介面約定（app.js 會呼叫）：window.TFFlow = { init(ctx), onLog(ctx, entry) -> 是否需重畫, renderBoard(ctx) -> 元素, renderCard(ctx, card) -> 元素 }
'use strict';
(function () {
  const NODES = ['排隊', '改檔', '驗收', '重做', '存版', '完成'];
  const STUCK_MS = 3 * 60 * 1000;
  const logs = new Map(); // cardId -> [{ts, time, kind, text}]

  function toTs(t) {
    if (typeof t === 'number') return t;
    const n = new Date(t).getTime();
    return Number.isNaN(n) ? Date.now() : n;
  }
  function addEntry(e) {
    if (!e || !e.cardId) return false;
    let arr = logs.get(e.cardId);
    if (!arr) { arr = []; logs.set(e.cardId, arr); }
    const text = String(e.text || '');
    if (arr.some((x) => x.time === e.time && x.kind === e.kind && x.text === text)) return false;
    arr.push({ ts: toTs(e.time), time: e.time, kind: e.kind, text });
    arr.sort((a, b) => a.ts - b.ts);
    return true;
  }
  function fmtClock(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function fmtDur(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    if (m >= 60) return Math.floor(m / 60) + ' 小時 ' + (m % 60) + ' 分';
    return m > 0 ? m + ' 分 ' + (s % 60) + ' 秒' : s + ' 秒';
  }
  // mk(ctx, 類別, ...子元素)：建立 div
  function mk(ctx, cls, ...kids) {
    const e = ctx.h('div', {}, ...kids);
    if (cls) e.className = cls;
    return e;
  }

  // 由 log 算出每個節點狀態
  function analyze(card) {
    const arr = logs.get(card.id) || [];
    const at = new Array(NODES.length).fill(null); // 進入時間
    const fail = new Array(NODES.length).fill(false);
    let lastIdx = -1, firstRun = null, doneTs = null, stuck = false;
    let usage = null;
    for (const e of arr) {
      let idx = -1;
      if (e.kind === 'info' && e.text.includes('已排入執行佇列')) {
        // 重新排隊＝新的一次執行，只顯示最近這一次
        idx = 0;
        at.fill(null); fail.fill(false);
        lastIdx = -1; firstRun = null; doneTs = null; stuck = false; usage = null;
      }
      else if (e.kind === 'info' && /第\s*(\d+)\s*次執行/.test(e.text)) {
        const n = Number(/第\s*(\d+)\s*次執行/.exec(e.text)[1]);
        idx = n > 1 ? 3 : 1;
        if (n === 1 && firstRun == null) firstRun = e.ts;
        if (n > 1) fail[2] = fail[2]; // 重做代表上次驗收未過
      } else if (e.kind === 'check-ok' || e.kind === 'check-fail') {
        idx = 2;
        fail[2] = e.kind === 'check-fail';
      } else if (e.kind === 'change') idx = 4;
      else if (e.kind === 'done') {
        if (e.text.includes('卡住')) { idx = 5; stuck = true; fail[5] = true; doneTs = e.ts; }
        else if (e.text.includes('完成') || e.text.includes('驗收中')) { idx = 5; stuck = false; fail[5] = false; doneTs = e.ts; }
      } else if (e.kind === 'usage') {
        const m = /輸入\s*([\d,.]+\s*[kKmM]?)\s*[、,，]\s*輸出\s*([\d,.]+\s*[kKmM]?)/.exec(e.text);
        if (m) {
          const num = (s) => {
            s = s.replace(/[\s,]/g, '');
            const mul = /k$/i.test(s) ? 1000 : /m$/i.test(s) ? 1e6 : 1;
            return Math.round(parseFloat(s) * mul) || 0;
          };
          usage = { i: num(m[1]), o: num(m[2]) };
        }
      }
      if (idx >= 0) {
        if (at[idx] == null || idx === 2 || idx === 4 || idx === 5) at[idx] = e.ts;
        lastIdx = idx;
      }
    }
    const lastTs = arr.length ? arr[arr.length - 1].ts : null;
    return { at, fail, lastIdx, firstRun, doneTs, stuck, usage, lastTs };
  }

  function isRunning(ctx, card) {
    const p = ctx.state.project || {};
    return (p.running || []).includes(card.id);
  }
  function isQueued(ctx, card) {
    const p = ctx.state.project || {};
    return (p.queued || []).includes(card.id);
  }

  function estimate(ctx, card, elapsedMs) {
    const cards = (ctx.state.project && ctx.state.project.cards) || [];
    const mins = [];
    for (const c of cards) {
      if (c.id === card.id || c.provider !== card.provider) continue;
      if (!/完成|done/i.test(String(c.status || ''))) continue;
      for (const a of c.attempts || []) {
        if (a && a.type === '執行' && typeof a.minutes === 'number') mins.push(a.minutes);
      }
    }
    if (!mins.length) return '—';
    const avg = mins.reduce((a, b) => a + b, 0) / mins.length;
    const left = avg * 60000 - elapsedMs;
    if (left <= 0) return '即將完成';
    return '約 ' + Math.max(1, Math.round(left / 60000)) + ' 分';
  }

  function nodeStrip(ctx, card, info, running) {
    const strip = mk(ctx, 'tf-flow-strip');
    const finished = info.doneTs != null && !info.fail[5] && info.lastIdx === 5;
    NODES.forEach((name, i) => {
      let cls = 'tf-node';
      const reached = info.at[i] != null;
      if (info.fail[i] && reached) cls += ' fail';
      else if (i === info.lastIdx && running && !finished) cls += ' current';
      else if (reached) cls += ' done';
      else if (i === 3) cls += ' skipped';
      else cls += ' idle';
      let label = name;
      if (i === 5 && info.stuck) label = '卡住';
      else if (i === 5 && card.status === '驗收中') label = '待驗收';
      const box = mk(ctx, cls, mk(ctx, 'tf-node-name', label), mk(ctx, 'tf-node-time', reached ? fmtClock(info.at[i]) : ''));
      if (i > 0) {
        const prevReached = info.at[i - 1] != null;
        strip.appendChild(mk(ctx, 'tf-link' + (reached && prevReached ? ' on' : '')));
      }
      strip.appendChild(box);
    });
    return strip;
  }

  let quotaCache;
  function quotaLine(ctx) {
    const dir = ctx.state.project.dir;
    if (quotaCache?.dir !== dir || Date.now() >= quotaCache.until) {
      const value = ctx.api('quota:status', false).then(rows => ['Claude', 'GPT'].map(provider => {
        const row = rows.find(q => q.provider === provider);
        const left = row?.known ? row.today?.left : null;
        return provider + ' ' + (Number.isFinite(left) ? Math.round(left * 10) / 10 + '%' : '未知');
      }).join(' · ')).catch(() => 'Claude 未知 · GPT 未知');
      quotaCache = { dir, value, until: Date.now() + 300000 };
    }
    const line = mk(ctx, 'tf-flow-quota', '今日剩餘 · 讀取中…');
    quotaCache.value.then(text => { line.textContent = '今日剩餘 · ' + text; });
    return line;
  }

  function header(ctx, card, info, running) {
    const usage = card.usage || {};
    let tin = Number(usage.inputTokens) || 0, tout = Number(usage.outputTokens) || 0;
    if (info.usage && (running || tin + tout === 0)) { tin = info.usage.i; tout = info.usage.o; }
    const fmt = ctx.fmtTokens || ((n) => String(n));
    const elapsed = info.firstRun != null ? (running ? Date.now() : (info.doneTs || info.lastTs || Date.now())) - info.firstRun : null;
    const stale = running && info.lastTs != null && Date.now() - info.lastTs > STUCK_MS;
    const head = mk(ctx, 'tf-flow-head');
    head.appendChild(mk(ctx, 'tf-flow-id', card.id));
    head.appendChild(mk(ctx, 'tf-flow-goal', card.goal || ''));
    let ai = '';
    try { ai = ctx.modelLabel ? ctx.modelLabel(card) : ''; } catch (e) { ai = ''; }
    if (!ai || typeof ai !== 'string') ai = [card.provider, card.model].filter(Boolean).join(' / ');
    head.appendChild(mk(ctx, 'tf-flow-ai', ai));
    head.appendChild(mk(ctx, 'tf-flow-meta', '已用 ' + (elapsed == null ? '—' : fmtDur(elapsed)) + '　預估剩餘 ' + (running && elapsed != null ? estimate(ctx, card, elapsed) : '—')));
    head.appendChild(mk(ctx, 'tf-flow-meta', 'token 輸入 ' + fmt(tin) + '、輸出 ' + fmt(tout)));
    head.appendChild(quotaLine(ctx));
    if (stale) head.appendChild(mk(ctx, 'tf-flow-stuck', '可能卡住'));
    else if (card.status === '等待額度') head.appendChild(mk(ctx, 'tf-flow-meta', window.TFWorkflow?.quotaLabel(card) || card.status));
    else if (isQueued(ctx, card) && !running) head.appendChild(mk(ctx, 'tf-flow-meta', ctx.state.project.waiting?.[card.id] || '排隊中'));
    head.addEventListener('click', () => ctx.select('card', card.id));
    return head;
  }

  function row(ctx, card, compact) {
    const running = isRunning(ctx, card);
    const info = analyze(card);
    const r = mk(ctx, 'tf-flow-row' + (compact ? ' compact' : ''));
    if (!compact) r.appendChild(header(ctx, card, info, running));
    const line = mk(ctx, 'tf-flow-line');
    line.appendChild(nodeStrip(ctx, card, info, running));
    const holder = mk(ctx, 'tf-pv-holder');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    const sync = () => {
      const on = openPreview.has(card.id);
      toggle.className = 'tf-pv-toggle' + (on ? ' on' : '');
      toggle.textContent = on ? '收合預覽' : '預覽';
      holder.textContent = '';
      if (on && window.TFPreview) holder.appendChild(window.TFPreview.panel(ctx, card));
    };
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (openPreview.has(card.id)) openPreview.delete(card.id); else openPreview.add(card.id);
      sync();
    });
    sync();
    line.appendChild(toggle);
    r.appendChild(line);
    r.appendChild(holder);
    return r;
  }

  const openPreview = new Set(); // 已展開預覽面板的卡號（重繪後保持）
  const requested = new Set();
  function loadLogs(ctx, id) {
    if (requested.has(id)) return;
    requested.add(id);
    try {
      const p = ctx.api('card:logs', id);
      Promise.resolve(p).then((list) => {
        if (!Array.isArray(list)) return;
        let changed = false;
        for (const e of list) if (addEntry(Object.assign({ cardId: id }, e))) changed = true;
        if (changed) ctx.render();
      }).catch(() => {});
    } catch (e) { /* ignore */ }
  }

  function typing() {
    const a = document.activeElement;
    if (!a) return false;
    const t = (a.tagName || '').toUpperCase();
    return t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || a.isContentEditable === true;
  }

  window.TFFlow = {
    init(ctx) {
      try { if (window.TFPreview) window.TFPreview.init(ctx); } catch (e) { /* ignore */ }
      const p = (ctx.state && ctx.state.project) || {};
      for (const id of [...(p.running || []), ...(p.queued || [])]) loadLogs(ctx, id);
      setInterval(() => {
        if (ctx.state && ctx.state.sheet && !typing()) ctx.render();
      }, 10000);
    },
    onLog(ctx, entry) {
      if (!addEntry(entry)) return false;
      return true;
    },
    renderBoard(ctx) {
      const wrap = mk(ctx, 'tf-flow-board');
      const p = ctx.state.project || {};
      const cards = (p.cards || []).filter(c => c.status !== '已取消');
      const byId = new Map(cards.map((c) => [c.id, c]));
      const ids = [];
      const push = (id) => { if (byId.has(id) && !ids.includes(id)) ids.push(id); };
      (p.running || []).forEach(push);
      (p.queued || []).forEach(push);
      // 最近執行過的卡：第一次看到時載入它的紀錄
      const lastRun = (c) => { const a = (c.attempts || []).filter((x) => x.time); return a.length ? toTs(a[a.length - 1].time) : 0; };
      cards.filter(lastRun).sort((a, b) => lastRun(b) - lastRun(a)).slice(0, 10).forEach((c) => loadLogs(ctx, c.id));
      [...(p.running || []), ...(p.queued || [])].forEach((id) => loadLogs(ctx, id));
      const recent = [...logs.entries()]
        .filter(([id, a]) => a.length && byId.has(id) && !ids.includes(id))
        .sort((a, b) => b[1][b[1].length - 1].ts - a[1][a[1].length - 1].ts)
        .slice(0, 10);
      recent.forEach(([id]) => ids.push(id));
      if (!ids.length) {
        wrap.appendChild(mk(ctx, 'tf-flow-empty', '目前沒有執行中、排隊中或最近有紀錄的卡。卡片開始執行後，這裡會用節點圖顯示進度。'));
        return wrap;
      }
      for (const id of ids) wrap.appendChild(row(ctx, byId.get(id), false));
      return wrap;
    },
    renderCard(ctx, card) {
      const wrap = mk(ctx, 'tf-flow-board single');
      if (!card) return wrap;
      loadLogs(ctx, card.id);
      wrap.appendChild(row(ctx, card, true));
      return wrap;
    },
  };
})();
