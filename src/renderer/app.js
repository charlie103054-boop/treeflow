// 介面：首頁（方案列表）與方案頁（左樹、右任務卡）。不用框架，直接操作 DOM。
'use strict';

const MODELS = ['sonnet', 'opus', 'haiku', 'fable'];
// 各家模型清單（主程式從本機 CLI 讀；讀到前先用內建的大類）
let MODEL_CATALOG = null;
async function loadModels() {
  try {
    const r = await window.tf['models:list']();
    if (r?.ok) MODEL_CATALOG = r.data;
  } catch {}
  return MODEL_CATALOG;
}
const EFFORT_NAME = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', minimal: '最少' };
// 一家的選項：[{ value, text }]；GPT 每個模型再展開各推理強度
function providerOptions(g) {
  const out = [];
  for (const m of g.models || []) {
    const value = `${g.provider}|${m.id}`;
    out.push({ value, text: !m.label || m.label.startsWith(m.id) ? (m.label || m.id) : `${m.label}（${m.id}）` });
    for (const e of m.efforts || []) out.push({ value: `${value}@${e}`, text: `　${m.label || m.id} · 推理${EFFORT_NAME[e] || e}（${e}）${e === m.def ? ' ← 預設' : ''}` });
  }
  return out;
}
function groupTitle(g) {
  return [g.title, g.available ? '' : '目前未登入', g.note || '', g.source].filter(Boolean).join('・');
}
// 只列 Claude 模型的選單（檔案說明、檔案 agent、AI 試玩用的都是 Claude Code）
function claudeSelect(value, fallback = 'haiku') {
  const cur = value || fallback;
  const g = MODEL_CATALOG?.groups.find((x) => x.provider === 'Claude');
  const opts = g ? providerOptions(g).map((o) => ({ value: o.value.split('|')[1], text: o.text })) : MODELS.map((m) => ({ value: m, text: m }));
  if (!opts.some((o) => o.value === cur)) opts.push({ value: cur, text: cur });
  return h('select', {}, opts.map((o) => h('option', { value: o.value, selected: o.value === cur }, o.text)));
}
// 文字欄的建議清單（GPT / Gemini / Antigravity 模型欄位，仍可自己輸入）
function modelDatalist(provider, id) {
  const g = MODEL_CATALOG?.groups.find((x) => x.provider === provider);
  return h('datalist', { id }, g ? providerOptions(g).map((o) => h('option', { value: o.value.split('|')[1] }, o.text.trim())) : []);
}
// 任務卡可選的「供應商＋模型」；GPT / Gemini 的模型留空＝用設定裡的模型（再空就用 CLI 自己的預設）
const AGY_DISABLED = 'Antigravity（反重力）：讀寫限制修好前先不能用';
function modelSelect(provider, model) {
  const fixed = [
    { value: '自動|', text: '自動（依額度選最省，失敗再升級）' },
  ];
  const groups = MODEL_CATALOG?.groups || [
    { provider: 'Claude', title: 'Claude', models: MODELS.map((id) => ({ id })) },
    { provider: 'GPT', title: 'GPT（Codex）', models: [] },
    { provider: 'Antigravity', title: 'Antigravity（反重力）', models: [] },
    { provider: 'Gemini', title: 'Gemini（CLI）', models: [] },
  ];
  const gemOn = state.home?.settings?.showGemini === true;
  const sets = groups.filter(g => g.provider !== 'Gemini' || gemOn).map((g) => ({ title: g.provider === 'Antigravity' ? AGY_DISABLED : groupTitle(g),
    opts: [...(g.provider === 'Claude' ? (state.home?.settings?.autoModel === false ? [] : [{ value: 'Claude|', text: 'Claude · 自動挑模型' }]) : [{ value: `${g.provider}|`, text: `${g.title} · 設定的模型` }]), ...providerOptions(g)] }));
  const cur = provider === '自動' ? '自動|' : ['GPT', 'Gemini', 'Antigravity'].includes(provider)
    ? `${provider}|${model || ''}`
    : `Claude|${state.home?.settings?.autoModel === false ? model || 'sonnet' : model ?? 'sonnet'}`;
  const all = [...fixed, ...sets.flatMap((s) => s.opts)];
  if (!all.some((o) => o.value === cur)) fixed.push({ value: cur, text: cur.replace('|', ' · ') });
  const opt = o => {
    const disabled = o.value.startsWith('Antigravity|');
    return h('option', { value: o.value, selected: o.value === cur, disabled }, o.text + (disabled ? '（不能派出）' : ''));
  };
  const sel = h('select', {}, fixed.map(opt), sets.map((s) => h('optgroup', { label: s.title }, s.opts.map(opt))));
  sel.value = cur;
  sel.pick = () => {
    const [p, m] = sel.value.split('|');
    return { provider: p, model: m };
  };
  return sel;
}
function modelLabel(c) {
  const run = window.TFWorkflow?.runLabel(c);
  if (run) return run;
  if (c.provider === '自動') return '自動';
  if (c.provider === 'GPT') return `GPT ${c.model || ''}`.trim();
  if (c.provider === 'Antigravity') return ('Antigravity ' + (c.model || '')).trim();
  if (c.provider === 'Gemini') return `Gemini ${c.model || ''}`.trim();
  return c.model;
}

const state = {
  view: 'home',
  home: null,
  project: null,
  selected: null, // { kind: 'node'|'card', id }
  sheet: null, // 正在看細節的任務卡編號
  logs: {}, // cardId -> entries
  versions: null,
};

// ---------- 小工具 ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}

function toast(msg, bad) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), bad ? 7000 : 4000);
}

async function api(name, ...args) {
  const r = await window.tf[name](...args);
  if (!r.ok) {
    toast(r.error, true);
    throw new Error(r.error);
  }
  return r.data;
}

function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

function time(iso) {
  const d = new Date(iso);
  return d.toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function closeModal() {
  document.getElementById('modal-root').innerHTML = '';
}

function modal(title, body, actions) {
  closeModal();
  const box = h('div', { class: 'modal' }, h('h2', {}, title), body, h('div', { class: 'foot' }, actions));
  const ov = h('div', { class: 'overlay', onmousedown: (e) => e.target === ov && closeModal() }, box);
  document.getElementById('modal-root').append(ov);
  const first = box.querySelector('input, textarea');
  if (first) first.focus();
  return box;
}

function prompt(title, label, value = '', multiline = false) {
  return new Promise((resolve) => {
    const input = multiline ? h('textarea', {}, value) : h('input', { value });
    const ok = () => {
      closeModal();
      resolve(input.value);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !multiline) ok();
      if (e.key === 'Escape') {
        closeModal();
        resolve(null);
      }
    });
    modal(title, h('div', {}, h('label', {}, label), input), [
      h('button', { onclick: () => (closeModal(), resolve(null)) }, '取消'),
      h('button', { class: 'primary', onclick: ok }, '確定'),
    ]);
  });
}

function confirmBox(title, text) {
  return new Promise((resolve) => {
    modal(title, h('p', {}, text), [
      h('button', { onclick: () => (closeModal(), resolve(false)) }, '取消'),
      h('button', { class: 'primary', onclick: () => (closeModal(), resolve(true)) }, '確定'),
    ]);
  });
}

// ---------- 首頁 ----------
// 打開就進流程圖：先看指定的方案，再看列表第一個；一個都打不開才停在新增方案那頁
async function openFirst(...dirs) {
  state.home = await api('home', true);
  const rows = state.home.projects.filter(p => p.exists);
  const order = [...dirs.map(d => rows.find(p => p.dir === d)), ...rows].filter(Boolean);
  for (const p of new Set(order)) {
    try {
      await openProject(p.dir);
      return true;
    } catch {} // api 已顯示原因，換下一個
  }
  await goHome();
  return false;
}
async function newProject() {
  const name = await prompt('新增方案', '方案名稱，例如：小遊戲');
  if (!name?.trim()) return;
  const snap = await api('project:create', name);
  if (snap) openSnapshot(snap);
}
async function importProject() {
  const snap = await api('project:import');
  if (snap) openSnapshot(snap);
}
async function forgetProject(p) {
  if (!await confirmBox('從列表移除', `只會從列表拿掉「${p.name}」，資料夾和檔案都不會刪除。`)) return false;
  const mine = state.project?.dir === p.dir;
  if (mine) await api('project:close'); // 還有任務在跑會擋下來
  await api('project:forget', p.dir);
  if (mine) await openFirst();
  return true;
}
async function goHome() {
  openRequest++;
  if (state.project) {
    try {
      await api('project:close');
    } catch {
      return;
    }
  }
  window.TFFileAgent?.close();
  state.sheet = null;
  state.view = 'home';
  state.project = null;
  state.selected = null;
  state.home = await api('home');
  render();
  if (!healthAsked) checkAI();
}

