// 工作流功能畫面：卡片的「可並行／等你決定」與答案、分支的技能編輯、流程的最慢階段與可並行建議、
// 復盤提案、卡片的盲測模型、設定的反問模式。由 app.js 透過 window.TFWorkflow 掛載。
'use strict';
(function () {
  let C = null; // uiCtx（init 時給）
  const h = (...a) => C.h(...a);

  const STAGE = { queueMs: '排隊', aiMs: 'AI 執行', checkMs: '驗收', retryMs: '重試' };
  const SKILL_MAX = 4000;
  const STALE_MS = 5000;
  const PAIRS = () => [
    { provider: 'Claude', model: 'sonnet' },
    { provider: 'GPT', model: '' }, // 空白＝用設定裡的 GPT 模型
  ];

  // 輸入框草稿：app.js 重畫會重建元素，這裡保留還沒送出的字
  const drafts = {};
  // 背景資料（流程統計、待審復盤），依方案資料夾分開
  let cache = { dir: null, stats: null, retros: null, loadedAt: 0, inflight: false };
  let skills = {}; // 分支 id -> { status, draft: { manual, blacklist, scripts } }
  const blind = {}; // 「方案資料夾|卡號」-> { status, testId, results, reveal, error }

  const proj = () => C.state.project;

  function bind(el, key, value) {
    if (!(key in drafts)) drafts[key] = value ?? '';
    el.value = drafts[key];
    el.setAttribute('data-keep', key);
    el.addEventListener('input', () => {
      drafts[key] = el.value;
    });
    return el;
  }

  function fmtMs(ms) {
    const n = Number(ms) || 0;
    if (n < 1000) return `${n} 毫秒`;
    const s = n / 1000;
    if (s < 60) return `${s.toFixed(1)} 秒`;
    return `${(s / 60).toFixed(1)} 分鐘`;
  }

  // 自訂確認框（沿用 app.js 的 modal 樣式；uiCtx 不提供 modal）
  function confirmDialog(title, text, okText) {
    return new Promise((resolve) => {
      const root = document.getElementById('modal-root');
      const done = (v) => {
        root.innerHTML = '';
        resolve(v);
      };
      const box = h(
        'div',
        { class: 'modal' },
        h('h2', {}, title),
        h('p', {}, text),
        h('div', { class: 'foot' }, h('button', { onclick: () => done(false) }, '取消'), h('button', { class: 'primary', onclick: () => done(true) }, okText))
      );
      const ov = h('div', { class: 'overlay', onmousedown: (e) => e.target === ov && done(false) }, box);
      root.append(ov);
    });
  }

  // 背景讀取流程統計與待審復盤；失敗就靜默，5 秒後再試
  async function ensure() {
    const p = proj();
    if (!p) return;
    if (cache.dir !== p.dir) cache = { dir: p.dir, stats: null, retros: null, loadedAt: 0, inflight: false };
    if (cache.inflight || Date.now() - cache.loadedAt < STALE_MS) return;
    cache.inflight = true;
    const dir = p.dir;
    let stats = cache.stats;
    let retros = cache.retros;
    try {
      const [s, r] = await Promise.all([window.tf['stats:summary'](), window.tf['retro:list']()]);
      if (s && s.ok && s.data) stats = s.data;
      if (r && r.ok && Array.isArray(r.data)) retros = r.data.filter((x) => x.status === '待審');
    } catch {}
    if (cache.dir !== dir) return;
    const changed = JSON.stringify(stats) !== JSON.stringify(cache.stats) || JSON.stringify(retros) !== JSON.stringify(cache.retros);
    Object.assign(cache, { stats, retros, loadedAt: Date.now(), inflight: false });
    if (changed) C.render();
  }

  // ---------- 卡片 ----------
  // 卡片列表上的「可並行」「等你決定」標籤
  const live = new Map();
  let logSession;
  function currentRuns() {
    if (logSession !== C.state.logs) {
      live.clear();
      logSession = C.state.logs;
    }
    return live;
  }

  function parseRun(entry) {
    const match = /第\s*(\d+)\s*次執行\s*（([^\s）]+)\s+([^）]+)）/.exec(entry.text);
    return match && { run: Number(match[1]), provider: match[2], model: match[3].trim() };
  }

  function onLog(entry) {
    if (!entry.cardId) return;
    if (entry.kind === 'done') currentRuns().delete(entry.cardId);
    const run = parseRun(entry);
    if (!run) return;
    currentRuns().set(entry.cardId, run);
    C.render();
  }

  function activeRun(id) {
    const runs = currentRuns();
    if (!runs.has(id)) {
      // 重新開啟方案時，未選取的卡也需要取得目前進度。
      const session = logSession;
      const pending = {};
      runs.set(id, pending);
      C.api('card:logs', id).then(entries => {
        if (session !== C.state.logs || runs.get(id) !== pending) return;
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].kind === 'done') break;
          const run = parseRun(entries[i]);
          if (run) {
            runs.set(id, run);
            C.render();
            break;
          }
        }
      }).catch(() => {
        if (runs.get(id) === pending) runs.delete(id);
      });
    }
    return runs.get(id);
  }

  function executions(c) {
    return (c.attempts || []).filter(a => a.type === '執行');
  }

  function runLabel(c) {
    const model = c.model || c.provider || '預設模型';
    if (c.status === '進行中' || proj().running.includes(c.id)) {
      const run = activeRun(c.id);
      if (run?.run) return `第 ${run.run} 次 · ${run.model}`;
      return `${model}（等待執行次數）`;
    }
    const attempts = executions(c);
    const last = attempts.at(-1)?.runsDetail?.at(-1);
    if (last) return `第 ${last.run} 次 · ${last.model || last.provider || model}`;
    const count = c.usage?.runs || attempts.length;
    if (count) return `第 ${count} 次 · ${model}`;
    return c.status === '待辦' ? `預計第 1 次 · ${model}` : null;
  }

  function runHistory(c) {
    const attempts = executions(c);
    return attempts.map((a, i) => {
      const runs = a.runsDetail || [];
      const title = attempts.length > 1 ? `執行紀錄 ${i + 1}` : '執行紀錄';
      return h('details', { class: 'wf-runs', open: i === attempts.length - 1 },
        h('summary', {}, title, runs.length ? `（${runs.length} 次）` : '', ' · 模型與升級原因'),
        !runs.length && h('div', {}, a.note || '舊紀錄未提供每次執行的模型與原因'),
        runs.map(r => h('div', {},
          `第 ${r.run} 次 · ${r.provider} · ${r.model || '預設模型'} · ${r.ok ? '通過' : '失敗'}`,
          r.reason && h('div', { class: 'wf-reason' }, '原因：', r.reason))));
    });
  }

  function cardBadges(c) {
    ensure();
    if (c.status === '已取消') return null;
    const badges = [];
    if (c.status === '待辦') {
      for (const id of c.dependsOn || []) {
        const status = proj().cards.find(card => card.id === id)?.status;
        if (status === '完成') continue;
        const warning = ['卡住', '已取消'].includes(status);
        badges.push(h('span', { class: 'wf-badge' + (warning ? ' blocked' : ''), title: status }, `等 ${id} 完成`));
      }
    }
    const open = !['完成', '已取消'].includes(c.status);
    const statParallel = (cache.stats && cache.stats.parallel) || [];
    if (open && (statParallel.includes(c.id) || c.parallel === true)) {
      badges.push(h('span', { class: 'wf-badge par', title: '系統判斷這張卡可以和其他卡同時執行' }, '可並行'));
    }
    if (c.decision?.trim()) badges.push(h('span', { class: 'wf-badge ask', title: '等你回答才會繼續' }, '等你決定'));
    return badges.length ? h('div', { class: 'wf-badges' }, badges) : null;
  }

  function decisionBox(c) {
    const key = 'wf-decide-' + c.id;
    const input = bind(h('textarea', { rows: 2, placeholder: '填上你的答案' }), key, '');
    const send = h(
      'button',
      {
        class: 'primary small',
        onclick: async () => {
          const answer = input.value.trim();
          if (!answer) return C.toast('請先填答案', true);
          send.disabled = true;
          try {
            await C.api('card:decide', c.id, answer);
            delete drafts[key];
            C.render();
          } catch {
            send.disabled = false;
          }
        },
      },
      '送出答案'
    );
    return h('div', { class: 'wf-decide' }, h('b', {}, '等你決定'), h('div', { class: 'wf-q' }, c.decision), input, send);
  }

  function blindResults(key, b) {
    const rows = (b.results || []).map((r) => {
      const pre = h('pre', { class: 'wf-pre' });
      pre.textContent = String(r.result ?? '');
      return h('div', { class: 'wf-result' }, h('b', {}, `模型 ${r.label}`), h('span', { class: 'wf-muted' }, `　重試 ${r.retries ?? 0} 次・${r.minutes ?? 0} 分鐘`), pre);
    });
    const revealBtn = h(
      'button',
      {
        class: 'small',
        disabled: !!b.reveal,
        onclick: async () => {
          try {
            const rv = await C.api('modeltest:reveal', blind[key].testId);
            blind[key] = { ...blind[key], reveal: rv };
            C.render();
          } catch {}
        },
      },
      b.reveal ? '已揭曉' : '揭曉模型'
    );
    const revealed = b.reveal
      ? h(
          'div',
          { class: 'wf-reveal' },
          b.reveal.map((x) => h('div', {}, `${x.label}：${x.provider} ${x.model || '（設定的模型）'}　估計 $${Number(x.costUsd || 0).toFixed(2)}`))
        )
      : null;
    return h('div', { class: 'wf-results' }, rows, revealBtn, revealed);
  }

  function blindBox(c) {
    const key = proj().dir + '|' + c.id;
    const b = blind[key] || { status: 'idle' };
    const running = b.status === 'running';
    const kids = [
      h('b', {}, '盲測模型'),
      h('div', { class: 'wf-muted' }, '同一張卡會分別交給 Claude 與 GPT 跑，結果先隱藏模型名稱，按「揭曉模型」才看得到。會用掉兩家額度，可能跑很久。'),
      h(
        'button',
        {
          disabled: running,
          onclick: () => startBlind(c, key),
        },
        running ? '測試中…' : '盲測模型'
      ),
    ];
    if (b.status === 'error') kids.push(h('div', { class: 'err' }, b.error));
    if (b.status === 'done') kids.push(blindResults(key, b));
    return h('div', { class: 'wf-blind' }, kids);
  }

  async function startBlind(c, key) {
    if (blind[key] && blind[key].status === 'running') return;
    const ok = await confirmDialog(
      '盲測模型',
      `盲測會把「${c.id}」同時交給 Claude（sonnet）與 GPT 各跑一次，兩家的額度都會用掉，而且可能跑很久。測試期間其他功能照常可用。確定要開始嗎？`,
      '開始盲測'
    );
    if (!ok) return;
    blind[key] = { status: 'running' };
    C.render();
    try {
      const r = await C.api('modeltest:start', c.id, PAIRS());
      blind[key] = { status: 'done', testId: r.id, results: r.results || [], reveal: null };
    } catch (e) {
      blind[key] = { status: 'error', error: '盲測失敗：' + (e && e.message ? e.message : e) };
    }
    C.render();
  }

  // 卡片詳細頁：等你決定的答案＋盲測
  function renderCard(c) {
    ensure();
    const parts = [cardBadges(c), runHistory(c)];
    if (c.decision?.trim()) parts.push(decisionBox(c));
    parts.push(blindBox(c));
    return h('div', { class: 'wf-box' }, parts);
  }

  // ---------- 分支：技能 ----------
  function skillState(id) {
    const sk = skills[id];
    return [sk?.status, sk?.draft?.scripts.length];
  }
  async function loadSkill(id) {
    const session = skills;
    skills[id] = { status: 'loading' };
    try {
      const r = await C.api('skill:read', id);
      if (session !== skills) return;
      skills[id] = {
        status: 'ready',
        draft: {
          manual: (r && r.manual) || '',
          blacklist: ((r && r.blacklist) || []).join('\n'),
          scripts: ((r && r.scripts) || []).map((s) => ({ name: s.name || '', command: s.command || '', description: s.description || '' })),
        },
      };
    } catch {
      if (session !== skills) return;
      skills[id] = { status: 'error' };
    }
    C.render();
  }

  function scriptRow(id, d, i) {
    const s = d.scripts[i];
    const field = (f, ph) => {
      const el = h('input', { type: 'text', placeholder: ph, 'data-keep': `wf-skill-${id}-s${i}-${f}` });
      el.value = s[f];
      el.addEventListener('input', () => {
        s[f] = el.value;
      });
      return el;
    };
    return h(
      'div',
      { class: 'wf-script' },
      field('name', '名稱'),
      field('command', '指令，例如 npm test'),
      field('description', '說明'),
      h(
        'button',
        {
          class: 'small danger',
          onclick: () => {
            d.scripts.splice(i, 1);
            C.render();
          },
        },
        '刪'
      )
    );
  }

  function renderBranch(node) {
    const id = node.id;
    const box = (kids) => h('div', { class: 'wf-box' }, h('b', {}, '技能（手冊、黑名單、腳本）'), kids);
    let sk = skills[id];
    if (!sk) {
      loadSkill(id);
      return box(h('div', { class: 'wf-muted' }, '讀取中…'));
    }
    if (sk.status === 'loading') return box(h('div', { class: 'wf-muted' }, '讀取中…'));
    if (sk.status === 'error') {
      return box([
        h('div', { class: 'err' }, '技能讀取失敗'),
        h('button', { class: 'small', onclick: () => loadSkill(id) }, '重試'),
      ]);
    }
    const d = sk.draft;

    const count = h('span', { class: 'wf-count' }, `${d.manual.length}/${SKILL_MAX}`);
    const manual = h('textarea', { rows: 6, maxlength: SKILL_MAX, 'data-keep': `wf-skill-${id}-manual` });
    manual.value = d.manual;
    manual.addEventListener('input', () => {
      d.manual = manual.value;
      count.textContent = `${d.manual.length}/${SKILL_MAX}`;
    });

    const blacklist = h('textarea', { rows: 3, placeholder: 'src/core/secrets.js\ndocs/*.md', 'data-keep': `wf-skill-${id}-bl` });
    blacklist.value = d.blacklist;
    blacklist.addEventListener('input', () => {
      d.blacklist = blacklist.value;
    });

    const scripts = h(
      'div',
      { class: 'wf-scripts' },
      d.scripts.map((_, i) => scriptRow(id, d, i)),
      h(
        'button',
        {
          class: 'small',
          onclick: () => {
            d.scripts.push({ name: '', command: '', description: '' });
            C.render();
          },
        },
        '＋ 新增腳本'
      )
    );

    const save = h(
      'button',
      {
        class: 'primary',
        onclick: async () => {
          if (d.manual.length > SKILL_MAX) return C.toast(`手冊最多 ${SKILL_MAX} 字`, true);
          save.disabled = true;
          try {
            await C.api('skill:save', id, {
              manual: d.manual,
              blacklist: d.blacklist.split('\n').map((s) => s.trim()).filter(Boolean),
              scripts: d.scripts
                .map((s) => ({ name: s.name.trim(), command: s.command.trim(), description: s.description.trim() }))
                .filter((s) => s.name || s.command),
            });
            C.toast('技能已儲存');
          } catch {}
          save.disabled = false;
        },
      },
      '儲存技能'
    );

    return box([
      h('label', {}, '手冊', h('span', { class: 'hint' }, `　給這個分支的 agent 看的做事說明，最多 ${SKILL_MAX} 字`)),
      manual,
      count,
      h('label', {}, '黑名單', h('span', { class: 'hint' }, '　禁止 AI 寫入的檔案相對路徑或萬用字元，一行一個')),
      blacklist,
      h('label', {}, '腳本'),
      scripts,
      h('div', { class: 'btns' }, save),
    ]);
  }

  // ---------- 流程頁：最慢階段與可並行建議 ----------
  function flowStats() {
    ensure();
    const s = cache.stats;
    const box = h('div', { class: 'wf-box' }, h('b', {}, '流程建議'));
    if (!s) {
      box.append(h('div', { class: 'wf-muted' }, '讀取中，或暫時無法取得統計'));
      return box;
    }
    const slow = [...(s.slowest || [])].sort((a, b) => b.ms - a.ms).slice(0, 5);
    box.append(h('div', { class: 'wf-sub' }, '最慢階段'));
    box.append(
      slow.length
        ? h('ul', { class: 'wf-list' }, slow.map((x) => h('li', {}, `${x.cardId}　${STAGE[x.stage] || x.stage}　${fmtMs(x.ms)}`)))
        : h('div', { class: 'wf-muted' }, '還沒有足夠的執行紀錄')
    );
    const par = s.parallel || [];
    box.append(
      h('div', { class: 'wf-sub' }, '可並行建議'),
      h('div', {}, par.length ? `這些卡可以同時執行：${par.join('、')}` : '目前沒有可並行的建議')
    );
    return box;
  }

  // ---------- 流程頁上方：復盤提案 ----------
  async function afterRetroChange(id) {
    if (cache.retros) cache.retros = cache.retros.filter((x) => x.id !== id);
    C.render();
    cache.loadedAt = 0;
    ensure();
  }

  function retroItem(r) {
    const key = 'wf-retro-' + r.id;
    const f = r.facts || {};
    const fails = Array.isArray(f.failures) ? f.failures : [];
    const restored = typeof f.restored === 'boolean' ? (f.restored ? '是' : '否') : String(f.restored ?? '—');
    const failBox = fails.length
      ? h(
          'ul',
          { class: 'wf-fails' },
          fails.map((x) => {
            const li = h('li');
            li.textContent = `${x.cmd || ''}：${x.error || ''}`;
            return li;
          })
        )
      : null;
    const text = bind(h('textarea', { rows: 3 }), key, r.lesson || '');
    const approve = h(
      'button',
      {
        class: 'primary small',
        onclick: async () => {
          const t = text.value.trim();
          if (!t) return C.toast('提案內容不能是空的', true);
          approve.disabled = true;
          skip.disabled = true;
          try {
            await C.api('retro:approve', r.id, t);
            delete drafts[key];
            await afterRetroChange(r.id);
          } catch {
            approve.disabled = false;
            skip.disabled = false;
          }
        },
      },
      '採用'
    );
    const skip = h(
      'button',
      {
        class: 'small',
        onclick: async () => {
          approve.disabled = true;
          skip.disabled = true;
          try {
            await C.api('retro:reject', r.id);
            delete drafts[key];
            await afterRetroChange(r.id);
          } catch {
            approve.disabled = false;
            skip.disabled = false;
          }
        },
      },
      '略過'
    );
    return h(
      'div',
      { class: 'wf-retro-item' },
      h('b', {}, `${r.cardId || '（無卡號）'} 的復盤`),
      h('div', { class: 'wf-muted' }, `重試 ${f.retries ?? 0} 次・還原：${restored}`),
      failBox,
      text,
      h('div', { class: 'btns' }, approve, skip)
    );
  }

  function retroPanel() {
    ensure();
    const list = cache.retros || [];
    if (!list.length) return null;
    return h(
      'div',
      { class: 'wf-box wf-retro' },
      h('b', {}, `復盤提案（${list.length}）`),
      h('div', { class: 'wf-muted' }, '可以先改字再採用，或直接略過。'),
      list.map(retroItem)
    );
  }

  // ---------- 設定：反問模式 ----------
  function askModeField(s) {
    const cb = h('input', { type: 'checkbox', checked: s.askMode === true });
    return {
      el: h('label', { class: 'check', style: 'margin-top:14px' }, cb, '反問模式（遇到需要你決定的事，agent 會停下來問你，不自己猜）'),
      value: () => cb.checked,
    };
  }

  function lastHandoff(c) {
    return c.attempts?.findLast(a => a.handoff)?.handoff;
  }

  function localReset(record) {
    const ms = Date.parse(record?.until);
    return Number.isFinite(ms) ? '預計恢復 ' + new Date(ms).toLocaleString('zh-TW') : '';
  }

  function quotaLabel(c) {
    if (c.status !== '等待額度') return '';
    return ['已交接，等額度', localReset(lastHandoff(c))].filter(Boolean).join(' · ');
  }

  function treeHandoffs(cards = []) {
    return cards.map(c => h('button', { class: 'wf-badge wf-handoff', title: c.id + ' 交接紀錄 · ' + c.goal,
      onclick: e => { e.stopPropagation(); C.select('card', c.id); } },
      '⇄ ', c.id, ' ', quotaLabel(c)));
  }

  function handoffDetails(c) {
    const record = lastHandoff(c);
    if (!record) return null;
    const rows = [['done','進度'], ['files','變更檔案'], ['next','下一步'], ['notes','注意事項'], ['pending','待驗收']];
    return h('details', { class: 'more', open: ['待辦', '等待額度'].includes(c.status) },
      h('summary', {}, '交接紀錄 · ', record.source || '沒有資料', ' · ', record.reason || '沒有資料'),
      h('div', { class: 'detail-text' }, [record.provider, record.model, localReset(record)].filter(Boolean).join(' · ')),
      rows.map(([key, label]) => h('div', { class: 'detail-text' }, label + '　',
        Array.isArray(record[key]) ? record[key].join('、') || '無' : '沒有資料')));
  }

  function escalationFields(s) {
    const auto = h('input', { type: 'checkbox', checked: s.autoEscalate !== false });
    const handoff = h('input', { type: 'checkbox', checked: s.autoHandoff !== false });
    const model = h('input', { type: 'text', value: s.codexSmallModel || 'gpt-6-luna' });
    return {
      el: h('div', { class: 'wf-box' },
        h('strong', {}, '自動換模型與交接'),
        h('label', { class: 'check' }, auto, '失敗時自動換更高模型'),
        h('span', { class: 'hint' }, '會遵守每日額度與保留線'),
        h('label', { class: 'check' }, handoff, '額度快用完時自動交接'),
        h('label', {}, 'GPT 小模型', model)),
      value: () => ({ autoEscalate: auto.checked, autoHandoff: handoff.checked, codexSmallModel: model.value.trim() || 'gpt-6-luna' }),
    };
  }

  function init(ctx) {
    C = ctx;
  }

  window.TFWorkflow = { init, skillState, clearSkills() { skills = {}; }, cardBadges, renderCard, renderBranch, flowStats, retroPanel, askModeField, escalationFields,
    lastHandoff, quotaLabel, treeHandoffs, handoffDetails, runLabel, onLog };
})();
