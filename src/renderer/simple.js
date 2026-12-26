// 方案主畫面只掛載一次。更新資料時分別比對訊息、任務組和確認卡。
window.TFSimple = (() => {
  let ctx = null;
  let messages = null;   // 對話紀錄（null = 還沒載入）
  let logs = [];         // 任務卡的即時紀錄
  let loadedFor = '';
  let draft = '';
  let filter = null;           // 點樹上的節點：時間軸只看那個節點
  const MAX_LOGS = 300;

  const isOn = () => true; // 只有一種介面

  // ---------- 字級 ----------
  const FONT_KEY = 'tf-font';
  const DEF_FONT = { text: 16, zoom: 1 };
  function font() { try { return { ...DEF_FONT, ...JSON.parse(localStorage.getItem(FONT_KEY) || '{}') }; } catch { return { ...DEF_FONT }; } }
  function applyFont(f = font()) {
    if (typeof document === 'undefined' || !document.documentElement?.style) return;
    document.documentElement.style.setProperty('--sm-fs', f.text + 'px');
    window.tf?.setZoom?.(f.zoom);
  }
  function setFont(patch) {
    const f = { ...font(), ...patch };
    f.text = Math.max(10, Math.min(28, Math.round(f.text)));
    f.zoom = Math.max(0.6, Math.min(2, Math.round(f.zoom * 20) / 20));
    localStorage.setItem(FONT_KEY, JSON.stringify(f));
    applyFont(f);
    clearTimeout(setFont.t); setFont.t = setTimeout(() => { if (typeof refreshTree === 'function') refreshTree(); }, 120);
    for (const input of document.querySelectorAll('.sm-font-row input')) input.value = f[input.dataset.font];
    const lab = document.querySelector('.sm-font-val'); if (lab) lab.textContent = f.text + 'px・' + Math.round(f.zoom * 100) + '%';
  }
  applyFont();
  // Ctrl+滾輪、Ctrl+加減：調文字大小；Ctrl+Shift+加減：整體縮放；Ctrl+0 還原
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('wheel', e => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (e.shiftKey) setFont({ zoom: font().zoom + (e.deltaY < 0 ? 0.05 : -0.05) });
      else setFont({ text: font().text + (e.deltaY < 0 ? 1 : -1) });
    }, { passive: false });
    document.addEventListener('keydown', e => {
      if (!e.ctrlKey || e.altKey) return;
      const up = e.key === '+' || e.key === '=' || e.code === 'NumpadAdd', down = e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract';
      if (e.code === 'Digit0' && !e.shiftKey || e.code === 'Numpad0') { e.preventDefault(); setFont({ ...DEF_FONT }); return; }
      if (!up && !down) return;
      e.preventDefault();
      if (e.shiftKey && !['+', '_'].includes(e.key)) setFont({ zoom: font().zoom + (up ? 0.05 : -0.05) });
      else setFont({ text: font().text + (up ? 1 : -1) });
    });
  }
  function displaySettings(h) {
    const f = font();
    const slider = (label, key, min, max, step) => h('label', { class: 'sm-font-row' }, h('span', {}, label),
      h('input', { type: 'range', 'data-font': key, min, max, step, value: f[key], oninput: e => setFont({ [key]: Number(e.target.value) }) }));
    return [
      h('div', { class: 'sm-pop-title' }, '字體大小 ', h('span', { class: 'sm-font-val muted' }, f.text + 'px・' + Math.round(f.zoom * 100) + '%')),
      slider('文字（對話、檔案、清單）', 'text', 10, 28, 1),
      slider('整體介面縮放', 'zoom', 0.6, 2, 0.05),
      h('div', { class: 'muted sm-pop-tip' }, 'Ctrl+滾輪 / Ctrl+加減：文字大小', h('br'), 'Ctrl+Shift+滾輪：整體縮放　Ctrl+0：還原'),
      h('button', { class: 'small', onclick: () => setFont(DEF_FONT) }, '還原預設'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: previewOn, onchange: e => {
        previewOn = e.target.checked;
        localStorage.setItem('tf-preview', String(previewOn));
        if (previewEl) previewEl.hidden = !previewOn;
        updatePreview();
      } }), ' Markdown 預覽')
    ];
  }

  // 點到彈出選單外面就關掉
  if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('pointerdown', e => {
    for (const d of document.querySelectorAll('details.sm-pop[open]')) if (!d.contains(e.target)) d.open = false;
  });

  // 私人檔案不在樹上（AI 看不到內容），畫面上另外掛一個分支給使用者看：只有檔名
  function rootView() {
    const { root, private: priv } = ctx.state.project;
    const locked = priv?.items || [], open = priv?.unlocked || [];
    if (!locked.length && !open.length && !priv?.error) return root;
    const node = (p, desc, on, dir) => ({ id: 'private:' + p, type: 'file', name: p.split('/').pop() + (dir ? '/' : ''), path: p, description: desc, private: on });
    // 照所在資料夾分組，才不會一展開就幾十個
    const groups = new Map();
    for (const n of [...locked.map(i => node(i.path, i.reason, true, i.dir)), ...open.map(p => node(p, '你已解鎖，AI 可以讀', false))]) {
      const dir = n.path.split('/').slice(0, -1).join('/');
      groups.set(dir, [...(groups.get(dir) || []), n]);
    }
    const kids = [...(groups.get('') || []), ...[...groups].filter(([dir]) => dir).map(([dir, children]) => ({ id: 'private:dir:' + dir, type: 'branch',
      name: dir.split('/').pop(), description: dir + '，' + children.length + ' 項', private: true, children }))];
    return { ...root, children: [...(root.children || []), { id: 'private', type: 'branch', name: '私人檔案', private: true,
      description: priv.error ? '清單讀取失敗，AI 已全部擋下' : 'AI 讀不到內容，你照常使用', children: kids }] };
  }
  function treeIndex() {
    const parent = new Map(), byId = new Map();
    const walk = (n, p) => { byId.set(n.id, n); if (p) parent.set(n.id, p.id); (n.children || []).forEach(c => walk(c, n)); };
    walk(rootView(), null);
    return { parent, byId };
  }
  const under = (idx, id, ancestor) => { for (let x = id; x; x = idx.parent.get(x)) if (x === ancestor) return true; return false; };
  // 卡片是否跟這個節點有關：目標在節點底下，或節點是檔案且卡片紀錄提到它
  function cardHits(idx, card, nodeId) {
    if (under(idx, card.target, nodeId) || under(idx, nodeId, card.target) && idx.byId.get(nodeId)?.type === 'file' && fileTouched(card.id, idx.byId.get(nodeId))) return true;
    const node = idx.byId.get(nodeId);
    return node?.type === 'file' && fileTouched(card.id, node);
  }
  function fileTouched(cardId, node) {
    const name = node.name;
    if (!name) return false;
    if (logs.some(e => e.cardId === cardId && String(e.text).includes(name))) return true;
    const card = ctx.state.project.cards.find(c => c.id === cardId);
    return (card?.attempts || []).some(a => (a.changed || []).some(x => String(x).includes(name)));
  }
  // 每個節點的狀態：進行中 ⏳、剛完成 ✓、卡住 ✗、排隊 ·
  function nodeStates(idx) {
    const st = new Map();
    const rank = { '⏳': 5, '❓': 4, '✗': 3, '✓': 2, '·': 1 };
    const mark = (id, s) => { for (let x = id; x; x = idx.parent.get(x)) if ((rank[st.get(x)] || 0) < rank[s]) st.set(x, s); };
    const recent = Date.now() - 2 * 60 * 60 * 1000;
    for (const c of ctx.state.project.cards) {
      const review = c.status === '驗收中';
      const s = review || (c.decision && !['完成', '已取消'].includes(c.status)) ? '❓' : c.status === '進行中' ? '⏳' : c.status === '卡住' ? '✗' : c.status === '待辦' || c.status === '等待額度' ? '·' :
        c.status === '完成' && Date.parse(c.attempts?.at(-1)?.time || 0) > recent ? '✓' : null;
      if (!s) continue;
      mark(c.target, s);
      // 檔案：卡片紀錄提到的檔案也亮起來
      if (review || s === '⏳' || s === '✓') for (const n of idx.byId.values()) if (n.type === 'file' && under(idx, n.id, c.target) && fileTouched(c.id, n)) mark(n.id, s);
    }
    return st;
  }
  // 正在開發的 AI：標在卡片目標、它動到的檔案，以及樹根
  function aiName(c) {
    const line = currentLogs(c).findLast(e => /^第 \d+ 次執行（/.test(e.text));
    const run = c.attempts?.findLast(a => a.runsDetail?.length)?.runsDetail.at(-1);
    if (line) return line.text.split('（')[1].split('）')[0];
    if (run && c.status !== '進行中') return [run.provider, run.model].filter(Boolean).join(' ');
    const auto = currentLogs(c).findLast(e => e.cardId === c.id && /^自動選擇 /.test(String(e.text)));
    if (auto) { const m = /^自動選擇 (\S+) (\S+)/.exec(auto.text); if (m) return m[1] + ' ' + m[2]; }
    if (!c.provider || c.provider === 'Claude') return 'Claude ' + (c.model || 'sonnet');
    if (c.provider === '自動') return 'AI（自動選擇）';
    return (c.provider + ' ' + (c.model || '')).trim();
  }
  function aiLabels(idx) {
    const out = new Map();
    const add = (id, label) => { const l = out.get(id) || []; if (!l.includes(label)) l.push(label); out.set(id, l); };
    for (const c of ctx.state.project.cards) {
      if (c.status !== '進行中') continue;
      const label = '🤖 ' + c.id + ' ' + aiName(c);
      add(ctx.state.project.root.id, label);
      add(c.target, label);
      for (const n of idx.byId.values()) if (n.type === 'file' && under(idx, n.id, c.target) && fileTouched(c.id, n)) add(n.id, label);
    }
    return out;
  }
  function items() {
    const out = [];
    let idx = null, hit = null;
    if (filter) {
      idx = treeIndex();
      if (!idx.byId.has(filter)) filter = null;
      else {
        const ids = new Set(ctx.state.project.cards.filter(c => cardHits(idx, c, filter)).map(c => c.id));
        hit = id => ids.has(id);
      }
    }
    for (const m of messages || []) if (!hit || (m.createdCards || m.cards || []).some(hit)) out.push({ t: m.time, kind: m.role, from: m.from, text: m.text, cards: m.cards });
    // 同一張卡連續的紀錄合成一組，只顯示最後幾行
    let group = null;
    for (const e of logs) {
      if (hit && !hit(e.cardId)) continue;
      if (LOG_SKIP.test(String(e.text || ''))) continue;
      if (!group || group.cardId !== e.cardId) { group = { t: e.time, kind: 'log', cardId: e.cardId, lines: [] }; out.push(group); }
      group.lines.push(e);
      group.t = e.time;
    }
    return out.sort((a, b) => String(a.t).localeCompare(String(b.t))).slice(-200);
  }

  // 訊息用 Markdown 顯示；〔問題〕〔建議〕這兩種固定格式另外標顏色。很長的訊息先摺起來
  function messageBody(text) {
    const { h } = ctx;
    const src = String(text || '');
    const extra = line => line.startsWith('〔問題〕') ? h('div', { class: 'sm-q' }, '問題：' + line.slice(4)) :
      line.startsWith('〔建議〕') ? h('div', { class: 'sm-s' }, '建議：' + line.slice(4)) : null;
    const body = window.TFMd ? window.TFMd.render(src, { extra }) : h('div', {}, src);
    body.classList.add('sm-text');
    const long = src.length > 1400 || src.split('\n').length > 28;
    if (!long) return body;
    body.classList.add('sm-folded');
    const wrap = h('div', {}, body);
    const btn = h('button', { class: 'small sm-unfold', onclick: () => { const f = body.classList.toggle('sm-folded'); btn.textContent = f ? '展開全文 ▾' : '收起 ▴'; } }, '展開全文 ▾');
    wrap.append(btn);
    return wrap;
  }

  // 渲染圖縮圖：點開看大圖
  const imgCache = new Map();
  function loadImage(rel, img) {
    const owner = page;
    const hit = imgCache.get(rel);
    if (hit) { if (hit !== 'error') img.src = hit; return; }
    Promise.resolve(window.tf?.['preview:image']?.(rel)).then(r => {
      if (owner !== page) return;
      const data = r?.ok && typeof r.data === 'string' ? r.data : 'error';
      imgCache.set(rel, data);
      if (data !== 'error') img.src = data;
    }).catch(() => { if (owner === page) imgCache.set(rel, 'error'); });
  }
  function thumb(s) {
    const { h } = ctx;
    const img = h('img', { class: 'sm-shot', alt: s.label, title: s.label + '（點一下放大）' });
    loadImage(s.rel, img);
    img.tabIndex = 0;
    img.setAttribute('role', 'button');
    img.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openShot(s); }
    });
    img.addEventListener('click', () => openShot(s));
    return h('figure', { class: 'sm-shot-box' }, img, h('figcaption', {}, s.label));
  }
  function openShot(s) {
    const { h } = ctx;
    const big = h('img', { alt: s.label });
    loadImage(s.rel, big);
    const layer = h('div', { class: 'sm-shot-layer', title: '點一下或按 Esc 關閉' }, big, h('div', { class: 'sm-shot-cap' }, s.label + '　' + s.rel));
    const close = () => { layer.remove(); document.removeEventListener('keydown', esc, true); };
    const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    layer.addEventListener('click', close);
    document.addEventListener('keydown', esc, true);
    document.body.append(layer);
  }

  function pendingQuestion() {
    const list = messages || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.role === 'user') return null;
      if (m.role !== 'agent') continue;
      const q = /〔問題〕(.*)/.exec(m.text || '');
      if (!q) return null;
      const s = /〔建議〕(.*)/.exec(m.text || '');
      return { question: q[1].trim(), suggestion: s ? s[1].trim() : '' };
    }
    return null;
  }

  function confirms() {
    const { state } = ctx;
    const p = state.project;
    const out = [];
    const q = pendingQuestion();
    if (q) out.push({ key: 'q', kind: 'AI 反問', title: q.question, hint: q.suggestion && '建議：' + q.suggestion,
      yes: q.suggestion ? '照建議做' : null, onYes: () => send('照你的建議：' + q.suggestion),
      no: '我打字回答', onNo: () => focusInput() });
    for (const c of p.cards) {
      if (c.decision && !['完成', '已取消'].includes(c.status)) out.push({ key: 'card-' + c.id, kind: '任務卡要你決定', title: c.id + ' ' + c.goal, hint: c.decision,
        answer: true, yes: '用這個答案', onYes: ans => ctx.api('card:decide', c.id, ans || '照你的建議').then(acceptSnapshot) });
      else if (c.status === '驗收中' && lastReview(c)) {
        // 成品模型看圖：保留才完成並匯入；打回會照意見重改、重新渲染再給你看
        const runs = (c.attempts || []).filter(a => a.type === '執行' && a.modelReview);
        const cur = runs.at(-1).modelReview, prev = runs.at(-2)?.modelReview;
        out.push({ key: 'card-' + c.id, kind: '🖼 看成品決定（第 ' + runs.length + ' 版）', title: c.id + ' ' + c.goal,
          hint: 'AI 已自己看圖檢查過。你覺得好看就保留；不好看就打回，請寫下哪裡要改。',
          shots: cur.images, refs: cur.refs, prev: prev?.images,
          reason: true, yes: '保留', onYes: () => ctx.api('card:approve', c.id).then(acceptSnapshot),
          no: '打回', onNo: (why, provider) => reject(c.id, why, provider) });
      }
      else if (c.status === '驗收中') out.push({ key: 'card-' + c.id, kind: '要你驗收', title: c.id + ' ' + c.goal,
        hint: (c.criteria || []).slice(0, 3).join('；'), yes: '通過', onYes: () => ctx.api('card:approve', c.id).then(acceptSnapshot),
        no: '退回', reason: true, onNo: (why, provider) => reject(c.id, why, provider) });
    }
    // 流程：等你確認才開始、做好等你打勾、做不下去等你決定
    for (const j of p.flow?.jobs || []) {
      const call = (name, ...rest) => ctx.api(name, j.id, ...rest).then(r => acceptSnapshot(r?.snapshot));
      const redo = why => { if (why) return call('flow:back', why); ctx.toast('先在上面寫一句要怎麼改'); };
      if (j.status === '等你確認') out.push({ key: 'job-' + j.id, kind: j.fresh ? '新功能，要開始做嗎？' : '改原本的功能，要開始做嗎？', title: j.name, hint: [j.goal, ...(j.criteria || []).map(c => '・' + c)].join('\n'),
        yes: '開始做', onYes: () => call('flow:confirm'), no: '先不要', onNo: () => call('flow:cancel') });
      if (j.status === '等你打勾') out.push({ key: 'job-' + j.id, kind: '做好了，看看可不可以', title: j.name, hint: j.ask, shots: j.shots,
        answer: true, place: '哪裡要改（退回才要寫）', yes: '打勾', onYes: () => call('flow:tick'), no: '退回', onNo: redo });
      if (j.status === '等你決定') out.push({ key: 'job-' + j.id, kind: '卡住了，要你決定', title: j.name, hint: j.ask,
        answer: true, place: '要怎麼改', yes: '照這樣繼續', onYes: redo, no: '取消這個功能', onNo: () => call('flow:cancel') });
    }
    for (const r of p.specRequests || []) if (!r.approved) out.push({ key: 'spec-' + r.id, kind: '要改鎖定規格', title: r.file, hint: r.cardId + '：' + r.reason,
      yes: '同意修改', onYes: () => ctx.api('plan:resolve', r.id, true).then(acceptSnapshot),
      no: '不要', onNo: () => ctx.api('plan:resolve', r.id, false).then(acceptSnapshot) });
    // 整合驗收沒過，而且沒有自動開修正卡
    for (const [id, last] of Object.entries(p.integration?.latest || {})) if (last && last.ok === false && !last.repairId && p.integration.running !== id)
      out.push({ key: 'check-' + id, kind: '整合驗收沒過', title: ctx.findNode?.(id)?.name || p.root.name,
        hint: (last.checks || []).filter(x => !x.ok).map(x => x.cmd).join('；'),
        yes: '再驗一次', onYes: () => ctx.api('integration:run', id).then(acceptSnapshot),
        no: '看細節', onNo: () => openNode(id) });
    if (release) out.push({ key: 'release-' + release, kind: '可以發布給玩家', title: 'v' + release + ' 的測試版已上傳成功',
      hint: '到「測試與發布」由你按下發布，AI 不會自己發布。',
      yes: '去看看', onYes: openRelease,
      no: '這版先不發布', onNo: () => { localStorage.setItem('tf-skip-release:' + p.dir, String(release)); release = null; refreshTimeline(); } });
    // AI 沒登入或登入失效：提示重新登入（登入由你在跳出的視窗自己完成）
    // 有一家可用就能工作：本來就沒登入的那家不提醒，用到一半壞掉的才提醒
    const ready = (state.aiHealth || []).some(a => a.auto && a.ready);
    for (const a of state.aiHealth || []) if (a.needsLogin && a.auto && (a.lost || !ready)) out.push({ key: 'login-' + a.provider, kind: '🔑 ' + a.provider + ' ' + a.status,
      title: '自動派工先改用其他可用的 AI；重新登入後會自動回到原本的偏好。', hint: '按「登入」會開一個登入視窗，帳號密碼由你自己在視窗裡輸入。',
      yes: '登入 ' + a.provider, onYes: () => ctx.api('localAI:login', a.key),
      no: '重新檢查', onNo: () => ctx.api('aiHealth:refresh').then(rows => { if (Array.isArray(rows)) state.aiHealth = rows; ctx.render(); }) });
    for (const i of p.root.ideas || []) if (i.status === '等你決定') out.push({ key: 'idea-' + i.id, kind: '💡 靈感 ' + i.id, title: i.question, hint: i.suggestion && '建議：' + i.suggestion,
      yes: i.suggestion ? '照建議' : '排回清單', onYes: () => ctx.api('ideas:answer', i.id, i.suggestion || '照你的判斷').then(acceptSnapshot),
      no: '不做了', onNo: () => ctx.api('ideas:remove', i.id).then(acceptSnapshot) });
    return out;
  }

  // 最新一版已上傳測試、還沒發布，就在對話裡提醒
  let release = null;
  function loadRelease() {
    const owner = page, dir = project().dir;
    ctx.api('roblox:status').then(r => {
      if (owner !== page || !r || r.dir !== dir) return;
      const last = r.releases?.at(-1), ok = t => last?.actions?.some(x => x.type === t && x.status === '成功');
      const next = ok('測試版') && !ok('發布') && localStorage.getItem('tf-skip-release:' + dir) !== String(last.version) ? last.version : null;
      if (next !== release) { release = next; refreshTimeline(); }
    }).catch(() => {});
  }

  function lastReview(c) { return [...(c.attempts || [])].reverse().find(a => a.type === '執行')?.modelReview || null; }

  let refMap = {};
  let refsAt = 0;
  function loadRefs(force) {
    if (!ctx?.api || (!force && Date.now() - refsAt < 15000)) return;
    refsAt = Date.now();
    const owner = page;
    ctx.api('tree:refs').then(r => { if (page !== owner) return; if (JSON.stringify(r || {}) !== JSON.stringify(refMap)) { refMap = r || {}; refreshTree(); } }).catch(() => {});
  }
  function lockButton(n) {
    const on = n.private ?? !!ctx.isPrivate?.(n.path);
    return ctx.h('button', { class: 'small', title: on ? '解鎖後 AI 可以讀內容' : 'AI 會讀不到內容，你照常使用', onclick: async () => {
      if (!await ctx.setPrivate(n.path, !on)) return;
      if (!page || !treeOpen) return;
      const next = [...treeIndex().byId.values()].find(x => x.type === 'file' && x.path === n.path);
      if (next) openInspect(next); else closeInspect();
    } }, on ? '解鎖（讓 AI 讀）' : '加鎖（AI 讀不到）');
  }
  async function openInspect(n) {
    const { h } = ctx;
    const panel = $('D'), idx = treeIndex(), same = inspecting === n.id;
    const top = same ? panel.scrollTop : 0;
    const active = panel.contains(document.activeElement) && document.activeElement;
    const field = active?.dataset?.keep;
    const opened = same ? [...panel.querySelectorAll('[data-section]')].filter(x => x.open).map(x => x.dataset.section) : [];
    const more = h('details', { open: n.type === 'root' || same && panel.querySelector('details')?.open }, h('summary', {}, n.type === 'root' ? '整個方案' : '更多操作'));
    inspecting = n.id;
    panel.signature = inspectKey(n);
    const kids = n.children || [], virtual = /^private(:|$)/.test(n.id);
    const code = h('div', { class: 'sm-code' }, '讀取中…');
    const links = h('div', { class: 'sm-inspect-links ends' },
      !virtual && button([$('quote').firstElementChild.cloneNode(true),'問這個'], () => {
        openTree(false); filter = null; refreshTimeline(); setQuote(n); focusInput();
      }, 'sea-btn pri'),
      n.type === 'file' && lockButton(n),
      !virtual && button('看它的開發過程', () => { filter = n.id; openTree(false); refreshTimeline(); }));
    const refs = Object.keys(refMap).filter(id => refMap[id].includes(n.id) && idx.byId.has(id));
    const uses = (refMap[n.id] || []).filter(id => idx.byId.has(id));
    const chain = idx.parent.has(n.id) ? chainOf(idx.byId.get(chainTop(idx, n.id))) : [n];
    const link = id => button(idx.byId.get(id).name, () => pick(id), 'small');
    panel.replaceChildren(h('div', { class: 'sea-bar' }, h('h3', {}, n.name),
      button($('qx').firstElementChild.cloneNode(true), closeInspect, 'ib', { 'aria-label': '關閉' })),
      h('p', {}, n.description || '沒有說明'), n.path && h('p', { class: 'soft' }, n.path) || '',
      h('dl', {}, h('dt', {}, '狀態'), h('dd', { id: 'nodeState' }, nodeLabel(nodePhase(nodeStates(idx).get(n.id)))),
        idx.parent.has(n.id) && [h('dt', {}, '屬於'), h('dd', {}, link(idx.parent.get(n.id)))],
        n.type !== 'file' && [h('dt', {}, '底下有'), h('dd', {}, kids.length ? kids.map(k => link(k.id)) : '還沒有東西')],
        chain.length > 1 && [h('dt', {}, '完整路徑'), h('dd', {}, chain.map((c, k) => [k ? ' / ' : '', c === n ? c.name : link(c.id)]))],
        n.type === 'file' && [h('dt', {}, '引用了'), h('dd', {}, uses.length ? uses.map(link) : '無')],
        h('dt', {}, '被誰引用'), h('dd', {}, refs.length ? refs.map(link) : '無')), links);
    if (n.type === 'file') panel.append(code);
    if (!virtual) {
      panel.append(more);
      const tools = h('div', { ...ctx.dropHandlers(n) });
      more.append(tools);
      if (n.type === 'file') {
        ctx.api('history:versions', n.id).then(vs => {
          if (tools.isConnected) tools.prepend(ctx.renderFileDetail(n, vs || []));
        }).catch(() => { if (tools.isConnected) tools.prepend(ctx.renderFileDetail(n, [])); });
      } else {
        tools.append(h('div', { class: 'ends' },
          button('＋分支', () => ctx.addBranch(n.id)),
          n.type === 'branch' && [button('＋檔案', () => ctx.pickFiles(n.id)), '把檔案拖進來',
            button('技能', () => tools.querySelector('.wf-box')?.scrollIntoView({ block: 'nearest' })),
            button('發卡', () => ctx.cardForm({ target:n.id })), button('叫 agent', () => ctx.quickCardForm(n.id))],
          button('改名與說明', () => ctx.editNode(n))), ctx.renderBranchDetail(n));
      }
      if (n.type !== 'root') tools.append(button('移除', () => ctx.removeNode(n), 'danger'));
    }
    for (const x of panel.querySelectorAll('[data-section]')) if (opened.includes(x.dataset.section)) x.open = true;
    panel.hidden = false;
    panel.scrollTop = top;
    if (same && field) {
      const restored = [...panel.querySelectorAll('[data-keep]')].find(el => el.dataset.keep === field);
      restored?.focus({ preventScroll: true });
      if (active.selectionStart != null) restored?.setSelectionRange(active.selectionStart, active.selectionEnd);
    }
    if (n.type !== 'file') return;
    if (virtual) return code.replaceChildren(h('div', { class: 'sm-empty' }, n.private === false ?
      '你已手動解鎖，AI 可以讀這個檔案。按「加鎖」就會再擋住。' :
      '樹狀工作流裡的 AI 讀不到這個檔案，只知道欄位名稱和要呼叫的函式。桌面上的程式和你自己照常使用。'));
    try {
      const r = await ctx.api('file:read', n.id);
      if (inspecting !== n.id || !code.isConnected) return;
      if (!r || r.binary || typeof r.text !== 'string') return code.replaceChildren(h('div', { class: 'sm-empty' }, r && r.binary ? '這是二進位檔，無法顯示內容。' : '讀不到這個檔案。'));
      if (/\.(md|markdown)$/i.test(n.name) && window.TFMd) {
        const pretty = window.TFMd.render(r.text);
        pretty.classList.add('sm-md-view');
        const raw = h('div', { class: 'sm-md-raw' });
        let showRaw = false;
        const tog = h('button', { class: 'small', onclick: () => { showRaw = !showRaw; tog.textContent = showRaw ? '看排版' : '看原始碼'; code.replaceChildren(showRaw ? raw : pretty); } }, '看原始碼');
        code.parentElement?.querySelector('.sm-inspect-links')?.append(tog);
        code.classList.add('sm-code-md');
        String(r.text).replace(/\r\n/g, '\n').split('\n').forEach((ln, i) => raw.append(h('div', { class: 'sm-code-l' }, h('span', { class: 'sm-code-n' }, String(i + 1)), h('span', {}, ln || ' '))));
        code.replaceChildren(pretty);
        return;
      }
      const lines = String(r.text).replace(/\r\n/g, '\n').split('\n');
      const frag = document.createDocumentFragment();
      lines.forEach((ln, i) => {
        const c = h('span', { class: 'sm-code-t' });
        if (ln && window.TFPreview?.highlight) window.TFPreview.highlight(c, ln); else c.textContent = ln || ' ';
        frag.append(h('div', { class: 'sm-code-l' }, h('span', { class: 'sm-code-n' }, String(i + 1)), c));
      });
      code.replaceChildren(frag);
      if (r.truncated) code.append(h('div', { class: 'sm-empty' }, '檔案太大，只顯示前 400 KB。'));
    } catch { code.replaceChildren(h('div', { class: 'sm-empty' }, '讀不到這個檔案。')); }
  }

  let inputEl = null;
  let previewEl = null;
  let previewOn = localStorage.getItem('tf-preview') === 'true';
  function updatePreview() {
    if (!previewOn || !previewEl) return;
    previewEl.replaceChildren(draft.trim() && window.TFMd ? window.TFMd.render(draft) : ctx.h('div', { class: 'muted' }, '（打字後這裡會顯示排版結果）'));
  }
  function focusInput() { inputEl?.focus(); }
  function attach() {
    if (attach.done || !window.tf?.on) return;
    attach.done = true;
    window.tf.on('chat:edited', edited);
    window.tf.on('chat:message', m => {
      if (!messages) return;
      if (m.role === 'user') awaitingReply = true;
      if (m.role === 'agent' || m.role === 'system' && /這一輪執行失敗/.test(m.text)) awaitingReply = false;
      if (m.role === 'system' && /登入|已恢復可用|滿載/.test(m.text)) health();
      if (m.role === 'system' && /測試版|發布/.test(m.text)) loadRelease();
      if (!m.id || !messages.some(x => x.id === m.id)) messages.push(m);
      refreshTimeline();
    });
    window.tf.on('log', e => {
      if (!page || !e || !e.cardId) return;
      logs.push(e);
      remember(e);
      if (logs.length > MAX_LOGS) logs.shift();
      refreshTimeline();
      if (e.kind === 'done') loadRefs(true);
      if (e.kind === 'done' || /\.(lua|luau|js|ts|md|json)\b/.test(String(e.text))) refreshTree();
    });
  }

