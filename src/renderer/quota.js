'use strict';
(function () {
  let h, api, time, timer, reload;
  let lastRows = [];
  let providers = ['Claude', 'GPT'];
  // 有一家可用時，本來就沒有的那家不列出來
  function setHealth(rows) {
    const auto = (rows || []).filter(a => a.auto);
    providers = ['Claude', 'GPT'].filter(p => !auto.some(a => a.ready) || !auto.some(a => a.provider === p && !a.usable && !a.lost && a.status !== '滿載'));
  }
  function init(ctx) {
    ({ h, api, time } = ctx);
  }

  const number = n => Number.isFinite(n) ? String(Math.round(n * 10) / 10) : '未知';
  const pct = n => Number.isFinite(n) ? number(n) + '%' : '未知';

  function card(q) {
    const box = h('article', { class: 'quota-card' }, h('strong', {}, q.provider));
    if (!q.known) {
      box.append(h('div', {}, '今天可用 未知 · 已用 未知'));
      if (q.error) box.append(h('div', {}, q.error));
      if (q.error === '需要重新登入') {
        box.append(h('div', {}, '請在 PowerShell 執行 ', h('code', {}, 'claude auth login')));
      }
      if (q.error === 'Claude 未登入') {
        box.append(h('div', { class: 'hint' }, '到「設定 → Claude 長效登入」貼上權杖（PowerShell 執行 ',
          h('code', {}, 'claude setup-token'), ' 取得），或在設定按「登入 Claude」。'));
      }
      if (/長效權杖沒有讀額度的權限/.test(q.error || '')) {
        box.append(h('div', { class: 'hint' }, 'Claude 仍可正常跑卡。依額度自動選 AI 時，Claude 額度未知會先不選 Claude。'));
      }
      return box;
    }
    const { total, used, left, days } = q.today || {};
    const resetAt = new Date(q.weekResetsAt).getTime();
    const remainingDays = days ?? (q.weekResetsAt && Number.isFinite(resetAt)
      ? Math.max(0, Math.ceil((resetAt - Date.now()) / 86400000)) : null);
    const reset = q.h5ResetsAt ? time(q.h5ResetsAt) : '未知';
    // 一眼看懂的一行，其餘數字收進「詳細」。
    box.append(
      h('div', { class: 'quota-headline' }, q.today?.free ? '今天不用省 · ' : '', '今天還能用 ', h('b', {}, pct(left)),
        ' · 5 小時已用 ', pct(q.h5)),
      h('progress', { max: total > 0 ? total : 1, value: used ?? 0, 'aria-label': q.provider + ' 今天已用' }));
    const more = h('details', { class: 'quota-more' }, h('summary', {}, '詳細'));
    box.append(more);
    more.append(
      h('div', {}, '今天可用 ', pct(total), ' · 已用 ', pct(used), ' · 剩餘 ', pct(left)),
      h('div', {}, '5 小時已用 ', pct(q.h5), ' · 重置時間 ', reset),
      h('div', {}, '每週剩餘 ', pct(Number.isFinite(q.week) ? 100 - q.week : null),
        ' · 距重置 ', number(remainingDays), ' 天'),
      h('div', { class: 'quota-balance' }, '用滿一次 5 小時額度約佔每週 ',
        pct(q.weekPerWindow), q.estimating && '（估計中）')
    );
    if (q.source) more.append(h('div', { class: 'hint' }, '資料來源：' + q.source + (q.time ? '（' + time(q.time) + '）' : '')));
    if (q.plan?.windows != null) {
      more.append(h('div', {}, '今天剩下的額度約等於 ', number(q.plan.windows), ' 個 5 小時時段'));
    }
    return box;
  }

  function panel(active = true) {
    clearInterval(timer);
    reload = null;
    if (!active) { lastRows = []; return; }
    const list = h('div', { class: 'quota-list', 'aria-live': 'polite' });
    function show(rows, error) {
      list.replaceChildren(...providers.map(provider => {
        const row = rows.find(q => q.provider?.toLowerCase() === provider.toLowerCase());
        const box = card(row || { provider, error: error || '未收到額度資料' });
        if (row && error) box.append(h('div', {}, '上次讀取結果 · ', error));
        return box;
      }));
    }
    if (lastRows.length) show(lastRows, '更新中…');
    else list.append(...providers.map(provider =>
      h('article', { class: 'quota-card' }, h('strong', {}, provider), h('div', {}, '讀取中…'))));
    const button = h('button', { class: 'small', onclick: () => read(true) }, '重新讀取');
    let request = 0;
    async function read(force = false) {
      const id = ++request;
      button.disabled = true;
      try {
        const rows = await api('quota:status', force);
        if (reload !== read || id !== request) return;
        if (!Array.isArray(rows)) throw new Error('額度資料格式錯誤');
        show(rows);
        lastRows = rows;
      } catch (err) {
        if (reload !== read || id !== request) return;
        show(lastRows, err?.message || '額度讀取失敗');
      } finally {
        if (id === request) button.disabled = false;
      }
    }
    reload = read;
    timer = setInterval(read, 300000);
    read();
    return h('section', { class: 'quota' },
      h('div', { class: 'quota-head' }, h('strong', {}, '今天額度與平衡點'), button), list);
  }

  function settingsFields(settings) {
    const fields = [
      ['claudeWeekReserve', 'Claude 每週保留 %', 40],
      ['gptWeekReserve', 'GPT 每週保留 %', 0],
      ['h5Reserve', '5 小時保留 %', 10],
    ];
    const el = h('div', { class: 'quota-fields' });
    const inputs = fields.map(([key, label, fallback]) => {
      const input = h('input', { type: 'number', min: 0, max: 100, step: 'any',
        name: key, value: settings[key] ?? fallback });
      el.append(h('label', {}, label, input));
      return () => [key, input.value === '' ? fallback : Math.min(100, Math.max(0, Number(input.value)))];
    });
    // 「今天 Claude 不用省」：存成今晚 23:59:59 的期限，過了自動恢復原規則。
    const until = Date.parse(settings.claudeFreeUntil);
    const freeNow = Number.isFinite(until) && Date.now() < until;
    const free = h('input', { type: 'checkbox', checked: freeNow });
    el.append(h('label', { class: 'check', style: 'grid-column:1/-1' }, free,
      '今天 Claude 不用省（取消每日平均和每週保留，只留 5 小時保留線；今晚 23:59 自動恢復）'));
    const endOfToday = () => { const d = new Date(); d.setHours(23, 59, 59, 0); return d.toISOString(); };
    return { el, value: () => ({ ...Object.fromEntries(inputs.map(get => get())),
      claudeFreeUntil: free.checked ? (freeNow ? settings.claudeFreeUntil : endOfToday()) : '' }),
      refresh: () => reload?.(true) };
  }

  window.TFQuota = { init, setHealth, panel, settingsFields };
})();