// 第一次開啟：Claude 和 GPT 都不能用時，只列出要做的事；有一家可用就不顯示
let healthAsked = false;
const AI_STEPS = {
  GPT: { key: 'codexCmd', title: 'GPT（Codex）', install: '先裝 Node.js，再打開 PowerShell 執行：npm i -g @openai/codex' },
  Claude: { key: 'claudeCmd', title: 'Claude（Claude Code）', install: '打開 PowerShell 執行：irm https://claude.ai/install.ps1 | iex' },
};
async function checkAI(force) {
  healthAsked = true;
  const rows = await api('aiHealth:refresh').catch(() => null);
  if (!Array.isArray(rows)) return;
  state.aiHealth = rows;
  window.TFQuota?.setHealth(rows);
  if (state.view === 'home') {
    // 重畫時留住正在輸入的方案名稱
    const box = () => document.querySelector('.home-actions input'), old = box(), text = old?.value, focus = old && document.activeElement === old;
    render();
    if (box() && text) box().value = text;
    if (focus) box()?.focus();
  }
  if (force) toast(rows.some(a => a.auto && a.ready) ? '可以開始了' : '還沒有可用的 AI');
}
function aiGuide(rows) {
  const auto = (rows || []).filter(a => a.auto);
  if (!auto.length || auto.some(a => a.ready || a.status === '滿載') || auto.every(a => a.status === '未確認')) return null;
  return h('section', { class: 'quota ai-guide' },
    h('strong', {}, '先準備一個 AI'), h('p', {}, 'GPT 和 Claude 選一個就能開始，不用兩個都裝。'),
    Object.entries(AI_STEPS).map(([p, s]) => {
      const a = auto.find(x => x.provider === p), none = a?.status === '未安裝';
      return h('div', { class: 'row' }, h('b', {}, s.title), h('span', {}, none ? '還沒安裝。' + s.install : a?.needsLogin ? '已安裝，還沒登入' : '已安裝，狀態還不確定'),
        none ? null : h('button', { class: 'small', onclick: () => api('localAI:login', s.key) }, '登入'));
    }),
    h('button', { class: 'primary', onclick: () => checkAI(true) }, '裝好了，重新檢查'));
}
function renderHome() {
  const { projects } = state.home;
  const nameInput = h('input', { placeholder: '新方案名稱，例如：小遊戲' });
  const create = async () => {
    const snap = await api('project:create', nameInput.value);
    if (snap) openSnapshot(snap);
  };
  nameInput.addEventListener('keydown', (e) => e.key === 'Enter' && create());

  return h(
    'div',
    { style: 'display:flex;flex-direction:column;height:100%' },
    h('div', { class: 'topbar' }, h('h1', {}, '樹狀工作流'), h('div', { class: 'spacer' }), h('button', { onclick: openSettings }, '設定')),
    h(
      'div',
      { class: 'home' },
      h(
        'div',
        { class: 'home-actions' },
        nameInput,
        h('button', { class: 'primary', onclick: create }, '新增方案'),
        h('button', { onclick: importProject }, '匯入資料夾或開啟既有方案')
      ),
      aiGuide(state.aiHealth) || window.TFQuota?.panel(),
      projects.length === 0
        ? h('div', { class: 'empty' }, '還沒有方案。輸入名稱後按「新增方案」，再選一個資料夾來放它。')
        : h(
            'div',
            { class: 'projects' },
            projects.map((p) => {
              const pct = p.cards && p.cards.total ? Math.round((p.cards.done / p.cards.total) * 100) : 0;
              return h(
                'div',
                { class: 'pcard', tabindex: p.exists ? 0 : -1, onclick: () => p.exists && openProject(p.dir),
                  onkeydown: e => {
                    if (p.exists && e.target === e.currentTarget && ['Enter', ' '].includes(e.key)) {
                      e.preventDefault();
                      openProject(p.dir);
                    }
                  } },
                h('h3', {}, p.name, !p.exists ? h('span', { class: 'badge', style: 'margin-left:8px' }, '找不到資料夾') : null),
                h('div', { class: 'path' }, p.dir),
                h(
                  'div',
                  { class: 'row' },
                  h('div', { class: 'bar' }, h('div', { style: `width:${pct}%` })),
                  h('span', { class: 'stat' }, p.cards ? `${p.cards.done}/${p.cards.total} 張卡完成` : ''),
                  h(
                    'button',
                    {
                      class: 'small',
                      title: '從列表移除（不會刪除資料夾）',
                      onclick: async (e) => {
                        e.stopPropagation();
                        if (await forgetProject(p)) goHome();
                      },
                    },
                    '移除'
                  )
                )
              );
            })
          ),
      h(
        'p',
        { class: 'muted', style: 'margin-top:24px;font-size:12px' },
        '累計 token 與估計花費在樹的最上層節點「全部任務卡」裡。'
      )
    )
  );
}

function keyLabel(s) {
  return !s ? '未設定' : s.broken ? '無法讀取，請重新貼上' : '已設定 ••••' + s.last4;
}

// 設定分成可折疊的五組，常用的預設打開。
// GitHub：連接後每次自動更新都會上傳測試版；檢查更新只看 TreeFlow 自己的專案
function githubPanel() {
  const box = h('div', { class: 'github-panel' });
  const when = t => t ? new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  const act = (name, ...args) => api(name, ...args).then(s => { if (s?.repo) draw(s); return s; }).catch(() => {});
  function draw(s) {
    const token = h('input', { type: 'password', autocomplete: 'off', 'aria-label': 'GitHub 權杖', placeholder: 'github_pat_…' });
    const out = h('div', { class: 'muted' });
    const say = (...kids) => out.replaceChildren(...kids.filter(Boolean));
    box.replaceChildren(...[
      h('p', {}, s.connected ? '已連接 ' + s.repo : '還沒連接 GitHub'),
      s.last && h('p', { class: 'muted' }, s.last.ok ? '最近上傳：' + s.last.tag + '（' + when(s.last.at) + '）' : '上傳沒有完成：' + s.last.error + (s.last.blocked ? '' : '。會自動再試')),
      s.waiting ? h('p', { class: 'muted' }, s.busy ? '正在上傳' : '等待上傳 ' + s.waiting + ' 個版本') : null,
      s.dev && s.connected && h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: s.enabled, onchange: e => act('github:enable', e.target.checked) }), '每次更新成功後，自動上傳這一版（測試版）'),
      s.dev && s.connected && h('p', {}, '把網頁放進「展示」資料夾，會自動放上 GitHub，所有人都看得到。'),
      s.dev && s.show && h('p', { class: 'muted' }, s.show.ok ? '展示已更新（' + when(s.show.at) + '）' + (s.show.skipped.length ? '。沒放上去：' + s.show.skipped.join('、') : '') : '展示沒有上傳：' + s.show.error),
      s.dev && !s.connected && h('ol', {},
        h('li', {}, '用瀏覽器登入 GitHub，打開 github.com/settings/personal-access-tokens/new'),
        h('li', {}, 'Repository access 選 Only select repositories，只勾 treeflow'),
        h('li', {}, 'Permissions 的 Contents 選 Read and write，其他不用動'),
        h('li', {}, '按 Generate token，把整串貼到下面，再按「連接」')),
      !s.connected && h('div', {}, token, h('button', { onclick: () => { const v = token.value; token.value = ''; act('github:connect', v); } }, '連接')),
      !s.connected && h('small', {}, '權杖會加密存在這台電腦，不會上傳，也不要貼到對話裡。'),
      h('div', { class: 'btnrow' },
        h('button', { onclick: async () => {
          say('正在檢查');
          const r = await api('github:check').catch(e => ({ why: e.message }));
          say(h('p', {}, (r.tag ? '最新版 ' + r.tag + '（' + when(r.time) + '）。' : '') + (r.ok ? '可以更新。' : r.why)), r.notes && h('pre', {}, r.notes),
            r.ok && h('button', { class: 'primary', onclick: () => { say('正在下載並核對，完成後會自動重開'); api('github:install').catch(e => say(e.message)); } }, '下載並更新'));
        } }, '檢查更新'),
        s.connected && s.waiting && !s.busy ? h('button', { onclick: () => act('github:retry') }, '現在重傳') : null,
        s.dev && h('button', { onclick: async () => {
          say('正在掃描');
          const r = await api('github:preview').catch(e => ({ error: e.message }));
          if (r.error) return say(r.error);
          say(h('p', {}, r.problems.length ? '有 ' + r.problems.length + ' 個問題，不會上傳' : '沒有發現個人資料或金鑰'), ...r.problems.slice(0, 20).map(x => h('p', {}, x)),
            h('details', {}, h('summary', {}, '會上傳 ' + r.files.length + ' 個檔案，zip 內有 ' + r.zipEntries + ' 個檔案'), ...r.files.map(f => h('div', {}, f.name))));
        } }, '看會上傳什麼'),
        s.dev && s.connected && h('button', { onclick: () => api('github:showFolder').catch(() => {}) }, '打開展示資料夾'),
        s.connected && h('button', { onclick: () => act('github:disconnect') }, '中斷連接')),
      out].filter(Boolean));
  }
  window.tf['github:status']?.().then(r => { if (r?.ok) draw(r.data); }).catch(() => {});
  return box;
}

function settingsGroup(title, open, ...kids) {
  return h('details', { class: 'settings-group', open }, h('summary', {}, title), h('div', { class: 'settings-body' }, ...kids));
}

function modelFields(autoModel, ...fields) {
  const manual = h('details', { open: !autoModel.checked }, h('summary', {}, '自己指定'), ...fields);
  autoModel.addEventListener('change', () => { manual.open = !autoModel.checked; });
  return h('div', {}, h('label', { class: 'check' }, autoModel, '自動挑模型'),
    h('small', {}, '照工作大小和剩餘額度，先用最省又夠用的，做不出來才換強的'), manual);
}

