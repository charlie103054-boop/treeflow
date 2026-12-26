// 檔案 agent：檔案列的「叫 agent」對話視窗、🧠 記憶標記、進行中發光。
'use strict';
(function () {
  let C = null; // uiCtx（init 時給）
  let dlg = null; // { fileId, el, list, input, send, memBox, msgs, pending }
  let status = {}; // fileId -> { memory, chat }
  const runText = {}; // cardId -> 按了執行後顯示的狀態

  const st = () => C.state;

  function hasMemory(id) {
    const s = status[id];
    return !!(s && s.memory);
  }

  function isBusy(id) {
    const p = st().project;
    return !!(p && p.cards.some((c) => c.target === id && c.status === '進行中'));
  }

  async function refreshStatus() {
    try {
      const r = await window.tf['agent:status']();
      if (r && r.ok && r.data && typeof r.data === 'object') {
        status = r.data;
        C.render();
      }
    } catch {}
  }

  function init(ctx) {
    C = ctx;
  }

  function cardOf(id) {
    return st().project && st().project.cards.find((c) => c.id === id);
  }

  function cardIdsOf(m) {
    const out = [];
    const add = (x) => {
      if (!x) return;
      const id = typeof x === 'string' ? x : x.id;
      if (id && !out.includes(id)) out.push(id);
    };
    if (Array.isArray(m.cards)) m.cards.forEach(add);
    if (Array.isArray(m.cardIds)) m.cardIds.forEach(add);
    add(m.cardId);
    add(m.card);
    return out;
  }

  function isUser(m) {
    return ['user', 'me', 'human'].includes(m.role || m.from);
  }

  function cardRow(id) {
    const { h } = C;
    const c = cardOf(id);
    const row = h('div', { class: 'fa-card' });
    row.append(h('a', { class: 'fa-cardid', href: '#', title: '看這張卡', onclick: (e) => { e.preventDefault(); C.select('card', id); } }, id));
    if (!c) {
      row.append(h('span', { class: 'fa-chip' }, '（找不到這張卡）'));
      return row;
    }
    const p = st().project;
    const queued = p.queued.includes(id);
    const running = p.running.includes(id);
    row.append(h('span', { class: 'fa-chip s-' + c.status }, window.TFWorkflow?.quotaLabel(c) || (queued ? '排隊中' : c.status)));
    if (runText[id] && c.status !== '待辦') delete runText[id];
    if (c.status === '待辦' && !queued && !running) {
      row.append(
        h('button', {
          class: 'small primary', disabled: c.provider === 'Antigravity',
          title: c.provider === 'Antigravity' ? '讀寫限制修好前先不能用' : '',
          onclick: async (e) => {
            e.target.disabled = true;
            runText[id] = '啟動中…';
            renderMsgs();
            try {
              C.setSnapshot(await C.api('card:run', id));
              runText[id] = '已送出';
            } catch {
              runText[id] = '啟動失敗';
            }
            renderMsgs();
          },
        }, '執行')
      );
    }
    if (runText[id]) row.append(h('span', { class: 'fa-run' }, runText[id]));
    return row;
  }

  function renderMsgs() {
    if (!dlg) return;
    const { h } = C;
    const l = dlg.list;
    const atBottom = l.scrollHeight - l.scrollTop - l.clientHeight < 40;
    l.innerHTML = '';
    if (!dlg.msgs.length && !dlg.pending) l.append(h('div', { class: 'muted fa-empty' }, '還沒有對話。告訴這個檔案的 agent 你想做什麼。'));
    for (const m of dlg.msgs) {
      const ids = cardIdsOf(m);
      l.append(h('div', { class: 'fa-msg ' + (isUser(m) ? 'fa-user' : 'fa-agent') }, h('div', { class: 'fa-text' }, m.text ?? m.content ?? ''), ids.map(cardRow)));
    }
    if (dlg.pending) l.append(h('div', { class: 'fa-msg fa-agent muted' }, '思考中…'));
    if (atBottom) l.scrollTop = l.scrollHeight;
  }

  async function loadMsgs() {
    const d = dlg;
    if (!d) return;
    try {
      const r = await window.tf['agent:messages'](d.fileId);
      if (dlg === d && r && r.ok) {
        d.msgs = Array.isArray(r.data) ? r.data : (r.data && r.data.messages) || [];
        renderMsgs();
        d.list.scrollTop = d.list.scrollHeight;
      }
    } catch {}
  }

  async function send() {
    const d = dlg;
    if (!d || d.pending) return;
    const text = d.input.value.trim();
    if (!text) return;
    d.input.value = '';
    d.msgs.push({ role: 'user', text });
    d.pending = true;
    d.send.disabled = true;
    renderMsgs();
    d.list.scrollTop = d.list.scrollHeight;
    try {
      await C.api('agent:send', d.fileId, text);
    } catch {}
    d.pending = false;
    d.send.disabled = false;
    if (dlg === d) await loadMsgs();
    refreshStatus();
  }

  async function toggleMemory() {
    const d = dlg;
    if (!d) return;
    const box = d.memBox;
    if (!box.hidden) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.textContent = '讀取中…';
    try {
      const r = await window.tf['agent:memory'](d.fileId);
      const m = r && r.ok ? r.data : null;
      const t = m == null || m === '' ? '' : typeof m === 'string' ? m : m.text ?? m.content ?? JSON.stringify(m, null, 2);
      box.textContent = t || '（還沒有記憶）';
    } catch {
      box.textContent = '讀取失敗';
    }
  }

  function close() {
    if (dlg) dlg.el.remove();
    dlg = null;
  }

  function open(fileId) {
    const f = C.findNode(fileId);
    if (!f) return;
    if (dlg && dlg.fileId === fileId) {
      dlg.input.focus();
      return;
    }
    close();
    const { h } = C;
    const list = h('div', { class: 'fa-list' });
    const memBox = h('pre', { class: 'fa-memory' });
    memBox.hidden = true;
    const input = h('textarea', { class: 'fa-input', 'data-keep': 'fa-input', rows: 2, placeholder: '對這個檔案的 agent 說話（Enter 送出，Shift+Enter 換行）' });
    const sendBtn = h('button', { class: 'primary', onclick: send }, '送出');
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send();
      }
    });
    const el = h(
      'div',
      { class: 'fa-dialog' },
      h('div', { class: 'fa-head' },
        h('b', { class: 'fa-title', title: f.path }, `🤖 ${f.name}`),
        h('button', { class: 'small', title: '展開／收起這個檔案 agent 的記憶', onclick: toggleMemory }, '🧠 記憶'),
        h('button', { class: 'small', onclick: close }, '✕')),
      memBox,
      list,
      h('div', { class: 'fa-foot' }, input, sendBtn)
    );
    document.body.append(el);
    dlg = { fileId, el, list, input, send: sendBtn, memBox, msgs: [], pending: false };
    renderMsgs();
    loadMsgs();
    input.focus();
  }

  // 方案資料變了：只更新訊息裡的卡片狀態，不動輸入框
  function onProjectChanged() {
    if (!dlg) return;
    if (!st().project || !C.findNode(dlg.fileId)) return close();
    renderMsgs();
  }

  function button(f) {
    return C.h('button', { class: 'small hover-only', title: '跟這個檔案的 agent 對話', onclick: (e) => (e.stopPropagation(), open(f.id)) }, '叫 agent');
  }

  function memoryBadge(f) {
    return hasMemory(f.id) ? C.h('span', { class: 'fa-brain', title: '這個檔案的 agent 有記憶' }, '🧠') : null;
  }

  // 「交給這個檔案的卡」：卡號可點
  function cardList(node) {
    const { h } = C;
    const cards = st().project.cards.filter((c) => c.target === node.id);
    if (!cards.length) return null;
    return h(
      'div',
      { style: 'margin-top:8px' },
      h('b', {}, '交給這個檔案的卡：'),
      ' ',
      cards.map((c, i) => [
        i ? '、' : '',
        h('a', { class: 'fa-cardid', href: '#', onclick: (e) => { e.preventDefault(); C.select('card', c.id); } }, c.id),
        `（${c.status}）`,
      ])
    );
  }

  window.TFFileAgent = { init, button, memoryBadge, isBusy, hasMemory, refreshStatus, open, close, onProjectChanged, cardList };
})();
