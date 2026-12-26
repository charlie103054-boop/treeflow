// 面板操控：三欄之間可拖拉調寬（記住寬度，雙擊還原）、每欄可收合、中欄或對話可放大成全寬（Esc 還原）。
// 設定存在 localStorage，只影響這台電腦的畫面。
window.TFLayout = (() => {
  const KEY = 'tf-layout-v1';
  const DEFAULTS = { tree: 0, chat: 0, treeHidden: false, chatHidden: false, max: '' }; // 寬度 0 = 用原本的預設
  let s = { ...DEFAULTS };
  try { s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };
  const rerender = () => (typeof window.render === 'function' ? window.render() : null);

  function apply() {
    const root = document.documentElement.style;
    s.tree ? root.setProperty('--tree-w', s.tree + 'px') : root.removeProperty('--tree-w');
    s.chat ? root.setProperty('--chat-w', s.chat + 'px') : root.removeProperty('--chat-w');
  }
  apply();

  // workspace 要加的 class
  function classes() {
    return [s.tree && 'custom-tree', s.chat && 'custom-chat', s.treeHidden && 'tree-hidden', s.chatHidden && 'chat-hidden',
      s.max && 'max-' + s.max].filter(Boolean).map(c => ' ' + c).join('');
  }

  function set(patch) { Object.assign(s, patch); save(); apply(); rerender(); }
  const toggle = which => set({ [which + 'Hidden']: !s[which + 'Hidden'], max: '' });
  const maximize = which => set({ max: s.max === which ? '' : which });

  // 拖拉分隔線。side：'tree'（樹右邊那條）或 'chat'（對話左邊那條）
  function splitter(side) {
    const hidden = s[side + 'Hidden'];
    const el = document.createElement('div');
    el.className = 'tf-splitter tf-splitter-' + side + (hidden ? ' is-hidden' : '');
    el.title = hidden ? '點一下展開' : '拖拉調整寬度・雙擊還原預設・點小箭頭收合';
    const btn = document.createElement('button');
    btn.className = 'tf-split-btn';
    btn.textContent = side === 'tree' ? (hidden ? '▶' : '◀') : (hidden ? '◀' : '▶');
    btn.title = (hidden ? '展開' : '收合') + (side === 'tree' ? '樹' : 'AI 對話') + (side === 'tree' ? '（Ctrl+Shift+1）' : '（Ctrl+Shift+3）');
    btn.addEventListener('pointerdown', e => e.stopPropagation());
    btn.addEventListener('click', e => { e.stopPropagation(); toggle(side); });
    el.append(btn);
    if (hidden) { el.addEventListener('click', () => toggle(side)); return el; }
    el.addEventListener('dblclick', () => set({ [side]: 0 }));
    el.addEventListener('pointerdown', e => {
      e.preventDefault();
      const ws = el.closest('.workspace');
      const pane = ws?.querySelector(side === 'tree' ? '.tree-pane' : '.chat-dock');
      if (!pane) return;
      const startX = e.clientX, startW = pane.getBoundingClientRect().width;
      const max = Math.max(260, (ws.getBoundingClientRect().width || window.innerWidth) - 380);
      document.body.classList.add('tf-dragging');
      const move = ev => {
        const dx = ev.clientX - startX;
        const w = Math.round(Math.min(max, Math.max(200, side === 'tree' ? startW + dx : startW - dx)));
        s[side] = w;
        apply();
        document.querySelector('.workspace')?.classList.add('custom-' + side);
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.body.classList.remove('tf-dragging');
        save();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
    return el;
  }

  // 放大按鈕：which = 'main'（中間分頁區）或 'chat'
  function maxButton(which) {
    const on = s.max === which;
    const b = document.createElement('button');
    b.className = 'small tf-max-btn';
    b.textContent = on ? '⤡ 還原' : '⤢ 放大';
    b.title = on ? '還原三欄（Esc）' : '暫時放大成全寬（Esc 還原）';
    b.addEventListener('click', e => { e.stopPropagation(); maximize(which); });
    return b;
  }

  document.addEventListener('keydown', e => {
    if (window.TFSimple?.isOn() && document.querySelector('.simple-view')) return; // 簡單模式有自己的快捷鍵
    if (e.key === 'Escape' && s.max && !document.querySelector('.modal, .modal-back, dialog[open]')) { set({ max: '' }); return; }
    if (e.ctrlKey && e.shiftKey && !e.altKey) {
      if (e.code === 'Digit1') { e.preventDefault(); toggle('tree'); }
      else if (e.code === 'Digit2') { e.preventDefault(); maximize('main'); }
      else if (e.code === 'Digit3') { e.preventDefault(); toggle('chat'); }
      else if (e.code === 'Digit0') { e.preventDefault(); set({ ...DEFAULTS }); }
    }
  });

  return { classes, splitter, maxButton, toggle, maximize, reset: () => set({ ...DEFAULTS }), state: () => ({ ...s }) };
})();