async function openSettings(focusKey) {
  if (!MODEL_CATALOG) await loadModels();
  const secret = h('input', { type:'password', autocomplete:'off', placeholder:'貼上金鑰（留空＝不變）' });
  const configured = h('span', {}, keyLabel(await api('secret:status')));
  const token = h('input', { type: 'password', autocomplete: 'off', placeholder: '貼上權杖（留空＝不變）' });
  const tokenStatus = h('span', {}, keyLabel(await api('claudeToken:status')));
  const s = state.home ? state.home.settings : (await api('home')).settings;
  const cmd = h('input', { value: s.claudeCmd });
  const ccmd = h('input', { value: s.codexCmd || 'codex' });
  const cmodel = h('input', { value: s.codexModel || '', placeholder: '留空＝用 Codex 自己的預設模型', list: 'dl-gpt-models' });
  const gcmd = h('input', { value: s.geminiCmd || 'gemini' });
  const showGem = h('input', { type: 'checkbox', checked: s.showGemini === true });
  const gmodel = h('input', { value: s.geminiModel || '', placeholder: '留空＝用 Gemini CLI 預設模型', list: 'dl-gemini-models' });
  const acmd = h('input', { value: s.agyCmd || 'agy' });
  const amodel = h('input', { value: s.agyModel || '', placeholder: '留空使用 Antigravity 預設模型', list: 'dl-agy-models' });
  const inputs = {claudeCmd:cmd, codexCmd:ccmd, agyCmd:acmd, geminiCmd:gcmd};
  const names = {claudeCmd:'Claude', codexCmd:'Codex', agyCmd:'Antigravity', geminiCmd:'Gemini'};
  const result = h('div', {class:'settings-message', 'aria-live':'polite'});
  const refresh = h('button', {type:'button', onclick:checkLocal}, '重新檢查');
  let rows = {};
  const fill = h('button', {type:'button', disabled:true, onclick:()=>{
    for (const [key,input] of Object.entries(inputs)) if (rows[key]?.path) input.value = rows[key].path;
    toast('已填入找到的指令路徑，按「儲存」後套用');
  }}, '填入偵測路徑');
  const loginHint = key => {
    const file = rows[key]?.path || names[key].toLowerCase();
    return '& "' + file + '" ' + (key === 'claudeCmd' ? 'auth login' : 'login');
  };
  const logins = ['agyCmd', 'codexCmd', 'claudeCmd'].map(key=>{
    const label = '登入 ' + names[key] + '（開新視窗）';
    const button = h('button', {type:'button', disabled:true, onclick:async()=>{
      if (pending) return;
      pending = true;
      refresh.disabled = fill.disabled = true;
      logins.forEach(entry=>entry.button.disabled=true);
      try {
        await api('localAI:login', key);
        inputs[key].value = rows[key].path;
        result.textContent = '已開啟「登入 ' + names[key] + '」的 PowerShell 視窗。請在那個視窗完成登入，完成後回來按「重新檢查」。';
      } catch (e) {
        result.textContent = (e?.message || '無法開啟登入視窗') + '　也可以自己開 PowerShell 執行：' + loginHint(key);
      } finally {
        pending = false;
        refresh.disabled = false;
        fill.disabled = !Object.values(rows).some(r=>r.path);
        logins.forEach(entry=>entry.button.disabled = !rows[entry.key]?.path || rows[entry.key].status === '已登入');
      }
    }, title:label, 'aria-label':label}, '登入');
    button.hidden = true;
    return {key,button};
  });
  const statuses = {};
  const loginRows = Object.entries(names).map(([key, name]) => {
    const status = h('span', {}, '未檢查');
    statuses[key] = status;
    return h('div', { class: 'settings-login' }, h('span', {}, name), status, logins.find(entry => entry.key === key)?.button);
  });
  let pending = false;
  async function checkLocal() {
    if (pending) return;
    pending = true;
    refresh.disabled = fill.disabled = true;
    logins.forEach(entry=>entry.button.disabled=true);
    result.textContent = '正在檢查本機標準安裝位置…';
    try {
      rows = await api('localAI:status');
      result.textContent = '';
      for (const [key, status] of Object.entries(statuses)) {
        const r = rows[key];
        status.textContent = r?.status || '未檢查';
        status.title = r?.path || '';
        status.className = r?.status === '已登入' ? 'local-ai-ok' : 'muted';
      }
      fill.disabled = !Object.values(rows).some(r=>r.path);
      for (const {key,button} of logins) {
        button.disabled = !rows[key]?.path || rows[key].status === '已登入';
        button.hidden = button.disabled;
      }
    } catch {
      result.textContent = '無法檢查登入，仍可手動輸入指令。';
      for (const status of Object.values(statuses)) {
        status.textContent = '未檢查';
        status.title = '';
        status.className = 'muted';
      }
      logins.forEach(entry => entry.button.hidden = true);
    } finally { pending = false; refresh.disabled = false; }
  }
  checkLocal();
  const autoModel = h('input', { type: 'checkbox', checked: s.autoModel !== false });
  const model = modelSelect(s.defaultProvider, s.defaultModel);
  const dmodel = claudeSelect(s.describeModel, 'haiku');
  const famodel = claudeSelect(s.fileAgentModel, 'haiku');
  const smallModel = h('input', { value: s.codexSmallModel || '', placeholder: 'gpt-6-luna', list: 'dl-gpt-models' });
  const par = h('input', { type: 'number', min: 1, max: 10, value: s.maxParallel });
  const autoContext = h('input', { type: 'checkbox', checked: s.autoContext !== false });
  const contextBudget = h('input', { type: 'number', min: 8000, max: 2000000, step: 1000, value: s.contextBudget || 80000 });
  const visual = h('input', { type: 'checkbox', checked: s.visualReview !== false });
  const always = h('input', { type: 'checkbox', checked: s.alwaysHumanReview });
  const keep = h('input', { type: 'number', min: 1, max: 999, value: s.keepUpdateBackups ?? 10 });
  const autoUpd = h('input', { type: 'checkbox', checked: s.autoUpdate !== false });
  const autoPackBox = h('input', { type: 'checkbox', checked: s.autoPack !== false });
  const renderBox = h('input', { type: 'checkbox', checked: s.cardRender !== false });
  const refBox = h('input', { type: 'checkbox', checked: s.refImages !== false });
  const importBox = h('input', { type: 'checkbox', checked: s.robloxAutoImport !== false });
  const reviewBox = h('input', { type: 'checkbox', checked: s.modelReview !== false });
  const pickBox = h('input', { type: 'checkbox', checked: s.refPick === true });
  const crossBox = h('input', { type: 'checkbox', checked: s.crossProviderFallback === true });
  const refTool = h('select', {}, [['Antigravity', 'Antigravity（反重力，用 Google 額度）']].map(([v, t]) => h('option', { value: v, selected: (s.refImageTool || 'Antigravity') === v }, t)));
  const renderLimit = h('input', { type: 'number', min: 1, max: 60, value: s.renderLimit ?? 12 });
  const renderRes = h('select', {}, [256, 384, 512, 768, 1024].map(v => h('option', { value: v, selected: Number(s.renderRes || 512) === v }, v + 'px' + (v === 512 ? '（預設）' : ''))));
  const keepPacks = h('select', {}, [['0', '全部保留'], ['3', '最新 3 份'], ['5', '最新 5 份'], ['10', '最新 10 份'], ['20', '最新 20 份']].map(([v, t]) => h('option', { value: v, selected: String(s.keepPackages || 0) === v }, t)));
  const hotSync = h('input', { type: 'checkbox', checked: s.studioHotSync !== false });
  const playMode = h('select', {}, ...[['auto', '自動（熱同步後就試玩）'], ['ask', '只在我按「開始 AI 試玩」時'], ['off', '關閉']]
    .map(([v, t]) => h('option', { value: v, selected: (s.aiPlaytest || 'auto') === v }, t)));
  const playModel = claudeSelect(s.playtestModel, 'haiku');
  const devDir = h('input', { value: s.devSourceDir || '', placeholder: '留空＝自動找（打包版往上三層的開發資料夾）' });
  const ask = window.TFWorkflow?.askModeField(s);
  const escalation = window.TFWorkflow?.escalationFields(s);
  const quota = window.TFQuota?.settingsFields(s);
  const display = window.TFSimple.displaySettings(h);
  const preview = display.pop(); // Markdown 預覽放在「對話與交接」
  const advanced = focusKey === 'login' || focusKey === 'github' || focusKey === true;
  function shortToggle(label, summary) {
    const hint = label.querySelector('.hint');
    label.title = hint.textContent.trim();
    hint.textContent = summary;
    return label;
  }
  const dialog = modal(
    '設定',
    h(
      'div',
      { class: 'settings' },
      state.project && h('section', {},
        h('h3', {}, '這個方案'),
        shortToggle(fullAutoToggle(), '自動派工、驗收並上傳測試版'),
        shortToggle(flowToggle(), '關閉後用原本的做法'),
        h('div', { class: 'btns' },
          h('button', { title: '重新掃描這個方案的資料夾', onclick: () => { closeModal(); rescanFolder(); } }, '重新掃描資料夾'),
          h('button', { title: '打開左上角的方案選單，可以切換、新增、匯入或移除', onclick: () => { closeModal(); window.TFSimple.openPlans(); } }, '換或新增方案'),
          h('button', { title: '開啟 Roblox 測試與發布', onclick: () => { closeModal(); window.TFSimple.openNode(undefined, 'Roblox 測試與發布'); } }, '測試與發布'))),
      h('section', { class: 'settings-display' }, ...display),
      h('section', {},
        h('h3', {}, 'AI 登入', refresh),
        loginRows, result),
      settingsGroup('進階設定', advanced,
      settingsGroup('登入細節與指令', focusKey === 'login',
      fill,
      h('div', { class: 'hint' }, '檢查標準安裝位置，不派送任務。按「登入」會開一個 PowerShell 視窗讓你自己完成登入。'),
      h('label', {}, 'Claude Code 指令', h('span', { class: 'hint' }, '　在 PowerShell 打 claude 能跑就不用改；不行的話填完整路徑')),
      cmd,
      h('label', {}, 'Claude 長效登入（選填）', '　', tokenStatus),
      token,
      h('small', {}, '1. 在 PowerShell 執行 claude setup-token　2. 在瀏覽器按同意　3. 把顯示的整串權杖貼到這裡。約可使用一年。權杖等於你的 Claude 帳號使用權，不要貼到聊天或截圖。'),
      h('button', { onclick: async () => {
        if (!window.confirm('確定要清除 Claude 長效登入權杖嗎？')) return;
        await api('claudeToken:clear');
        token.value = '';
        tokenStatus.textContent = keyLabel(false);
      } }, '清除權杖'),
      h('label', {}, 'Codex 指令（GPT）', h('span', { class: 'hint' }, '　PowerShell 打 codex 能跑就不用改')), ccmd,
      h('label', {}, 'Antigravity 指令（反重力）'), acmd,
      h('label', {}, 'Gemini 指令（CLI）', h('span', { class: 'hint' }, '　Windows 會自動找 gemini.cmd')), gcmd,
      h('label', { class: 'check' }, showGem, '顯示 Gemini（主對話、換 AI、任務卡都可以選它）')),
      settingsGroup('模型', false, modelFields(autoModel,
      h('label', {}, 'GPT 模型'), cmodel,
      h('label', {}, 'Antigravity 模型'), amodel,
      h('label', {}, 'Gemini 模型'), gmodel,
      h('div', { class: 'grid2' },
        h('div', {}, h('label', {}, '任務卡預設模型'), model),
        h('div', {}, h('label', {}, '寫檔案說明用的模型'), dmodel)
      ),
      h('label', {}, '檔案 agent 模型', h('span', { class: 'hint' }, '　檔案列「叫 agent」對話用，預設 haiku')),
      famodel,
      h('label', {}, '自動升級：先試的 GPT 小模型', h('span', { class: 'hint' }, '　「自動」時最省優先：這個 → 設定的 GPT 模型 → haiku → sonnet → opus；可寫 模型@推理強度')),
      smallModel,
      h('div', { class: 'hint' }, (MODEL_CATALOG?.groups || []).map((g) => g.title + '：' + g.models.length + ' 個（' + g.source + (g.available ? '' : '，目前未登入') + (g.note ? '，' + g.note : '') + '）').join('　')),
      modelDatalist('GPT', 'dl-gpt-models'), modelDatalist('Gemini', 'dl-gemini-models'), modelDatalist('Antigravity', 'dl-agy-models'))),
      settingsGroup('額度', false, quota?.el),
      settingsGroup('對話與交接', false,
      preview,
      state.project && window.TFChat?.controls(uiCtx()),
      h('label', { class: 'check' }, autoContext, '上下文接近預算時自動交接'),
      h('label', {}, '單次對話預算（Token）'), contextBudget,
      h('small', {}, '預估達 75% 時在下一輪換新對話。這是本機估計，與訂閱額度分開計算。')),
      settingsGroup('自動更新', false,
      h('label', { class: 'check', style: 'margin-top:14px' }, autoUpd, '自動更新（開發原始碼有新版且測試通過就自動套用，不用重開）'),
      h('label', { class: 'check' }, autoPackBox, '每次自動更新後打包一份 zip（存到開發資料夾的「打包」，不含金鑰和你的資料）'),
      h('label', {}, '保留幾份打包檔'), keepPacks,
      h('label', {}, '保留幾份自動更新備份'),
      keep,
      h('small', {}, '超過的移到『封存』，不會刪除')),
      settingsGroup('GitHub 更新', focusKey === 'github', githubPanel()),
      settingsGroup('自動派工細節', false,
      h('label', {}, '同時最多執行幾張卡'),
      par,
      h('label', { class: 'check' }, visual, '畫面改動自動截圖驗收'),
      h('label', { class: 'check', style: 'margin-top:14px' }, always, '每張卡都要人類驗收（開啟後由程式強制，沒有你按通過就不算完成）'),
      ask?.el,
      escalation?.el,
      h('label', { class: 'check' }, renderBox, '建模卡讓 AI 看渲染圖（AI 可要求 Blender 渲染多角度和特寫，看圖後再修改；圖也會出現在開發過程）'),
      h('label', { class: 'check' }, refBox, '建模前先生參考圖（依目標生三視圖＋透視圖，顯示在開發過程，建模 AI 照圖做、渲染時比對）'),
      h('div', {}, h('label', {}, '生參考圖工具', h('span', { class: 'hint' }, '　在隔離的空資料夾執行，禁止讀寫檔案；一次約用 3～6% 週額度')), refTool),
      h('label', { class: 'check' }, reviewBox, '建模成品要我看圖確認才算完成（保留／打回；保留後才匯入 Roblox）'),
      h('label', { class: 'check' }, pickBox, '建模前先讓我挑參考圖（關閉時自動繼續，可在時間軸按「🔄 重生參考圖」）'),
      h('label', { class: 'check' }, crossBox, '指定某家 AI 的卡在登入失效或滿載時，也可以改用另一家'),
      h('label', { class: 'check' }, importBox, '建模卡完成後自動匯入 Roblox（上傳成模型資產，Studio 開著就放進 Workspace/TreeFlow匯入；只放測試，不發布。金鑰需要 Assets API 的 Read 和 Write）'),
      h('div', { class: 'grid2' },
        h('div', {}, h('label', {}, '每張卡最多看幾張渲染圖'), renderLimit),
        h('div', {}, h('label', {}, '渲染圖預設大小', h('span', { class: 'hint' }, '　越大越清楚、越耗額度')), renderRes)),
      h('label', { class: 'check' }, hotSync, 'Studio 熱同步（Studio 開著場景時，整合驗收通過就把腳本直接寫進 Studio；沒開才上傳測試版）'),
      h('label', {}, 'AI 試玩時機', h('span', { class: 'hint' }, '　Claude 在 Studio 實際試玩一輪；Studio 正在試玩時不會開始')), playMode,
      h('label', {}, 'AI 試玩模型', h('span', { class: 'hint' }, '　預設 haiku')), playModel),
      settingsGroup('Roblox 金鑰與路徑', focusKey === true,
      h('label', {}, '開發原始碼資料夾'),
      devDir,
      h('label', {}, 'Roblox API 金鑰　', configured), secret,
      h('small', {}, '只貼在這一欄。會加密存在這台電腦，AI 看不到。'),
      h('details', { class: 'key-help' }, h('summary', {}, '需要哪些權限？怎麼建立'),
        h('ol', {},
          h('li', {}, '用擁有遊戲的帳號登入 create.roblox.com，到「API 金鑰」頁面，按建立金鑰（Create API Key），取個名字。'),
          h('li', {}, '在「存取權限」（Access Permissions）的選單，把下表 4 個系統一個一個加進來。'),
          h('li', {}, '每個系統加入後，都要再到「選擇操作」（Select Operations）勾選操作。只加系統、沒勾操作等於沒有權限。'),
          h('li', {}, '關掉「限制 IP」，按儲存並產生（Save & Generate Key），把金鑰貼到上面這一欄。')),
        h('table', {}, [['系統', '操作', '選擇對象', '用途'],
          ['universe', 'publish', '這個遊戲', '發布'],
          ['universe-places', 'write', '這個遊戲', '上傳測試版'],
          ['asset（可能顯示 assets）', 'read', '你自己的帳號', '查最新版本'],
          ['legacy-asset（可能顯示 legacy-assets）', 'manage', '不用選', '下載場景']]
          .map((row, i) => h('tr', {}, row.map((t) => h(i ? 'td' : 'th', {}, t)))))),
      h('button', { onclick: async () => {
        await api('secret:clear');
        configured.textContent = '未設定';
        secret.value = '';
      } }, '清除金鑰')))
    ),
    [
      h('button', { onclick: closeModal }, '取消'),
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            if (secret.value) {
              await api('secret:set', secret.value);
              if (state.project) window.TFRoblox.keySaved(state.project.dir);
            }
            secret.value = '';
            if (token.value.trim()) {
              await api('claudeToken:set', token.value.trim());
              token.value = '';
            }
            const saved = await api('settings:save', {
              claudeCmd: cmd.value.trim() || 'claude',
              codexCmd: ccmd.value.trim() || 'codex',
              codexModel: cmodel.value.trim(),
              autoModel: autoModel.checked,
              codexSmallModel: smallModel.value.trim(),
              agyCmd: acmd.value.trim() || 'agy',
              agyModel: amodel.value.trim(),
              geminiCmd: gcmd.value.trim() || 'gemini',
              geminiModel: gmodel.value.trim(),
              showGemini: showGem.checked,
              defaultProvider: model.pick().provider,
              defaultModel: model.pick().model,
              describeModel: dmodel.value,
              fileAgentModel: famodel.value,
              autoUpdate: autoUpd.checked,
              autoPack: autoPackBox.checked,
              cardRender: renderBox.checked,
              refImages: refBox.checked,
              robloxAutoImport: importBox.checked,
              modelReview: reviewBox.checked,
              refPick: pickBox.checked,
              crossProviderFallback: crossBox.checked,
              refImageTool: refTool.value || 'Antigravity',
              renderLimit: Math.min(60, Math.max(1, Math.floor(Number(renderLimit.value) || 12))),
              renderRes: Number(renderRes.value) || 512,
              keepPackages: Number(keepPacks.value) || 0,
              studioHotSync: hotSync.checked,
              aiPlaytest: playMode.value,
              playtestModel: playModel.value.trim() || 'haiku',
              keepUpdateBackups: Math.min(999, Math.max(1, Math.floor(Number(keep.value || 10)))),
              devSourceDir: devDir.value.trim(),
              maxParallel: Math.max(1, Math.min(10, Number(par.value) || 3)),
              autoContext: autoContext.checked,
              contextBudget: Math.max(8000, Math.min(2000000, Math.floor(Number(contextBudget.value) || 80000))),
              visualReview: visual.checked,
              alwaysHumanReview: always.checked,
              ...(ask ? { askMode: ask.value() } : {}),
              ...quota?.value(),
              ...escalation?.value(),
            });
            if (state.home) state.home.settings = saved;
            if (state.view === 'home') quota?.refresh();
            closeModal();
            toast('設定已儲存');
          },
        },
        '儲存'
      ),
    ]
  );
  if (focusKey === true) secret.focus();
  else if (advanced) dialog.querySelector('.settings-body > details[open] > summary').focus();
}

