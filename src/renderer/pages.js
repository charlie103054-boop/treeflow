// 流程圖示點進去的分頁。資料全部來自方案快照，這裡只負責畫；沒有真的在做的事就照實說沒有。
'use strict';
window.TFPages = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const line = d => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
  // 狀態的顏色：每一頁共用，不寫估不準的時間和百分比
  const ST = { wait: ['還沒開始', '#7f93b5'], quota: ['等額度', '#7f93b5'], split: ['在想怎麼做', '#7ed3ff'], write: ['正在寫', '#8abaff'], test: ['測試中', '#c9a6ff'],
    ask: ['等你確認', '#ffc683'], bad: ['要你決定', '#ffa39c'], done: ['做好了', '#8ce3cb'] };
  const ORDER = ['bad', 'write', 'test', 'ask', 'quota', 'wait', 'done'], FORDER = ['bad', 'ask', 'write', 'test', 'split', 'quota', 'wait', 'done'];
  const KINDS = ['模型', '圖片', '動畫', '音效', '介面'], SPIN = ['write', 'test', 'split'];
  const base = f => String(f || '').split('/').at(-1);

  // ---------- 從快照整理出每個功能、每個檔案現在的狀態 ----------
  function codeState(card, testing) {
    if (!card) return 'wait';
    if (card.running) return testing ? 'test' : 'write';
    return { 完成: 'done', 卡住: 'bad', 驗收中: 'ask', 等待額度: 'quota' }[card.status] || (card.decision ? 'bad' : 'wait');
  }
  function jobState(j, node, work, now = Date.now()) {
    if (j.status === '等你決定') return 'bad';
    if (['等你確認', '等你打勾'].includes(j.status)) return 'ask';
    if (j.status === '完成') return 'done';
    if (j.waitUntil > now) return 'quota';
    if (node === 'code') return ['bad', 'write', 'test', 'ask', 'quota'].find(s => work.some(w => w.s === s)) || 'write';
    return ['test', 'pick', 'taste', 'ai', 'ok'].includes(node) ? 'test' : node === 'file' ? 'write' : 'split';
  }
  // io.ai(卡)＝[家, 模型]；io.testing(卡)＝已經寫完在驗收
  function model(p, io, now) {
    const flow = p.flow || {}, cards = new Map(p.cards.map(c => [c.id, { ...c, running: c.status === '進行中' || !!p.running?.includes(c.id) }])), used = new Set();
    const nodes = new Map((flow.graph?.nodes || []).map(n => [n.id, n])), first = t => (flow.graph?.nodes || []).find(n => n.t === t);
    const plan = t => { const a = first(t)?.ai || '自動'; return a === '反重力' ? ['Antigravity', ''] : a === '自動' ? ['', '自動'] : [a, '']; };
    const out = (flow.jobs || []).map(j => {
      const node = nodes.get(j.at)?.t || 'boss', f = (flow.features || []).find(x => x.id === j.feature);
      const work = (j.work || []).map(w => {
        const c = cards.get(w.card);
        if (c) used.add(c.id);
        return { key: j.id + ':' + w.file, file: w.file, name: base(w.file), what: String(w.what || '').split('\n')[0], s: j.status === '完成' ? 'done' : codeState(c, c?.running && io.testing(c)), ai: c ? io.ai(c) : plan('code'), card: c?.id || '' };
      });
      for (const id of j.cards || []) used.add(id); // 退回重寫前的舊卡
      return { id: j.id, name: j.name || f?.name || '', desc: f?.desc || j.goal || '', s: jobState(j, node, work, now), node, at: j.at, ai: j.by?.feat ? io.pretty(j.by.feat) : plan('feat'), w: work, job: j, last: (j.log || []).at(-1)?.text || '' };
    });
    // 不是流程派出來的任務卡，正在做的也要看得到
    const rest = [...cards.values()].filter(c => !used.has(c.id) && !['完成', '已取消'].includes(c.status));
    if (rest.length) {
      const w = rest.map(c => ({ key: c.id, file: io.target(c), name: base(io.target(c)) || c.id, what: c.goal, s: codeState(c, c.running && io.testing(c)), ai: io.ai(c), card: c.id }));
      out.push({ id: 'other', name: '其他任務', desc: '不是從流程派出來的任務卡', s: ORDER.find(s => w.some(x => x.s === s)) || 'wait', node: 'code', ai: ['', '自動'], w, last: '' });
    }
    for (const f of out) f.w.sort((a, b) => ORDER.indexOf(a.s) - ORDER.indexOf(b.s));
    return out.sort((a, b) => FORDER.indexOf(a.s) - FORDER.indexOf(b.s));
  }
  const alive = l => l.filter(f => f.s !== 'done');

  // ---------- 共用的小零件 ----------
  const said = a => (a[0] + ' ' + (a[1] || '')).trim() || '自動';
  const label = a => /^\d/.test(a[1] || '') ? said(a) : a[1] || said(a); // 只有數字看不懂，補上是哪一家
  const face = a => { const d = window.TFLogo?.path?.(a[0]); return d ? `<svg viewBox="0 0 24 24"><path fill-rule="evenodd" d="${d}"/></svg>` : '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/></svg>'; };
  const ring = (s, a) => `<span class="n-ring ${SPIN.includes(s) ? 'n-go' : ''}" role="img" aria-label="${ST[s][0]}，${esc(said(a))}" title="${ST[s][0]}・${esc(said(a))}" style="--c:${ST[s][1]}">${face(a)}</span>`;
  const foot = (s, a) => `<span class="n-ft">${ring(s, a)}<span class="n-st">${ST[s][0]}</span><span class="n-md">${esc(label(a))}</span></span>`;
  const none = t => `<p class="n-none soft">${t}</p>`;
  const fCard = f => `<button type="button" class="n-sc ${f.s === 'done' ? 'off' : ''}" data-k="${esc(f.id)}" data-a="sub" data-v="${esc(f.id)}" style="--c:${ST[f.s][1]}"><b>${esc(f.name)}</b><p>${esc(f.desc)}</p>${foot(f.s, f.ai)}</button>`;
  const wCard = w => `<${w.card ? 'button type="button"' : 'div'} class="n-sc ${w.s === 'done' ? 'off' : ''}" data-k="${esc(w.key)}" ${w.card ? `data-a="card" data-v="${esc(w.card)}"` : ''} style="--c:${ST[w.s][1]}"><b>${esc(w.name)}</b><p>${esc(w.what)}</p>${foot(w.s, w.ai)}</${w.card ? 'button' : 'div'}>`;
  const coders = f => f.w.length ? `<div class="n-gr">${f.w.map(wCard).join('')}</div>` : none('還在想要分給哪些檔案。');

  let root = null, io, cur = null, sub = '', who = '', see = '', query = '', lib = null, found = null, asking = 0, sorting = false, drawn = '', askKey = '', opened = '', openGroup = '', data = [], files = new Map(), traf = 0;
  const q = s => root.querySelector(s);

  // ---------- 分發：樹狀圖。點開一個，其他自動收成小格；太多就分段，高度固定不會一直長大 ----------
  const VH = 430, TP = new Map();
  let open3 = '', seg = {};
  function part(list, key, n) { const at = Math.min(seg[key] || 0, Math.max(0, list.length - 1)), i = Math.floor(at / n) * n, p = list.slice(i, i + n); return { p, before: i, after: list.length - i - p.length }; }
  function layout(act) {
    const on = act.find(f => f.id === open3), out = [{ k: 'root', x: 10, y: VH / 2, w: 126, h: 44, t: '我的訴求' }];
    const col = (list, x, key, from, n, mk) => {
      const W = part(list, key, n), rows = [...(W.before ? [{ k: key + '<', t: '前面 ' + W.before + ' 個', a: 'seg', v: key + '|' + Math.max(0, W.before - n), small: 1 }] : []), ...W.p.map(mk),
        ...(W.after ? [{ k: key + '>', t: '還有 ' + W.after + ' 個', a: 'seg', v: key + '|' + (W.before + n), small: 1 }] : [])];
      const hs = rows.map(r => r.small ? 28 : 44), sum = hs.reduce((a, b) => a + b, 0), gap = Math.min(16, (VH - 14 - sum) / Math.max(1, rows.length - 1));
      let y = (VH - sum - gap * (rows.length - 1)) / 2;
      rows.forEach((r, i) => { out.push({ x, w: r.small ? 168 : 214, ...r, y: y + hs[i] / 2, h: hs[i], from }); y += hs[i] + gap; });
    };
    col(act, 212, 'f', 'root', on ? 9 : 7, f => ({ k: 'f:' + f.id, t: f.name, s: f.s, ai: f.ai, a: 'open', v: f.id, small: on && f !== on, on: f === on }));
    if (on) col(on.w, 510, 'w' + on.id, 'f:' + on.id, 7, w => ({ k: 'w:' + w.key, t: w.name, s: w.s, ai: w.ai, a: w.card ? 'card' : '', v: w.card, m: 1 }));
    return out;
  }
  function drawTree(L) {
    const by = Object.fromEntries(L.map(n => [n.k, n]));
    let lines = '', boxes = '';
    for (const n of L) {
      const c = n.s ? ST[n.s][1] : '#5d86bd', p = by[n.from], sm = n.h < 38, name = esc([...n.t].length > 11 ? [...n.t].slice(0, 10).join('') + '…' : n.t);
      if (p) { const x1 = p.x + p.w, m = (x1 + n.x) / 2; lines += `<path d="M${x1} ${p.y}C${m} ${p.y} ${m} ${n.y} ${n.x} ${n.y}" stroke="${c}" opacity="${.75 * n.o}"/>`; }
      const logo = n.s && window.TFLogo?.path?.(n.ai[0]);
      boxes += `<g opacity="${n.o}" ${n.a ? `class="k" data-a="${n.a}" data-v="${esc(n.v)}" tabindex="0" role="button" aria-label="${esc(n.t)}${n.s ? '，' + ST[n.s][0] + '，' + esc(said(n.ai)) : ''}" ${n.a === 'open' ? `aria-expanded="${!!n.on}"` : ''}` : ''}><title>${esc(n.t)}${n.s ? '・' + ST[n.s][0] + '・' + esc(said(n.ai)) : ''}</title>` +
        `<rect x="${n.x}" y="${n.y - n.h / 2}" width="${n.w}" height="${n.h}" rx="${sm ? 10 : 14}" fill="${n.on ? '#28549a' : n.s || !n.a ? '#16345f' : 'rgba(140,185,255,.1)'}" stroke="${n.on ? '#fff' : 'rgba(160,200,255,.35)'}" stroke-width="${n.on ? 2 : 1.4}" ${n.a === 'seg' ? 'stroke-dasharray="4 5"' : ''}/>` +
        (n.s ? `<circle class="${SPIN.includes(n.s) ? 'pu' : ''}" cx="${n.x + (sm ? 14 : 22)}" cy="${n.y}" r="${sm ? 6 : 12}" fill="${sm ? c : 'none'}" stroke="${c}" stroke-width="2.4"/>` + (sm ? '' : logo ? `<path class="lo" transform="translate(${n.x + 15} ${n.y - 7}) scale(.583)" fill-rule="evenodd" d="${logo}"/>` : `<circle cx="${n.x + 22}" cy="${n.y}" r="4" fill="#edf4ff"/>`) : '') +
        `<text x="${n.s ? n.x + (sm ? 26 : 42) : n.x + n.w / 2}" y="${n.y + 5}" font-size="${sm ? 14 : 16}" ${n.s ? '' : 'text-anchor="middle"'}>${name}</text>${n.m && !sm && [...n.t].length < 12 ? `<text class="n" x="${n.x + n.w - 12}" y="${n.y + 5}" text-anchor="end">${esc(String(n.ai[1] || '').split('-')[0].slice(0, 7))}</text>` : ''}</g>`;
    }
    return lines + boxes;
  }
  function moveTree(focus) {
    cancelAnimationFrame(traf);
    const to = layout(alive(data)), old = new Map(TP), t0 = performance.now(), still = matchMedia('(prefers-reduced-motion:reduce)').matches || !old.size;
    const frame = t => {
      const svg = root && q('#tree svg'), e = still ? 1 : Math.min(1, Math.max(0, t - t0) / 420), k = 1 - Math.pow(1 - e, 3);
      if (!svg) return;
      const L = to.map(n => {
        const from = old.get(n.from) || n, a = old.get(n.k) || { ...n, x: from.x + 60, y: from.y, o: 0 }, m = p => a[p] + (n[p] - a[p]) * k, z = { ...n, x: m('x'), y: m('y'), w: m('w'), h: m('h'), o: a.o + (1 - a.o) * k };
        TP.set(n.k, z);
        return z;
      });
      for (const key of [...TP.keys()]) if (!to.some(n => n.k === key)) TP.delete(key);
      const had = focus || svg.contains(document.activeElement) && document.activeElement.dataset.v;
      svg.innerHTML = drawTree(L);
      if (had) [...svg.querySelectorAll('[data-v]')].find(g => g.dataset.v === had)?.focus({ preventScroll: true });
      if (e < 1) traf = requestAnimationFrame(frame);
    };
    frame(t0);
  }

  // ---------- 品味測試：直接看成品、聽聲音 ----------
  const shown = () => data.flatMap(f => (f.job?.media || []).map(m => ({ ...m, f })));
  function taste() {
    const manual=(io.project().flow?.jobs||[]).filter(j=>(j.unseen||j.taste?.result==='無法判斷')&&!j.media?.length).map(j=>
      '<div class="n-card"><h3>'+esc(j.name)+'</h3><p>'+esc(j.taste?.reason||'沒有可供 AI 檢查的畫面')+' · '+esc(j.status==='完成'?'已結案，畫面未經 AI 檢查':j.status==='等你打勾'?'待人工驗收':j.status)+'</p>'+window.TFIndex.actions(j,io.project())+'</div>').join('');
    const all = shown(), have = KINDS.filter(k => all.some(m => m.kind === k));
    if (!have.includes(see)) see = have[0] || KINDS[0];
    const jobs = [...new Set(all.filter(m => m.kind === see).map(m => m.f))];
    if(manual&&!all.length)return manual;
    return manual+`<div class="n-chips">${KINDS.map(k => `<button type="button" data-a="see" data-v="${k}" aria-pressed="${see === k}" ${have.includes(k) ? '' : 'class="no"'}>${k}</button>`).join('')}</div>` +
      (jobs.map(f => { const t = f.job.taste, tone = { 通過: 'g', 不通過: 'b', 無法判斷: 'o' }[t?.result]; return `<div class="n-card" data-k="${esc(f.id)}"><div class="n-row"><h3>${esc(f.name)}</h3><span class="n-tag ${tone || ''}">${t ? { 通過: '過了', 不通過: '沒過，退回去改', 無法判斷: 'AI 看不出來，要你看' }[t.result] : f.node === 'taste' ? 'AI 正在看' : ''}</span></div>
        <div class="n-pics">${all.filter(m => m.f === f && m.kind === see).map(m => m.kind === '音效' ? `<div class="n-snd" data-rel="${esc(m.rel)}"><button type="button" class="sea-btn pri" data-a="snd">播放</button><canvas width="600" height="70" aria-hidden="true"></canvas><span class="soft">${esc(m.label)}</span></div>` : `<button type="button" class="n-pic" data-a="shot" data-v="${esc(m.rel)}" aria-label="放大 ${esc(m.label)}"><img alt="${esc(m.label)}" data-rel="${esc(m.rel)}"></button>`).join('')}</div>${t?.reason ? `<p>${esc(t.reason)}</p>` : ''}</div>`; }).join('') ||
        none('還沒有' + see + '可以看。做出來就會自動出現在這裡。'));
  }
  let audio = null, playing = null;
  const sounds = new Map();
  async function sound(box) {
    const rel = box.dataset.rel;
    if (!sounds.has(rel)) {
      const raw = atob(await io.call('preview:sound', rel)), bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
      audio ||= new AudioContext();
      sounds.set(rel, await audio.decodeAudioData(bytes.buffer));
      if (sounds.size > 12) sounds.delete(sounds.keys().next().value);
    }
    const buf = sounds.get(rel), g = box.querySelector('canvas').getContext('2d'), d = buf.getChannelData(0), n = 100, step = Math.max(1, Math.floor(d.length / n));
    g.clearRect(0, 0, 600, 70); g.fillStyle = '#8abaff';
    for (let i = 0; i < n; i++) { let m = 0; for (let k = i * step; k < (i + 1) * step && k < d.length; k += 8) m = Math.max(m, Math.abs(d[k])); const h = Math.max(3, m * 66); g.fillRect(i * 6, 35 - h / 2, 3, h); }
    return buf;
  }
  function silence() { try { playing?.stop(); } catch {} playing = null; }

  // ---------- 函式庫：先寫看得懂的用途，程式名字縮小 ----------
  const friendly={
    SettleCatch:['結算力量和耐力','拉扯結束時計算成長。沒連打就不增加。'],
    StrengthSettle:['顯示力量和耐力變化','收到結算結果後，顯示增加多少和前後數值。'],
    GetCastDistance:['計算拋竿距離','用蓄力、力量和仰角決定能拋多遠。'],
    GetPullTimeMult:['計算拉扯時間倍率','用耐力決定能多撐多久。'],
    GetLineLength:['取得釣線長度','判斷這把竿最遠能拋幾米。'],
    GetFlightTime:['計算浮標飛行時間','拋竿後決定浮標多久落水。'],
    MetersToStuds:['把公尺換成場景距離','用來定位浮標落點。'],
    StudsToMeters:['把場景距離換成公尺','用來顯示拋竿飛了多遠。'],
    QteAdvance:['推進連打進度','依每次操作更新拉扯進度。']
  };
  let similar=null;
  function fnRow(f) {
    const key=f.file+'#'+f.name,on=opened===key,id=f.name.split(/[.:]/).at(-1);
    const parts=(f.desc||'').split(/[。；：，=]/).map(t=>t.trim()).filter(Boolean);
    const known=/^(FishingService|FishingConfig|Config|CatchController|CastFxController)\./.test(f.name)&&friendly[id];
    const title=known?.[0]||parts[0]?.slice(0,24)||id;
    const sub=known?.[1]||parts[1]?.slice(0,45)||f.ret&&('回傳 '+f.ret.slice(0,35))||base(f.file)+' · '+(f.open?'其他檔案可使用':'只在這個檔案內使用');
    return `<button type="button" class="n-li" data-a="fn" data-v="${esc(key)}" aria-expanded="${on}"><b>${esc(title)}<small class="soft">${esc(sub)}</small></b><code>${esc(id)}</code></button>` +
      (on ? `<div class="n-more soft"><span>${esc(f.desc)}</span><span>輸入　${esc(f.params||'無')}</span><span>回傳　${esc(f.ret||'未註明')}</span><span>${esc(f.file)} · 第 ${esc(f.line)} 行</span><span>可能引用　${esc(f.refs?.join('、')||'未找到其他檔案')}</span></div>` : '');
  }
  function library() {
    if (query.trim()) return !found ? '' : found.length ? `<div class="n-list">${found.map(fnRow).join('')}</div>` : none('沒有這個函式。寫代碼 AI 會寫好，自動加進來。');
    if (!lib) return '';
    if (!lib.length) return none('還沒有函式。AI 寫好就會自動出現。');
    const sort = `<button type="button" class="sea-btn n-sort" data-a="sort" ${sorting ? 'disabled' : ''}>${sorting ? 'AI 正在分類，約一兩分鐘' : '讓 AI 重新分類'}</button>`;
    const compare='<button type="button" class="sea-btn" data-a="similar">'+(similar?'返回分類':'查看可合併候選')+'</button>';
    if(similar)return compare+'<p class="soft">按程式片段重疊度排序。合併前請比對輸入、回傳、狀態變更與執行端。</p>'+ (similar.map(x=>'<article class="n-card"><strong>程式片段重疊 '+x.score+'%</strong>'+[x.a,x.b].map(f=>'<small class="soft">'+esc(base(f.file))+' · 第 '+esc(f.line)+' 行</small>'+fnRow(f)).join('')+'</article>').join('')||none('沒有高度相似的函式'));
    return compare+`<div class="n-list">${lib.map(g => `<button type="button" class="n-li n-gt" data-a="group" data-v="${esc(g.name)}" aria-expanded="${openGroup === g.name}"><b>${esc(g.name)}${g.what ? `<small class="soft">${esc(g.what)}</small>` : ''}</b><span class="soft">${g.rows.length} 個</span></button>${openGroup === g.name ? `<div class="n-in-g n-list">${g.rows.map(fnRow).join('')}</div>` : ''}`).join('')}</div>${sort}`;
  }
  // 請 AI 定分類規則再歸類；離開這頁也會做完
  async function sortLib() {
    if (sorting) return;
    sorting = true; paint();
    try { const r = await io.call('flow:organize'); if (r) { lib = r; openGroup = ''; io.toast?.('分好類了'); } } catch {} // call 已顯示原因
    sorting = false;
    if (root) { drawn = ' '; if (cur) paint(); }
  }
  async function loadLib() {
    const n = ++asking, text = query.trim();
    const r = await io.call(text ? 'flow:library' : 'flow:libraryAll', ...(text ? [text] : [])).catch(() => null);
    if (n !== asking || !root || cur?.t !== 'lib' || !r) return;
    if (text) found = r.rows; else lib = r;
    paint();
  }

  // ---------- 每一頁的內容 ----------
  const writing = () => data.flatMap(f => f.w.filter(w => w.s === 'write' && w.card).map(w => ({ f, w })));
  const V = {
    feat() {
      const f = sub && data.find(x => x.id === sub);
      if (f) return `<p class="soft">這個功能用到的寫代碼 AI</p>${coders(f)}`;
      return data.length ? `<div class="n-gr">${data.map(fCard).join('')}</div>` : none('還沒有功能。回到流程，點「我說訴求」說你想做什麼。');
    },
    split: () => alive(data).length ? `<div id="tree"><svg viewBox="0 0 740 ${VH}" fill="none"></svg></div>` : none('現在沒有在做的功能。'),
    code() {
      const l = alive(data).filter(f => f.w.length), f = l.find(x => x.id === who) || l[0];
      return f ? `<div class="n-chips">${l.map(x => `<button type="button" data-a="who" data-v="${esc(x.id)}" aria-pressed="${x === f}" class="n-dotc" style="--c:${ST[x.s][1]}">${esc(x.name)}</button>`).join('')}</div>${coders(f)}` : none('現在沒有 AI 在寫。');
    },
    file: () => { const l = writing(); return l.length ? `<div class="n-gr big">${l.map(({ f, w }) => `<div class="n-card" data-k="${esc(w.key)}"><div class="n-row"><h3>${esc(w.name)}</h3><span class="soft">${esc(label(w.ai))}</span>${ring(w.s, w.ai)}</div><p class="soft">${esc(f.name)}：${esc(w.what)}</p><div class="n-cd" data-code="${esc(w.card)}"></div></div>`).join('')}</div>` : none('現在沒有檔案在寫。'); },
    test() {
      const rows = data.flatMap(f => [...f.w.filter(w => w.s === 'test').map(w => ({ k: w.key, t: w.name, d: f.name + '　' + (io.lastLog(w.card) || '') })), ...(f.s === 'test' && f.node === 'test' ? [{ k: f.id, t: f.name, d: f.last }] : [])]);
      return rows.length ? `<div class="n-list">${rows.map(r => `<div class="n-li n-tst" data-k="${esc(r.k)}"><i class="n-spin"></i><span><b>${esc(r.t)}</b><small class="soft">${esc(r.d)}</small></span></div>`).join('')}</div>` : none('現在沒有在測。做完的會自動消失，沒過的會退回去重寫。');
    },
    pick: () => `<div class="n-card"><h3>哪些給品味測試 AI 看？</h3><div class="n-chips">${KINDS.map(k => `<button type="button" data-a="kind" data-v="${k}" aria-pressed="${!!node()?.kinds?.includes(k)}">${k}</button>`).join('')}</div><p class="soft">手感不給 AI 測，會直接到「我打勾」讓你自己試。</p></div>`,
    taste,
    lib: () => `<div id="libs">${library()}</div>`,
    ok: () => cur.inbox?'':(io.project().flow?.jobs||[]).filter(j=>['等你打勾','完成'].includes(j.status))
      .sort((a,b)=>Number(a.status==='完成')-Number(b.status==='完成')||String(b.endedAt||'').localeCompare(String(a.endedAt||'')))
      .map(j=>'<article class="n-card"><h3>'+esc(j.name||j.goal)+'</h3><p>'+esc(j.status==='完成'?'已驗收 · '+(j.endedAt?new Date(j.endedAt).toLocaleString('zh-TW'):'已結案'):j.ask||'待你驗收')+'</p>'+
        (j.unseen?'<small class="soft">AI 未檢查畫面</small>':'')+window.TFIndex.actions(j,io.project())+'</article>').join(''),
    ai: () => { const l = data.filter(f => f.at === cur.id && f.s === 'test'); return l.length ? `<div class="n-gr">${l.map(fCard).join('')}</div>` : none(esc(node()?.d || '')); },
  };
  const node = () => cur?.inbox ? cur : io.project().flow?.graph.nodes.find(n => n.id === cur?.id);

  // 換位置的小卡滑過去；自動測試做完的淡出
  function swap(body, html) {
    const was = new Map([...body.querySelectorAll('[data-k]')].map(e => [e.dataset.k, e])), at = new Map([...was].map(([k, e]) => [k, e.getBoundingClientRect()]));
    const focus = body.contains(document.activeElement) && document.activeElement.dataset, moving = !matchMedia('(prefers-reduced-motion:reduce)').matches;
    body.innerHTML = html;
    if (focus?.a) [...body.querySelectorAll('[data-a]')].find(e => e.dataset.a === focus.a && e.dataset.v === focus.v)?.focus({ preventScroll: true });
    if (!moving || !was.size) return;
    for (const e of body.querySelectorAll('[data-k]')) {
      const o = at.get(e.dataset.k), n = e.getBoundingClientRect();
      if (!o) e.animate([{ opacity: 0, transform: 'scale(.94)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: 'ease-out' });
      else if (o.left !== n.left || o.top !== n.top) e.animate([{ transform: `translate(${o.left - n.left}px,${o.top - n.top}px)` }, { transform: 'none' }], { duration: 460, easing: 'cubic-bezier(.22,1,.36,1)' });
      was.delete(e.dataset.k);
    }
    if (cur.t !== 'test') return;
    const list = body.querySelector('.n-list') || body;
    for (const e of was.values()) { e.classList.add('ok'); e.removeAttribute('data-k'); list.append(e); e.animate([{ opacity: 1 }, { opacity: 1, offset: .5 }, { opacity: 0, transform: 'translateX(40px)' }], { duration: 1300 }).onfinish = () => e.remove(); }
  }
  let ixMode = 'feat', ixQuery = '', ixPage=0, ixFilter='全部';
  function paint() {
    if (!root || !cur) return;
    const n = node();
    if (!n) return close();
    const f = sub && data.find(x => x.id === sub);
    if (sub && !f) sub = '';
    q('.n-back span').textContent = f ? n.n : '流程';
    q('h2').textContent = f ? f.name : n.n;
    // 停在這一步、要你決定的事放最上面；「我打勾」收其他全部
    const asks = io.asks(n).filter(a=>n.t!=='ok'||cur.inbox||!io.project().flow?.jobs?.some(j=>j.status==='等你打勾'&&a.key==='job-'+j.id&&!j.shots?.length)), key = JSON.stringify(asks.map(a => [a.key, a.kind, a.title, a.hint, a.shots])), top = q('.n-asks');
    if (key !== askKey && !(top.contains(document.activeElement) && document.activeElement.value)) {
      askKey = key;
      top.replaceChildren(...(asks.length ? asks.map(io.askCard) : n.t === 'ok' && (cur.inbox||!io.project().flow?.jobs?.some(j=>['完成','等你打勾'].includes(j.status))) ? [Object.assign(document.createElement('p'), { className: 'n-none soft', textContent: '現在沒有要你看的。' })] : []));
    }
    const indexed = !f && ['feat','file'].includes(n.t) && window.TFIndex;
    const find = q('.n-find');
    find.hidden = n.t !== 'lib' && (!indexed || ixMode === 'live');
    find.placeholder = indexed ? '搜尋功能、檔案、任務卡號或目標' : '用平常的話找，例如：把東西存起來';
    find.setAttribute('aria-label',indexed ? '搜尋方案樹' : '找函式');
    const html = indexed ? window.TFIndex.render(io.project(),ixMode,ixQuery,ixPage,ixFilter) + (ixMode === 'live' ? V[n.t]() : '') : V[n.t](), body = q('.n-body');
    if (html !== drawn) {
      drawn = html;
      swap(body, html);
      for (const img of body.querySelectorAll('img[data-rel]')) io.image(img.dataset.rel, img);
      for (const b of body.querySelectorAll('.n-snd')) sound(b).catch(() => { b.querySelector('button').disabled = true; b.querySelector('.soft').textContent += '（這個聲音打不開）'; });
      files.clear();
    }
    if (n.t === 'split') moveTree();
    beat();
  }
  // 正在寫的程式碼一直在變，只換內容不重畫整頁
  function beat() {
    if (!root || cur?.t !== 'file') return;
    for (const el of root.querySelectorAll('[data-code]')) {
      const view = io.view(el.dataset.code), key = JSON.stringify(view);
      if (files.get(el) === key) continue;
      files.set(el, key);
      io.draw(el, view);
      el.scrollTop = el.scrollHeight;
    }
  }
  function open(n, el) {
    const r = el?.getBoundingClientRect();
    if (r) { root.style.setProperty('--x', r.left + r.width / 2 + 'px'); root.style.setProperty('--y', r.top + r.height / 2 + 'px'); }
    clearTimeout(wait); asking++;
    ixQuery = n.ixQuery || ''; ixPage=0; ixFilter='全部';
    ixMode = n.ixStart || (n.t === 'file' ? (writing().length ? 'live' : 'file') : (alive(data).length ? 'live' : 'feat'));
    cur = n; sub = ''; drawn = askKey = ' '; query = ''; found = null; TP.clear();
    q('.n-ic').innerHTML = window.TFFlowMap.ic(n.t);
    q('.n-gear').hidden = !['feat', 'code', 'taste', 'test', 'ai'].includes(n.t);
    q('.n-find').hidden = n.t !== 'lib'; q('.n-find').value = ixQuery;
    q('.n-in').classList.toggle('wide', ['feat', 'split', 'code', 'file', 'ai'].includes(n.t));
    root.classList.add('on'); root.inert = false;
    q('.n-body').replaceChildren();
    update(); q('.n-scroll').scrollTop = 0;
    q('.n-back').focus({ preventScroll: true });
    if (n.t === 'lib') loadLib();
  }
  function close() {
    if (!cur) return;
    cur = null; silence(); cancelAnimationFrame(traf);
    root.classList.remove('on'); root.inert = true;
    io.closed();
  }
  function back() { if (sub) { sub = ''; paint(); } else close(); }
  function update() { if (!root) return; data = model(io.project(), io); if (cur) paint(); }
  async function click(e) {
    const b = e.target.closest('[data-a]');
    if (!b || !root.contains(b)) return;
    const a = b.dataset.a, v = b.dataset.v;
    if (a === 'back') return back();
    if(['ixRetick','ixTick','ixAgain','ixBack','ixRun','ixManual'].includes(a)){
      const panel=b.closest('.ix-actions'),out=panel.querySelector('output'),input=panel.querySelector('textarea');
      if(a==='ixBack' && input.hidden){input.hidden=false;input.focus();b.textContent='送出退回';return}
      if(a==='ixBack' && !input.value.trim()){out.textContent='請寫下要改的地方';input.focus();return}
      const buttons=panel.querySelectorAll('button');
      buttons.forEach(x=>x.disabled=true);
      try{
        if(a==='ixManual'){
          out.textContent='正在開啟試玩副本…';
          out.textContent=(await io.call('studio:manual',io.project().dir)).summary;
        }else if(a==='ixRun'){
          out.textContent='測試中，結果會顯示在這裡…';
          const target=JSON.parse(v);
          const r=await io.call('studio:playtest',target);
          window.TFIndex.report(v,r.summary);
          out.textContent=r.summary;
        }else{
          await io.call({ixRetick:'flow:retick',ixTick:'flow:tick',ixAgain:'flow:reopen',ixBack:'flow:back'}[a],v,input?.value?.trim());
          io.toast({ixRetick:'已更新你的驗收時間',ixTick:'已驗收並結案，紀錄保留在驗收中心',ixAgain:'已重新開啟驗收',ixBack:'已退回功能 AI'}[a]);
        }
      }catch(err){out.textContent=err.message||'無法執行，請稍後再試'}
      finally{buttons.forEach(x=>x.disabled=false)}
      return;
    }
    if (a === 'ixFile') return io.openNode(v);
    if (a === 'ixMark') {
      const [i,value]=v.split('|');
      if(!window.TFIndex.record(io.project(),Number(i),value)) io.toast('試玩紀錄未儲存');
      paint(); return;
    }
    if(a==='ixFilter'||a==='ixPage'){
      if(a==='ixFilter'){ixFilter=v;ixPage=0;}else ixPage=Number(v);
      paint(); q('.n-scroll').scrollTop=0; return;
    }
    if (a === 'ixMode' || a === 'ixFeature' || a==='ixImpact') {
      ixPage=0; ixFilter='全部';
      ixMode = a === 'ixMode' ? v : 'feat';
      q('.n-find').value = ixQuery = a !== 'ixMode' ? v : '';
      paint(); q('.n-scroll').scrollTop = 0; return;
    }
    if (a === 'gear') { const id = cur.id; close(); return window.TFFlowMap.edit(id); }
    if (a === 'sort') return sortLib();
    if (a === 'sub') { sub = v; paint(); q('.n-scroll').scrollTop = 0; return; }
    if (a === 'card') return io.openCard(v);
    if (a === 'shot') return io.openShot(v, b.querySelector('img').alt);
    if (a === 'open') { open3 = open3 === v ? '' : v; return moveTree(v); }
    if (a === 'seg') { const i = v.lastIndexOf('|'); seg[v.slice(0, i)] = Number(v.slice(i + 1)); return moveTree(); }
    if (a === 'who') who = v;
    if (a === 'see') { see = v; silence(); }
    if(a==='similar'){
      b.disabled=true;
      try{similar=similar?null:await io.call('flow:similar');if(cur?.t==='lib')paint()}catch{}finally{b.disabled=false}
      return;
    }
    if (a === 'fn') opened = opened === v ? '' : v;
    if (a === 'group') openGroup = openGroup === v ? '' : v;
    if (a === 'snd') {
      const on = b.classList.contains('on');
      silence(); root.querySelectorAll('.n-snd button').forEach(x => { x.classList.remove('on'); x.textContent = '播放'; });
      if (on) return;
      try { const buf = await sound(b.parentElement); playing = audio.createBufferSource(); playing.buffer = buf; playing.connect(audio.destination); playing.onended = () => { b.classList.remove('on'); b.textContent = '播放'; }; playing.start(); b.classList.add('on'); b.textContent = '停'; } catch { io.toast('這個聲音打不開'); }
      return;
    }
    if (a === 'kind') {
      const g = JSON.parse(JSON.stringify(io.project().flow.graph)), n = g.nodes.find(x => x.id === cur.id);
      n.kinds = n.kinds.includes(v) ? n.kinds.filter(k => k !== v) : [...n.kinds, v];
      return io.call('flow:save', { nodes: g.nodes, edges: g.edges }).catch(() => {});
    }
    paint();
  }
  let wait = null;
  return {
    ST, model, alive, ring, layout: act => layout(act), openTree: id => { open3 = id; },
    mount(el, tools) {
      root = el; io = tools; cur = null; data = []; similar=null; lib = found = null; open3 = who = opened = openGroup = ''; seg = {}; TP.clear(); sounds.clear();
      root.innerHTML = `<header><button type="button" class="n-back" data-a="back">${line('M15 5l-7 7 7 7')}<span>流程</span></button><span class="n-ic"></span><h2></h2><button type="button" class="ib n-gear" data-a="gear" aria-label="這個圖示的設定" title="設定">${line('M4 7h9M17 7h3M4 17h3M11 17h9M15 4.500v5M9 14.500v5')}</button></header>
<div class="n-scroll"><div class="n-in"><input type="search" class="n-find" aria-label="找函式" placeholder="用平常的話找，例如：把東西存起來" hidden><div class="n-asks"></div><div class="n-body"></div></div></div>`;
      root.onclick = click;
      root.onkeydown = e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('g[data-a]')) { e.preventDefault(); click(e); } };
      q('.n-find').oninput = e => {
        if (cur?.t !== 'lib') { ixPage=0; ixQuery = e.target.value; paint(); return; }
        query = e.target.value; if (!query.trim()) paint(); clearTimeout(wait); wait = setTimeout(loadLib, 180); };
    },
    unmount() { silence(); clearTimeout(wait); cancelAnimationFrame(traf); root = null; cur = null; files.clear(); },
    open, close, back, update, beat, features: () => data,
    get on() { return !!cur; },
  };
})();
