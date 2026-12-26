// 設定裡「這個方案」的對話操作：自動派工、開新對話、保留進度換對話。對話本身在 simple.js。
'use strict';
(function () {
  let ctx = null, meter, label, transfer, epoch = 0;

  async function refreshContext() {
    const generation = epoch;
    if (!ctx || !meter) return;
    try {
      const { used, budget, pending, auto } = await ctx.api('chat:context');
      if (generation !== epoch) return;
      meter.max = budget;
      meter.value = Math.min(used || 0, budget);
      label.textContent = pending ? '已交接 · 等下一輪' : '上下文估計 ' +
        (used == null ? '未知' : used.toLocaleString()) + ' / ' + budget.toLocaleString() +
        (auto ? ' · 75% 交接' : ' · 手動');
      transfer.disabled = pending || used === 0;
    } catch { if (generation === epoch) label.textContent = '無法取得上下文估計'; }
  }

  function controls(c) {
    ctx = c;
    epoch++;
    const { h } = c;
    const auto = h('input', { type: 'checkbox', checked: c.state.home?.settings?.autoDispatch === true, onchange: async e => {
      const on = e.target.checked;
      try {
        const s = await c.api('chat:setAutoDispatch', on);
        if (c.state.home) c.state.home.settings = s || { ...c.state.home.settings, autoDispatch: on };
      } catch { e.target.checked = !on; }
    } });
    meter = h('progress', { max: 1, value: 0, 'aria-label': '估計上下文用量' });
    label = h('span', { class: 'hint' }, '上下文估計…');
    transfer = h('button', { disabled: true, title: '保存重點與目前卡片，下一輪開新對話，歷史仍可查閱', onclick: async () => {
      transfer.disabled = true;
      try { await c.api('chat:rotate'); } finally { refreshContext(); }
    } }, '保留進度換對話');
    const fresh = h('button', { title: '封存目前對話，從空白開始', onclick: async () => {
      await c.api('chat:archive');
      window.TFSimple?.resetChat();
      refreshContext();
    } }, '開新對話');
    refreshContext();
    return h('div', { class: 'chat-controls' },
      h('label', { class: 'check' }, auto, '自動派工', h('span', { class: 'hint' }, '　AI 拆好任務卡就直接派出')),
      h('div', { class: 'btns' }, transfer, fresh), h('div', {}, meter, ' ', label));
  }

  function reset() { epoch++; ctx = meter = null; }

  window.TFChat = { controls, reset, refreshContext };
})();