// ---------- 方案頁 ----------
let openRequest = 0;
async function openProject(dir) {
  const request = ++openRequest;
  document.body.classList.add('tf-switching');
  try {
    const snap = await api('project:open', dir);
    if (request === openRequest) openSnapshot(snap);
  } finally {
    if (request === openRequest) document.body.classList.remove('tf-switching');
  }
}

async function rescanFolder() {
  const before = allFiles().length;
  const r = await window.tf['project:rescan']();
  if (!r.ok) return toast(r.error, true);
  setSnapshot(r.data);
  const added = allFiles().length - before;
  toast(added > 0 ? `掃描完成，已加入 ${added} 個檔案` : '掃描完成，沒有新檔案');
}

function openSnapshot(snap) {
  state.sheet = null;
  state.view = 'project';
  window.TFQuota?.panel(false);
  state.project = snap;
  state.selected = null;
  state.logs = {};
  state.versions = null;
  window.TFWorkflow?.clearSkills();
  window.TFFileAgent?.close();
  window.TFChat?.reset();
  render();
  window.TFFileAgent?.refreshStatus();
}

function setSnapshot(snap) {
  if (!snap) return;
  if (snap.snapshot) {
    for (const e of snap.errors || []) toast(e, true);
    snap = snap.snapshot;
  }
  state.project = snap;
  render();
  window.TFFileAgent?.onProjectChanged();
}

function walk(node, fn, parent = null) {
  fn(node, parent);
  for (const c of node.children || []) walk(c, fn, node);
}

function findNode(id) {
  let hit = null;
  walk(state.project.root, (n) => {
    if (n.id === id) hit = n;
  });
  return hit;
}

function allFiles() {
  const out = [];
  walk(state.project.root, (n) => n.type === 'file' && out.push(n));
  return out;
}

function allBranches() {
  const out = [];
  walk(state.project.root, (n, parent) => n.type === 'branch' && out.push({ ...n, depthName: pathName(n.id) }));
  return out;
}

function pathName(id) {
  const names = [];
  const rec = (n, trail) => {
    if (n.id === id) {
      names.push(...trail, n.name);
      return true;
    }
    return (n.children || []).some((c) => rec(c, n.type === 'root' ? trail : [...trail, n.name]));
  };
  rec(state.project.root, []);
  return names.join(' › ');
}

// 一筆用量的說明：總量，以及其中讀快取多少（舊紀錄沒有分開記）。
function usageText(u) {
  const text = `輸入 ${fmtTokens(u.inputTokens || 0)}、輸出 ${fmtTokens(u.outputTokens || 0)}`;
  return u.cachedTokens === undefined ? text + '（舊紀錄，快取沒有分開）' : `${text}（輸入中 ${fmtTokens(u.cachedTokens)} 是讀快取）`;
}

function ledgerText(a) {
  if (!a?.total.calls) return '任務卡用量。方案對話等其他用量會從下次執行開始記';
  return ['左邊數字只含任務卡。以下是所有 AI 用量：',
    ...Object.entries(a.kinds).map(([k, u]) => `${k} ${u.calls} 次：${usageText(u)}${u.unknown ? `，另有 ${u.unknown} 次查不到用量` : ''}`)].join('\n');
}

function projectTotals() {
  const cards = state.project.cards;
  const t = { total: cards.filter(c => c.status !== '已取消').length, done: 0, tokens: 0, cost: 0 };
  for (const c of cards) {
    if (c.status === '完成') t.done++;
    t.tokens += (c.usage.inputTokens || 0) + (c.usage.outputTokens || 0);
    t.cost += c.usage.costUsd || 0;
  }
  return t;
}

function renderProject() {
  return window.TFSimple.render(uiCtx());
}



function isSel(kind, id) {
  return state.selected && state.selected.kind === kind && state.selected.id === id;
}

function dropHandlers(node) {
  if (node.type !== 'branch') return {};
  return {
    ondragover: (e) => {
      if (![...e.dataTransfer.types].includes('Files')) return;
      e.preventDefault();
      e.currentTarget.classList.add('drop');
    },
    ondragleave: (e) => e.currentTarget.classList.remove('drop'),
    ondrop: async (e) => {
      e.preventDefault();
      e.currentTarget.classList.remove('drop');
      const paths = [...e.dataTransfer.files].map((f) => window.tf.pathOf(f)).filter(Boolean);
      if (!paths.length) return;
      setSnapshot(await api('tree:addFiles', node.id, paths));
      toast(`已加入 ${paths.length} 個檔案，AI 正在寫說明…`);
    },
  };
}



async function addBranch(parentId) {
  const name = await prompt('新增分支', parentId === 'root' ? '分支名稱（例如：玩家控制）' : `在「${findNode(parentId).name}」底下新增分支`);
  if (!name) return;
  const desc = await prompt('分支說明', '一句話說明這個分支負責什麼（可留空）');
  setSnapshot(await api('tree:addBranch', parentId, name, desc || ''));
}

async function pickFiles(branchId) {
  const paths = await api('tree:pickFiles', branchId);
  if (paths && paths.length) {
    setSnapshot(await api('tree:addFiles', branchId, paths));
    toast(`已加入 ${paths.length} 個檔案，AI 正在寫說明…`);
  }
}

async function editNode(node) {
  const name = await prompt('改名稱', '名稱', node.name);
  if (name == null) return;
  if (name !== node.name) setSnapshot(await api('tree:rename', node.id, name));
  const desc = await prompt('說明', '說明', node.description || '');
  if (desc != null && desc !== (node.description || '')) setSnapshot(await api('tree:setDescription', node.id, desc));
}

