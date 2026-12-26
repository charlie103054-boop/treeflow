'use strict';
// 上方狀態列與統一的卡片狀態圖示：一眼看出哪張卡在跑、卡在哪、等什麼。
(function () {
  let ctx = null;
  let quotaRows = null;
  let quotaAt = 0;
  let loading = false;

  // 同一套圖示用在樹、卡片清單和狀態列。
  const ICONS = {
    running: ['▶', '執行中'],
    queued: ['⋯', '排隊中'],
    quota: ['⏸', '等額度'],
    depends: ['⛓', '等前置卡'],
    review: ['🔍', '等你驗收'],
    stuck: ['✗', '卡住'],
    done: ['✓', '完成'],
    todo: ['○', '待辦'],
    cancelled: ['–', '已取消'],
  };

  function init(c) { ctx = c; }

  function localTime(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const d = new Date(t);
    const pad = n => String(n).padStart(2, '0');
    const sameDay = d.toDateString() === new Date().toDateString();
    return (sameDay ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // 回傳 { key, icon, label, note }，note 是額外說明（例如恢復時間、等哪張卡）。
  function cardState(card, snap = ctx?.state.project) {
    const running = snap?.running?.includes(card.id);
    const queued = snap?.queued?.includes(card.id);
    let key = { 進行中: 'running', 驗收中: 'review', 卡住: 'stuck', 完成: 'done', 已取消: 'cancelled', 等待額度: 'quota' }[card.status] || 'todo';
    let note = '';
    if (running) key = 'running';
    else if (card.status === '等待額度') {
      const until = card.attempts?.at(-1)?.handoff?.until || card.attempts?.at(-1)?.until;
      note = until ? localTime(until) + ' 恢復' : '恢復時間未知';
    } else if (queued || snap?.waiting?.[card.id]) {
      const wait = snap?.waiting?.[card.id] || '';
      const pending = (card.dependsOn || []).filter(id => {
        const dep = snap?.cards?.find(c => c.id === id);
        return dep && dep.status !== '完成';
      });
      if (pending.length) { key = 'depends'; note = '等 ' + pending.join('、'); }
      else { key = 'queued'; note = wait; }
    }
    const handed = !!card.attempts?.at(-1)?.handoff;
    const [icon, label] = ICONS[key];
    return { key, icon, label, note, handed };
  }

  function badge(card, snap) {
    const s = cardState(card, snap);
    return ctx.h('span', { class: 'st-icon st-' + s.key, title: s.label + (s.note ? '：' + s.note : '') + (s.handed ? '（已交接）' : '') },
      s.icon + (s.handed && s.key !== 'done' ? '⇄' : ''));
  }

  async function loadQuota() {
    if (loading || Date.now() - quotaAt < 120000) return;
    loading = true;
    try {
      const rows = await ctx.api('quota:status', false);
      if (Array.isArray(rows)) { quotaRows = rows; quotaAt = Date.now(); }
      const health = await ctx.api('aiHealth:get').catch(() => null);
      if (Array.isArray(health)) ctx.state.aiHealth = health;
    } catch {}
    loading = false;
    document.querySelectorAll('.status-bar .sb-quota').forEach(el => el.replaceWith(quotaChip()));
  }

  function quotaChip() {
    const { h } = ctx;
    const health = ctx.state.aiHealth || [];
    const ready = health.some(x => x.auto && x.ready);
    const absent = p => ready && health.some(x => x.provider === p && !x.usable && !x.lost && x.status !== '滿載');
    const parts = (quotaRows || []).filter(q => !absent(q.provider)).map(q => {
      const hs = health.find(x => x.provider === q.provider);
      if (hs && !hs.usable) return q.provider + ' ' + (hs.needsLogin ? '🔑' : '⏳') + hs.status;
      if (!q.known) return q.provider + ' ?';
      const left = q.today?.left;
      return q.provider + ' ' + (Number.isFinite(left) ? Math.round(left * 10) / 10 + '%' : '?');
    });
    return h('span', { class: 'sb-quota', title: '今天依每日平均還能用的額度（? = 讀不到）\n各家狀態：' + (health.map(x => x.provider + ' ' + x.status).join('、') || '尚未檢查') },
      '今天剩 ' + (parts.length ? parts.join(' · ') : '…'));
  }

  // 方案頁最上方的一行狀態列。每個項目可以點，點了選到那張卡。
  function bar() {
    const { h, state, select } = ctx;
    const snap = state.project;
    if (!snap) return null;
    const groups = { running: [], quota: [], stuck: [], review: [], depends: [], queued: [] };
    for (const card of snap.cards || []) {
      const s = cardState(card, snap);
      if (groups[s.key]) groups[s.key].push(card);
    }
    const order = [['running', '跑'], ['stuck', '卡住'], ['quota', '等額度'], ['review', '等你驗收'], ['depends', '等前置'], ['queued', '排隊']];
    const items = order.filter(([k]) => groups[k].length).map(([k, word]) => {
      const list = groups[k];
      const [icon] = ICONS[k];
      const first = list[0];
      return h('button', { class: 'sb-item st-' + k, title: list.map(c => c.id + ' ' + c.goal).join('\n'),
        onclick: () => select('card', first.id) }, icon + ' ' + word + ' ' + list.length + ' 張');
    });
    const total = (snap.cards || []).filter(c => c.status !== '已取消').length;
    const done = (snap.cards || []).filter(c => c.status === '完成').length;
    loadQuota();
    return h('div', { class: 'status-bar' },
      h('span', { class: 'sb-progress' }, '完成 ' + done + '/' + total),
      items.length ? items : h('span', { class: 'sb-idle' }, '目前沒有卡在跑'),
      quotaChip());
  }

  window.TFStatus = { init, cardState, badge, bar, ICONS, localTime };
})();
