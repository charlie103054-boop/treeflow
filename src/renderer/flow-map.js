// 流程畫面：用圖示編寫流程，畫面上怎麼接線，TreeFlow 就怎麼跑；正在做的功能會停在它走到的圖示上。
'use strict';
window.TFFlowMap = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const dot = (x, y, r = 2.4, k = 0) => `<circle cx="${x}" cy="${y}" r="${r}" style="--k:${k}"/>`;
  const hollow = (x, y, r) => `<circle class="o" cx="${x}" cy="${y}" r="${r}"/>`;
  const ICON = {
    talk: '<path d="M7 6h18a4 4 0 0 1 4 4v9a4 4 0 0 1-4 4H14l-6 5v-5H7a4 4 0 0 1-4-4v-9a4 4 0 0 1 4-4z"/>' + dot(10, 14.5, 2, 0) + dot(16, 14.5, 2, 1) + dot(22, 14.5, 2, 2),
    boss: '<path d="M7 25L4 11l7.5 5L16 7l4.5 9 7.5-5-3 14z"/>' + dot(4, 10, 2.5, 0) + dot(16, 6, 2.5, 1) + dot(28, 10, 2.5, 2),
    feat: '<rect x="5" y="10" width="22" height="17" rx="6"/><path d="M16 10V5M2 17v4M30 17v4M13 23h6"/>' + dot(16, 4, 2.3, 2) + dot(11.5, 17, 2.3, 0) + dot(20.5, 17, 2.3, 1),
    split: '<path d="M4 16h7c6 0 5-9 15-9M11 16h15M11 16c6 0 5 9 15 9"/>' + dot(4, 16, 2.5, 0) + dot(27, 7, 2.5, 1) + dot(27, 16, 2.5, 2) + dot(27, 25, 2.5, 3),
    code: '<path d="M10 8l-7 8 7 8M22 8l7 8-7 8M18.5 6l-5 20"/>' + dot(3, 16, 2.3, 0) + dot(18.5, 6, 2.3, 1) + dot(29, 16, 2.3, 2),
    lib: hollow(14, 14, 10) + '<path d="M21.5 21.5L28 28M10 11h8M10 17h5"/>' + dot(28, 28, 2.5, 1) + dot(18.5, 17, 2, 0),
    file: '<path d="M8 3h11l6 6v18a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM19 3v6h6M14 16h6M14 22h6"/>' + dot(10.5, 16, 1.9, 0) + dot(10.5, 22, 1.9, 1),
    test: '<path d="M12 4h8M13.5 4v8L6 25a2.5 2.5 0 0 0 2 4h16a2.5 2.5 0 0 0 2-4l-7.5-13V4M10 19h12"/>' + dot(13, 24, 2, 0) + dot(18.5, 23, 2, 1) + dot(16, 9, 1.7, 2),
    pick: '<path d="M16 3l13 13-13 13L3 16z"/>' + dot(16, 16, 2.8, 0) + dot(3, 16, 2.3, 1) + dot(29, 16, 2.3, 2),
    taste: '<path d="M2 16c4-7 9-10 14-10s10 3 14 10c-4 7-9 10-14 10S6 23 2 16z"/>' + hollow(16, 16, 5.5) + dot(16, 16, 2.5, 0),
    ok: '<rect x="4" y="4" width="24" height="24" rx="7"/><path d="M10 16.5l4.5 4.5L22.5 12"/>' + dot(22.5, 12, 2.5, 0),
    ai: '<path d="M16 4c1.5 8 4 10.5 12 12-8 1.5-10.5 4-12 12-1.5-8-4-10.5-12-12 8-1.5 10.5-4 12-12z"/>' + dot(16, 16, 2.5, 0) + dot(27, 6, 2, 1) + dot(5, 26, 2, 2),
    mem: '<path d="M8 4h16v24l-8-6-8 6z"/>' + dot(16, 12, 2.8, 0),
  };
  const ic = t => `<svg class="mi" viewBox="0 0 32 32" aria-hidden="true">${ICON[t]}</svg>`;
  const line = d => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
  const X = line('M6 6l12 12M18 6L6 18'), PLUS = line('M12 5v14M5 12h14'), BIN = line('M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10.5 11v5M13.5 11v5');
  const TYPE = {
    talk: ['我說訴求', '我把靈感說出來。'], boss: ['主管 AI', '跟我對話、分析，等我確認才往下派。'], feat: ['功能 AI', '一個 AI 只管一個功能，把它拆成小任務。'],
    split: ['分發', '看要改哪個代碼檔，交給管那個檔的 AI。'], code: ['寫代碼 AI', '一個 AI 只管一個代碼檔和一個記憶檔。要用的函式先去函式庫查。'],
    lib: ['函式庫', '每個方案一個，大家一起用。寫了新函式就自動加進來。'], file: ['檔案', '代碼檔和它的記憶檔存在這裡。'], test: ['自動測試', '程式自己跑，不花 AI 額度。'],
    pick: ['要品味嗎？', '自動判斷，不用問我。'], taste: ['品味測試 AI', '看成品，判斷好不好看、順不順手。'], ok: ['我打勾', '我看成品，滿意就打勾。'], ai: ['AI 做事', '寫下它要做什麼。'],
  };
  const HUMAN = ['talk', 'ok'], WITH_AI = ['feat', 'code', 'taste', 'ai'], KINDS = ['圖片', '模型', '介面', '動畫', '手感', '音效', '功能'];
  const LABEL = { fail: '沒過', pass: '過了', yes: '要', no: '不用', look: '查' };
  const choices = (a, b) => b.t === 'lib' ? ['look'] : ['test', 'taste'].includes(a.t) ? ['pass', 'fail'] : a.t === 'pick' ? ['yes', 'no'] : [''];
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  let root = null, io, flow = null, S = null, by = {}, box = {}, paths = [], sel = null, hist = [], V = { x: 0, y: 0, k: 1 };
  let saveTimer = null, saving = 0, act = null, open = false, fitted = false, typed = null, query = '', found = null, asking = 0, editing = false, seen = '';
  const pointers = new Map();
  const q = s => root.querySelector(s);
  const nodeEl = id => q(`.m-nd[data-id="${id}"]`);

  const SHELL = `<div class="m-g"><div class="m-w"><svg class="m-e"></svg><div class="m-l"></div><div class="m-n"></div><nav class="tf-stations" aria-label="工作畫布"></nav></div></div>
<header><div><button type="button" class="m-plan" aria-haspopup="menu" aria-expanded="false"><span></span>${line('M7 10l5 5 5-5')}</button><p class="m-say soft sm" role="status"></p></div></header>
<div class="m-pop" hidden></div><div class="m-pal" hidden></div>
<div class="m-dock"><button type="button" class="m-btn m-edit">改流程</button><button type="button" class="m-btn m-add" aria-expanded="false">${PLUS}加圖示</button><button type="button" class="ib m-undo" aria-label="復原" title="復原">${line('M9 6L4 11l5 5M4 11h10a5 5 0 0 1 0 10h-3')}</button><button type="button" class="ib m-fit" aria-label="看整張" title="看整張">${line('M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5')}</button><button type="button" class="ib m-reset" aria-label="回到原本的流程" title="回到原本的流程">${line('M4 5v5h5M4.5 10a8 8 0 1 1-.4 4')}</button><button type="button" class="m-btn m-done">完成</button></div>
<aside class="m-d" aria-label="圖示設定" hidden></aside>`;

  // ---------- 現在誰走到哪 ----------
  const at = j => j.at || S.nodes.find(n => n.t === 'boss')?.id;
  const live = () => (flow?.jobs || []).filter(j => j.status !== '完成');
  const here = id => live().filter(j => at(j) === id);
  const waits = j => ['等你確認', '等你打勾', '等你決定'].includes(j.status);
  function mood(id) {
    const list = here(id);
    return list.some(j => j.status === '等你決定') ? 'bad' : list.some(waits) ? 'ask' : list.length ? 'act' : '';
  }
  const base = f => f.split('/').at(-1);
  function rows(n) {
    const feats = [...(flow?.features || [])].reverse();
    // 正在寫的檔案排前面，沒在寫時列最近功能的檔案
    if (n.t === 'code') return [...new Set([...live().filter(j => j.status === '進行中').flatMap(j => j.work.map(w => w.file)), ...feats.flatMap(f => f.files)])].map(f => [base(f), ic('mem')]);
    if (n.t === 'feat') return feats.map(f => [f.name, '']);
    return [];
  }

  // ---------- 畫圖 ----------
  function draw() {
    if (!root || !S) return;
    by = Object.fromEntries(S.nodes.map(n => [n.id, n]));
    S.edges = S.edges.filter(e => by[e.a] && by[e.b]);
    const focus = document.activeElement?.closest?.('.m-nd')?.dataset.id;
    const desk = io.desk?.();
    const markup = S.nodes.map(n => {
      const list = io.rows(n) || rows(n), jobs = here(n.id);
      const extra = Math.max(0, list.length - 3), wait = jobs.filter(waits).length + io.todo(n);
      return `<div class="m-nd ${HUMAN.includes(n.t) ? 'hu ' : ''}${list.length ? 'gp ' : ''}${sel === n.id ? 'sel ' : ''}${mood(n.id) || (io.todo(n) ? 'ask' : io.working(n) ? 'act' : '')}" data-id="${n.id}" tabindex="0" role="button" aria-label="${esc(n.n)}${wait ? '，有 ' + wait + ' 件等你' : ''}">${ic(n.t)}<b>${esc(n.n)}</b>` +
        (n.t === 'lib' ? `<small>${flow?.library ?? 0} 個函式</small>` : '') +
        (list.length ? `<div class="m-ms">${list.slice(0, 3).map(([t, i]) => `<div><span>${esc(t)}</span>${i}</div>`).join('')}${extra ? `<div class="more">還有 ${extra} 個</div>` : ''}</div>` : '') +
        (desk?.models[n.t] ? '<small class="tf-model" title="'+esc(desk.models[n.t])+'">'+esc(desk.models[n.t])+'</small>' : '') +
        (wait ? `<i class="m-dot">${wait}</i>` : '') +
        [0, 1, 2, 3].map(i => `<i class="m-p p${i}"></i>`).join('') + '</div>';
    }).join('');
    const host=q('.m-n');
    if (host.rendered !== markup) { host.innerHTML = markup; host.rendered = markup; }
    if (focus) nodeEl(focus)?.focus({ preventScroll: true });
    const pairs = S.nodes.map(n=>[n,nodeEl(n.id)]);
    for (const [n,e] of pairs) box[n.id] = { w:e.offsetWidth, h:e.offsetHeight };
    for (const [n,e] of pairs) place(n,e);
    if (desk && pairs.length) {
      const r=S.nodes.map(rect), left=Math.min(...r.map(a=>a.l));
      window.TFCanvas.render(q('.tf-stations'),io.project(),desk,left,Math.max(...r.map(a=>a.b))+92,Math.max(970,Math.max(...r.map(a=>a.r))-left));
    }
    wires();
    q('.m-undo').disabled = !hist.length;
    const bad = flow?.problems || [], todo = live().filter(waits).length + S.nodes.reduce((s, n) => s + io.todo(n), 0), quota = live().filter(j => !waits(j) && j.waitUntil > Date.now()),
      busy = live().filter(j => !waits(j)).length - quota.length;
    const pause = quota.length ? '等額度 ' + quota.length + ' 件，最早 ' + new Date(Math.min(...quota.map(j=>j.waitUntil))).toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit',hour12:false}) + ' 重試' : '';
    q('.m-say').textContent = bad.length ? bad[0] : flow && !flow.on ? '現在沒有照這個流程跑，可以在設定打開。' : todo ? '有 ' + todo + ' 件等你' : pause ? (busy ? '正在做 ' + busy + ' 件 · ' : '') + pause : busy ? '正在做 ' + busy + ' 件' : editing ? '拉圖示邊的圓點可以連線，點圖示或線可以改。' : live().length || io.busy() ? '正在做 ' + (busy + io.busy()) + ' 件' : '點「我說訴求」開始。';
    q('.m-say').classList.toggle('warm', !!bad.length);
  }
  // 座標是一般大小圖示的左上角；內容多的圖示以同一個中心長大，線才會直
  const rect = n => { const b = box[n.id], cx = n.x + 70, cy = n.y + 56; return { l: cx - b.w / 2, t: cy - b.h / 2, r: cx + b.w / 2, b: cy + b.h / 2, cx, cy, w: b.w, h: b.h }; };
  const place = (n, e) => { const r = rect(n); e.style.left = r.l + 'px'; e.style.top = r.t + 'px'; };
  function route(e) {
    const A = rect(by[e.a]), B = rect(by[e.b]), hg = Math.max(B.l - A.r, A.l - B.r), vg = Math.max(B.t - A.b, A.t - B.b);
    const both = S.edges.some(x => x.a === e.b && x.b === e.a);
    const hit = (x0, y0, x1, y1) => S.nodes.map(n => n.id !== e.a && n.id !== e.b && rect(n)).filter(r => r && r.l < x1 && r.r > x0 && r.t < y1 && r.b > y0);
    if (hg >= vg) {
      const s = B.cx > A.cx ? 1 : -1, x1 = s > 0 ? A.r : A.l, x2 = (s > 0 ? B.l : B.r) - s * 7;
      const block = hit(Math.min(x1, x2), Math.min(A.cy, B.cy) - 6, Math.max(x1, x2), Math.max(A.cy, B.cy) + 6);
      if (block.length && hg > 60) {
        // 中間有別的圖示就從下面繞過去
        const y = Math.max(A.b, B.b, ...block.map(r => r.b)) + 46, r = 26;
        return `M${A.cx} ${A.b}V${y - r}Q${A.cx} ${y} ${A.cx + s * r} ${y}H${B.cx - s * r}Q${B.cx} ${y} ${B.cx} ${y - r}V${B.b + 7}`;
      }
      const off = both ? s * 14 : 0, k = Math.max(24, Math.abs(x2 - x1) * .5);
      return `M${x1} ${A.cy + off}C${x1 + s * k} ${A.cy + off} ${x2 - s * k} ${B.cy + off} ${x2} ${B.cy + off}`;
    }
    const s = B.cy > A.cy ? 1 : -1, dx = B.cx - A.cx, off = both ? s * 16 : 0;
    const y1 = s > 0 ? A.b : A.t, y2 = (s > 0 ? B.t : B.b) - s * 7, x1 = A.cx + clamp(dx * .35, -A.w * .32, A.w * .32) + off, x2 = B.cx - clamp(dx * .35, -B.w * .32, B.w * .32) + off, k = Math.max(24, Math.abs(y2 - y1) * .5);
    return `M${x1} ${y1}C${x1} ${y1 + s * k} ${x2} ${y2 - s * k} ${x2} ${y2}`;
  }
  function wires() {
    const arrow = id => `<marker id="${id}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="11" markerHeight="11" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M0 0l10 5-10 5z"/></marker>`;
    q('.m-e').innerHTML = `<defs>${arrow('m-arrow')}${arrow('m-back')}</defs>` + S.edges.map((e, i) => {
      const d = route(e);
      return `<g class="${e.k} ${sel === i ? 'on' : ''}" data-e="${i}" tabindex="0" role="button" aria-label="${esc(by[e.a].n)}到${esc(by[e.b].n)}的線"><path class="l" d="${d}" marker-end="url(#${e.k === 'fail' ? 'm-back' : 'm-arrow'})" ${e.k === 'look' ? 'marker-start="url(#m-arrow)"' : ''}/><path class="h" d="${d}"/></g>`;
    }).join('');
    paths = [...root.querySelectorAll('.m-e .l')];
    q('.m-l').innerHTML = S.edges.map((e, i) => {
      if (!LABEL[e.k]) return '';
      const p = paths[i], c = p.getPointAtLength(p.getTotalLength() / 2);
      return `<span class="${e.k}" style="left:${c.x}px;top:${c.y}px">${LABEL[e.k]}</span>`;
    }).join('');
  }
  function view(smooth) {
    const w = q('.m-w'), g = q('.m-g'), gap = 28 * V.k * (V.k < .5 ? 2 : 1);
    w.classList.toggle('an', !!smooth);
    w.style.transform = `translate(${V.x}px,${V.y}px) scale(${V.k})`;
    g.style.backgroundSize = gap + 'px ' + gap + 'px';
    g.style.backgroundPosition = V.x + 'px ' + V.y + 'px';
    pop();
  }
  function fit(smooth) {
    const w = q('.m-g').clientWidth, h = q('.m-g').clientHeight;
    if (!w || !S.nodes.length) return;
    const r = S.nodes.map(rect), l = Math.min(...r.map(a => a.l)), t = Math.min(...r.map(a => a.t)), W = Math.max(...r.map(a => a.r)) - l, H = Math.max(...r.map(a => a.b)) + 50 - t;
    const height = H + (io.desk ? 50 + q('.tf-stations').offsetHeight : 0);
    let k = Math.min((w - 56) / W, (h - 190) / height, 1.15);
    const small = k < .5;
    if (small) k = clamp((h - 190) / height, .5, .72);
    V = { k, x: small ? 24 - l * k : (w - W * k) / 2 - l * k, y: Math.max(83, (h - height * k) / 2 - 10) - t * k };
    view(smooth);
  }
  const world = (x, y) => { const g = q('.m-g').getBoundingClientRect(); return { x: (x - g.left - V.x) / V.k, y: (y - g.top - V.y) / V.k }; };
  function zoom(f, x, y) { const p = world(x, y), k = clamp(V.k * f, .3, 2); V.x += p.x * (V.k - k); V.y += p.y * (V.k - k); V.k = k; view(); }
  // 選到的圖示被設定欄蓋住時才移過去
  function reveal(n) {
    const r = rect(n), w = q('.m-g').clientWidth, h = q('.m-g').clientHeight, narrow = w <= 700, right = q('.m-d').hidden || narrow ? w - 14 : w - 350, bottom = !q('.m-d').hidden && narrow ? h * .36 : h - 110;
    const a = r.l * V.k + V.x, b = r.r * V.k + V.x, t = r.t * V.k + V.y, d = r.b * V.k + V.y;
    let x = 0, y = 0;
    if (b > right) x = right - b;
    if (a + x < 14) x = 14 - a;
    if (d > bottom) y = bottom - d;
    if (t + y < 84) y = 84 - t;
    if (x || y) { V.x += x; V.y += y; view(true); }
  }

  // ---------- 存 ----------
  const mark = () => { hist.push(JSON.stringify(S)); if (hist.length > 60) hist.shift(); };
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      saveTimer = null; saving++;
      try { await io.call('flow:save', JSON.parse(JSON.stringify(S))); } catch {} finally { saving--; }
    }, 500);
  }
  function undo() { if (!hist.length) return; S = JSON.parse(hist.pop()); typed = null; save(); pick(null); }

  // ---------- 設定欄 ----------
  function pick(s) { sel = s; draw(); panel(); pop(); if (typeof s === 'string') reveal(by[s]); }
  const chips = (key, all, on) => `<div class="m-ch">${all.map(v => `<button type="button" data-a="${key}" data-v="${v}" aria-pressed="${on(v)}">${v}</button>`).join('')}</div>`;
  function jobView(j) {
    const last = j.log?.at(-1)?.text || '';
    const say = j.status === '等你確認' ? j.goal : j.ask || last;
    return `<div class="m-job ${waits(j) ? 'w' : ''}" data-j="${j.id}"><b>${esc(j.name)}</b><p>${esc(say)}</p>` +
      (j.status === '等你確認' ? '<div class="m-ends"><button type="button" class="sea-btn pri" data-a="go">開始做</button><button type="button" class="sea-btn" data-a="cancel">先不要</button></div>'
        : waits(j) ? `<textarea rows="2" data-note="${j.id}" aria-label="要怎麼改" placeholder="${j.status === '等你打勾' ? '哪裡要改（退回才要寫）' : '說說看要怎麼改'}"></textarea><div class="m-ends">${j.status === '等你打勾' ? '<button type="button" class="sea-btn pri" data-a="tick">打勾</button>' : ''}<button type="button" class="sea-btn" data-a="back">${j.status === '等你打勾' ? '退回' : '照這樣繼續'}</button>${j.status === '等你決定' ? '<button type="button" class="sea-btn" data-a="cancel">取消</button>' : ''}</div>`
          : '<div class="m-ends"><button type="button" class="sea-btn" data-a="cancel">停止</button></div>') + '</div>';
  }
  function panel() {
    const n = typeof sel === 'string' ? by[sel] : null, d = q('.m-d');
    d.hidden = !n;
    if (!n) return;
    const keep = d.scrollTop, notes = Object.fromEntries([...d.querySelectorAll('[data-note]')].map(t => [t.dataset.note, t.value]));
    const jobs = here(n.id);
    d.innerHTML = `<div class="m-hd">${ic(n.t)}<input data-f="n" aria-label="名稱" maxlength="40" value="${esc(n.n)}"><button type="button" class="ib" data-a="close" aria-label="關閉">${X}</button></div>` +
      jobs.map(jobView).join('') +
      `<label class="m-f"><p>它做什麼${n.t === 'ai' || WITH_AI.includes(n.t) ? '（AI 會照著做）' : ''}</p><textarea data-f="d" maxlength="600">${esc(n.d)}</textarea></label>` +
      (n.t === 'feat' ? `<div class="m-f"><p>每個功能有自己的 AI 和記憶</p>${(flow?.features || []).map(f => `<div class="m-fn"><b>${esc(f.name)}</b><span>${f.files.length ? esc(f.files.map(base).join('、')) : '還沒有檔案'}</span></div>`).join('') || '<p>還沒有功能。跟主管 AI 說你想做什麼。</p>'}</div>` : '') +
      (n.t === 'code' ? `<div class="m-f"><p>一個檔案一個 AI，只看得到自己的檔、記憶檔和函式庫</p>${live().filter(j => j.status === '進行中').flatMap(j => j.work).map(w => `<div class="m-fn"><b>${esc(base(w.file))}</b><span>${esc(w.what.split('\n')[0])}</span>${w.card ? `<button type="button" class="go" data-a="card" data-v="${w.card}">看過程</button>` : ''}</div>`).join('')}</div>` : '') +
      (n.t === 'lib' ? `<div class="m-f"><p>用平常的話找函式</p><input type="search" data-f="q" aria-label="找函式" placeholder="例如：把東西存起來" value="${esc(query)}"><div class="m-found">${results()}</div></div>` : '') +
      (n.t === 'pick' ? `<div class="m-f"><p>這些要品味測試，其他自動跳過</p>${chips('kind', KINDS.filter(k => k !== '手感' && k !== '功能'), k => n.kinds.includes(k))}</div>` : '') +
      (WITH_AI.includes(n.t) ? `<div class="m-f"><p>用哪一家 AI</p>${chips('ai', n.t === 'code' ? ['自動', 'Claude', 'GPT'] : ['自動', 'Claude', 'GPT', '反重力'], a => (n.ai || '自動') === a)}</div>` : '') +
      (['test', 'taste'].includes(n.t) ? `<div class="m-f"><p>退回幾次還沒過，就停下來問我</p>${chips('retry', [1, 2, 3, 5], v => (n.retry || 3) === v)}</div>` : '') +
      '<button type="button" class="m-del" data-a="del">刪掉這個圖示</button>';
    for (const t of d.querySelectorAll('[data-note]')) t.value = notes[t.dataset.note] || '';
    d.scrollTop = keep;
    if (n.t === 'lib' && !found) search();
  }
  function results() {
    if (!found) return '<p>找一下…</p>';
    if (!found.rows.length) return '<p>' + (query.trim() ? '沒有這個函式。寫代碼 AI 會寫好，自動加進來。' : '還沒有函式。AI 寫好就會自動出現。') + '</p>';
    return (query.trim() ? '' : '<p>最近的幾個</p>') + found.rows.map(f => `<div class="m-fn"><b>${esc(f.name)}</b><span>${esc(f.desc || f.words || '還沒有說明')}</span><span>${esc(f.file)}${f.usedBy ? '，' + f.usedBy + ' 個檔案在用' : ''}</span></div>`).join('');
  }
  async function search() {
    const n = ++asking, r = await io.call('flow:library', query).catch(() => null);
    if (n !== asking || !root || !r) return;
    found = r;
    if (flow && flow.library !== r.total) { flow.library = r.total; draw(); }
    if (q('.m-found')) q('.m-found').innerHTML = results();
  }
  function pop() {
    const p = q('.m-pop'), e = typeof sel === 'number' ? S.edges[sel] : null;
    p.hidden = !e;
    if (!e) return;
    const l = paths[sel], c = l.getPointAtLength(l.getTotalLength() / 2), o = choices(by[e.a], by[e.b]);
    p.innerHTML = (o.length > 1 ? o.map(k => `<button type="button" data-k="${k}" aria-pressed="${e.k === k}">${LABEL[k]}才走</button>`).join('') : '') + `<button type="button" class="x" aria-label="刪掉這條線" title="刪掉這條線">${BIN}</button>`;
    const half = p.offsetWidth / 2 + 8;
    p.style.left = clamp(c.x * V.k + V.x, half, q('.m-g').clientWidth - half) + 'px';
    p.style.top = clamp(c.y * V.k + V.y, 70, q('.m-g').clientHeight - 150) + 'px';
  }
  function del() {
    if (sel === null) return;
    if (typeof sel === 'string' && here(sel).length) return io.toast('有功能正停在這裡，先等它走過去');
    mark();
    if (typeof sel === 'string') { S.nodes = S.nodes.filter(n => n.id !== sel); S.edges = S.edges.filter(e => e.a !== sel && e.b !== sel); } else S.edges.splice(sel, 1);
    save(); pick(null);
  }
  function link(a, b) {
    if (a === b || S.edges.some(e => e.a === a && e.b === b)) return draw();
    const o = choices(by[a], by[b]), k = o.find(x => !S.edges.some(e => e.a === a && e.k === x)) ?? o[0];
    mark(); S.edges.push({ a, b, k }); save();
    if (o.length > 1) pick(S.edges.length - 1); else draw();
  }
  function add(t, x, y) {
    if (['boss', 'feat', 'code', 'lib'].includes(t) && S.nodes.some(n => n.t === t)) return io.toast('「' + TYPE[t][0] + '」一個就夠了，它會自己多開');
    mark();
    let id;
    do id = Math.random().toString(36).slice(2, 7); while (by[id] || !/^[a-z][a-z0-9]+$/.test(id));
    x = Math.round(x - 70); y = Math.round(y - 56);
    while (S.nodes.some(n => Math.abs(n.x - x) < 40 && Math.abs(n.y - y) < 40)) { x += 44; y += 44; }
    const n = { id, t, x, y, n: TYPE[t][0], d: TYPE[t][1] };
    if (WITH_AI.includes(t)) n.ai = '自動';
    if (['test', 'taste'].includes(t)) n.retry = 3;
    if (t === 'pick') n.kinds = KINDS.filter(k => k !== '手感' && k !== '功能');
    S.nodes.push(n); save(); shut(); pick(id);
  }
  const shut = () => { q('.m-pal').hidden = true; q('.m-add').setAttribute('aria-expanded', 'false'); };

  // ---------- 操作 ----------
  async function panelClick(e) {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const n = by[sel], a = b.dataset.a, v = b.dataset.v, id = b.closest('[data-j]')?.dataset.j;
    if (a === 'close') return pick(null);
    if (a === 'del') return del();
    if (a === 'card') return io.openCard(v);
    if (id) {
      const box = q(`[data-note="${id}"]`), note = box?.value.trim();
      if (a === 'back' && !note) { box.focus(); return io.toast('先寫一句要怎麼改'); }
      b.disabled = true;
      try { await io.call({ go: 'flow:confirm', tick: 'flow:tick', back: 'flow:back', cancel: 'flow:cancel' }[a], id, note); if (box) box.value = ''; } catch { b.disabled = false; }
      return;
    }
    mark(); typed = null;
    if (a === 'kind') n.kinds = n.kinds.includes(v) ? n.kinds.filter(k => k !== v) : [...n.kinds, v];
    if (a === 'ai') n.ai = v;
    if (a === 'retry') n.retry = Number(v);
    save(); draw(); panel();
    q(`.m-d [data-a="${a}"][data-v="${v}"]`)?.focus({ preventScroll: true });
  }
  let wait = null;
  function panelInput(e) {
    const f = e.target.dataset.f;
    if (f === 'q') { query = e.target.value; clearTimeout(wait); wait = setTimeout(search, 180); return; }
    if (f !== 'n' && f !== 'd') return;
    if (typed !== f + sel) { mark(); typed = f + sel; }
    by[sel][f] = e.target.value; save(); draw();
  }
  const under = e => { const p = world(e.clientX, e.clientY); return S.nodes.findLast(n => { const r = rect(n); return n !== act.n && p.x > r.l - 14 && p.x < r.r + 14 && p.y > r.t - 14 && p.y < r.b + 14; })?.id; };
  // 平常點圖示是進分頁；按「改流程」才能拉線、搬動和刪除
  function edit(on) { editing = on; root.classList.toggle('m-editing', on); shut(); pick(null); }
  function enter(n) { if (editing) pick(n.id); else io.page(n, nodeEl(n.id)); }
  function bind() {
    const g = q('.m-g');
    q('.tf-stations').onclick=e=>{
      const b=e.target.closest('[data-station]');
      if(b?.dataset.station==='expand'){
        const items=b.nextElementSibling;
        items.hidden=!items.hidden;
        b.setAttribute('aria-expanded',String(!items.hidden));
        if(!items.hidden){
          const bottom=items.getBoundingClientRect().bottom-g.getBoundingClientRect().bottom+78;
          V.y-=Math.max(0,Math.min(bottom,b.getBoundingClientRect().top-105));
          view(true);
        }
        return;
      }
      if(b)io.station(b.dataset.station,b);
    };
    // 瀏覽器自己的拖曳會打斷連線和移動
    g.addEventListener('dragstart', e => e.preventDefault());
    g.addEventListener('pointerdown', e => {
      if(e.target.closest('[data-station]'))return;
      shut();
      pointers.set(e.pointerId, e);
      try { g.setPointerCapture(e.pointerId); } catch {}
      if (pointers.size === 2) { const [a, b] = [...pointers.values()]; act = { k: 'pinch', d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) }; return; }
      const nd = e.target.closest('.m-nd'), w = e.target.closest('[data-e]');
      act = { x: e.clientX, y: e.clientY, vx: V.x, vy: V.y, k: 'pan', n: nd && by[nd.dataset.id], e: w && Number(w.dataset.e) };
      if (e.target.closest('.m-p')) act.k = 'wire';
      else if (act.n && editing) Object.assign(act, { k: 'node', ox: act.n.x, oy: act.n.y, was: JSON.stringify(S) });
    });
    g.addEventListener('pointermove', e => {
      if (!pointers.has(e.pointerId) || !act) return;
      pointers.set(e.pointerId, e);
      if (act.k === 'pinch') {
        const [a, b] = [...pointers.values()];
        if (!b) return;
        const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        zoom(d / act.d, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2); act.d = d;
        return;
      }
      const dx = e.clientX - act.x, dy = e.clientY - act.y;
      if (!act.moved && Math.hypot(dx, dy) < 5) return;
      act.moved = true;
      if (act.k === 'pan') { g.classList.add('pan'); V.x = act.vx + dx; V.y = act.vy + dy; view(); }
      if (act.k === 'node') {
        const n = act.n;
        n.x = Math.round(act.ox + dx / V.k); n.y = Math.round(act.oy + dy / V.k);
        const m = rect(n);
        for (const o of S.nodes) if (o !== n) { const r = rect(o); if (Math.abs(r.cy - m.cy) < 8) n.y = o.y; if (Math.abs(r.cx - m.cx) < 8) n.x = o.x; }
        place(n, nodeEl(n.id));
        wires(); pop();
      }
      if (act.k === 'wire') {
        const p = world(e.clientX, e.clientY), r = rect(act.n), t = act.t = under(e);
        root.querySelectorAll('.tgt').forEach(x => x.classList.remove('tgt'));
        if (t) nodeEl(t).classList.add('tgt');
        q('.m-e .draft')?.remove();
        const l = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        l.setAttribute('class', 'draft'); l.setAttribute('d', `M${r.cx} ${r.cy}L${p.x} ${p.y}`);
        q('.m-e').append(l);
      }
    });
    const end = e => {
      if (!pointers.delete(e.pointerId)) return;
      const a = act;
      act = null;
      g.classList.remove('pan');
      if (!a || a.k === 'pinch') return;
      if (a.k === 'wire') return a.moved && a.t ? link(a.n.id, a.t) : draw();
      if (a.moved) { if (a.k === 'node') { hist.push(a.was); save(); draw(); } return; }
      if (e.type === 'pointercancel') return;
      if (a.n) enter(a.n); else if (editing) pick(a.e ?? null);
    };
    g.addEventListener('pointerup', end); g.addEventListener('pointercancel', end);
    g.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(-clamp(e.deltaY, -120, 120) * .0014), e.clientX, e.clientY); }, { passive: false });
    q('.m-d').addEventListener('click', panelClick);
    q('.m-d').addEventListener('input', panelInput);
    q('.m-pop').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.k === undefined) return del(); mark(); S.edges[sel].k = b.dataset.k; save(); draw(); pop(); });
    q('.m-plan').onclick = () => io.menu(q('.m-plan'));
    q('.m-edit').onclick = () => edit(true);
    q('.m-done').onclick = () => { edit(false); fit(true); };
    q('.m-undo').onclick = undo;
    q('.m-fit').onclick = () => fit(true);
    q('.m-reset').onclick = async () => {
      if (live().some(j => j.status === '進行中')) return io.toast('有功能正在做，等它做完再換回原本的流程');
      if (!await io.confirm('回到原本的流程', '你改過的線和圖示會換回原本的樣子，按「復原」可以拿回來。')) return;
      mark(); clearTimeout(saveTimer); saveTimer = null; sel = null;
      await io.call('flow:reset').catch(() => {});
      S = JSON.parse(JSON.stringify(flow.graph)); pick(null); fit(true);
    };
    const pal = q('.m-pal');
    pal.innerHTML = Object.keys(TYPE).map(t => `<button type="button" data-t="${t}">${ic(t)}${TYPE[t][0]}</button>`).join('');
    q('.m-add').onclick = () => { pal.hidden = !pal.hidden; q('.m-add').setAttribute('aria-expanded', String(!pal.hidden)); };
    let pull = null, dropped = false;
    pal.addEventListener('pointerdown', e => { const b = e.target.closest('button'); if (b) { pull = { t: b.dataset.t, x: e.clientX, y: e.clientY }; try { b.setPointerCapture(e.pointerId); } catch {} } });
    pal.addEventListener('pointermove', e => {
      if (!pull) return;
      if (!pull.g && Math.hypot(e.clientX - pull.x, e.clientY - pull.y) > 8) { pull.g = document.createElement('div'); pull.g.className = 'm-ghost'; pull.g.innerHTML = ic(pull.t); root.append(pull.g); pal.style.opacity = .25; }
      if (pull.g) { pull.g.style.left = e.clientX + 'px'; pull.g.style.top = e.clientY + 'px'; }
    });
    const drop = e => {
      const p = pull;
      pull = null; pal.style.opacity = '';
      if (!p?.g) return;
      p.g.remove(); dropped = true; setTimeout(() => { dropped = false; });
      if (e.type === 'pointerup') { const w = world(e.clientX, e.clientY); add(p.t, w.x, w.y); }
    };
    pal.addEventListener('pointerup', drop); pal.addEventListener('pointercancel', drop);
    pal.addEventListener('click', e => { const b = e.target.closest('button'); if (!b || dropped) return; const r = g.getBoundingClientRect(), w = world(r.left + r.width / 2, r.top + r.height * .45); add(b.dataset.t, w.x, w.y); });
  }
  // 回傳 true 表示這個按鍵由流程畫面處理了
  function key(e) {
    if (!open) return false;
    if (e.key === 'Escape') { if (!q('.m-pal').hidden) shut(); else if (sel !== null) pick(null); else if (editing) q('.m-done').click(); return true; }
    if (/INPUT|TEXTAREA/.test(e.target.tagName)) return true;
    if (editing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return true; }
    if (e.key === 'Delete' || e.key === 'Backspace') { if (editing) del(); return true; }
    const nd = e.target.closest?.('.m-nd'), w = e.target.closest?.('[data-e]');
    if ((e.key === 'Enter' || e.key === ' ') && (nd || w)) { e.preventDefault(); if (nd) enter(by[nd.dataset.id]); else if (editing) pick(Number(w.dataset.e)); return true; }
    const step = { ArrowLeft: [-14, 0], ArrowRight: [14, 0], ArrowUp: [0, -14], ArrowDown: [0, 14] }[e.key];
    if (step && nd && editing) { e.preventDefault(); mark(); const n = by[nd.dataset.id]; n.x += step[0]; n.y += step[1]; save(); draw(); }
    return true;
  }

  return { ic,
    mount(el, tools) { root = el; io = tools; root.innerHTML = SHELL; editing = false; root.classList.remove('m-editing'); root.classList.toggle('m-fixed', !!io.fixed?.()); S = flow = null; sel = null; hist = []; fitted = false; open = false; found = null; query = ''; bind(); },
    unmount() { clearTimeout(saveTimer); if (saveTimer) io.call('flow:save', S).catch(() => {}); saveTimer = null; root = null; open = false; pointers.clear(); act = null; },
    update(next) {
      if (!root || !next) return;
      const before = JSON.stringify([flow?.jobs, flow?.features, flow?.on, flow?.problems]), had = flow?.library;
      flow = { ...next, library: next.library ?? had ?? 0 };
      // 自己正在改的時候不被舊資料蓋掉
      if (!S || !saveTimer && !saving && !act && JSON.stringify(S) !== JSON.stringify(next.graph)) S = JSON.parse(JSON.stringify(next.graph));
      else if (before === JSON.stringify([next.jobs, next.features, next.on, next.problems]) && open) return;
      if (typeof sel === 'string' && !S.nodes.some(n => n.id === sel) || typeof sel === 'number' && !S.edges[sel]) sel = null;
      if (!open || act) return;
      draw();
      const typing = root.querySelector('.m-d')?.contains(document.activeElement) && /INPUT|TEXTAREA/.test(document.activeElement.tagName);
      if (!typing) panel();
    },
    show(on) {
      open = on;
      if (!on) { shut(); sel = null; return; }
      draw(); panel(); pop();
      if (!fitted) { fitted = true; fit(); }
      search();
    },
    // 對話裡點「看流程」直接打開那個功能所在的分頁
    focus(jobId) { const j = live().find(x => x.id === jobId), n = j && by[at(j)]; if (n && !['talk', 'boss'].includes(n.t)) io.page(n, nodeEl(n.id)); },
    // 正式版不改流程，只開這個圖示的設定
    edit(id) { if (!io.fixed?.()) edit(true); pick(id); nodeEl(id)?.focus({ preventScroll: true }); },
    // 圓圈的狀態變了才重畫，免得轉圈一直從頭開始
    refresh(quiet) {
      if (!open || act || !S) return;
      const desk=io.desk?.();
      const now = JSON.stringify([S.nodes.map(n => [io.rows(n), io.todo(n), io.working(n)]),desk?.models,desk?.asks.map(a=>a.key),desk?.blocked.map(c=>c.id),desk?.quota.length,io.project?.().lessons?.length]);
      if (now === seen && quiet) return;
      seen = now;
      if (!editing) draw();
    },
    name(t) { q('.m-plan span').textContent = t; },
    resize() { if (open) fit(); },
    key,
    get open() { return open; },
  };
})();