async function removeNode(node) {
  const what = node.type === 'file' ? '這個檔案引用（磁碟上的檔案不會刪除）' : '這個分支和它底下的所有引用（磁碟上的檔案不會刪除）';
  if (!(await confirmBox(`移除「${node.name}」`, `會從樹上移除${what}。`))) return;
  if (isSel('node', node.id)) state.selected = null;
  setSnapshot(await api('tree:remove', node.id));
}

// 任務卡開細節小視窗，樹上的節點就到樹裡看
async function select(kind, id) {
  if (kind !== 'card') return window.TFSimple.openNode(id);
  state.selected = { kind, id };
  const selected = state.selected;
  const logs = await api('card:logs', id);
  if (state.selected !== selected) return;
  state.logs[id] = logs;
  state.sheet = id;
  render();
}

function closeSheet() {
  state.sheet = state.selected = null;
  render();
}


// 外掛模組（flow.js、chat.js）共用的工具
function uiCtx() {
  return { goHome, openProject, newProject, importProject, forgetProject, confirmBox, renderFileDetail, renderBranchDetail,
    addBranch, pickFiles, cardForm, quickCardForm, editNode, removeNode, closeSheet, dropHandlers, isPrivate, setPrivate, openSettings, rescanFolder, state, h, api, select, render, setSnapshot, toast, fmtTokens, findNode, pathName, modelLabel, time };
}



function cardOverview() {
  const S = window.TFStatus;
  const groups = [
    ['running', '執行中'], ['stuck', '卡住'], ['review', '等你驗收'], ['quota', '等額度'],
    ['depends', '等前置卡'], ['queued', '排隊中'], ['todo', '待辦'], ['done', '完成'], ['cancelled', '已取消'],
  ];
  const by = new Map(groups.map(([k]) => [k, []]));
  const fallback = { 進行中: 'running', 卡住: 'stuck', 驗收中: 'review', 等待額度: 'quota', 完成: 'done', 已取消: 'cancelled' };
  for (const c of state.project.cards) by.get(S ? S.cardState(c, state.project).key : fallback[c.status] || 'todo')?.push(c);
  return h('div', {}, cardSummary(by), cardList(groups, by));
}

function cardSummary(by) {
  const p = state.project, t = projectTotals();
  const stage = p.root.stages?.[p.root.currentStage || 0];
  const idea = p.root.ideas?.find(i => i.status === '進行中');
  const link = (label, onclick, title = label) => h('button', { class: 'small', title, onclick }, label);
  const jump = id => () => select('card', id);
  const running = by.get('running');
  return h('div', { class: 'card-summary' },
    h('b', {}, '任務卡完成 ' + t.done + '/' + t.total),
    h('span', { title: ledgerText(p.aiUsage) }, 'token ' + fmtTokens(t.tokens)),
    h('span', { title: 'Claude Code 回報的估計值，訂閱制不會實際扣這筆錢' }, '估計 $' + t.cost.toFixed(2)),
    stage && h('span', {}, '階段 ' + stage.name),
    idea && h('span', { title: idea.text }, '靈感 ' + idea.text.split('\n')[0]),
    [...by.values()].filter(list => list.length).map(list =>
      link((window.TFStatus?.cardState(list[0], p).label || list[0].status) + ' ' + list.length + ' 張', jump(list[0].id),
        list.map(c => c.id + ' ' + c.goal).join('\n'))),
    running.length ? running.map(c => link(c.id + ' ' + c.goal, jump(c.id))) : '目前沒有卡在跑',
    h('span', { class: 'muted', title: p.dir }, p.dir));
}

// 清單：要你注意的放最上面，完成和已取消預設收起來。每張卡一行。
function cardList(groups, by) {
  const S = window.TFStatus;
  const row = c => {
    const target = findNode(c.target);
    const st = S?.cardState(c);
    return h('div', { class: 'crow' + (isSel('card', c.id) ? ' selected' : ''), onclick: () => select('card', c.id) },
      S ? S.badge(c) : null,
      h('b', { class: 'cid' }, c.id),
      h('span', { class: 'cgoal', title: c.goal }, c.goal),
      c.status === '等待額度' ? h('span', { class: 'cnote' }, window.TFWorkflow?.quotaLabel(c) || st?.note)
        : st?.note ? h('span', { class: 'cnote' }, st.note) : null,
      h('span', { class: 'cpath', title: target ? pathName(target.id) : '' }, target ? target.name : '（分支已移除）'),
      h('span', { class: 'tag' }, modelLabel(c)));
  };
  return h('div', { class: 'card-list' }, groups.map(([k, label]) => {
    const list = by.get(k);
    if (!list.length) return null;
    const folded = k === 'done' || k === 'cancelled';
    const open = !folded || list.some(c => isSel('card', c.id));
    return h('details', { class: 'cgroup g-' + k, open },
      h('summary', {}, label, h('span', { class: 'muted' }, ' ' + list.length)),
      list.map(row));
  }));
}

// 私人檔案：AI 讀不到內容。跟「鎖定規格」（AI 讀得到、不能改）是兩回事。
function isPrivate(file) {
  const same = s => /^[A-Za-z]:/.test(state.project.dir || '') ? s.toLowerCase() : s;
  const p = same(String(file || '').replace(/\\/g, '/'));
  const { items = [], unlocked = [] } = state.project.private || {};
  if (unlocked.some(u => p === same(u) || p.startsWith(same(u) + '/'))) return false;
  return items.some(i => p === same(i.path) || (i.dir && p.startsWith(same(i.path) + '/')));
}
async function setPrivate(file, on) {
  if (!on && !await confirmBox('解除私人檔案', file + ' 解鎖後，樹狀工作流的 AI 可以讀到裡面的內容。')) return false;
  setSnapshot(await api('private:set', file, on));
  toast(on ? '已加鎖，AI 讀不到內容' : '已解鎖');
  return true;
}

async function toggleLock(ref, on) {
  if (!on && !await confirmBox('解除規格鎖定', ref + ' 將恢復各卡原有寫入權限，並清除該檔的變更請求。')) return;
  setSnapshot(await api('plan:setLock', ref, on));
}



function fullAutoToggle() {
  const box = h('input', { type: 'checkbox', checked: state.project.root.fullAuto === true, onchange: async e => {
    try { setSnapshot(await api('plan:setFullAuto', e.target.checked)); }
    catch { e.target.checked = !e.target.checked; }
  } });
  return h('label', { class: 'check full-auto' }, box, h('b', {}, '全自動開發'),
    h('span', { class: 'hint' }, '　一句靈感就自己拆卡、派工、驗收，並上傳 Roblox 測試版（不發布）。改方向、改鎖定規格、發布和難以復原的事仍會問你。'));
}

function flowToggle() {
  const box = h('input', { type: 'checkbox', checked: state.project.flow?.on === true, onchange: async e => {
    try { setSnapshot((await api('flow:enable', e.target.checked)).snapshot); }
    catch { e.target.checked = !e.target.checked; }
  } });
  return h('label', { class: 'check' }, box, h('b', {}, '照流程圖跑'),
    h('span', { class: 'hint' }, '　關掉就換回原本的做法。'));
}

function planPanel() {
  const { root, cards, specRequests = [], running } = state.project;
  const { stages = [], currentStage = 0, locked = [] } = root;
  const stage = stages[currentStage];
  const save = async (list, index) => setSnapshot(await api('plan:setStages', list, index));
  function edit(index) {
    const old = stages[index];
    const name = h('input', { value: old?.name || '', placeholder: '例如可玩的最小循環' });
    const goal = h('textarea', { rows: 3, maxlength: 240 }, old?.goal || '');
    const criteria = h('textarea', { rows: 5 }, old?.criteria.join('\n') || '');
    const submit = async () => {
      const list = [...stages];
      list[index] = { name: name.value, goal: goal.value, criteria: criteria.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean) };
      await save(list, index);
      closeModal();
    };
    modal(old ? '編輯目前階段' : '新增階段', h('div', {},
      h('label', {}, '名稱'), name, h('label', {}, '階段目標'), goal,
      h('label', {}, '驗收條件（每行一項）'), criteria),
    [h('button', { onclick: closeModal }, '取消'), h('button', { class: 'primary', onclick: submit }, old ? '儲存' : '新增並切換')]);
  }
  const remove = async () => {
    if (await confirmBox('移除目前階段', stage.name)) {
      await save(stages.filter((_, i) => i !== currentStage), Math.max(0, currentStage - 1));
    }
  };
  const cardLink = id => h('button', { class: 'small', onclick: () => select('card', id) }, id + ' ' + (cards.find(c => c.id === id)?.goal || ''));
  return h('div', { class: 'plan-panel' },
    h('h3', {}, '目前階段'),
    h('div', { class: 'plan-row' },
      stage ? h('select', { 'aria-label': '切換階段', onchange: e => save(stages, Number(e.target.value)) },
        stages.map((s, i) => h('option', { value: i, selected: currentStage === i }, (i + 1) + ' · ' + s.name))) :
        h('span', { class: 'muted' }, '尚未設定階段'),
      h('button', { onclick: () => edit(stages.length) }, '＋ 新增階段'),
      stage && h('button', { onclick: () => edit(currentStage) }, '編輯'),
      stage && h('button', { class: 'danger', onclick: remove }, '移除')),
    stage && h('div', {}, h('p', {}, stage.goal), h('b', {}, '驗收條件'),
      stage.criteria.length ? h('ol', {}, stage.criteria.map(item => h('li', {}, item))) : '　尚未填寫'),
    h('section', { class: 'integration-panel' }, h('h3', {}, '規格變更請求'),
      h('div', { class: 'muted' }, '同意後，只有該卡下次執行的第一輪可以修改指定檔案。重試須重新申請。'),
      specRequests.length ? specRequests.map(r => {
        const decide = async approve => setSnapshot(await api('plan:resolve', r.id, approve));
        return h('article', {}, h('div', { class: 'plan-row' }, cardLink(r.cardId), h('b', {}, r.file)),
          h('p', {}, r.reason), h('div', { class: 'plan-row' }, '受影響的卡', r.affected.length ? r.affected.map(cardLink) : '無'),
          h('div', { class: 'plan-row' }, r.approved ? '已同意，等待下次執行' :
            h('button', { class: 'primary', disabled: running.includes(r.cardId), onclick: () => decide(true) }, '同意'),
          h('button', { onclick: () => decide(false) }, r.approved ? '撤回同意' : '拒絕')));
      }) : h('p', {}, '目前沒有請求')),
    h('section', { class: 'integration-panel' }, h('h3', {}, '鎖定規格（' + locked.length + '）'),
      h('div', { class: 'muted' }, '在樹上點檔案，按「鎖定規格」。鎖定後 AI 仍可讀，不能改。'),
      locked.map(file => h('div', { class: 'plan-row' }, h('span', {}, '🔒 ' + file),
        h('button', { class: 'small', onclick: () => toggleLock(file, false) }, '解除鎖定')))));
}

