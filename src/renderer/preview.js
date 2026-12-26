// 即時預覽面板（由任務卡實作）。
// 介面：window.TFPreview = { init(ctx), panel(ctx, card) -> 元素, open(ctx, card) }
'use strict';
(function () {
  const MAX_DIFF = 50;
  const MAX_IMG = 100;
  const FOLD_MIN = 7; // 連續未變行超過此數才收合
  const FOLD_KEEP = 3; // 收合時前後保留的行數
  const KEYWORDS = new Set(('abstract async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of package private protected public return static super switch this throw true try typeof undefined var void while with yield ' +
    'def elif except lambda None True False pass raise global nonlocal and or not is as print self ' +
    'int long float double char string bool boolean struct namespace using include func fn pub mut impl trait match go chan select defer').split(/\s+/));
  const TOKEN_RE = /(\/\/.*|\/\*.*?\*\/|^\s*#.*)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g;

  const cards = new Map(); // cardId -> state
  const panels = new Set();
  const imgCache = new Map(); // path -> dataUrl | 'loading' | 'error'
  let inited = false;
  let curCtx = null;

  function cardState(id) {
    let s = cards.get(id);
    if (!s) {
      s = { files: new Map(), order: [], sel: null, manual: false, loaded: false, latestFile: null, scroll: {} };
      cards.set(id, s);
    }
    return s;
  }
  function fileState(st, file) {
    let f = st.files.get(file);
    if (!f) {
      f = { name: file, text: null, diffs: [], images: [], mode: null, imgIdx: null, open: new Set(), lastTs: 0 };
      st.files.set(file, f);
      st.order.push(file);
    }
    return f;
  }
  function toTs(t) {
    if (typeof t === 'number') return t;
    const n = new Date(t).getTime();
    return Number.isNaN(n) ? Date.now() : n;
  }
  function fmtTime(t) {
    const d = new Date(toTs(t));
    const p = (n) => String(n).padStart(2, '0');
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function isImageName(name) {
    return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name || '');
  }

  // 收進一筆事件；回傳是否有效
  function ingest(e, fromHistory) {
    if (!e || !e.cardId || !e.file || !e.kind) return false;
    const st = cardState(e.cardId);
    const isNew = !st.files.has(e.file);
    const f = fileState(st, e.file);
    const ts = toTs(e.time);
    if (e.kind === 'stream') {
      if (fromHistory) return false;
      f.text = String(e.text == null ? '' : e.text);
      f.mode = 'stream';
    } else if (e.kind === 'diff') {
      if (!Array.isArray(e.diff)) return false;
      if (f.diffs.some((d) => d.ts === ts && d.diff.length === e.diff.length)) return false;
      f.diffs.push({ ts, time: e.time, diff: e.diff });
      f.diffs.sort((a, b) => a.ts - b.ts);
      while (f.diffs.length > MAX_DIFF) f.diffs.shift();
      f.open = new Set();
      if (!fromHistory || isNew || !f.mode) f.mode = 'diff';
    } else if (e.kind === 'image') {
      if (!e.image) return false;
      if (f.images.some((d) => d.ts === ts && d.image === e.image)) return false;
      const wasLatest = f.imgIdx == null || f.imgIdx >= f.images.length - 1;
      f.images.push({ ts, time: e.time, image: e.image });
      f.images.sort((a, b) => a.ts - b.ts);
      while (f.images.length > MAX_IMG) f.images.shift();
      if (wasLatest) f.imgIdx = null;
      if (!fromHistory || isNew || !f.mode) f.mode = 'image';
    } else return false;
    if (ts >= f.lastTs) f.lastTs = ts;
    if (!st.latestFile || ts >= (st.files.get(st.latestFile) || { lastTs: 0 }).lastTs) st.latestFile = e.file;
    if (!st.manual) st.sel = st.latestFile;
    return true;
  }

  function refresh(cardId) {
    for (const p of [...panels]) {
      if (p.cardId !== cardId) continue;
      if (!p.root.isConnected) {
        if (p.seen || Date.now() - p.created > 5000) { panels.delete(p); continue; }
      } else p.seen = true;
      p.schedule();
    }
  }

  function loadHistory(card) {
    const st = cardState(card.id);
    if (st.loaded) return;
    st.loaded = true;
    let call;
    try { call = window.tf && window.tf['preview:list'] && window.tf['preview:list'](card.id); } catch (e) { return; }
    Promise.resolve(call).then((res) => {
      let list = res && typeof res === 'object' && 'ok' in res ? (res.ok ? res.data : []) : res;
      if (!Array.isArray(list)) return;
      let changed = false;
      for (let item of list) {
        if (typeof item === 'string') { try { item = JSON.parse(item); } catch (e) { continue; } }
        if (item && !item.cardId) item = Object.assign({ cardId: card.id }, item);
        if (ingest(item, true)) changed = true;
      }
      if (changed) refresh(card.id);
    }).catch(() => {});
  }

  function loadImage(path, cardId) {
    if (imgCache.has(path)) return;
    imgCache.set(path, 'loading');
    let call;
    try { call = window.tf['preview:image'](path); } catch (e) { imgCache.set(path, 'error'); return; }
    Promise.resolve(call).then((res) => {
      const data = res && typeof res === 'object' && 'ok' in res ? (res.ok ? res.data : null) : res;
      imgCache.set(path, typeof data === 'string' && data ? data : 'error');
      refresh(cardId);
    }).catch(() => { imgCache.set(path, 'error'); refresh(cardId); });
  }

  // ---------- DOM 工具 ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function btn(text, title, fn) {
    const b = el('button', 'tf-pv-btn', text);
    b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', (ev) => { ev.stopPropagation(); fn(ev); });
    return b;
  }

  function highlightInto(parent, line) {
    let last = 0;
    TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_RE.exec(line))) {
      let cls = null;
      if (m[1] != null) cls = 'tf-hl-c';
      else if (m[2] != null) cls = 'tf-hl-s';
      else if (m[3] != null) cls = 'tf-hl-n';
      else if (m[4] != null && KEYWORDS.has(m[4])) cls = 'tf-hl-k';
      if (!cls) continue;
      if (m.index > last) parent.appendChild(document.createTextNode(line.slice(last, m.index)));
      parent.appendChild(el('span', cls, m[0]));
      last = m.index + m[0].length;
      if (m[0].length === 0) TOKEN_RE.lastIndex++;
    }
    if (last < line.length) parent.appendChild(document.createTextNode(line.slice(last)));
  }

  function codeLine(num, cls, sign, text) {
    const row = el('div', 'tf-pv-line' + (cls ? ' ' + cls : ''));
    row.appendChild(el('span', 'tf-pv-num', num == null ? '' : String(num)));
    row.appendChild(el('span', 'tf-pv-sign', sign || ''));
    const code = el('span', 'tf-pv-code');
    if (text === '') code.textContent = ' ';
    else highlightInto(code, text);
    row.appendChild(code);
    return row;
  }

  function renderStream(f, view) {
    const lines = String(f.text || '').split('\n');
    const frag = document.createDocumentFragment();
    lines.forEach((ln, i) => frag.appendChild(codeLine(i + 1, '', '', ln)));
    view.appendChild(frag);
  }

  function renderDiff(f, view, redo) {
    const last = f.diffs[f.diffs.length - 1];
    if (!last) return;
    const d = last.diff;
    const head = el('div', 'tf-pv-note', '最近一次改動：' + fmtTime(last.time) + '（共 ' + f.diffs.length + ' 次）');
    view.appendChild(head);
    // 行號
    let o = 0, n = 0;
    const items = d.map((x) => {
      const t = x.t === '+' || x.t === '-' ? x.t : ' ';
      if (t === '+') n++; else if (t === '-') o++; else { o++; n++; }
      return { t, line: String(x.line == null ? '' : x.line), num: t === '-' ? o : n };
    });
    let i = 0;
    while (i < items.length) {
      if (items[i].t !== ' ') {
        const it = items[i];
        view.appendChild(codeLine(it.num, it.t === '+' ? 'add' : 'del', it.t, it.line));
        i++;
        continue;
      }
      let j = i;
      while (j < items.length && items[j].t === ' ') j++;
      const run = j - i;
      const first = i === 0, lastRun = j === items.length;
      if (run >= FOLD_MIN && !f.open.has(i)) {
        const headKeep = first ? 0 : FOLD_KEEP;
        const tailKeep = lastRun ? 0 : FOLD_KEEP;
        for (let k = i; k < i + headKeep; k++) view.appendChild(codeLine(items[k].num, 'ctx', ' ', items[k].line));
        const hidden = run - headKeep - tailKeep;
        const start = i;
        const fold = el('div', 'tf-pv-fold', '⋯ 展開 ' + hidden + ' 行未變內容');
        fold.addEventListener('click', () => { f.open.add(start); redo(); });
        view.appendChild(fold);
        for (let k = j - tailKeep; k < j; k++) view.appendChild(codeLine(items[k].num, 'ctx', ' ', items[k].line));
      } else {
        for (let k = i; k < j; k++) view.appendChild(codeLine(items[k].num, 'ctx', ' ', items[k].line));
      }
      i = j;
    }
  }

  function renderImage(p, f, view) {
    const total = f.images.length;
    if (!total) return;
    let idx = f.imgIdx == null ? total - 1 : Math.min(Math.max(f.imgIdx, 0), total - 1);
    const cur = f.images[idx];
    const nav = el('div', 'tf-pv-imgnav');
    const prev = btn('◀', '上一張', () => { f.imgIdx = Math.max(0, idx - 1); p.schedule(); });
    const next = btn('▶', '下一張', () => { f.imgIdx = idx + 1 >= total - 1 ? null : idx + 1; p.schedule(); });
    prev.disabled = idx <= 0;
    next.disabled = idx >= total - 1;
    nav.appendChild(prev);
    nav.appendChild(el('span', 'tf-pv-imginfo', '第 ' + (idx + 1) + ' 張／共 ' + total + ' 張　' + fmtTime(cur.time)));
    nav.appendChild(next);
    view.appendChild(nav);
    const box = el('div', 'tf-pv-imgbox');
    const data = imgCache.get(cur.image);
    if (data && data !== 'loading' && data !== 'error') {
      const img = el('img', 'tf-pv-img');
      img.src = data;
      img.alt = cur.image;
      box.appendChild(img);
    } else if (data === 'error') {
      box.appendChild(el('div', 'tf-pv-empty', '圖片載入失敗：' + cur.image));
    } else {
      box.appendChild(el('div', 'tf-pv-empty', '圖片載入中…'));
      loadImage(cur.image, p.cardId);
    }
    view.appendChild(box);
  }

  function availModes(f) {
    const m = [];
    if (f.text != null) m.push('stream');
    if (f.diffs.length) m.push('diff');
    if (f.images.length) m.push('image');
    return m;
  }
  const MODE_LABEL = { stream: '原文', diff: '差異', image: '預覽圖' };

  // ---------- 面板 ----------
  function build(ctx, card, big) {
    const st = cardState(card.id);
    const root = el('div', 'tf-pv' + (big ? ' big' : ''));
    const bar = el('div', 'tf-pv-bar');
    const tabs = el('div', 'tf-pv-tabs');
    const acts = el('div', 'tf-pv-acts');
    const modes = el('div', 'tf-pv-modes');
    const view = el('div', 'tf-pv-view');
    bar.appendChild(tabs);
    bar.appendChild(acts);
    root.appendChild(bar);
    root.appendChild(modes);
    root.appendChild(view);
    const p = { root, cardId: card.id, created: Date.now(), seen: false, raf: 0, sig: '', msig: '', viewKey: null };
    const followBtn = btn('跟隨', '自動切到最新有事件的檔案', () => {
      st.manual = false;
      if (st.latestFile) st.sel = st.latestFile;
      p.schedule();
    });
    acts.appendChild(followBtn);
    if (!big) acts.appendChild(btn('放大', '放大成全螢幕', () => open(ctx, card)));

    view.addEventListener('scroll', () => {
      if (!p.viewKey) return;
      st.scroll[p.viewKey] = { top: view.scrollTop, bottom: view.scrollHeight - view.scrollTop - view.clientHeight < 8 };
    });

    function renderTabs() {
      const sel = st.sel && st.files.has(st.sel) ? st.sel : st.order[0];
      const sig = st.order.join('|') + '#' + sel + '#' + st.manual;
      followBtn.className = 'tf-pv-btn' + (st.manual ? '' : ' on');
      if (sig === p.sig) return sel;
      p.sig = sig;
      tabs.textContent = '';
      for (const name of st.order) {
        const t = el('button', 'tf-pv-tab' + (name === sel ? ' active' : ''), name.split('/').pop());
        t.type = 'button';
        t.title = name;
        t.addEventListener('click', (ev) => { ev.stopPropagation(); st.sel = name; st.manual = true; p.schedule(); });
        tabs.appendChild(t);
      }
      return sel;
    }

    function renderBody(sel) {
      const f = sel ? st.files.get(sel) : null;
      // 保存目前捲動
      const prevKey = p.viewKey;
      let wasBottom, prevTop;
      if (prevKey) {
        wasBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 8;
        prevTop = view.scrollTop;
      }
      modes.textContent = '';
      view.textContent = '';
      if (!f) {
        p.viewKey = null;
        view.appendChild(el('div', 'tf-pv-empty', '尚無預覽內容。卡片寫檔時，這裡會即時顯示。'));
        return;
      }
      const av = availModes(f);
      if (!av.includes(f.mode)) f.mode = av[av.length - 1] || null;
      if (av.length > 1) {
        for (const m of av) {
          const b = btn(MODE_LABEL[m], '', () => { f.mode = m; p.schedule(); });
          b.className = 'tf-pv-btn' + (f.mode === m ? ' on' : '');
          modes.appendChild(b);
        }
      }
      const key = sel + ':' + f.mode;
      p.viewKey = key;
      if (f.mode === 'stream') {
        view.classList.add('code'); view.classList.remove('imgv');
        renderStream(f, view);
      } else if (f.mode === 'diff') {
        view.classList.add('code'); view.classList.remove('imgv');
        renderDiff(f, view, () => p.schedule());
      } else if (f.mode === 'image') {
        view.classList.remove('code'); view.classList.add('imgv');
        renderImage(p, f, view);
      } else {
        view.appendChild(el('div', 'tf-pv-empty', isImageName(sel) ? '尚無圖片。' : '尚無內容。'));
      }
      // 還原捲動：在底部（或第一次）就跟到最新行
      const saved = st.scroll[key];
      const apply = () => {
        if (f.mode !== 'stream' && f.mode !== 'diff') { view.scrollTop = 0; return; }
        if (prevKey === key) {
          if (wasBottom) view.scrollTop = view.scrollHeight; else view.scrollTop = prevTop;
        } else if (saved) {
          view.scrollTop = saved.bottom ? view.scrollHeight : saved.top;
        } else if (f.mode === 'stream') view.scrollTop = view.scrollHeight;
        else view.scrollTop = 0;
      };
      apply();
      requestAnimationFrame(() => { if (p.viewKey === key) { apply(); } });
    }

    p.update = function () {
      p.raf = 0;
      renderBody(renderTabs());
    };
    p.schedule = function () {
      if (p.raf) return;
      p.raf = requestAnimationFrame(p.update);
    };
    panels.add(p);
    p.update();
    loadHistory(card);
    return root;
  }

  function open(ctx, card) {
    const old = document.querySelector('.tf-pv-overlay');
    if (old) old.remove();
    const ov = el('div', 'tf-pv-overlay');
    const box = el('div', 'tf-pv-modal');
    const top = el('div', 'tf-pv-modal-top');
    top.appendChild(el('span', 'tf-pv-modal-title', '即時預覽　' + card.id + (card.goal ? '　' + card.goal : '')));
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    top.appendChild(btn('關閉', '關閉（Esc）', close));
    box.appendChild(top);
    box.appendChild(build(ctx, card, true));
    ov.appendChild(box);
    ov.addEventListener('click', (ev) => { if (ev.target === ov) close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(ov);
  }

  window.TFPreview = {
    highlight: highlightInto,
    init(ctx) {
      curCtx = ctx || curCtx;
      if (inited) return;
      inited = true;
      try {
        window.tf.on('preview', (e) => {
          if (ingest(e, false)) refresh(e.cardId);
        });
      } catch (err) { inited = false; }
    },
    // 小視窗用：這張卡最近在動的檔案。只看已收到的事件，不讀檔、不叫 AI。
    latest(cardId, since) {
      const st = cards.get(cardId), f = st && st.files.get(st.latestFile);
      if (!f || f.lastTs < (since || 0)) return null;
      if (f.mode === 'image' && f.images.length) {
        const path = f.images[f.images.length - 1].image, data = imgCache.get(path);
        if (!data) loadImage(path, cardId);
        return { kind: 'image', file: f.name, time: f.lastTs, path, src: data && data !== 'loading' && data !== 'error' ? data : null };
      }
      if (f.mode === 'diff' && f.diffs.length)
        return { kind: 'diff', file: f.name, time: f.lastTs, lines: f.diffs[f.diffs.length - 1].diff.filter((x) => x.t === '+' || x.t === '-').map((x) => ({ t: x.t, line: String(x.line == null ? '' : x.line) })) };
      if (f.text == null) return null;
      return { kind: 'code', file: f.name, time: f.lastTs, lines: f.text.split('\n').map((line) => ({ t: '', line })) };
    },
    panel(ctx, card) {
      this.init(ctx);
      return build(ctx, card, false);
    },
    open(ctx, card) {
      this.init(ctx);
      open(ctx, card);
    },
  };
})();