const CK='<svg class="ic" viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"/></svg>',FORK='<svg class="ic" viewBox="0 0 24 24"><path d="M12 21v-7M12 14L5 7M12 14l7-7M5 12V7h5M14 7h5v5"/></svg>';

const PEN='<svg class="ic" viewBox="0 0 24 24"><path d="M4 20l1-5L16 4l4 4L9 19zM13 7l4 4"/></svg>';

  const shell = `<div id="main">
<aside id="L" class="side" aria-label="方案"><div>
 <div class="sea-bar"><h2>方案</h2><button class="ib" data-t="L" aria-label="收起左欄"><svg class="ic g" viewBox="0 0 24 24"><path d="M4 6h5M13 6h7M4 12h9M17 12h3M4 18h3M11 18h6"/></svg></button></div>
 <div class="grow" id="plans"></div>
 <button class="sea-btn" id="settings">設定</button>
</div></aside>
<main id="C">
 <header>
  <button class="ib" id="oL" data-t="L" aria-label="打開左欄"><svg class="ic g" viewBox="0 0 24 24"><path d="M4 6h5M13 6h7M4 12h9M17 12h3M4 18h3M11 18h6"/></svg></button>
  <div style="flex:1;padding-left:8px"><h1 id="ti"></h1><p id="say" role="status"></p></div>
  <button class="ib" id="oF" aria-label="回到流程" title="回到流程"><svg class="ic g" viewBox="0 0 24 24"><path d="M5 7h5c4 0 3 10 8 10M10 7h8"/><circle cx="5" cy="7" r="2.6" fill="currentColor" stroke="none"/><circle cx="19" cy="7" r="2.6" fill="currentColor" stroke="none"/><circle cx="19" cy="17" r="2.6" fill="currentColor" stroke="none"/></svg></button>
  <button class="ib" id="oR" data-t="R" aria-label="打開靈感清單"><svg class="ic g" viewBox="0 0 24 24"><circle cx="13.5" cy="9" r="6"/><circle cx="7.5" cy="19" r="2.4" fill="currentColor" stroke="none"/></svg></button>
 </header>
 <div id="filter" hidden></div><div id="log" role="log"></div>
 <div id="foot">
  <div id="thinking" role="status" hidden>AI 正在想… 你可以繼續說</div><div class="sm-preview" hidden></div><form id="box">
   <div id="quote" hidden><svg class="ic" viewBox="0 0 24 24"><path d="M5 4v7a4 4 0 0 0 4 4h11M15 10l5 5-5 5"/></svg><div><p id="qn"></p><p id="qd" class="soft"></p></div><button type="button" class="ib" id="qx" aria-label="取消引用"><svg class="ic" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
   <div class="inr"><textarea id="t" data-keep="sm-input" rows="1" aria-label="訊息" placeholder="說說你想做什麼"></textarea><button id="send" aria-label="送出" disabled><svg class="ic" viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button></div>
   <div id="mrow"><button type="button" id="mb" aria-expanded="false" aria-controls="mp"></button></div>
  </form>
 </div>
 <div id="live" role="region" aria-label="正在做的事" hidden><span id="cnt" hidden></span></div>
 <div id="mp" role="dialog" aria-label="模型和額度" hidden></div>
</main>
<aside id="R" class="side" aria-label="靈感清單"><div>
 <div class="sea-bar"><button class="ib" data-t="R" aria-label="收起右欄"><svg class="ic g" viewBox="0 0 24 24"><circle cx="13.5" cy="9" r="6"/><circle cx="7.5" cy="19" r="2.4" fill="currentColor" stroke="none"/></svg></button><h2>靈感清單</h2></div>
 <div class="grow" id="ideas"></div>
 <form id="addI"><textarea id="newI" rows="1" aria-label="新靈感" placeholder="記下一個靈感"></textarea><button class="ib" aria-label="加入"><svg class="ic" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button></form>
</div></aside>
<div id="scrim"></div>
</div>
<section id="P" aria-label="開發過程" inert><header><h2 id="ph"></h2><button class="ib" id="px" aria-label="關閉"><svg class="ic" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></header><div id="grid"></div></section>
<section id="F" aria-label="流程" inert></section>
<section id="N" aria-label="流程分頁" inert></section>
<div id="pmenu" role="menu" hidden></div>
<section id="T" aria-label="樹狀圖" inert>
 <div id="G"><h2 id="tt"></h2><div id="W"></div>
  <div id="zoom"><button class="ib z" data-z=".8" aria-label="縮小"><svg class="ic" viewBox="0 0 24 24"><path d="M5 12h14"/></svg></button><button class="ib z" data-z="1.25" aria-label="放大"><svg class="ic" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button><button class="ib" data-z="0" aria-label="看整棵樹"><svg class="ic" viewBox="0 0 24 24"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg></button></div>
  <div id="D" hidden></div></div>
 <div id="V"><input id="find" type="search" aria-label="找節點" placeholder="找節點"><div class="grow" id="ls"></div></div>
</section>
<button id="orb" aria-label="展開樹狀圖" aria-expanded="false">
 <svg class="tr" viewBox="0 0 46 46" fill="none" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path class="b" d="M23 41V29"/><path class="b" d="M23 29C23 22 13 24 13 16"/><path class="b" d="M23 29C23 21 23 18 23 9"/><path class="b" d="M23 29C23 22 33 24 33 14"/><path class="b" d="M23 33C23 28 8 32 8 26"/><path class="b" d="M23 33C23 28 38 32 38 25"/><path class="f" pathLength="1" d="M23 41V29C23 22 13 24 13 16"/><path class="f" pathLength="1" d="M23 41V29C23 21 23 18 23 9"/><path class="f" pathLength="1" d="M23 41V29C23 22 33 24 33 14"/><path class="f" pathLength="1" d="M23 41V33C23 28 8 32 8 26"/><path class="f" pathLength="1" d="M23 41V33C23 28 38 32 38 25"/><circle cx="8" cy="25" r="2.6" style="--i:0"/><circle cx="13" cy="15" r="3.6" style="--i:1"/><circle class="k" cx="23" cy="8" r="5" style="--i:2"/><circle cx="33" cy="13" r="3.2" style="--i:3"/><circle cx="38" cy="24" r="4" style="--i:4"/></svg>
 <svg class="x ic" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;

  const $ = id => page.querySelector('#' + id);
  const h = (...args) => ctx.h(...args);
  const project = () => ctx.state.project;
  const icon = svg => h('span', { html: svg, 'aria-hidden': 'true' });
  const button = (text, onclick, cls = 'sea-btn', attrs = {}) => h('button', { type: 'button', class: cls, onclick, ...attrs }, text);
  const dot = state => h('span', { class: 'sea-dot ' + state, 'aria-hidden': 'true' });
  const plain = text => String(text || '').replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '');
  const enter = e => e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229;
  let page, observer, timer, quotaTimer, quote, pending = 0, beat = 0, awaitingReply = false;
  const drafts = new Map();
  const LOG_SKIP = /^(\s*|.*心跳.*)$/;
  const providers = ['Claude', 'GPT', 'Gemini', 'Antigravity'];
  // Gemini 預設收起來，設定打開「顯示 Gemini」才列出
  const offered = () => providers.filter(p => p !== 'Gemini' || ctx.state.home?.settings?.showGemini === true);
  const logo = p => window.TFLogo ? window.TFLogo.logo(h, p) : h('span', {}, p);
  const aiTitle = p => window.TFLogo ? window.TFLogo.title(p) : p;
  // 「Claude sonnet」畫成圖示加模型名；自動選擇還沒定的照寫文字
  const aiMark = name => { const [p, ...rest] = String(name).split(' '); return providers.includes(p) ? [logo(p), ' ' + rest.join(' ')] : [name]; };
  const period = w => ({ weekly: '本週', daily: '今天', '5h': '5 小時' })[w] || w || '';
  const percent = n => Number.isFinite(n) ? Math.round(n * 10) / 10 + '%' : '讀不到';
  const remaining = (q, key) => q?.known && Number.isFinite(q[key]) ? 100 - q[key] : null;
  let quotas = [], agy, loading, checked = 0;
  function quotaLines(provider, full = false) {
    if (provider === 'Antigravity') {
      if (agy?.known && agy.buckets?.length) return agy.buckets.map(b => ({
        label: period(b.window) + '剩下', left: b.left, reset: b.resetsAt, title: [provider, b.group, b.resetsAt].filter(Boolean).join(' · ')
      }));
      return [{ label: '', title: [provider, agy?.error].filter(Boolean).join(' · ') }];
    }
    const q = quotas.find(x => x.provider === provider);
    return (full ? ['week', 'h5'] : ['week']).map(k => ({
      label: k === 'week' ? '本週剩下' : '5 小時剩下', left: remaining(q, k), reset: q?.[k + 'ResetsAt'], title: [Number.isFinite(q?.today?.left) && q.known ? '今天剩 ' + percent(q.today.left) : '今天剩餘額度讀不到',
        q?.error || q?.reason].filter(Boolean).join(' · ')
    }));
  }
  function quotaText(provider) {
    const lines = quotaLines(provider, true);
    if (!lines.some(x => Number.isFinite(x.left))) return '額度讀不到';
    return lines.map(x => x.label + ' ' + percent(x.left)).join(' · ');
  }
  function drawQuota() {
    drawModel();
    page.querySelectorAll('.ais').forEach(el => el.redraw());
  }
  // ---------- 輸入框右下角：今天的 token、主要對話的模型、剩餘額度 ----------
  let chatModel = null, catalog = null, usage = null, usageKey, catalogJob;
  const loginKeys = { Claude: 'claudeCmd', GPT: 'codexCmd', Antigravity: 'agyCmd' };
  const fmtTok = n => n == null ? '沒有紀錄' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
  const ringTone = v => !Number.isFinite(v) ? 'unread' : v <= 10 ? 'out' : v <= 25 ? 'low' : '';
  // 圓圈畫用掉多少：剛重置是空圈，走滿一圈就是用完；讀不到回 null，不畫也不寫數字
  const ringUsed = left => Number.isFinite(left) ? Math.max(0, Math.min(100, 100 - left)) : null;
  const ring = left => h('span', { class: 'ring ' + ringTone(left), html: '<svg viewBox="0 0 22 22" aria-hidden="true"><circle cx="11" cy="11" r="9"/>' +
    (ringUsed(left) ? '<circle cx="11" cy="11" r="9" pathLength="100" stroke-dasharray="' + ringUsed(left) + ' 100"/>' : '') + '</svg>' });
  const when = t => Number.isFinite(Date.parse(t)) ? new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + ' 重置' : '';
  const lineText = x => (x.label.replace('剩下', '') || '額度') + (Number.isFinite(x.left) ? '用了 ' + percent(ringUsed(x.left)) : checked ? '讀不到' : '讀取中');
  // 圓環看剩最少的那一種
  const tightest = p => quotaLines(p, true).filter(x => Number.isFinite(x.left)).sort((a, b) => a.left - b.left)[0];
  function drawModel() {
    if (!page || !chatModel) return;
    const p = chatModel.provider, name = prettyModel(p, chatModel.using), low = tightest(p);
    const today = usage?.today == null ? '今天還沒有紀錄' : '今天 ' + fmtTok(usage.today) + ' token';
    $('mb').replaceChildren(h('span', { class: 'tk' }, usage ? today : ''), logo(p), h('span', { class: 'mn' }, name), ring(low?.left));
    $('mb').title = p + ' ' + quotaLines(p, true).map(x => [lineText(x), when(x.reset)].filter(Boolean).join('，')).join('\n');
    $('mb').setAttribute('aria-label', today + '，' + aiTitle(p) + ' ' + name + '，' + (low ? lineText(low) : '額度讀不到') + '。點開換模型和看額度');
    if (!$('mp').hidden) drawModels();
  }
  // 登入狀態讀不到就當可用；Gemini 沒有狀態指令，看它的登入檔在不在
  function needsLogin(p) {
    return !!(ctx.state.aiHealth || []).find(x => x.provider === p)?.needsLogin ||
      p === 'Gemini' && catalog?.find(g => g.provider === p)?.available === false;
  }
  // 不能選的原因；保留線只擋自動派工，使用者自己選的不擋
  function modelBlock(p) {
    return needsLogin(p) ? '還沒登入' : '';
  }
  function heldText(p) {
    const hit = usage?.held?.[p];
    return hit ? hit.reason.replace(p + ' ', '') + '。你可以自己選，自動派工不會用它' + (when(hit.until) ? '，' + when(hit.until) : '') + '。' : '';
  }
  // 模型依系列分組；同系列有多個版本才需要再點一層
  const FAMILY = { Claude: /opus|sonnet|haiku|fable/, GPT: /[a-z]+$/, Gemini: /flash-lite|flash|pro|auto/, Antigravity: /[a-z]+(?=-(?:x?high|medium|low)$)/ };
  const cap = x => x.replace(/^[a-z]/, c => c.toUpperCase());
  function prettyModel(p, id) {
    if (!id) return { GPT: '由 Codex 決定', Gemini: '由 Gemini 決定', Antigravity: '由反重力決定' }[p] || 'Sonnet';
    if (p === 'Antigravity') return (catalog?.find(g => g.provider === p)?.models.find(m => m.id === id)?.label || id).replace(/^Gemini /, '');
    const words = id.replace(/^(claude|gpt|gemini)-/, '').replace(/(\d)-(?=\d)/g, '$1.');
    if (p === 'Claude') { const m = /^(opus|sonnet|haiku|fable)(?:-([\d.]+))?$/.exec(words); return m ? cap(m[1]) + (m[2] ? ' ' + m[2] : '') : id; }
    return words.replace(/flash-lite/, 'Flash Lite').split('-').map(cap).join(' ');
  }
  function families(p) {
    const out = new Map();
    for (const m of catalog?.find(g => g.provider === p)?.models || []) {
      const key = FAMILY[p]?.exec(m.id)?.[0] || m.id;
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(m.id);
    }
    const order = ['opus', 'sonnet', 'haiku', 'fable'], at = k => (order.indexOf(k) + 5) % 5;
    const rows = [...out].map(([key, ids]) => ({ key, name: key === 'flash-lite' ? 'Flash Lite' : cap(key), ids }));
    return p === 'Claude' ? rows.sort((x, y) => at(x.key) - at(y.key)) : rows;
  }
  const newest = id => /^(opus|sonnet|haiku|fable|pro|flash|flash-lite)$/.test(id);
  // 一層層點：AI → 系列 → 版本。at 是目前走到哪裡，settingDef 表示正在選新方案預設
  let at = [], settingDef = false, chatDef = { provider: 'Claude', model: 'sonnet' };
  function drawModels(dir) {
    const box = $('mp'), focus = document.activeElement?.closest?.('#mp') && document.activeElement.dataset.m;
    const [p, fam] = at, now = settingDef ? { provider: chatDef.provider, using: chatDef.model } : chatModel;
    const cell = (k, v) => h('div', {}, h('dt', {}, k), h('dd', {}, fmtTok(v)));
    const row = (key, name, right, end, act, on) => button([h('b', {}, name), h('span', {}, right), h('i', { class: end, 'aria-hidden': 'true' })], act, 'mr', { 'data-m': key, 'aria-current': on && 'true' });
    const go = (key, name, right, on) => row(key, name, right, 'gt', () => { at.push(key); drawModels(1); }, on);
    const pick = id => { const on = now.provider === p && now.using === id;
      return row('=' + id, [prettyModel(p, id), newest(id) && h('small', {}, '自動用最新版')], '', on ? 'ck' : '', () => settingDef ? pickDefault(p, id) : pickModel(p, id), on); };
    const head = (...title) => button([h('i', { class: 'lt', 'aria-hidden': 'true' }), h('b', {}, title)], modelBack, 'mr bk', { 'data-m': 'back', 'aria-label': '回上一層' });
    const ais = () => offered().map(x => {
      const why = modelBlock(x), low = tightest(x), on = now.provider === x;
      return go(x, [logo(x), on && h('small', {}, prettyModel(x, now.using))], why ? why : low ? [lineText(low), ring(low.left)] : checked ? '額度讀不到' : '讀取中', on);
    });
    let rows;
    if (p === 'tok') rows = [head('Token 用量'), h('div', { class: 'mo-body' }, h('dl', { class: 'tu' }, cell('這個對話', usage?.talk), cell('今天', usage?.today), cell('本週', usage?.week)),
      h('p', {}, '只算在 TreeFlow 裡用掉的，含快取。本週從星期一算起。'))];
    else if (p && fam) rows = [head(logo(p), h('small', {}, families(p).find(x => x.key === fam)?.name || fam)), ...(families(p).find(x => x.key === fam)?.ids || []).map(pick)];
    else if (p) {
      const why = modelBlock(p), login = needsLogin(p), list = families(p), today = usage?.providers?.[p]?.today;
      const using = now.provider === p && now.using;
      rows = [head(logo(p), settingDef && h('small', {}, '新方案預設')), (why || heldText(p)) && h('p', { class: 'mo-body' }, why || heldText(p)),
        p === 'Antigravity' && !why && h('p', { class: 'mo-body' }, '它只能聊天和規劃，看不到專案檔案。任務卡還不能派給它。'),
        login && button('去登入', () => { modelPop(false); loginKeys[p] ? ctx.api('localAI:login', loginKeys[p]) : ctx.openSettings('login'); }, 'chip'),
        ...(why ? [] : list.length ? list.map(x => x.ids.length > 1 ? go(x.key, x.name, x.ids.includes(using) ? prettyModel(p, using) : '', x.ids.includes(using)) : pick(x.ids[0])) : catalog ? [pick('')] : [h('p', { class: 'mo-body' }, '正在讀取模型')]),
        using && list.length && !list.some(x => x.ids.includes(using)) ? pick(using) : null, // 自己填過的模型也看得到
        h('p', { class: 'mo-body' }, [...quotaLines(p, true).filter(x => Number.isFinite(x.left)).map(x => lineText(x) + (when(x.reset) ? '（' + when(x.reset) + '）' : '')),
          '今天用 ' + fmtTok(today) + (today == null ? '' : ' token')].join('，'))];
    } else if (settingDef) rows = [head('新方案預設用哪個'), ...ais(), h('p', { class: 'mo-body' }, '還沒自己選過模型的方案也會用這個。')];
    else rows = [...ais(), h('hr', {}), row('def', '新方案預設', [logo(chatDef.provider), prettyModel(chatDef.provider, chatDef.model)], 'gt', () => { settingDef = true; drawModels(1); }),
      go('tok', 'Token 用量', usage?.today == null ? '沒有紀錄' : '今天 ' + fmtTok(usage.today))];
    box.replaceChildren(...rows.filter(Boolean));
    if (dir) box.scrollTop = 0;
    const want = dir ? box.querySelector('.mr') : focus && [...box.querySelectorAll('[data-m]')].find(b => b.dataset.m === focus);
    want?.focus({ preventScroll: true });
  }
  function modelBack() {
    if (at.length) at.pop(); else settingDef = false;
    drawModels(-1);
  }
  async function pickDefault(provider, model) {
    try {
      await ctx.api('settings:save', { chatProvider: provider, chatModel: model });
      chatDef = { provider, model };
      at = []; settingDef = false;
      if (chatModel && !chatModel.chosen) loadModel();
      if (!$('mp').hidden) drawModels(-1);
    } catch {} // api 已顯示原因
  }
  function modelPop(on, focus = false) {
    $('mp').hidden = !on;
    $('mb').setAttribute('aria-expanded', String(!!on));
    if (on) {
      const c = $('C').getBoundingClientRect(), b = $('mb').getBoundingClientRect(), edge = Math.max(12, c.right - b.right);
      Object.assign($('mp').style, { right: edge + 'px', bottom: c.bottom - b.top + 6 + 'px', maxHeight: Math.min(520, b.top - c.top - 18) + 'px', width: Math.min(400, c.width - 24) + 'px' });
      at = []; settingDef = false;
      drawModels();
      loadUsage();
      loadCatalog();
      fetchQuota(false);
    }
    if (!on && focus) $('mb').focus({ preventScroll: true });
  }
  function loadCatalog() {
    if (catalog || catalogJob) return;
    catalogJob = ctx.api('models:list').then(r => { catalog = r?.groups || null; if (page) drawModel(); }).catch(() => {}).finally(() => { catalogJob = null; });
  }
  function loadUsage() {
    const owner = page;
    ctx.api('usage:periods').then(r => { if (owner === page && r?.providers) { usage = r; drawModel(); } }).catch(() => {});
  }
  function loadModel() {
    const owner = page;
    ctx.api('chat:model').then(r => { if (owner === page && r?.provider) { chatModel = r; if (r.def) chatDef = r.def; drawModel(); } }).catch(() => {});
    loadUsage();
    loadCatalog();
  }
  async function pickModel(provider, model) {
    const owner = page;
    try {
      const r = await ctx.api('chat:setModel', provider, model);
      if (owner !== page || !r?.provider) return;
      chatModel = r;
      modelPop(false);
      drawModel();
      focusInput();
    } catch {} // api 已顯示原因
  }
  let resetTimer;
  function nextReset(rows, now) {
    const at = rows.flatMap(q => [q?.h5ResetsAt, q?.weekResetsAt]).map(t => Date.parse(t)).filter(t => t > now);
    return at.length ? Math.min(Math.min(...at) - now + 5000, 6 * 3600000) : 0;
  }
  function fetchQuota(force) {
    if (loading || !force && Date.now() - checked < 300000) return;
    const read = name => ctx.api(name, !!force).catch(e => ({ error: e.message }));
    loading = Promise.all([read('quota:status'), read('quota:antigravity')]).then(([rows, buckets]) => {
      quotas = Array.isArray(rows) ? rows : providers.slice(0, 2).map(provider => ({ provider, error: rows.error }));
      agy = buckets;
      checked = Date.now();
      if (!page) return;
      drawQuota();
      loadUsage(); // 保留線有沒有到，跟著一起更新
      // 額度一重置就重讀，不用等下一次定時更新
      if (resetTimer) clearTimeout(resetTimer);
      const next = nextReset(quotas, Date.now());
      if (next) resetTimer = setTimeout(() => { if (page) fetchQuota(true); }, next);
    }).finally(() => { loading = null; });
  }
  function health() {
    const owner = page;
    ctx.api('aiHealth:get').then(rows => {
      if (owner !== page || !Array.isArray(rows)) return;
      ctx.state.aiHealth = rows;
      refreshTimeline();
      drawQuota();
    }).catch(() => {});
  }
  let plans = [], planScroll = 0, planRequest = 0;
  function loadPlans() {
    const owner = page, request = ++planRequest, box = $('plans');
    const draw = rows => {
      const key = JSON.stringify(rows.map(p => [p.dir, p.name, p.exists]));
      if (box.key === key) return;
      const top = box.key ? box.scrollTop : planScroll;
      box.key = key;
      box.replaceChildren(...rows.map(p => button([
        h('b', {}, p.name), !p.exists && h('span', { class: 'sm' }, '找不到資料夾')
      ], () => { if (small()) side('L', false); if (p.dir !== loadedFor) ctx.openProject(p.dir); }, 'plan',
      { title: p.name + '\n' + p.dir, disabled: !p.exists, 'aria-current': String(p.dir === loadedFor) })));
      box.scrollTop = top;
    };
    draw(plans);
    return ctx.api('home').then(({ projects }) => {
      if (owner !== page || request !== planRequest) return;
      plans = projects;
      draw(plans);
    }).catch(() => {});
  }
  function showPlans() {
    health();
    loadPlans();
    drawQuota();
    fetchQuota(true);
    clearInterval(quotaTimer);
    quotaTimer = setInterval(() => fetchQuota(true), 300000);
  }
  const small = () => window.innerWidth < 860;
  const opened = k => !$(k).classList.contains('shut');
  function side(k, on, focus = false) {
    const was = opened(k);
    if (on && small()) side(k === 'L' ? 'R' : 'L', false);
    $(k).classList.toggle('shut', !on);
    if (was !== on) window.TFSea.redraw();
    $(k).inert = !on;
    $('o' + k).hidden = on && !small();
    $('o' + k).setAttribute('aria-expanded', on);
    if (!small()) localStorage.setItem('tf-side-' + k, String(on)); // 窄視窗的抽屜只是暫時蓋上，不記住
    const drawer = small() && (opened('L') || opened('R'));
    $('scrim').classList.toggle('on', drawer);
    $('C').inert = $('orb').inert = drawer;
    if (on && !was && k === 'L') showPlans();
    if (focus) (on ? $(k).querySelector('[data-t]') : $('o' + k)).focus({ preventScroll: true });
  }
  function closeSides() { side('L', false); side('R', false); }
  // 從別處跳到樹上的節點；section 是最上層節點裡要打開的那一區
  function openNode(id = project().root.id, section) {
    if (!page || !treeIndex().byId.has(id)) return;
    if (ctx.state.sheet) ctx.closeSheet();
    openTree(true);
    pick(id);
    const more = $('D').querySelector('details');
    if (more) more.open = true;
    const box = section && [...$('D').querySelectorAll('[data-section]')].find(x => x.dataset.section === section);
    if (!box) return;
    box.open = true;
    // 內容是打開後才載入的，載好再對齊一次
    for (const wait of [50, 700]) setTimeout(() => { if (box.isConnected) box.scrollIntoView({ block: 'start' }); }, wait);
  }
  const openRelease = () => openNode(project().root.id, 'Roblox 測試與發布');
  const detail = id => ctx.select('card', id);
  const status = c => window.TFStatus.cardState(c, project());
  function acceptSnapshot(s) {
    if ((s?.snapshot || s)?.dir === loadedFor && page) ctx.setSnapshot(s);
  }
  async function change(...args) { acceptSnapshot(await ctx.api(...args)); }
  async function runIdeas(id) {
    const owner = page;
    if (!project().root.fullAuto) {
      if (!await ctx.confirmBox('開啟全自動', '依序做會開啟全自動，AI 將自行拆卡、派工和驗收。確定繼續？') || owner !== page) return;
      await change('plan:setFullAuto', true);
    }
    if (id && owner === page) await change('ideas:move', id, project().root.ideas.findIndex(i => i.status === '待做'));
    if (owner === page) await change('ideas:run', true);
  }
  let dragId, showConfirmed = false, confirming = false;
  function confirmButton(target, checked, label) {
    return button(icon(CK), async () => {
      if (confirming) return;
      confirming = true;
      try { await change('work:confirm', target, !checked); }
      catch {} // api 已顯示錯誤，等快照才改畫面
      finally { confirming = false; }
    }, 'tick', { role: 'checkbox', 'aria-checked': String(checked), 'aria-label': '確認 ' + label });
  }
  function jumpToAsk(key) {
    if (small()) closeSides();
    filter = null;
    refreshTimeline();
    const el = document.getElementById('sm-ask-' + key);
    el?.scrollIntoView({ block: 'center' });
    el?.querySelector('input,button')?.focus({ preventScroll: true });
    el?.classList.add('sm-flash');
    setTimeout(() => el?.classList.remove('sm-flash'), 1500);
  }
  function refreshIdeas() {
    const root = project().root, ideas = root.ideas || [], running = root.ideasRunning === true;
    const confirmed = new Set(project().confirmedIdeas || []);
    const key = JSON.stringify([ideas, running, [...confirmed], showConfirmed]);
    if ($('ideas').key === key || dragId) return;
    $('ideas').key = key;
    const left = ideas.filter(i => ['待做','進行中'].includes(i.status)).length;
    const row = i => {
      const checked = confirmed.has(i.id);
      const active = i.status === '進行中';
      const jump = i.status === '等你決定' ? 'idea-' + i.id : i.status === '等你看圖' ? 'card-' + i.reviewCard : '';
      const label = [h('p', {}, i.text.split('\n')[0]), h('p', { class: 'sm soft' }, i.status === '完成' && !checked ? '做完了，等你打勾' : i.status, jump && i.question)];
      return h('div', { class: 'idea', draggable: String(!active), title: i.text + '\n拖曳可以排順序',
        ondragstart: e => { dragId = i.id; e.dataTransfer.effectAllowed = 'move'; },
        ondragend: () => { dragId = null; refreshIdeas(); },
        ondragover: e => { if (dragId && dragId !== i.id) { e.preventDefault(); e.currentTarget.classList.add('drop'); } },
        ondragleave: e => e.currentTarget.classList.remove('drop'),
        ondrop: e => { e.preventDefault(); e.currentTarget.classList.remove('drop'); if (dragId && dragId !== i.id) change('ideas:move', dragId, project().root.ideas.findIndex(x => x.id === i.id)); }
      }, i.status === '完成' ? confirmButton({ idea: i.id }, checked, i.text) : dot(active ? 'work' : jump ? 'wait' : 'todo'),
      jump ? button(label, () => jumpToAsk(jump), 'jump') : h('div', {}, label),
      i.status === '待做' && button('現在做', () => runIdeas(i.id), 'go'),
      !active && button(icon('<svg class="ic" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>'),
        () => change('ideas:remove', i.id), 'ib', { 'aria-label': '刪除 ' + i.id }));
    };
    $('ideas').replaceChildren(h('div', {}, '剩 ' + left + ' 件 ',
      (left || running) ? button(running ? '暫停' : '依序做', () => running ? change('ideas:run', false) : runIdeas()) : null),
      ...ideas.filter(i => !confirmed.has(i.id)).map(row),
      ...(confirmed.size ? [button(showConfirmed ? '收起已確認的' : '已確認 ' + confirmed.size + ' 件', () => {
        showConfirmed = !showConfirmed;
        refreshIdeas();
      }, 'sea-btn', { 'aria-expanded': String(showConfirmed) })] : []),
      ...(showConfirmed ? ideas.filter(i => confirmed.has(i.id)).map(row) : []),
      h('div', { class: 'sm soft' }, '發布給玩家只有你能按', button('前往測試與發布', openRelease, 'go')));
  }

  const human = m => m.role === 'user' && !['系統','靈感清單','AI 試玩'].includes(m.from);
  const ideaId = m => /I-\d+/.exec(m.text)?.[0] || '';
  const messageKey = (m, i) => 'msg:' + (m.id || m.time + ':' + i);
  function groups(list, p) {
    const cards = new Map(p.cards.map(c => [c.id, c])), users = new Map(), out = [];
    let previous, lastHuman;
    function add(key, title, rows) {
      if (rows.length) out.push({ key, title, rows, cancelled: rows.every(c => c.status === '已取消') });
    }
    list.forEach((m, i) => {
      if (m.role === 'user') {
        if (m.id) users.set(m.id, m);
        if (human(m)) lastHuman = m;
        if (human(m) || m.from === '靈感清單' || m.from === '系統') previous = m;
      }
      if (m.role !== 'agent') return;
      const rows = [];
      for (const id of m.createdCards || m.cards || []) if (cards.has(id)) { rows.push(cards.get(id)); cards.delete(id); }
      const u = users.get(m.replyTo) || previous;
      const text = u?.from === '系統' ? (rows.length === 1 ? rows[0].goal : lastHuman?.text) :
        u?.from === '靈感清單' ? p.root.ideas?.find(x => x.id === ideaId(u))?.text ||
        u.text.split('\n')[0].replace(/^.*?）：/, '') : u?.text;
      const title = [...String(text || rows[0]?.goal || '任務').split(/\r?\n/)[0]];
      add(messageKey(m, i), title.slice(0,24).join('') + (title.length > 24 ? '…' : ''), rows);
    });
    for (const j of p.flow?.jobs || []) {
      const rows = j.cards.filter(id => cards.has(id)).map(id => { const c = cards.get(id); cards.delete(id); return c; });
      if (!['完成', '已取消'].includes(j.status)) add('job:' + j.id, j.name, rows);
    }
    add('other', '其他任務', [...cards.values()].filter(c => !['完成','已取消'].includes(c.status)));
    return out;
  }

  const history = new Map();
  function remember(e) {
    const list = history.get(e.cardId) || [];
    list.push(e);
    history.set(e.cardId, list.slice(-400));
  }
  function currentLogs(c) {
    const list = history.get(c.id) || logs.filter(e => e.cardId === c.id);
    const last = list.findLastIndex(e => e.kind === 'done');
    return list.slice(last + 1);
  }
  async function pastLogs(owner) {
    // 分批讀取，避免大量歷史任務同時發出 IPC。
    const todo = project().cards.filter(c => !['完成','已取消'].includes(c.status) ||
      c.attempts?.some(a => a.renders || a.referenceImages || a.modelReview));
    while (todo.length && owner === page) {
      await Promise.all(todo.splice(0, 4).map(async c => {
        const past = await ctx.api('card:logs', c.id).catch(() => []);
        if (owner !== page || !Array.isArray(past)) return;
        const all = [...past, ...history.get(c.id) || []];
        history.set(c.id, [...new Map(all.map(e => [e.time + e.kind + e.text, e])).values()].slice(-400));
      }));
      if (owner === page) refreshTimeline();
    }
  }
  const tokens = c => (c.usage?.inputTokens || 0) + (c.usage?.outputTokens || 0);
  function seconds(c) {
    const attempts = (c.attempts || []).filter(a => Number.isFinite(a.minutes));
    let total = attempts.reduce((sum, a) => sum + a.minutes * 60, 0);
    if (status(c).key === 'running') {
      const start = currentLogs(c).find(e => /^第 1 次執行（/.test(e.text));
      const elapsed = Date.now() - Date.parse(start?.time);
      if (!Number.isFinite(elapsed) || elapsed < 0) return null;
      total += elapsed / 1000;
    } else if (!attempts.length) return null;
    return total;
  }
  function elapsed(rows) {
    const times = rows.map(seconds);
    if (!rows.length || times.includes(null)) return '';
    const s = Math.floor(times.reduce((a,b) => a+b, 0));
    return s < 60 ? s + ' 秒' : Math.floor(s/60) + ' 分 ' + String(s%60).padStart(2,'0') + ' 秒';
  }
  function clock(rows) {
    const live = rows.some(c => status(c).key === 'running');
    const el = h('span', { class: live ? 'num elapsed' : 'num' }, ' ');
    el.tick = () => {
      const value = elapsed(rows);
      if (el.firstChild.data !== value) el.firstChild.data = value;
    };
    el.tick();
    return el;
  }
  function blocked(provider) {
    if (!providers.includes(provider)) return '未知供應商';
    if (provider === 'Antigravity') return '讀寫限制修好前先不能用';
    if (!offered().includes(provider)) return '現在沒有使用 Gemini';
    const a = ctx.state.aiHealth?.find(x => x.provider === provider);
    return a && (a.needsLogin || a.usable === false || /未登入|未安裝|登入失效|滿載/.test(a.status)) ? a.status || '無法使用' : '';
  }
  const actual = c => aiName(c).split(' ')[0];
  function reject(id, note, provider) {
    if (!note?.trim() || provider && blocked(provider)) return;
    return change('card:reject', id, note.trim(), provider ? { provider, redo: true } : { redo: true });
  }
  function reassign(c, provider) {
    if (blocked(provider) || actual(c) === provider) return;
    return change('card:reassign', c.id, provider);
  }
  function backForm(c, close) {
    const text = h('textarea', { 'aria-label': '哪裡要改', placeholder: '哪裡要改？想到什麼就寫什麼' });
    const submit = h('button', { class: 'sea-btn pri', disabled: true }, '打回重做');
    const locked = c.provider === 'Antigravity' || c.provider === 'Gemini' && !offered().includes('Gemini');
    // 選中的反白；沒換就是維持原設定
    const old = c.provider || 'Claude';
    let chosen = locked ? '' : old;
    const pick = p => { chosen = p; [...who.children].forEach(b => b.setAttribute('aria-pressed', String(b.dataset.p === p))); };
    const who = h('div', { class: 'picks' }, (providers.includes(old) ? offered() : [old, ...offered()]).map(p => {
      const why = p === old && !locked ? '' : blocked(p);
      return button(providers.includes(p) ? logo(p) : p, () => pick(p), 'pick', { 'data-p': p, disabled: !!why, 'aria-pressed': String(p === chosen),
        title: [aiTitle(p), why || p === old && '原本的'].filter(Boolean).join('，') });
    }));
    text.oninput = () => { submit.disabled = !text.value.trim(); };
    return h('form', { class: 'back', onsubmit: async e => {
      e.preventDefault();
      if (!text.value.trim() || submit.disabled) return;
      submit.disabled = true;
      const provider = chosen === old ? '' : chosen;
      if (!provider && locked) { ctx.toast(blocked(c.provider), true); text.oninput(); return; }
      if (provider && blocked(provider)) { ctx.toast(blocked(provider),true); text.oninput(); return; }
      try { await reject(c.id, text.value, provider); close(); } catch { text.oninput(); }
    } }, text, h('div', { class: 'chips' }, (c.criteria || []).map(x => {
      const note = '沒做到：' + x;
      return button(note, () => { text.value = [text.value.trim(), note].filter(Boolean).join('，'); text.oninput(); text.focus(); }, 'chip');
    })), h('div', { class: 'ends' }, h('div', { class: 'who', role: 'group', 'aria-label': '由誰重做' }, '由誰重做', who), button('取消', close), submit));
  }
  function chooseAI(c, close) {
    const box = h('div', { class: 'ais' });
    box.redraw = () => box.replaceChildren(...offered().map(p => {
      const reason = [p === actual(c) && '剛剛沒做好', blocked(p)].filter(Boolean).join(' · ');
      return button([logo(p), h('b', {}, h('span', { class: 'sm soft' }, quotaText(p))), reason],
        () => reassign(c, p), '', { disabled: !!reason });
    }), button('先不換', close));
    box.redraw();
    health();
    fetchQuota(false);
    return box;
  }
  function expandable(title, make) {
    const wrap = h('div', {});
    const close = () => { wrap.replaceChildren(trigger); trigger.focus({ preventScroll: true }); };
    const trigger = button(title, () => {
      const body = make(close);
      wrap.replaceChildren(body);
      body.querySelector('textarea,button:not(:disabled)')?.focus();
      body.scrollIntoView({ block: 'nearest' });
    });
    wrap.append(trigger);
    return wrap;
  }
  function confirmCard(q, c) {
    const gallery = (title, list) => list?.length ? h('div', {}, title, h('div', { class: 'sm-shots' }, list.map(thumb))) : null;
    const suggested = /(?:〔建議〕|建議[：:])\s*\S/.test(q.hint);
    const input = q.answer ? h('input', { 'data-ask': q.key, placeholder: q.place || (suggested ? '你的答案（可留空照 AI 建議）' : '你的答案') }) : null;
    const run = fn => async e => {
      const b = e.currentTarget;
      b.disabled = true;
      try { await fn(input?.value.trim()); } catch {} finally { b.disabled = false; }
    };
    return h('div', { class: c ? 'sm-confirm' : 'sm-confirm card wait', id: 'sm-ask-' + q.key },
      h('b', {}, plain(q.kind)), !c && h('p', {}, q.title), q.hint && h('p', { class: 'soft' }, q.hint),
      gallery('這一版成品（點圖放大）', q.shots), gallery('參考圖', q.refs), gallery('上一版', q.prev), input,
      h('div', { class: 'ends' }, q.yes && button(q.reason ? '保留' : q.yes, run(q.onYes), 'sea-btn pri'),
        q.reason ? expandable('打回', close => backForm(c, close)) : q.no && button(q.no, run(q.onNo))));
  }

  // ---------- 開發過程小視窗：有卡片在跑就自己出現，一張一個 ----------
  const wins = new Map(), cells = new Map();
  let liveOpen = false, bigId = null, liveBeat = 0; // 每 0.4 秒看一次
  const liveCards = () => project().cards.filter(c => status(c).key === 'running');
  // 顯示程式碼、差異或模型圖；開始驗收後，或還沒動檔案時，改顯示這張卡的紀錄
  function liveView(c, count) {
    const lines = currentLogs(c).filter(l => !LOG_SKIP.test(l.text)), start = Date.parse(lines[0]?.time) || 0;
    const seen = window.TFPreview?.latest?.(c.id, start);
    const check = lines.findLast(l => /驗收|測試|試玩/.test(l.text));
    if (seen && !(check && Date.parse(check.time) > seen.time)) return seen.kind === 'image' ? seen : { ...seen, lines: seen.lines.slice(-count) };
    return { kind: 'log', testing: !!check, lines: lines.slice(-Math.min(count, 12)).map(l => ({ t: '', line: plain(l.text).trim().split(/\r?\n/).at(-1).slice(0, 160) })) };
  }
  function drawView(body, view) {
    if (view.kind === 'image') return body.replaceChildren(view.src ? h('img', { src: view.src, alt: '' }) : h('p', {}, '圖片載入中'));
    if (!view.lines.length) return body.replaceChildren(h('p', {}, '正在準備'));
    body.replaceChildren(...view.lines.map(x => {
      const row = h('div', { class: x.t === '+' ? 'add' : x.t === '-' ? 'del' : '' });
      if (view.kind !== 'log' && window.TFPreview?.highlight) window.TFPreview.highlight(row, x.line || ' '); else row.textContent = x.line || ' ';
      return row;
    }));
  }
  function makeWin(c, big) {
    const el = button([h('span', { class: 'wh' }, h('span', { class: 'sea-dot work' }), h('b', {}, c.id + ' ' + c.goal), h('span', { class: 'num' }, '')),
      h('div', { class: 'wb', 'aria-hidden': 'true' }), big && h('div', { class: 'wf' }, '')],
    () => big ? growWin(c.id) : openLive(true, wins.size > 2 ? null : c.id), 'win', { 'aria-label': (big ? '放大或縮小：' : '看開發過程：') + c.goal });
    return el;
  }
  function growWin(id) {
    bigId = bigId === id ? null : id;
    live();
    cells.get(id)?.scrollIntoView({ block: 'nearest' });
  }
  function paintWin(el, c, big) {
    const s = phase(c), work = s === 'work', head = el.children[0], body = el.children[1];
    const dotClass = 'sea-dot ' + s, who = work ? actual(c) : '', label = work ? elapsed([c]) || '' : { done: '做完了', wait: '等你決定', err: '卡住', stop: '已取消' }[s] || '停下來了';
    if (head.children[0].className !== dotClass) head.children[0].className = dotClass;
    if (el.label !== who + label) {
      el.label = who + label;
      head.children[2].replaceChildren(...(providers.includes(who) ? [logo(who)] : []), label);
    }
    el.classList.toggle('ok', !work);
    const view = liveView(c, big ? (bigId === c.id ? 28 : 13) : 6), key = JSON.stringify(view);
    if (el.key !== key) {
      el.key = key;
      body.className = 'wb ' + view.kind;
      drawView(body, view);
    }
    if (big) {
      const now = view.file || (work ? '' : label);
      if (el.children[2].textContent !== now) el.children[2].textContent = now;
    }
  }
  function live() {
    if (!page) return;
    const on = liveCards();
    if (!on.length && !wins.size && !cells.size) { if (!$('live').hidden) { $('live').hidden = true; $('log').classList.remove('room'); } return; }
    const box = $('live'), all = new Map(project().cards.map(c => [c.id, c]));
    box.hidden = false;
    for (const c of on) if (!wins.has(c.id)) { const el = makeWin(c); wins.set(c.id, el); box.append(el); }
    for (const [id, el] of [...wins]) {
      const c = all.get(id);
      if (c) paintWin(el, c);
      if (on.some(x => x.id === id)) continue;
      wins.delete(id); // 做完先停一下讓人看到，再收掉
      setTimeout(() => { el.classList.add('bye'); setTimeout(() => el.remove(), 450); }, 1500);
    }
    // 旁邊放不下就縮成一條，擺在輸入框上方，不蓋住輸入框和按鈕
    const column = $('C').getBoundingClientRect(), input = $('box').getBoundingClientRect(), log = $('log');
    const tight = column.right - input.right < 272, deck = wins.size > 2 || tight && wins.size > 1, room = tight && wins.size > 0;
    box.classList.toggle('mini', tight);
    box.classList.toggle('deck', deck);
    box.style.right = (tight ? Math.max(12, column.right - input.right) : 14) + 'px';
    box.style.bottom = (tight ? column.bottom - $('foot').getBoundingClientRect().top + 6 : 14) + 'px';
    if (log.classList.contains('room') !== room) {
      const low = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      log.classList.toggle('room', room);
      if (low) log.scrollTop = log.scrollHeight;
    }
    [...wins.values()].forEach((el, i) => {
      el.style.setProperty('--i', Math.min(i, 3));
      el.classList.toggle('back', deck && i > 0);
      el.classList.toggle('far', deck && i > 3);
      el.tabIndex = deck && i ? -1 : 0;
    });
    $('cnt').hidden = !deck;
    if (deck && $('cnt').textContent !== wins.size + ' 件') $('cnt').textContent = wins.size + ' 件';
    if (!liveOpen) return;
    for (const c of on) if (!cells.has(c.id)) { const el = makeWin(c, true); cells.set(c.id, el); $('grid').append(el); }
    for (const [id, el] of [...cells]) {
      const c = all.get(id);
      if (!c) { el.remove(); cells.delete(id); continue; }
      el.classList.toggle('big', bigId === id);
      el.style.order = bigId === id ? -1 : phase(c) === 'work' ? 0 : 1;
      paintWin(el, c, true);
    }
    const title = on.length ? '正在同時做 ' + on.length + ' 件事' : '現在沒有在做的事';
    if ($('ph').textContent !== title) $('ph').textContent = title;
  }
  function openLive(on, id = null) {
    liveOpen = on;
    bigId = on ? id : null;
    page.classList.toggle('plive', on);
    $('P').inert = !on;
    $('main').inert = $('orb').inert = on;
    window.TFSea.pause('live', on);
    if (on) { live(); $('px').focus({ preventScroll: true }); }
    else {
      setTimeout(() => { if (!liveOpen) { cells.forEach(el => el.remove()); cells.clear(); } }, 500);
      focusInput();
    }
  }

  // ---------- 流程畫面 ----------
  let flowOpen = false;
  function openFlow(on, jobId) {
    if (!window.TFFlowMap || on === flowOpen) return;
    if (small()) closeSides();
    flowOpen = on;
    page.classList.toggle('pflow', on);
    $('F').inert = !on;
    $('main').inert = $('orb').inert = on;
    window.TFSea.pause('flow', on);
    window.TFFlowMap.show(on);
    if (on) { if (jobId) window.TFFlowMap.focus(jobId); }
    else focusInput();
  }
  // 每件要你處理的事放在它所屬的圖示：反問和要不要開始在主管 AI，卡住的在卡住那一步，其他都在「我打勾」
  function askNode(a) {
    const g = project().flow?.graph.nodes || [], first = t => (g.find(n => n.t === t) || g.find(n => n.t === 'boss') || g.find(n => n.t === 'talk'))?.id; // 圖示被拿掉時回到對話，那裡什麼都看得到
    if (a.key === 'q' || a.key.startsWith('idea-') || a.key.startsWith('login-')) return first('boss');
    const j = a.key.startsWith('job-') && project().flow.jobs.find(x => 'job-' + x.id === a.key);
    return j ? j.at || first('boss') : first('ok');
  }
  let menuOpen = false;
  function planMenu(on) {
    const m = $('pmenu');
    menuOpen = on;
    m.hidden = !on;
    page.querySelector('.m-plan')?.setAttribute('aria-expanded', String(on));
    if (!on) return;
    const item = (text, fn, attrs = {}) => button(text, () => { planMenu(false); fn(); }, '', { role: 'menuitem', ...attrs });
    const draw = rows => m.replaceChildren(...rows.map(p => item(p.name + (p.exists === false ? '（找不到資料夾）' : ''), () => { if (p.dir !== loadedFor) ctx.openProject(p.dir); }, { 'aria-current': String(p.dir === loadedFor), disabled: p.exists === false })),
      h('hr', {}), item('樹狀圖', () => { openFlow(false); openTree(true); }), item('設定', () => ctx.openSettings()));
    draw(plans.length ? plans : [{ name: project().root.name, dir: loadedFor }]);
    m.querySelector('button')?.focus({ preventScroll: true });
    loadPlans().then(() => { if (menuOpen && page && !m.contains(document.activeElement)) draw(plans); else if (menuOpen && page) { draw(plans); m.querySelector('[aria-current=true]')?.focus({ preventScroll: true }); } });
  }
  // 「Claude sonnet」拆成家和模型，畫成圓圈
  const aiPair = c => { const [p, ...rest] = aiName(c).split(' '); return providers.includes(p) ? pretty([p, rest.join(' ')]) : ['', '自動']; };
  const pretty = ([p, m]) => [p, m && prettyModel(p, m) || m || ''];
  function bindFlow() {
    if (!window.TFFlowMap || !window.TFPages) return;
    const pages = window.TFPages, call = async (...args) => { const r = await ctx.api(...args); if (r?.snapshot) acceptSnapshot(r.snapshot); return r; };
    const openPage = (n, el) => {
      if (['talk', 'boss'].includes(n.t)) return openFlow(false);
      planMenu(false);
      $('F').inert = true;
      pages.open(n, el);
    };
    let asks = [], asksAt = 0;
    const waiting = () => { if (Date.now() - asksAt > 150) { asks = confirms(); asksAt = Date.now(); } return asks; };
    pages.mount($('N'), { project, call, toast: ctx.toast, ai: aiPair, pretty, image: loadImage, openCard: detail, openShot: (rel, label) => openShot({ rel, label }),
      target: c => { const n = treeIndex().byId.get(c.target); return n?.path || n?.name || c.id; },
      testing: c => liveView(c, 1).testing === true, view: id => liveView(project().cards.find(c => c.id === id) || { id }, 60), draw: drawView,
      lastLog: id => { const c = project().cards.find(x => x.id === id); return c ? plain(currentLogs(c).filter(l => !LOG_SKIP.test(l.text)).at(-1)?.text).split(/\r?\n/)[0].slice(0, 80) : ''; },
      asks: n => confirms().filter(a => askNode(a) === n.id), askCard: a => confirmCard(a),
      closed: () => { $('F').inert = !flowOpen; if (flowOpen) window.TFFlowMap.refresh(); } });
    window.TFFlowMap.mount($('F'), { toast: ctx.toast, confirm: ctx.confirmBox, page: openPage, menu: () => planMenu(!menuOpen), openCard: detail, call,
      // 流程自己的工作已經算在圖示上，這裡只補其他要你處理的事
      todo: n => waiting().filter(a => !a.key.startsWith('job-') && askNode(a) === n.id).length,
      busy: () => pages.features().filter(f => f.id === 'other').flatMap(f => f.w).filter(w => ['write', 'test'].includes(w.s)).length,
      working: n => { const s = { code: 'write', file: 'write', test: 'test' }[n.t]; return !!s && pages.features().some(f => f.w.some(w => w.s === s)); },
      rows: n => { const l = pages.alive(pages.features());
        return n.t === 'feat' && l.length ? l.map(f => [f.name, pages.ring(f.s, f.ai)]) : n.t === 'code' && l.some(f => f.w.length) ? l.flatMap(f => f.w).filter(w => w.s !== 'done').map(w => [w.name, pages.ring(w.s, w.ai)]) : null; } });
    page.addEventListener('pointerdown', e => { if (menuOpen && !e.target.closest('#pmenu,.m-plan')) planMenu(false); });
    $('oF').onclick = () => openFlow(true);
  }

  // 只移動順序改變的節點，資料相同時連 focus、選字與原生 details 都留在原處。
  function reconcile(parent, entries) {
    const old = new Map([...parent.children].map(el => [el.key, el]));
    const wanted = new Set(entries.map(r => r[0]));
    for (const [key, el] of old) if (!wanted.has(key)) el.remove();
    entries.forEach(([key, data, make, patch], i) => {
      const before = old.get(key), signature = JSON.stringify(data);
      let el = before;
      if (!el || el.signature !== signature && !el.editing) {
        el = make();
        el.key = key;
        el.signature = signature;
        if (before) {
          el.style.animation = 'none';
          if (before.open) el.open = true;
          before.replaceWith(el);
        }
      }
      if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] || null);
      patch?.(el);
    });
  }
  const phase = c => c.decision && !['已取消','完成'].includes(c.status) ? 'wait' :
    ({ running: 'work', review: 'wait', stuck: 'err', done: 'done', cancelled: 'stop' })[status(c).key] || 'todo';
  async function cancelCard(c) {
    if (await ctx.confirmBox('取消這張卡', c.id + ' ' + c.goal + '。之後可以在樹的最上層節點「全部任務卡」裡恢復。')) await change('card:cancel', c.id);
  }
  function subtask(el, c, q) {
    const s = status(c), state = phase(c), lines = history.get(c.id) || [];
    const last = c.attempts?.at(-1);
    const error = lines.findLast(l => l.kind === 'error')?.text || last?.runsDetail?.at(-1)?.reason ||
      last?.reason || last?.checks?.find(x => x.startsWith('失敗'));
    const sub = state === 'work' ? currentLogs(c).findLast(l => !LOG_SKIP.test(l.text))?.text?.trim().split(/\r?\n/).at(-1) : state === 'err' ? error || '沒有錯誤說明，請點卡號查看紀錄' : '';
    const shots = lines.flatMap(l => l.images || []).slice(-8);
    const ref = lines.some(l => l.refGroup);
    el.className = 'st ' + state;
    const parts = [
      ['row', [c.goal,s,state,aiName(c),tokens(c),c.attempts?.map(a => a.minutes)], () => h('div', { class: 'sea-row' },
        dot(state), button([c.id + ' ' + c.goal, h('span', { class: 'sm soft' },
          [s.label, s.note, aiMark(aiName(c)), tokens(c) && ctx.fmtTokens(tokens(c)) + ' token'].filter(Boolean).flatMap((x, i) => i ? [' · ', x] : [x]))], () => detail(c.id), 'target'), clock([c]))]
    ];
    if (sub) parts.push(['sub', sub, () => h('div', { class: 'sub' }, plain(sub).slice(-360))]);
    const recent = lines.filter(l => !LOG_SKIP.test(l.text)).slice(-4);
    if (recent.length) parts.push(['logs', recent, () => h('details', { class: 'task-log sm soft' },
      h('summary', {}, '任務紀錄'), recent.map(l => h('p', {}, ctx.time(l.time), ' ', plain(l.text).slice(0,240))))]);
    if (shots.length || ref) parts.push(['shots', [shots,ref], () => h('div', { class: 'sm-shots' }, shots.map(thumb),
      ref && button('重生參考圖', async () => {
        const r = await ctx.api('refs:regenerate', c.id);
        ctx.toast(r?.moved ? '下次開工會重新生成參考圖' : '找不到這組參考圖');
      }, 'small'))]);
    if (q) parts.push(['confirm', [q,c.criteria,c.provider], () => confirmCard(q, c)]);
    // 等你決定的卡有自己的確認框；其他沒做完的卡直接在這裡操作
    const queued = project().queued?.includes(c.id);
    if (['todo','work'].includes(state)) parts.push(['acts', [state,queued,c.provider,c.status], () => h('div', { class: 'acts' },
      state === 'work' || queued ? button('停止', () => change('card:stop', c.id), 'go') :
        button('派出', () => change('card:run', c.id), 'go',
          { disabled: c.provider === 'Antigravity', title: c.provider === 'Antigravity' ? blocked(c.provider) : '' }),
      button('看紀錄', () => detail(c.id), 'go'),
      state === 'todo' && !queued && button('取消', () => cancelCard(c), 'go'))]);
    if (state === 'err') parts.push(['err', [actual(c), c.provider], () => h('div', { class: 'acts' },
      button('再試一次', () => change('card:run', c.id), 'sea-btn pri',
        { disabled: c.provider === 'Antigravity', title: c.provider === 'Antigravity' ? blocked(c.provider) : '' }), expandable('換一家 AI 做', close => chooseAI(c, close)),
      button('看紀錄', () => detail(c.id)), button('取消', () => cancelCard(c)))]);
    reconcile(el, parts);
  }
  let othersOpen = false;
  function groupEntry(g, asks) {
    const rows = g.rows;
    if (g.cancelled) return ['group:' + g.key, g.title, () => h('p', { class: 'sm soft' }, g.title + ' · 全部已取消')];
    return ['group:' + g.key, null, () => h('section', {}, h('div', { class: 'ch' }), h('div', { class: 'in' }), h('div', { class: 'cf' })), el => {
      const states = rows.map(phase), done = states.filter(x => x === 'done').length;
      const state = ['err','wait','work','todo','done'].find(x => states.includes(x)) || 'stop';
      const label = { work: states.filter(x => x === 'work').length + ' 件進行中', wait: '等你決定', err: '卡住', todo: '待辦', done: '做完了', stop: '已停止' }[state];
      el.className = 'card ' + state + (state !== 'work' && states.includes('work') ? ' work' : '');
      el.dataset.s = state;
      const [head, body, foot] = el.children;
      reconcile(head, [['title', g.title, () => h('div', {}, h('h3', {}, g.title))], ['pill', label, () => h('span', { class: 'pill' }, label)]]);
      // 沒開始的雜項預設收合；有卡在跑、卡住或等決定時一定攤開。
      const idle = g.key === 'other' && states.every(x => x === 'todo');
      reconcile(body, [['root', [rows.length, done, idle, othersOpen], () => idle
        ? button([icon(FORK), h('span', {}, '還沒開始的任務 ' + rows.length + ' 件'), h('span', { class: 'go' }, othersOpen ? '收起' : '展開')],
          () => { othersOpen = !othersOpen; refreshTimeline(); }, 'root', { 'aria-expanded': String(othersOpen) })
        : h('div', { class: 'root' }, icon(FORK), g.key === 'other' ? '沒做完的任務 ' + rows.length + ' 件' : '拆成 ' + rows.length + ' 件事，做完 ' + done + ' 件')],
        ...(idle && !othersOpen ? [] : rows).map(c => [c.id, null, () => h('div', {}), step => subtask(step, c, asks.get('card-' + c.id))])]);
      const live = rows.filter(c => status(c).key === 'running' || project().queued?.includes(c.id));
      const stopped = rows.filter(c => c.provider !== 'Antigravity' && status(c).key === 'todo' && !c.decision &&
        (c.attempts?.at(-1)?.type === '交接' || history.get(c.id)?.some(e => e.text === '已停止')));
      const total = rows.reduce((v,c) => v + tokens(c),0);
      const items = [['totals', [rows.map(c => [c.id,status(c).key,c.attempts?.map(a => a.minutes)]),total], () =>
        h('span', { class: 'sm soft num' }, clock(rows.filter(c => c.attempts?.length || phase(c) === 'work')), total ? '  ' + ctx.fmtTokens(total) + ' token' : '')]];
      const active = rows.filter(c => c.status !== '已取消');
      if (active.length && active.every(c => c.status === '完成')) {
        const cards = active.map(c => c.id), checked = active.every(c => c.isConfirmed);
        items.unshift(['confirm', [cards, checked, g.title], () => h('div', { class: 'conf' },
          confirmButton({ cards }, checked, g.title), checked ? '你已確認' : '看過沒問題就打勾')]);
      }
      if (live.length || stopped.length) {
        const ids = (live.length ? live : stopped).map(c => c.id);
        items.push(['action', [ids,live.length], () => button(live.length ? '停止' : '繼續', () =>
          Promise.all(ids.map(id => change(live.length ? 'card:stop' : 'card:run', id))))]);
      }
      reconcile(foot, items);
    }];
  }

  function edited(update) {
    const m = messages?.find(x => x.id === update.id);
    if (!m) return;
    m.original ??= m.text;
    Object.assign(m, update);
    refreshTimeline();
  }
  function edit(m, el) {
    el.editing = true;
    const original = m.text;
    const t = h('textarea', { 'aria-label': '編輯訊息' }, m.text);
    const end = () => {
      el.editing = false;
      el.signature = null;
      const parent = el.parentNode, key = el.key;
      if (!parent) return;
      refreshTimeline();
      [...parent.children].find(n => n.key === key)?.querySelector('button')?.focus({ preventScroll: true });
    };
    const cancel = button('取消', end);
    const submit = h('button', { class: 'sea-btn pri' }, '重新送出');
    const note = h('span', { role: 'status' });
    const form = h('form', { class: 'ed', onsubmit: async e => {
      e.preventDefault();
      const text = t.value.trim();
      if (!text || submit.disabled) return;
      if (text === m.text) return end();
      note.textContent = '正在照新的說法調整…';
      submit.disabled = cancel.disabled = t.readOnly = true;
      const owner = page;
      pending++;
      refreshTimeline();
      try {
        const reply = await ctx.api('chat:edit', m.id, text);
        if (reply === null) throw Error('編輯失敗');
        if (page !== owner) return;
        if (m.text === original) edited({ id: m.id, text, edited: true });
        end();
      } catch {
        submit.disabled = cancel.disabled = t.readOnly = false;
        note.textContent = '調整失敗，原訊息已保留';
        t.focus();
      } finally {
        if (page === owner) { pending--; refreshTimeline(); }
      }
    } }, t, h('div', { class: 'ends' }, note, cancel, submit));
    el.replaceChildren(form);
    t.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.stopPropagation(); if (!cancel.disabled) end(); }
      else if (enter(e)) { e.preventDefault(); form.requestSubmit(); }
    };
    t.focus();
    t.setSelectionRange(t.value.length, t.value.length);
  }
  function visibleReply(m, group) {
    if (!group || group.cancelled || !m.text?.includes('〔已建立')) return m;
    const ids = new Set(group.rows.map(c => c.id));
    let fence;
    const text = m.text.split('\n').filter(line => {
      // 保留 Markdown 程式碼範例。
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker && !fence) fence = marker;
      else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = null;
      if (fence) return true;
      const match = /^ {0,3}〔已建立\s+(T-\d+)[：:].*〕\s*$/.exec(line);
      return !match || !ids.has(match[1]);
    }).join('\n');
    return text.trim() ? { ...m, text } : null;
  }
  function bubble(m) {
    if (m.role === 'agent') return h('div', { class: 'ai', title: ctx.time(m.time) }, messageBody(m.text));
    const el = h('div', { class: 'me', title: ctx.time(m.time) },
      m.quote && h('span', { class: 'q' }, $('quote').firstElementChild.cloneNode(true), m.quote.name),
      h('p', {}, m.text), h('div', { class: 'mb' }, m.edited && h('span', { title: m.original }, '已編輯'),
        button([icon(PEN), '編輯'], () => edit(m, el), 'edit')));
    return el;
  }
  function refreshTimeline() {
    if (!page?.isConnected) return;
    const log = $('log'), top = log.scrollTop, bottom = log.scrollHeight - top - log.clientHeight < 40;
    const p = project(), entries = [], idx = filter && treeIndex();
    if (filter && !idx.byId.has(filter)) filter = null;
    const hit = c => !filter || cardHits(idx, c, filter);
    const asks = new Map(confirms().map(q => [q.key, q]));
    const runs = new Map(groups(messages, p).map(g => [g.key,g]));
    function visibleGroup(g) {
      if (!g) return null;
      const rows = g.rows.filter(hit);
      return rows.length ? { ...g, rows, cancelled: rows.every(c => c.status === '已取消') } : null;
    }
    let system;
    // 登入或滿載通知只留最新、而且現在仍然不能用的，過時的收起來（紀錄檔保留）。
    const latest = new Map();
    const notice = m => m.role === 'system' && /^(?:🔑|⏳)?\s*(Claude|GPT|Gemini|Antigravity) (?:未登入|未安裝|登入失效|已恢復可用|服務暫時滿載)/u.exec(m.text)?.[1];
    messages.forEach(m => { const p = notice(m); if (p) latest.set(p, m); });
    const stale = m => { const p = notice(m); return p && (latest.get(p) !== m || !blocked(p)); };
    messages.forEach((m,i) => {
      const key = messageKey(m, i);
      if (stale(m)) return;
      if (filter && !(m.createdCards || m.cards || []).some(id => p.cards.some(c => c.id === id && hit(c)))) return;
      const group = visibleGroup(runs.get(key));
      if (human(m) || m.role === 'agent') {
        system = null;
        const shown = m.role === 'agent' ? visibleReply(m, group) : m;
        if (shown) entries.push([key, shown, () => bubble(shown)]);
      } else if (/^之後由 .+回覆$/.test(m.text)) {
        system = null;
        entries.push([key, m, () => h('p', { class: 'changed' }, m.text)]);
      } else {
        if (!system) {
          const lines = system = [];
          entries.push([key, lines, () => h('details', { class: 'sm soft notice' },
            h('summary', {}, (lines.length > 1 ? lines.length + ' 則 · ' : '') + lines.at(-1)),
            lines.map(line => h('p', {}, line)))]);
        }
        system.push(m.from === '靈感清單' ? '開始做靈感 ' + ideaId(m) : plain(m.text));
      }
      if (group) entries.push(groupEntry(group, asks));
    });
    // 流程裡正在做的功能：走到哪一站，底下是它派出去的卡
    if (!filter) for (const j of p.flow?.jobs || []) if (j.status === '進行中') {
      const node = p.flow.graph.nodes.find(n => n.id === j.at), last = j.log?.at(-1)?.text || '';
      entries.push(['flow:' + j.id, [j.name, node?.n, last], () => h('div', { class: 'card work' }, h('div', { class: 'in fj' }, dot('work'),
        h('p', {}, h('b', {}, j.name), h('span', { class: 'sm soft' }, '　' + (node?.n || '') + (last ? '：' + last : ''))), button('看流程', () => openFlow(true, j.id), 'go')))]);
      const g = visibleGroup(runs.get('job:' + j.id));
      if (g) entries.push(groupEntry(g, asks));
    }
    const other = visibleGroup(runs.get('other'));
    if (other) entries.push(groupEntry(other, asks));
    if (!filter) for (const [key,q] of asks) if (!key.startsWith('card-')) entries.push(['ask:' + key,q,() => confirmCard(q)]);
    if (!entries.length) entries.push(['empty',filter,() => h('div', { class: 'none' },
      h('h2', {}, filter ? '這個節點目前還沒有開發過程。' : '想做什麼？'),
      !filter && h('p', { class: 'soft' }, '說一句就好，AI 會先問清楚，再開始做。'))]);
    reconcile(log, entries);
    $('filter').hidden = !filter;
    if (filter && $('filter').key !== filter) $('filter').replaceChildren('只看「' + idx.byId.get(filter).name + '」的過程 ',
      button('顯示全部', () => { filter = null; refreshTimeline(); }, 'small'));
    $('filter').key = filter;
    log.scrollTop = bottom ? log.scrollHeight : top;
    const n = p.cards.filter(c => status(c).key === 'running').length;
    const thinking = pending > 0 || awaitingReply;
    const mood = p.cards.some(c => phase(c) === 'err') ? 'err' : asks.size ? 'wait' : n || thinking ? 'work' : 'calm';
    $('thinking').hidden = !thinking;
    $('say').textContent = { err: '有一件事卡住了', wait: '等你決定', work: 'AI 正在做 ' + (n + Number(thinking)) + ' 件事', calm: '現在沒有在做的事' }[mood];
    page.dataset.s = mood;
    window.TFSea.setMood(n || thinking ? mood : 'calm');
    window.TFSea.setEmpty(!messages.length);
    if (!n && !thinking && page.busy) window.TFSea.clear();
    page.busy = !!(n || thinking);
  }
  function tick() {
    if (page && !document.hidden && !treeOpen && !flowOpen && performance.now() - liveBeat > 400) { liveBeat = performance.now(); live(); }
    // 寫好開始驗收不會改快照，要自己看紀錄；程式碼也是一直在變
    if (page && flowOpen && !document.hidden && performance.now() - liveBeat > 500) { liveBeat = performance.now(); window.TFPages.update(); if (!window.TFPages.on) window.TFFlowMap.refresh(true); }
    if (!page || liveOpen || flowOpen || document.hidden || treeOpen || ctx.state.sheet) return;
    const second = Math.floor(Date.now()/1000);
    if (page.second !== second) {
      page.second = second;
      page.querySelectorAll('.elapsed').forEach(el => el.tick());
    }
    const now = performance.now();
    if (!page.busy || now - beat < 2600 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    beat = now;
    const L = $('log').getBoundingClientRect();
    for (const el of page.querySelectorAll('.card.work')) {
      const b = el.getBoundingClientRect(), y = Math.max(L.top+40, Math.min(L.bottom-20,b.top+b.height/2));
      if (b.bottom > L.top && b.top < L.bottom) {
        window.TFSea.drop(b.left+6,y,.8);
        window.TFSea.drop(b.right-6, Math.min(L.bottom-10,y+50),.5,900);
      }
    }
    if (!$('thinking').hidden) window.TFSea.from($('thinking'), .8);
  }
  function setQuote(n) {
    quote = n;
    $('quote').hidden = !n;
    if (n) { $('qn').textContent = n.name; $('qd').textContent = n.description || ''; }
    inputEl.placeholder = n ? '問問這個節點，或說要怎麼改' : '說說你想做什麼';
  }
  function fitInput() {
    draft = inputEl.value;
    inputEl.style.height = '44px';
    inputEl.style.height = Math.min(160,inputEl.scrollHeight) + 'px';
    $('send').disabled = !draft.trim();
    updatePreview();
  }
  async function send(text, ref) {
    const owner = page;
    pending++;
    filter = null; // 自己送出的話一定要看得到
    refreshTimeline();
    if (owner?.isConnected) $('log').scrollTop = $('log').scrollHeight;
    try {
      await ctx.api('chat:send', text, ...ref ? [{ quote: ref.id }] : []);
    } catch {
      if (owner && page === owner) {
        inputEl.value = [text,inputEl.value].filter(Boolean).join('\n');
        if (!quote) setQuote(ref);
        fitInput();
      }
    } finally {
      if (page === owner) { pending--; refreshTimeline(); }
    }
  }

  let treeOpen = false, inspecting, pos, drag, moved;
  const V = { x: 0, y: 0, k: 1 };
  // ---------- 樹的排版：同層橫排、放不下換行；每層只展開一條分支 ----------
  const FIRST = 24; // 一個資料夾先畫幾個，其餘按「還有 N 個」
  let openBranch = null, trays = [];
  const shown = new Map(); // 資料夾 → 已經畫出幾個
  const isBranch = n => !!n && n.type !== 'file' && !!n.children?.length;
  // 底下只有一個子資料夾的連續路徑合併成一個節點，用最後一層代表
  function chainOf(n) {
    const chain = [n];
    while (n.type !== 'file' && n.children?.length === 1 && n.children[0].type !== 'file') chain.push(n = n.children[0]);
    return chain;
  }
  // 合併後畫面上代表這個節點的 id
  function shownAs(idx, id) {
    const n = idx.byId.get(id);
    return !n || !idx.parent.has(id) ? id : chainOf(n).at(-1).id;
  }
  const isOpen = (idx, id) => openBranch != null && under(idx, openBranch, id);
  function kidsOf(n) {
    const all = n.children || [], limit = shown.get(n.id) || FIRST;
    // 只多出一兩個就直接畫完，不必再按一次
    const list = (all.length <= limit + 2 ? all : all.slice(0, limit)).map(c => {
      const chain = chainOf(c);
      return { n: chain.at(-1), top: c, chain };
    });
    if (list.length < all.length) list.push({ n: { id: 'more:' + n.id, type: 'more', name: '還有 ' + (all.length - list.length) + ' 個' }, more: n.id });
    return list;
  }
  function showMore(id) { shown.set(id, (shown.get(id) || FIRST) + 48); refreshTree(); }
  // 正在工作的那條；沒有就只顯示第一層
  function activeBranch(idx) {
    const st = nodeStates(idx);
    let at = null;
    for (let n = rootView(); n;) {
      const next = (n.children || []).find(c => isBranch(c) && st.get(c.id) === '⏳');
      if (!next) break;
      at = next.id;
      n = next;
    }
    return at && shownAs(idx, at);
  }
  function toggleBranch(idx, id) {
    if (!isOpen(idx, id)) openBranch = id;
    else {
      // 收起：退回畫面上的上一層
      const top = chainTop(idx, id), up = idx.parent.get(top);
      openBranch = up && idx.parent.has(up) ? up : null;
    }
    refreshTree();
  }
  function chainTop(idx, id) {
    for (let up; (up = idx.parent.get(id)) && idx.parent.has(up) && idx.byId.get(up).children.length === 1;) id = up;
    return id;
  }
  const textWidth = (t, size) => [...t].reduce((a, c) => a + (c > '\u2e80' ? size : /[A-Z]/.test(c) ? size * .7 : size * .56), 0);
  function layout(idx, width) {
    const scale = Math.max(.8, font().text / 16), gap = 12 * scale, high = 48 * scale, line = high + 10 * scale;
    const W = Math.max(300, (width || (page?.querySelector ? $('G').clientWidth : 1080)) - 40);
    const map = new Map(), root = rootView(), st = nodeStates(idx), ai = aiLabels(idx);
    const size = (o, r) => Math.min(W - 24, 280 * scale, Math.max((ai.get(o.top?.id || o.n.id)?.length && !r ? 170 : r ? 150 : 72) * scale,
      textWidth(o.n.name || '', (o.n.type === 'file' ? 14 : 16) * scale) + (34 + (st.get(o.top?.id || o.n.id) ? 28 : 0) + (isBranch(o.n) && !r ? 44 : 0)) * scale));
    trays = [];
    const r = { n: root, top: root, chain: [root], depth: 0, y: 0, h: high, w: size({ n: root }, true) };
    r.x = (W - r.w) / 2;
    map.set(root.id, r);
    let up = r, y = high + 46 * scale;
    for (let depth = 1; up; depth++) {
      const rows = [[]];
      let used = 0, next = null;
      for (const o of kidsOf(up.n)) {
        const p = { ...o, depth, up, h: high, w: size(o) };
        if (rows.at(-1).length && used + p.w > W - 24) { rows.push([]); used = 0; }
        rows.at(-1).push(p);
        used += p.w + gap;
      }
      if (!rows[0].length) break;
      const boxed = rows.length > 1, top = y;
      let left = Infinity, right = 0;
      rows.forEach((row, k) => {
        const total = row.reduce((a, p) => a + p.w + gap, -gap);
        let x = (W - total) / 2;
        left = Math.min(left, x);
        right = Math.max(right, x + total);
        for (const p of row) {
          p.x = x;
          p.y = y + k * line;
          p.boxed = boxed;
          p.open = isBranch(p.n) && isOpen(idx, p.n.id);
          if (p.open) next = p;
          x += p.w + gap;
          map.set(p.n.id, p);
        }
      });
      y += rows.length * line - 10 * scale;
      if (boxed) trays.push({ x: left - 14, y: top - 14, w: right - left + 28, h: y - top + 28, up });
      y += (boxed ? 60 : 46) * scale;
      up = next;
    }
    return map;
  }
  function put(an) {
    $('W').classList.toggle('an', !!an);
    $('W').style.transform = 'translate(' + V.x + 'px,' + V.y + 'px) scale(' + V.k + ')';
  }
  function whole(all) {
    const w = $('G').clientWidth, height = $('G').clientHeight, a = [...pos.values()];
    const H = Math.max(...a.map(p => p.y + p.h)), k = Math.min(1, (height - 110) / H);
    V.k = Math.max(all ? .3 : .8, k); // 一打開不縮到看不清；要看全部按右上角
    V.x = (w - Math.max(300, w - 40) * V.k) / 2;
    V.y = 88;
    put(all);
  }
  function zoom(f,x,y,an) {
    const k = Math.min(2.5,Math.max(.01,V.k*f));
    V.x = x-(x-V.x)*k/V.k; V.y = y-(y-V.y)*k/V.k; V.k = k;
    put(an);
  }
  const nodePhase = s => ({ '⏳': 'work', '✓': 'done', '✗': 'err', '·': 'todo', '❓': 'wait' })[s] || '';
  const nodeLabel = s => ({ work: 'AI 正在改', done: '剛完成', err: '卡住', wait: '等你決定', todo: '待辦' })[s] || '沒有在動';
  function refreshTree() {
    if (!treeOpen || !page || drag) return;
    const idx = treeIndex(), ai = aiLabels(idx), st = nodeStates(idx);
    const state = id => nodePhase(st.get(id));
    const labels = id => (ai.get(id) || []).map(plain).join('、');
    pos = layout(idx);
    const picked = inspecting && shownAs(idx, inspecting);
    const paths = [], nodes = [];
    const curve = (u, x, y) => { const a = u.x + u.w / 2, b = u.y + u.h, m = (y - b) * .55; return 'M'+a+' '+b+'C'+a+' '+(b+m)+' '+x+' '+(y-m)+' '+x+' '+y; };
    for (const t of trays) paths.push('<rect class="tray" x="'+t.x+'" y="'+t.y+'" width="'+t.w+'" height="'+t.h+'" rx="24"/>',
      '<path class="' + state(t.up.top.id) + '" d="' + curve(t.up, t.x + t.w / 2, t.y) + '"/>');
    for (const p of pos.values()) {
      const { n,top,chain,x,y,w,h:height,up:u,depth } = p;
      if (p.more) {
        paths.push(p.boxed ? '' : '<path d="' + curve(u, x + w / 2, y) + '"/>');
        nodes.push([n.id, [x,y,w,height,n.name], () => h('div', { class: 'nd f more', style: 'left:'+x+'px;top:'+y+'px;width:'+w+'px;height:'+height+'px' },
          button(h('span', {}, n.name), () => { if (!moved) showMore(p.more); }, ''))]);
        continue;
      }
      const s = state(top.id), active = labels(top.id), count = isBranch(n) ? n.children.length : 0, path = chain.map(c => c.name).join(' / ');
      if (u && !p.boxed) paths.push('<path class="' + s + '" d="' + curve(u, x + w / 2, y) + '"/>');
      nodes.push([n.id, [x,y,w,height,n.name,n.description,p.open,count,s,active,picked === n.id,path], () =>
        h('div', { class: ['nd', !depth ? 'r' : n.type === 'file' ? 'f' : '', s, p.open ? 'on' : '', picked === n.id ? 'sel' : ''].join(' '),
          style: 'left:'+x+'px;top:'+y+'px;width:'+w+'px;height:'+height+'px',
          title: [chain.length > 1 ? path : n.name, n.description, active, nodeLabel(s)].filter(Boolean).join('\n'),
          ...(!n.private && ctx.dropHandlers(n)) },
          button([s && dot(s), h('span', {}, n.name, active && h('small', {}, active))],
            () => { if (!moved) pick(n.id); }, '', { 'data-node': n.id }),
          depth && count ? button(p.open ? '−' : String(count), () => {
            if (moved) return;
            toggleBranch(treeIndex(), n.id);
            put(true);
            [...$('W').children].find(el => el.key === n.id)?.lastChild.focus({ preventScroll: true });
          }, 'tog', { 'aria-expanded': String(p.open), 'aria-label': (p.open ? '收起' : '展開') + n.name + '，裡面有 ' + count + ' 個' }) : null)]);
    }
    reconcile($('W'), [['edges', paths, () => h('div', { html: '<svg width="1" height="1">' + paths.join('') + '</svg>' })], ...nodes]);
    // 右邊清單：平常和樹的展開一樣，搜尋時找全部（包含收起來的）
    const q = $('find').value.trim().toLowerCase(), list = [];
    const row = (n, top, d, sel) => {
      const s = state(top.id);
      list.push([n.id,[s,d,n.name,n.description,labels(top.id),sel], () =>
        button([h('span', {}, s && dot(s), n.name), h('span', { class: 'sm' }, labels(top.id), ' ', n.description)],
          () => pick(n.id), 'li' + (sel ? ' sel' : ''), { style: '--d:'+d })]);
    };
    const walk = (n, d) => {
      for (const o of kidsOf(n)) {
        if (o.more) { list.push([o.n.id, [o.n.name, d], () => button(h('span', {}, o.n.name), () => showMore(o.more), 'li', { style: '--d:'+d })]); continue; }
        row(o.n, o.top, Math.min(4, d), picked === o.n.id);
        if (isBranch(o.n) && isOpen(idx, o.n.id)) walk(o.n, d + 1);
      }
    };
    if (q) { for (const n of idx.byId.values()) if ((n.name + ' ' + n.description).toLowerCase().includes(q)) row(n, n, 0, inspecting === n.id); }
    else { const root = rootView(); row(root, root, 0, picked === root.id); walk(root, 1); }
    reconcile($('ls'), list.length ? list : [['empty',null,() => h('p', {}, '找不到這個節點，換個字試試。')]]);
    if (inspecting) {
      const n = idx.byId.get(inspecting);
      if (!n) return closeInspect();
      $('nodeState').textContent = nodeLabel(state(n.id)) + ' ' + labels(n.id);
      if ($('D').signature !== inspectKey(n)) openInspect(n);
    }
  }
  function pick(id) {
    const idx = treeIndex();
    // 展開到這個節點；同一層原本開著的會自動收起
    const node = idx.byId.get(id), last = shownAs(idx, id), up = idx.parent.get(chainTop(idx, id));
    if (id !== project().root.id) openBranch = isBranch(idx.byId.get(last)) ? last : up && idx.parent.has(up) ? up : null;
    for (let x = id, y; (y = idx.parent.get(x)); x = y) {
      const at = idx.byId.get(y).children.findIndex(c => c.id === x);
      if (at >= (shown.get(y) || FIRST)) shown.set(y, at + 1);
    }
    openInspect(node);
    refreshTree();
    const p = pos.get(last);
    if (!p) return;
    // 整張圖放得下就左右置中，放大過才移到那個節點
    const gw = $('G').clientWidth, tw = Math.max(300, gw-40);
    V.x = tw*V.k <= gw ? (gw-tw*V.k)/2 : gw/2-(p.x+p.w/2)*V.k;
    V.y = Math.min(88, Math.max(115,($('G').clientHeight-$('D').offsetHeight-16)*.55)-(p.y+p.h/2)*V.k);
    put(true);
    $('ls').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
    $('D').querySelector('button').focus({ preventScroll: true });
  }
  function closeInspect() {
    const id = inspecting;
    inspecting = null;
    $('D').hidden = true;
    $('D').replaceChildren();
    refreshTree();
    [...$('W').children].find(el => el.key === shownAs(treeIndex(), id))?.firstChild.focus({ preventScroll: true });
  }
  function inspectKey(n) {
    return JSON.stringify([n.name,n.description,n.path,n.integration, n.children?.map(x => x.name), project().root.locked,
      ctx.isPrivate?.(n.path || ''), project().integration?.running, window.TFWorkflow?.skillState?.(n.id),
      Object.keys(refMap).filter(id => refMap[id].includes(n.id)), refMap[n.id],
      project().cards.filter(c => n.type === 'root' || c.target === n.id).map(c => [c.id,c.goal,c.status]),
      n.type === 'root' && [project().root.stages, project().root.currentStage, project().specRequests, project().integration?.latest]]);
  }
  function place() {
    if (!page) return;
    if (!treeOpen) {
      const r = window.innerWidth - $('C').getBoundingClientRect().right + 16;
      $('orb').style.right = r + 'px';
      page.style.setProperty('--ox', window.innerWidth-r-29+'px');
    }
    page.style.setProperty('--or',Math.hypot(window.innerWidth,window.innerHeight)+'px');
  }
  function openTree(on) {
    if (on === treeOpen) return;
    if (small()) closeSides();
    place();
    treeOpen = on;
    window.TFSea.pause('tree', on);
    page.classList.toggle('open', on);
    $('T').inert = !on;
    $('main').inert = on;
    $('orb').setAttribute('aria-expanded', on);
    $('orb').setAttribute('aria-label', on ? '回到對話' : '展開樹狀圖');
    if (on) {
      $('orb').style.right = '16px';
      inspecting = null;
      $('D').hidden = true;
      $('find').value = '';
      loadRefs();
      openBranch = activeBranch(treeIndex());
      shown.clear();
      refreshTree();
      whole();
      $('find').focus({ preventScroll: true });
    } else {
      place();
      beat = 0;
      $('orb').focus();
    }
  }
  function bindTree() {
    $('orb').onclick = () => openTree(!treeOpen);
    $('find').oninput = refreshTree;
    $('zoom').onclick = e => {
      const b = e.target.closest('[data-z]');
      if (!b) return;
      if (b.dataset.z === '0') whole(true);
      else zoom(+b.dataset.z, $('G').clientWidth/2, $('G').clientHeight/2, true);
    };
    const box = $('G');
    box.ondblclick = e => { if (!e.target.closest('#D,button')) whole(true); };
    box.onpointerdown = e => {
      moved = false;
      if (e.button !== 0 || e.target.closest('#D,#zoom')) return;
      drag = { x:e.clientX-V.x, y:e.clientY-V.y, a:e.clientX, b:e.clientY };
    };
    box.onpointermove = e => {
      if (!drag || !moved && Math.hypot(e.clientX-drag.a,e.clientY-drag.b)<5) return;
      moved = true;
      box.setPointerCapture(e.pointerId);
      V.x = e.clientX-drag.x; V.y = e.clientY-drag.y;
      put(false);
    };
    box.onpointerup = box.onpointercancel = box.onpointerleave = () => {
      if (!drag) return;
      drag = null;
      if (moved) { refreshTree(); setTimeout(() => { moved = false; }, 0); }
    };
    box.addEventListener('wheel', e => {
      if (e.ctrlKey || e.target.closest('#D')) return;
      e.preventDefault();
      const r = box.getBoundingClientRect();
      zoom(Math.exp(-e.deltaY*.0015),e.clientX-r.left,e.clientY-r.top);
    }, { passive: false });
  }

  function keys(e) {
    if (!page || e.isComposing || document.querySelector('.modal,.modal-back,dialog[open],.tf-pv-overlay')) return;
    if (ctx.state.sheet) {
      if (e.key === 'Escape') ctx.closeSheet();
      return;
    }
    if (e.key === 'Escape') {
      if (menuOpen) { planMenu(false); page.querySelector('.m-plan')?.focus(); }
      else if (window.TFPages?.on) window.TFPages.back();
      else if (flowOpen) window.TFFlowMap.key(e);
      else if (liveOpen) openLive(false);
      else if (!$('mp').hidden) at.length || settingDef ? modelBack() : modelPop(false, true);
      else if (treeOpen) { if (inspecting) closeInspect(); else openTree(false); }
      else if (small()) { const k = opened('L') ? 'L' : 'R'; side(k,false,true); }
    }
    else if (flowOpen) return window.TFPages?.on || menuOpen ? false : window.TFFlowMap.key(e);
    if (flowOpen) return;
    if (e.ctrlKey && e.shiftKey && /^Digit[0123]$/.test(e.code)) {
      e.preventDefault();
      if (e.code === 'Digit1') return openTree(!treeOpen);
      openTree(false);
      if (e.code === 'Digit0') return closeSides();
      const k = e.code === 'Digit2' ? 'L' : 'R';
      side(k,!opened(k),true);
    }
  }
  function resize() {
    if (small() && opened('L') && opened('R')) side('R',false);
    for (const k of ['L','R']) side(k,opened(k));
    place();
    if (treeOpen) { refreshTree(); whole(); }
    window.TFFlowMap?.resize();
  }
  function update() {
    if (!page) return;
    $('ti').textContent = $('tt').textContent = project().root.name;
    refreshTimeline();
    refreshIdeas();
    refreshTree();
    window.TFPages?.update();
    window.TFFlowMap?.name(project().root.name);
    window.TFFlowMap?.update(project().flow);
    window.TFFlowMap?.refresh(true);
    // 又用了 AI 才重算 token
    const calls = project().aiUsage?.total?.calls;
    if (usageKey !== calls) { usageKey = calls; loadUsage(); }
  }
  function unmount() {
    if (!page) return;
    if ($('plans').key) planScroll = $('plans').scrollTop;
    window.TFFlowMap?.unmount();
    window.TFPages?.unmount();
    menuOpen = false;
    window.TFSea.pause('flow',false);
    flowOpen = false;
    inputEl = previewEl = null;
    drafts.set(loadedFor, draft);
    observer.disconnect();
    window.removeEventListener('resize',resize);
    document.removeEventListener('keydown',keys);
    clearInterval(timer);
    clearInterval(quotaTimer);
    showConfirmed = false;
    page = messages = inspecting = drag = dragId = filter = quote = null;
    pending = refsAt = 0;
    treeOpen = awaitingReply = false;
    logs = [];
    openBranch = null;
    shown.clear();
    history.clear();
    imgCache.clear();
    refMap = {};
    wins.clear();
    cells.clear();
    liveOpen = false;
    release = chatModel = usage = null;
    window.TFSea.clear();
    window.TFSea.setEmpty(true);
    window.TFSea.setMood('calm');
    window.TFSea.pause('tree',false);
  }
  function render(c) {
    ctx = c;
    attach();
    loadedFor = project().dir;
    messages = [];
    const owner = page = h('div', { class: 'simple-view', html: shell });
    if (!page.querySelector) return page;
    $('settings').onclick = () => ctx.openSettings();
    $('mb').onclick = () => modelPop($('mp').hidden);
    $('px').onclick = () => openLive(false);
    window.TFPreview?.init?.(ctx);
    page.addEventListener('pointerdown', e => { if (!$('mp').hidden && !e.target.closest('#mp,#mb')) modelPop(false); });
    inputEl = $('t');
    previewEl = page.querySelector('.sm-preview');
    previewEl.hidden = !previewOn;
    inputEl.value = drafts.get(loadedFor) || '';
    inputEl.oninput = fitInput;
    inputEl.onkeydown = e => { if (enter(e)) { e.preventDefault(); $('box').requestSubmit(); } };
    $('box').onsubmit = e => {
      e.preventDefault();
      const text = inputEl.value.trim();
      if (!text) return;
      send(text, quote);
      inputEl.value = '';
      setQuote(null);
      fitInput();
      focusInput();
    };
    $('qx').onclick = () => { setQuote(null); focusInput(); };
    $('newI').onkeydown = e => { if (enter(e)) { e.preventDefault(); $('addI').requestSubmit(); } };
    $('addI').onsubmit = async e => {
      e.preventDefault();
      const input = $('newI'), text = input.value.trim();
      if (!text) return;
      await change('ideas:add', text);
      if (input.value.trim() === text) input.value = '';
    };
    const sides = small() ? [] : ['L','R'].filter(k => localStorage.getItem('tf-side-' + k) === 'true');
    for (const k of ['L','R']) $(k).classList.add('shut');
    for (const k of ['L','R']) side(k,sides.includes(k));
    page.querySelectorAll('[data-t]').forEach(b => b.onclick = () => side(b.dataset.t,!opened(b.dataset.t),true));
    $('scrim').onclick = closeSides;
    $('log').addEventListener('load', () => {
      const log = $('log');
      if (log.scrollHeight-log.scrollTop-log.clientHeight < 40) log.scrollTop = log.scrollHeight;
    }, true);
    bindTree();
    bindFlow();
    // 大小改變後文字會重新換行：原本在最底就留在最底，往上看時停在同一段
    let hold = null;
    const size = log => log.clientWidth + 'x' + log.clientHeight + 'x' + log.scrollHeight;
    const keep = () => {
      const log = $('log'), top = log.getBoundingClientRect().top;
      const el = [...log.children].find(x => x.getBoundingClientRect().bottom > top + 30);
      hold = { size: size(log), bottom: log.scrollHeight - log.scrollTop - log.clientHeight < 40, el, at: el && el.getBoundingClientRect().top - top };
    };
    // 大小剛變、還沒補回位置時的捲動不是使用者捲的，不記
    $('log').addEventListener('scroll', () => { if (!hold || hold.size === size($('log')) || !hold.moving) keep(); });
    const settle = () => {
      const log = $('log');
      if (!page || !hold) return;
      if (hold.bottom) log.scrollTop = log.scrollHeight;
      else if (hold.el?.isConnected) log.scrollTop += hold.el.getBoundingClientRect().top - log.getBoundingClientRect().top - hold.at;
    };
    let settled;
    observer = new ResizeObserver(() => {
      place();
      if (!hold) return;
      hold.moving = true;
      settle();
      clearTimeout(settled);
      settled = setTimeout(() => { settle(); if (page) keep(); }, 150);
    });
    observer.observe($('C'));
    observer.observe($('log'));
    document.addEventListener('keydown',keys);
    window.addEventListener('resize',resize);
    timer = setInterval(tick, 200);
    queueMicrotask(() => {
      if (owner !== page) return;
      if ($('plans').key) $('plans').scrollTop = planScroll;
      fitInput();
      update();
      openFlow(true); // 點進方案先看到流程圖
      loadRefs();
      loadRelease();
      loadModel();
      pastLogs(owner);
      if (!opened('L')) health();
      ctx.api('chat:messages').then(list => {
        if (owner !== page || !Array.isArray(list)) return;
        const ids = new Set(list.map(m => m.id));
        messages = list.concat(messages.filter(m => !ids.has(m.id)));
        refreshTimeline();
      }).catch(() => {});
    });
    return page;
  }
  return { render, update, unmount, isOn, displaySettings, openNode,
    resetChat() { messages = []; awaitingReply = false; refreshTimeline(); },
    refreshFile(id) { if (treeOpen && inspecting === id) openInspect(treeIndex().byId.get(id)); },
    _test: { loadPlans, quotaLines, refreshIdeas, reconcile, groupEntry, groups, visibleReply, reject, reassign, blocked, period, remaining, quotaText, fmtTok, liveView, liveCards, ringTone, tightest, modelBlock, heldText, nextReset, families, prettyModel, offered, ringUsed, setChat: (m, u, c) => { chatModel = m; usage = u; catalog = c; }, setQuota: (q,a) => { quotas=q; agy=a; },
      setRefs: r => { refMap = r; }, aiLabels: () => aiLabels(treeIndex()), confirms, pendingQuestion, items,
      layout: w => layout(treeIndex(), w), trays: () => trays, openTo: id => { openBranch = id; }, showAll: id => shown.set(id, 1e6), activeBranch: () => activeBranch(treeIndex()), kidsOf, nodeStates: () => nodeStates(treeIndex()),
      setMessages: m => { messages = m; }, setLogs: l => { logs = l; }, setFilter: f => { filter = f; } } };
})();