function integrationBadge(node) {
  const info = state.project.integration;
  const last = info?.latest[node.id];
  const running = info?.running === node.id;
  if (!last && !running) return null;
  return h('span', { class: 'badge', title: '整合驗收',
    style: `color:var(--${running ? 'accent' : last.ok ? 'good' : 'bad'})` },
    running ? '… 執行中' : last.ok ? '✓ 通過' : '✗ 失敗');
}

function integrationResult(node) {
  const info = state.project.integration;
  const last = info?.latest[node.id];
  return h('div', { class: 'integration-result' }, integrationBadge(node),
    info?.error || (last ? ' ' + time(last.time) : info?.running === node.id ? '' : '尚未驗收'),
    last?.checks.filter(c => !c.ok).map(c => h('details', {},
      h('summary', {}, '失敗指令　', h('code', {}, c.cmd)),
      h('div', { class: 'detail-text' }, c.output || '沒有輸出'))),
    last?.repairId && h('button', { class: 'small', onclick: () => select('card', last.repairId) }, '修正卡 ' + last.repairId),
    last?.note && h('div', {}, last.note));
}

function integrationPanel(node) {
  const checks = node.integration?.checks || [];
  const edit = async () => {
    const value = await prompt('整合驗收指令', '一行一條，留空可移除。指令會在方案根目錄自動執行，請只填入可信任的指令。',
      checks.join('\n'), true);
    if (value !== null) setSnapshot(await api('tree:setIntegration', node.id, value.split(/\r?\n/).map(s => s.trim()).filter(Boolean)));
  };
  return h('section', { class: 'integration-panel' },
    h('b', {}, '整合驗收指令'),
    h('div', { class: 'muted' }, node.type === 'root' ? '驗證整個方案可以編譯、啟動。' : '子樹內的卡片全部完成後自動執行。'),
    checks.map(cmd => h('div', {}, h('code', {}, cmd))),
    h('div', { class: 'btns' },
      h('button', { class: 'small', onclick: edit, disabled: state.project.integration?.running === node.id }, '編輯整合驗收指令'),
      h('button', { class: 'small primary', disabled: !checks.length || !!state.project.integration?.running,
        onclick: async () => setSnapshot(await api('integration:run', node.id)) }, '跑整合驗收')),
    checks.length > 0 && integrationResult(node));
}

function integrationTable() {
  const rows = [];
  let level = [{ node: state.project.root, label: state.project.root.name }];
  for (let depth = 0; level.length; depth++) {
    const next = [];
    for (const { node, label } of level) {
      for (const child of node.children || []) {
        if (child.type === 'branch') next.push({ node: child, label: depth ? label + ' › ' + child.name : child.name });
      }
      if (!node.integration?.checks?.length) continue;
      rows.push(h('tr', {}, h('td', {}, depth ? '第 ' + depth + ' 層' : '根節點'),
        h('td', {}, h('button', { class: 'small', onclick: () => select('node', node.id) }, label)),
        h('td', {}, integrationResult(node))));
    }
    level = next;
  }
  return h('div', { class: 'detail' }, h('h3', {}, '整合驗收結果'),
    rows.length ? h('table', { class: 'integration-table' },
      h('thead', {}, h('tr', {}, ['層級', '方案／分支', '最近結果'].map(title => h('th', {}, title)))),
      h('tbody', {}, rows)) : h('div', { class: 'muted' }, '請在樹上選取方案根節點或分支，設定整合驗收指令。'));
}


// 整個方案層級的操作，放在樹最上層節點裡，打開才載入
function rootSection(title, make) {
  const body = h('div', { class: 'root-body' });
  const box = h('details', { class: 'root-section', 'data-section': title, ontoggle: () => {
    if (box.open && !body.children.length) body.append(make() || h('p', { class: 'muted' }, '目前沒有'));
  } }, h('summary', {}, title), body);
  return box;
}

function renderRootSections() {
  return h('div', { class: 'root-sections' },
    rootSection('全部任務卡', cardOverview),
    rootSection('階段與鎖定規格', planPanel),
    rootSection('整合驗收', integrationTable),
    rootSection('最近檔案變動', () => {
      const box = h('div', {}, '讀取中…');
      api('history:changes').then(list => box.replaceChildren(renderChanges(list || [])), () => box.replaceChildren('讀不到檔案變動'));
      return box;
    }),
    rootSection('流程建議', () => h('div', {}, window.TFWorkflow?.flowStats(), window.TFWorkflow?.retroPanel())),
    rootSection('Roblox 測試與發布', () => window.TFRoblox?.panel()));
}

function renderBranchDetail(node) {
  const cards = state.project.cards.filter((c) => c.target === node.id);
  return h(
    'div',
    { class: 'detail' },
    h('h3', {}, node.name),
    h('div', { class: 'muted' }, node.description || '（沒有說明）'),
    node.type === 'branch'
      ? h('div', { class: 'btns' }, h('button', { class: 'primary', onclick: () => cardForm({ target: node.id }) }, '對這個分支發任務卡'))
      : null,
    integrationPanel(node),
    node.type === 'root' && renderRootSections(),
    node.type === 'branch' && window.TFRoblox?.tools(node),
    node.type === 'branch' ? window.TFWorkflow?.renderBranch(node) : null,
    cards.length ? h('div', { class: 'node-cards' }, h('b', {}, '交給這個分支的任務卡'), cards.map((c) =>
      h('button', { class: 'small', onclick: () => select('card', c.id) }, c.id + ' ' + c.goal + '（' + (window.TFWorkflow?.quotaLabel(c) || c.status) + '）'))) : null
  );
}

function renderFileDetail(f, vs = state.versions || []) {
  return h(
    'div',
    { class: 'detail' },
    h('h3', {}, f.name),
    h('div', {}, f.description || h('i', { class: 'muted' }, '尚未讀過')),
    h('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' }, f.path),
    h(
      'div',
      { class: 'btns' },
      h('button', { onclick: () => api('file:open', f.id) }, '開啟'),
      h('button', { onclick: () => api('file:reveal', f.id) }, '在資料夾中顯示'),
      h('button', { onclick: async () => (await api('tree:describe', f.id), toast('AI 正在重寫說明…')) }, '重寫說明'),
      h('button', { onclick: () => editNode(f) }, '手動改說明'),
      window.TFFileAgent ? h('button', { onclick: () => window.TFFileAgent.open(f.id) }, '叫 agent') : null,
      h('button', { onclick: () => setPrivate(f.path, !isPrivate(f.path)) }, isPrivate(f.path) ? '解除私人' : '設為私人（AI 讀不到）'),
      (() => { const on = (state.project.root.locked || []).includes(f.path);
        return h('button', { onclick: () => toggleLock(on ? f.path : f.id, !on) }, on ? '解除鎖定' : '鎖定規格'); })()
    ),
    window.TFFileAgent ? window.TFFileAgent.cardList(f) : null,
    h('b', {}, '版本'),
    vs.length === 0
      ? h('div', { class: 'muted' }, '還沒有版本（二進位檔只記錄變動，不存版本）')
      : h(
          'table',
          { class: 'list', style: 'margin-top:6px' },
          h('tr', {}, h('th', {}, '時間'), h('th', {}, '誰'), h('th', {}, '內容'), h('th', {}, '')),
          vs.map((v, i) =>
            h(
              'tr',
              {},
              h('td', {}, time(v.time)),
              h('td', {}, v.by),
              h('td', {}, v.message),
              h(
                'td',
                {},
                i === 0
                  ? h('span', { class: 'muted' }, '目前')
                  : h(
                      'button',
                      {
                        class: 'small',
                        onclick: async () => {
                          if (!(await confirmBox('退回版本', `把 ${f.name} 退回到 ${time(v.time)} 的版本？目前的內容也會留在版本紀錄裡。`))) return;
                          setSnapshot(await api('history:restore', f.id, v.oid));
                          state.versions = await api('history:versions', f.id);
                          window.TFSimple?.refreshFile(f.id);
                          render();
                          toast('已退回');
                        },
                      },
                      '退回到這版'
                    )
              )
            )
          )
        )
  );
}

function renderCardDetail(id) {
  const c = state.project.cards.find((x) => x.id === id);
  if (!c) return null;
  const running = state.project.running.includes(id);
  const queued = state.project.queued.includes(id);
  const logs = state.logs[id] || [];
  const logBox = h(
    'div',
    { class: 'logs', id: 'logbox' },
    logs.length === 0
      ? h('span', { class: 'l-info' }, '還沒有執行紀錄')
      : logs.map((l) => h('div', { class: 'l-' + l.kind }, h('span', { class: 't' }, time(l.time)), l.text))
  );
  setTimeout(() => (logBox.scrollTop = logBox.scrollHeight), 0);
  const target = findNode(c.target);

  return h(
    'div',
    { class: 'detail' },
    cardHead(c, target ? pathName(target.id) : '（分支已移除）', queued),
    h('div', { class: 'goal-line' }, c.goal),
    c.specWarning && h('div', { class: 'muted' }, '建卡或編輯時提醒　' + c.specWarning),
    cardChecks(c),
    window.TFWorkflow?.handoffDetails(c),
    c.dependsOn?.length ? h('div', { class: 'muted' }, '前置卡　', c.dependsOn.map(key => h('button', { class: 'small', onclick: () => select('card', key) }, key))) : null,
    h(
      'div',
      { class: 'btns' },
      ['待辦', '卡住', '等待額度'].includes(c.status) && !running && !queued
        ? h('button', { class: 'primary', disabled: c.provider === 'Antigravity', title: c.provider === 'Antigravity' ? AGY_DISABLED : '', onclick: async () => setSnapshot(await api('card:run', id)) }, c.status === '卡住' ? '再試一次' : '執行')
        : null,
      !queued && !state.project.running.length && c.checks.length && ['待辦','卡住','驗收中'].includes(c.status)
        ? h('button', { onclick: async () => {
          if (await confirmBox('只跑驗收', '將在本機執行下列指令，請確認可信任。通過後請人工核對，不會派出 AI。' + c.checks.join(' ｜ ')))
            setSnapshot(await api('card:recheck', id));
        } }, '只跑驗收') : null,
      running || queued ? h('button', { class: 'danger', onclick: async () => setSnapshot(await api('card:stop', id)) }, '停止') : null,
      c.status === '已取消'
        ? h('button', { onclick: async () => setSnapshot(await api('card:restore', id)) }, '恢復')
        : !running && !queued && !['完成', '進行中'].includes(c.status) ? h('button', { onclick: async () => {
            if (await confirmBox('取消這張卡', id + ' 將保留在原位，可隨時恢復。')) setSnapshot(await api('card:cancel', id));
          } }, '取消這張卡') : null,
      !running && c.status === '驗收中' ? h('button', { class: 'primary', onclick: async () => setSnapshot(await api('card:approve', id)) }, '驗收通過') : null,
      c.status === '驗收中' || c.status === '完成'
        ? h(
            'button',
            {
              onclick: async () => {
                const note = await prompt('退回', '哪裡不對？AI 下次執行會看到這段意見', '', true);
                if (note != null) setSnapshot(await api('card:reject', id, note));
              },
            },
            '退回'
          )
        : null,
      ['待辦', '卡住'].includes(c.status) && !running && !queued ? h('button', { onclick: () => cardForm(c) }, '修改') : null,
      h('button', { onclick: () => cardForm({ ...c, id: undefined, status: undefined, attempts: [], usage: undefined }) }, '複製成新卡')
    ),
    window.TFWorkflow?.renderCard(c),
    c.status !== '已取消' && window.TFFlow ? window.TFFlow.renderCard(uiCtx(), c) : null,
    h('details', { class: 'more' },
      h('summary', {}, '詳細'),
      h('b', {}, '執行紀錄'), logBox,
      h('b', {}, '任務卡內容'), h('pre', { class: 'yaml' }, cardText(c)),
      h('b', {}, '細節'), h('div', { class: 'detail-text' }, detailsStr(c) || '（沒有填細節）'),
      h('b', {}, '用量'), h('div', {}, `執行 ${c.usage.runs} 次 · token ${fmtTokens(c.usage.inputTokens + c.usage.outputTokens)}`),
      c.usage.runs ? h('div', {}, usageText(c.usage)) : null
    )
  );
}

const STATUS_DOT = { 已取消: 'cancelled', 待辦: 'todo', 進行中: 'doing', 驗收中: 'review', 完成: 'done', 卡住: 'stuck' };

function detailsStr(c) {
  return Array.isArray(c.details) ? c.details.join('\n') : c.details || '';
}

// 第一行：T-012 · 分支路徑 ＋ 狀態色點 ＋ AI 標籤
function cardHead(c, path, queued) {
  return h(
    'div',
    { class: 'chead' },
    window.TFStatus ? window.TFStatus.badge(c) : h('span', { class: 'dot d-' + (STATUS_DOT[c.status] || 'todo'), title: c.status }),
    h('span', { class: 'id', title: path }, h('b', { class: 'cid' }, c.id), ' · ' + path, queued && c.status !== '等待額度' ? '　' + (state.project.waiting?.[c.id] || '排隊中') : ''),
    h('span', { class: 'tag' }, modelLabel(c)),
    c.status === '等待額度' && h('span', { class: 'wf-badge wf-handoff' }, window.TFWorkflow?.quotaLabel(c))
  );
}

// 只有已完成才打勾，等待人類驗收仍是未確認。
function cardChecks(c) {
  const list = (c.criteria || []).slice(0, 3);
  if (!list.length) return null;
  const ticked = c.status === '完成';
  return h(
    'div',
    { class: 'ccheck' },
    list.map((t) => h('label', {}, h('input', { type: 'checkbox', disabled: true, checked: ticked }), h('span', {}, t)))
  );
}

function cardText(c) {
  const lines = [];
  const add = (k, v) => {
    if (Array.isArray(v)) {
      if (!v.length) return;
      lines.push(`${k}:`);
      for (const x of v) lines.push(`  - ${x}`);
    } else if (v !== '' && v != null) lines.push(`${k}: ${v}`);
  };
  add('目標', c.goal);
  add('前置', c.dependsOn);
  add('可用介面', c.uses);
  add('要提供的介面', c.provides);
  add('可讀', c.read);
  add('參考', c.ref);
  add('可寫', c.write);
  add('驗收指令', c.checks);
  add('驗收條件', c.criteria);
  add('需要人類驗收', c.humanReview ? '是' : '否');
  add('上限', `重試 ${c.limits.retries} 次、${c.limits.minutes} 分鐘`);
  const last = c.attempts[c.attempts.length - 1];
  if (last) {
    lines.push('');
    lines.push(`最後一筆：${last.type}${last.note ? '：' + last.note : ''}`);
    if (last.changed && last.changed.length) lines.push(`  變動：${last.changed.join('、')}`);
  }
  return lines.join('\n');
}

function renderChanges(list) {
  if (!list.length) return h('div', { class: 'empty' }, '還沒有檔案變動紀錄');
  return h(
    'table',
    { class: 'list' },
    h('tr', {}, h('th', {}, '時間'), h('th', {}, '動作'), h('th', {}, '檔案'), h('th', {}, '誰'), h('th', {}, '任務卡'), h('th', {}, '模型')),
    list.map((c) =>
      h('tr', {}, h('td', {}, time(c.time)), h('td', {}, c.action), h('td', { title: c.path }, c.name), h('td', {}, c.by), h('td', {}, c.cardId || ''), h('td', {}, c.model || ''))
    )
  );
}

// ---------- 任務卡表單 ----------
function quickCardForm(branchId) {
  const goal = h('input', { id: 'quick-goal', type: 'text', maxlength: 30, required: true, placeholder: '一句話描述要完成的工作' });
  const goalCount = h('span', { class: 'hint' }, '　0/30');
  goal.addEventListener('input', () => (goalCount.textContent = `　${goal.value.length}/30`));
  const settings = state.home?.settings;
  const defaultProvider = settings?.autoModel === false ? settings.defaultProvider : '自動';
  const provider = h('select', { id: 'quick-provider' },
    h('option', { value: '自動|', selected: defaultProvider === '自動' }, '自動（依額度選最省）'),
    h('option', { value: 'Claude', selected: !['自動', 'GPT', 'Gemini', 'Antigravity'].includes(defaultProvider) }, 'Claude'),
    h('option', { value: 'GPT', selected: defaultProvider === 'GPT' }, 'GPT（Codex）'),
    h('option', { value: 'Antigravity', disabled: true }, AGY_DISABLED),
    state.home?.settings?.showGemini === true ? h('option', { value: 'Gemini', selected: defaultProvider === 'Gemini' }, 'Gemini（CLI）') : null
  );
  const model = h('input', { id: 'quick-model' });
  const modelHint = () => {
    model.disabled = provider.value === '自動|';
    if (model.disabled) return void (model.placeholder = '依額度自動選擇');
    if (settings?.autoModel !== false && ['Claude', 'GPT'].includes(provider.value))
      return void (model.placeholder = '留空自動挑模型');
    model.placeholder = provider.value === 'Claude' ? '留空使用 sonnet' : provider.value === 'Antigravity' ? '留空使用設定或 Antigravity 預設模型' : provider.value === 'Gemini' ? '留空使用設定或 Gemini 預設模型' : '留空使用設定或 Codex 預設模型';
  };
  provider.addEventListener('change', modelHint);
  modelHint();
  const checks = h('textarea', { id: 'quick-checks', rows: 2, placeholder: '每行一個指令' });
  const err = h('div', { class: 'err', role: 'alert' });
  const submit = async () => {
    if (!goal.value.trim()) {
      err.textContent = '請輸入目標';
      goal.focus();
      return;
    }
    start.disabled = true;
    const r = await window.tf['card:quick'](branchId, {
      goal: goal.value.trim(),
      provider: provider.value.split('|')[0],
      model: model.disabled ? '' : model.value.trim(),
      checks: checks.value,
    });
    if (!r.ok) {
      start.disabled = false;
      err.textContent = r.error;
      return;
    }
    closeModal();
    state.project = r.data.snapshot;
    const warning = state.project.cards.find(c => c.id === r.data.id)?.specWarning;
    if (warning) toast(warning, true);
    await select('card', r.data.id);
    document.getElementById('logbox')?.scrollIntoView({ block: 'nearest' });
  };
  const start = h('button', { class: 'primary', onclick: submit }, '開始');

  const box = modal(
    `叫 agent · ${pathName(branchId)}`,
    h('div', {},
      h('div', { class: 'muted' }, '只要寫要做什麼。範圍自動是這個分支和子分支；agent 先看介面摘要，用到才讀全文。'),
      h('label', { for: 'quick-goal' }, '目標（必填，30 字內）', goalCount), goal,
      h('div', { class: 'grid2' },
        h('div', {}, h('label', { for: 'quick-provider' }, '供應商'), provider),
        h('div', {}, h('label', { for: 'quick-model' }, '模型（可留空）'), model)
      ),
      h('label', { for: 'quick-checks' }, '驗收指令', h('span', { class: 'hint' }, '　留空由人類驗收')),
      checks,
      err
    ),
    [h('button', { onclick: closeModal }, '取消'), start]
  );
  box.style.maxWidth = '540px';
}

function cardForm(base) {
  if (base.specWrites?.length) base = { ...base, write: [...base.write, ...base.specWrites] };
  const editing = !!base.id;
  const branches = allBranches();
  if (base.target === state.project.root.id) branches.unshift({ id: base.target, depthName: state.project.root.name });
  if (!branches.length) {
    toast('請先在樹上新增至少一個分支', true);
    return;
  }
  const files = allFiles();
  const relOf = (f) => f.path;

  const target = h(
    'select',
    {},
    [
      ...branches.map((b) => h('option', { value: b.id, selected: b.id === base.target }, b.depthName)),
      // 目標可能是檔案節點：保留它，存檔時才不會被改成別的分支
      base.target && findNode(base.target)?.type === 'file'
        ? h('option', { value: base.target, selected: true }, '📄 ' + pathName(base.target))
        : null,
    ]
  );
  const goal = h('input', { type: 'text', maxlength: 30, placeholder: '例如：讀取方向鍵轉成移動方向', value: base.goal || '' });
  const goalCount = h('span', { class: 'hint' }, `　${goal.value.length}/30`);
  goal.addEventListener('input', () => (goalCount.textContent = `　${goal.value.length}/30`));

  function pick(selected) {
    const box = h('div', { class: 'picklist' });
    const render = () => {
      box.innerHTML = '';
      const tid = target.value;
      if (!files.length) box.append(h('div', { class: 'muted' }, '樹上還沒有檔案'));
      for (const f of files) {
        const cb = h('input', { type: 'checkbox', value: relOf(f), checked: selected.includes(relOf(f)) });
        box.append(h('label', {}, cb, state.project.root.locked?.includes(f.path) ? '🔒 ' : '', f.name, h('span', { class: 'hint' }, ' ' + pathName(f.id))));
      }
    };
    render();
    return { box, values: () => [...box.querySelectorAll('input:checked')].map((i) => i.value) };
  }
  const known = new Set(files.map(relOf));
  const dependencies = h('input', { value: (base.dependsOn || []).join(', '), placeholder: '例如 T-041, T-052' });
  const readPick = pick(base.read || []);
  const writePick = pick(base.write || []);
  const newFiles = h('textarea', { placeholder: '要新建的檔案，一行一個，相對於方案資料夾，例如：src/input.c' }, (base.write || []).filter((p) => !known.has(p)).join('\n'));
  const refs = h('textarea', { placeholder: '其他分支或檔案，只給介面摘要（例：分支:工具），一行一個，可留空' }, (base.ref || []).join('\n'));
  const extraRead = h('textarea', { placeholder: '其他可讀的檔案路徑（一行一個，可留空）' }, (base.read || []).filter((p) => !known.has(p)).join('\n'));
  const uses = h('textarea', { placeholder: 'get_key(code: int) -> bool' }, (base.uses || []).join('\n'));
  const provides = h('textarea', { placeholder: 'read_direction() -> Vec2' }, (base.provides || []).join('\n'));
  const checks = h('textarea', { placeholder: '程式會在 agent 交件後執行，全部成功才算通過。例如：\ngcc -fsyntax-only src/input.c' }, (base.checks || []).join('\n'));
  const criteriaList = [0, 1, 2].map((i) =>
    h('input', { type: 'text', maxlength: 25, placeholder: `完成條件 ${i + 1}${i === 0 ? '' : '（選填）'}`, value: (base.criteria || [])[i] || '' })
  );
  const criteriaInputs = h('div', {}, criteriaList);
  const detailsText = Array.isArray(base.details) ? base.details.join('\n') : base.details || '';
  const details = h('textarea', { rows: 3, placeholder: '補充背景、限制或注意事項（可留空）' }, detailsText);
  const human = h('input', { type: 'checkbox', checked: !!base.humanReview });
  const hs = (state.home && state.home.settings) || {};
  const defaultProvider = hs.defaultProvider === 'Antigravity' ? '自動' : hs.defaultProvider === 'Gemini' && hs.showGemini !== true ? 'Claude' : hs.defaultProvider;
  const model = base.provider || base.model
    ? modelSelect(base.provider || 'Claude', base.model)
    : hs.autoModel !== false ? modelSelect('自動', '') : modelSelect(defaultProvider || 'Claude', hs.defaultModel || 'sonnet');
  const retries = h('input', { type: 'number', min: 0, max: 10, value: base.limits ? base.limits.retries : 3 });
  const minutes = h('input', { type: 'number', min: 1, max: 240, value: base.limits ? base.limits.minutes : 30 });
  const err = h('div', { class: 'err' });
  const lines = (t) => t.value.split('\n').map((s) => s.trim()).filter(Boolean);

  const submit = async (runNow) => {
    const fields = {
      target: target.value,
      goal: goal.value.trim(),
      dependsOn: dependencies.value.trim().split(/[\s,，、]+/).filter(Boolean),
      read: [...readPick.values(), ...lines(extraRead)],
      write: [...writePick.values(), ...lines(newFiles)],
      ref: lines(refs),
      uses: lines(uses),
      provides: lines(provides),
      checks: lines(checks),
      criteria: criteriaList.map((i) => i.value.trim()).filter(Boolean),
      details: details.value.trim(),
      humanReview: human.checked,
      ...model.pick(),
      limits: { retries: Number(retries.value), minutes: Number(minutes.value) },
    };
    const r = editing ? await window.tf['card:update'](base.id, fields) : await window.tf['card:create'](fields);
    if (!r.ok) {
      err.textContent = r.error;
      return;
    }
    closeModal();
    setSnapshot(r.data);
    const id = editing ? base.id : r.data.cards[r.data.cards.length - 1].id;
    const warning = r.data.cards.find(c => c.id === id)?.specWarning;
    if (warning) toast(warning, true);
    if (runNow) setSnapshot(await api('card:run', id));
    select('card', id);
  };

  modal(
    editing ? `修改任務卡 ${base.id}` : '新任務卡',
    h(
      'div',
      {},
      h('div', { class: 'grid2' },
        h('div', {}, h('label', {}, '給哪個分支'), target),
        h('div', {}, h('label', {}, '模型'), model)
      ),
      h('label', {}, '目標（一句話，30 字內）', goalCount),
      goal,
      h('label', {}, '前置卡（選填，全部完成才執行）'), dependencies,
      h('details', { open: !!((base.read || []).length || (base.write || []).length || (base.ref || []).length || detailsText) },
        h('summary', {}, '進階範圍（平常留空：可寫＝目標分支整棵子樹，agent 先看摘要、用到才讀全文）'),
        h('label', {}, '細節（選填）'), details,
        h('label', {}, '參考', h('span', { class: 'hint' }, '　子樹外要用的功能，只給摘要、不能讀改')), refs,
        h('div', { class: 'grid2' },
          h('div', {}, h('label', {}, '可讀（全文）', h('span', { class: 'hint' }, '　只能看、不能改')), readPick.box, extraRead),
          h('div', {}, h('label', {}, '可寫', h('span', { class: 'hint' }, '　填了就只能改這些')), writePick.box, newFiles)
        ),
        h('div', { class: 'grid2' },
          h('div', {}, h('label', {}, '可用介面', h('span', { class: 'hint' }, '　別人提供的，一行一個')), uses),
          h('div', {}, h('label', {}, '要提供的介面', h('span', { class: 'hint' }, '　必須照寫')), provides)
        )
      ),
      h('label', {}, '驗收指令', h('span', { class: 'hint' }, '　一行一個；沒有指令的卡會改成人類驗收')),
      base.checks?.length > 0 && state.project.root.locked?.length > 0 &&
        h('div', { class: 'err' }, '儲存代表你已核對指令。它會在方案目錄執行，可直接修改鎖定檔，請移除不可信任的內容。'),
      checks,
      h('label', {}, '完成條件（最多 3 條，每條 25 字內）'),
      criteriaInputs,
      h('div', { class: 'grid2' },
        h('div', {}, h('label', {}, '最多重試次數'), retries),
        h('div', {}, h('label', {}, '時間上限（分鐘）'), minutes)
      ),
      h('label', { class: 'check', style: 'margin-top:12px' }, human, '需要人類驗收'),
      err
    ),
    [
      h('button', { onclick: closeModal }, '取消'),
      h('button', { onclick: () => submit(false) }, editing ? '儲存' : '建立'),
      !editing ? h('button', { class: 'primary', onclick: () => submit(true) }, '建立並執行') : null,
    ]
  );
}

// ---------- 事件 ----------
window.tf.on('project:changed', (snap) => {
  if (state.view !== 'project' || !state.project || snap.dir !== state.project.dir) return;
  setSnapshot(snap);
});

window.tf.on('log', (entry) => {
  if (state.view !== 'project') return;
  // 流程圖自己記每張卡的進度；需要重畫時回傳 true
  window.TFFlow?.onLog(uiCtx(), entry);
  if (isSel('card', entry.cardId)) {
    const logs = state.logs[entry.cardId] ||= [];
    logs.push(entry);
    if (logs.length > 400) logs.shift();
    const box = document.getElementById('logbox');
    if (box) {
      if (box.querySelector('.l-info') && box.children.length === 1 && !box.children[0].querySelector('.t')) box.innerHTML = '';
      box.append(h('div', { class: 'l-' + entry.kind }, h('span', { class: 't' }, time(entry.time)), entry.text));
      if (box.children.length > 400) box.firstElementChild.remove();
      box.scrollTop = box.scrollHeight;
    }
  }
  window.TFWorkflow?.onLog(entry);
  if (entry.kind === 'done') {
    window.TFFileAgent?.refreshStatus();
    toast(`${entry.cardId} ${entry.text}`);
  }
});

window.tf.on('toast', (msg) => toast(msg));

// 避免把檔案拖到視窗空白處時，Electron 直接開啟那個檔案
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

let sheetFrom = null;
function render() {
  try {
    if (state.project) localStorage.setItem('tf-resume', JSON.stringify({ dir: state.project.dir, selected: state.selected }));
  } catch {}
  const app = document.getElementById('app');
  const scroll = document.querySelector('.sheet-body')?.scrollTop || 0;
  const ae = document.activeElement;
  let keep = null;
  if (ae && ae !== document.body && ae.matches && ae.matches('input, textarea, select, [contenteditable]')) {
    const key = ae.getAttribute('data-keep') || ae.id;
    if (key) {
      let s = null;
      let e = null;
      try { s = ae.selectionStart; e = ae.selectionEnd; } catch {}
      keep = { key, s, e };
    }
  }
  const home = state.view === 'home';
  const dir = home ? null : state.project.dir;
  const changed = home || app.projectDir !== dir;
  const sheet = home || !state.sheet ? null : renderCardDetail(state.sheet);
  if (!sheet) state.sheet = null;
  const covered = !!sheet;
  window.TFSea.pause('sheet', covered);
  if (changed) {
    window.TFSimple.unmount();
    app.projectDir = dir;
    app.replaceChildren(home ? renderHome() : renderProject());
    keep = null;
  } else window.TFSimple.update();
  const old = app.querySelector('.sheet');
  app.firstElementChild.inert = covered;
  if (covered) {
    const layer = h('div', { class: 'sheet', 'data-card': state.sheet, onmousedown: e => { if (e.target === e.currentTarget) closeSheet(); } },
      h('div', { class: 'sheet-box', role: 'dialog', 'aria-modal': 'true', 'aria-label': '任務卡 ' + state.sheet },
        h('div', { class: 'sheet-head' }, h('h2', {}, '任務卡 ' + state.sheet), h('button', { onclick: closeSheet }, '關閉')),
        h('div', { class: 'sheet-body' }, sheet)));
    if (old) {
      // 重畫時保留打開的折疊區
      if (old.dataset.card === state.sheet) {
        const opened = [...old.querySelectorAll('details')].filter(d => d.open).map(d => d.firstElementChild?.textContent);
        for (const d of layer.querySelectorAll('details')) if (opened.includes(d.firstElementChild?.textContent)) d.open = true;
      }
      old.replaceWith(layer);
    } else {
      sheetFrom = ae;
      app.append(layer);
      layer.querySelector('button').focus();
    }
  } else if (old) {
    old.remove();
    if (sheetFrom?.isConnected) sheetFrom.focus({ preventScroll: true });
    sheetFrom = null;
  }
  if (!covered || keep && ae.isConnected) return;
  if (old?.dataset.card === state.sheet) app.querySelector('.sheet-body').scrollTop = scroll;
  if (keep) {
    const esc = (v) => String(v).replace(/["\\]/g, '\\$&');
    const el = app.querySelector('.sheet').querySelector(`[data-keep="${esc(keep.key)}"]`) || app.querySelector(`[id="${esc(keep.key)}"]`);
    if (el && !el.disabled) {
      el.focus({ preventScroll: true });
      try { if (keep.s != null) el.setSelectionRange(keep.s, keep.e); } catch {}
    }
  }
}

// 打字時告訴主程式，自動更新會等你停下來
let lastActivity = 0;
document.addEventListener('keydown', () => {
  if (Date.now() - lastActivity < 2000) return;
  lastActivity = Date.now();
  window.tf.activity?.();
});

async function boot() {
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem('tf-resume') || 'null');
    } catch {
      return null;
    }
  })();

  window.TFQuota?.init(uiCtx());
  loadModels();
  window.TFStatus?.init(uiCtx());
  window.TFFlow?.init?.(uiCtx());
  window.TFFileAgent?.init?.(uiCtx());
  window.TFWorkflow?.init?.(uiCtx());
  const st = await window.tf['update:status']?.();
  window.tf.ready?.();
  const info = st && st.ok ? st.data : {};
  if (info.notice) toast(info.notice, true);
  if (info.justUpdated) toast('已更新到新版本');
  // 回到上次開著的方案；剛更新完還會接回打開的任務卡
  let opened;
  try { opened = await openFirst(saved?.dir, info.resumeDir); }
  finally { window.TFSea.mount(); }
  if (opened && info.justUpdated && saved?.selected?.kind === 'card' && state.project.dir === saved.dir) await select('card', saved.selected.id).catch(() => {});
  if (!healthAsked) checkAI();
}

boot();
