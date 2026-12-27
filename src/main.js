// Electron 主程式：視窗、方案管理，以及介面和核心之間的溝通。
'use strict';

const fs = require('fs');
const path = require('path');
const { TREE_FILE } = require('./core/tree');

function parseLogs(text, cardId) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      entry.cardId ??= cardId;
      entries.push(entry);
    } catch {} // 略過損壞的行，後面的紀錄仍可讀取
  }
  return entries;
}

function createWatcher(dir, onCards, onLog, runner, onError = console.warn) {
  const cards = path.join(dir, '.tree', 'cards');
  const logs = path.join(dir, '.tree', 'logs');
  const watchers = [];
  const timers = new Map();
  const positions = new Map();
  const emitted = new Map();
  let closed = false;

  // 卡片共用防抖，紀錄逐檔防抖。持續寫入時最遲一秒更新一次。
  function schedule(key, fn) {
    if (closed) return;
    const prev = timers.get(key);
    clearTimeout(prev?.timer);
    const deadline = prev?.deadline ?? Date.now() + 1000;
    const timer = setTimeout(() => {
      timers.delete(key);
      try {
        fn();
      } catch {
        onError(key ? '無法更新執行紀錄' : '無法更新任務卡，請確認卡片格式');
      }
    }, Math.min(300, deadline - Date.now()));
    timers.set(key, { timer, deadline });
  }

  function readLog(name, initial = false) {
    const file = path.join(logs, name);
    const cardId = path.basename(name, '.jsonl');
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      positions.delete(name);
      emitted.delete(name);
      return;
    }
    const prev = positions.get(name);
    const offset = prev?.ino === stat.ino && prev.offset <= stat.size ? prev.offset : 0;
    const local = emitted.get(name);
    if (initial || runner?.running.has(cardId) || offset === stat.size) {
      positions.set(name, { ino: stat.ino, offset: stat.size });
      emitted.delete(name);
      return;
    }

    const buf = Buffer.allocUnsafe(stat.size - offset);
    const fd = fs.openSync(file, 'r');
    let count = 0;
    try {
      while (count < buf.length) {
        const n = fs.readSync(fd, buf, count, buf.length - count, offset + count);
        if (!n) break;
        count += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    // 只前進到最後一個換行，跨次寫入的中文或半行留待下次一起解碼。
    const end = buf.subarray(0, count).lastIndexOf(10) + 1;
    positions.set(name, { ino: stat.ino, offset: offset + end });
    emitted.delete(name);
    for (const entry of parseLogs(buf.toString('utf8', 0, end), cardId)) {
      if (local) {
        const key = JSON.stringify(entry);
        const count = local.get(key);
        if (count) {
          local.set(key, count - 1);
          continue;
        }
      }
      onLog(entry);
    }
  }

  function history(cardId) {
    const name = `${cardId}.jsonl`;
    if (path.basename(name) !== name) return [];
    // 先送出防抖期間累積的事件，再只取已處理的部分，避免選卡時重複顯示。
    readLog(name);
    const end = positions.get(name)?.offset;
    if (!end) return [];
    return parseLogs(fs.readFileSync(path.join(logs, name)).toString('utf8', 0, end), cardId).slice(-400);
  }

  function forward(entry) {
    // Runner 先送事件才寫檔，排隊、驗收及剛結束的卡在防抖後可能已不在 running。
    const name = `${entry.cardId}.jsonl`;
    const local = emitted.get(name) || new Map();
    const key = JSON.stringify(entry);
    local.set(key, (local.get(key) || 0) + 1);
    emitted.set(name, local);
    schedule(name, () => readLog(name));
    onLog(entry);
  }

  function close() {
    if (closed) return;
    closed = true;
    runner?.off('log', forward);
    for (const w of watchers) w.close();
    for (const { timer } of timers.values()) clearTimeout(timer);
    timers.clear();
  }

  function watch(folder, listener) {
    const w = fs.watch(folder, listener);
    watchers.push(w);
    w.on('error', () => {
      if (!closed) onError(folder === cards ? '任務卡監看中斷' : '執行紀錄監看中斷');
    });
  }

  try {
    fs.mkdirSync(cards, { recursive: true });
    fs.mkdirSync(logs, { recursive: true });
    watch(dir, (_event, name) => {
      if (!name || name === TREE_FILE) schedule(null, onCards);
    });
    watch(cards, (_event, name) => {
      if (!name || name.endsWith('.yaml')) schedule(null, onCards);
    });
    watch(logs, (_event, name) => {
      if (name) {
        if (name.endsWith('.jsonl')) schedule(name, () => readLog(name));
      } else {
        // 部分平台不提供檔名。
        schedule('*', () => {
          for (const f of fs.readdirSync(logs)) if (f.endsWith('.jsonl')) readLog(f);
        });
      }
    });
    for (const name of fs.readdirSync(logs)) if (name.endsWith('.jsonl')) readLog(name, true);
    runner?.on('log', forward);
  } catch (e) {
    close();
    throw new Error('無法開始監看任務卡與執行紀錄，請確認方案資料夾的存取權限', { cause: e });
  }
  return { close, history };
}

// 先序列化，避免方案樹原地修改時連上次的比較基準也一起改掉。
function watchState({ cards, root }) {
  const checks = [];
  const strip = ({ confirmed, ...rest }) => {
    checks.push(confirmed);
    return rest;
  };
  const work = cards.map(({ isConfirmed, ...card }) => strip(card));
  const tree = { ...root, ideas: root.ideas?.map(strip) };
  return { content: JSON.stringify([work, tree]), checks: JSON.stringify(checks) };
}

function confirmationOnly(before, after) {
  return before.content === after.content && before.checks !== after.checks;
}

module.exports = { createWatcher, watchState, confirmationOnly };

let win;
const rb = require('./core/roblox');
const agents = require('./core/agents');
let registry;
let current = null; // 目前開著的方案
let watcher;
let chatListener = null;
let editedListener = null;

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function pushProject() {
  if (current) send('project:changed', current.snapshot());
}

// 重新掃描後重新連結檔案 agent；失敗只提示，不中斷掃描
function relinkAgents(tree) {
  try {
    agents.relink(tree);
  } catch (e) {
    send('toast', `檔案 agent 重新連結失敗：${e.message}`);
  }
}

// 即時預覽事件（程式碼串流、diff、模型預覽圖）直接轉給畫面
function pushPreview(e) {
  send('preview', e);
}

const background = new Set();
const tracked = new WeakSet();

let autoUploadTest = null;
let flowListener = null, flowPush = null;

function hasWork(p, forIdeas = false) {
  const r = p.runner;
  // 只有靈感清單可以略過等前置的卡，切換方案仍要保留整個佇列。
  const queued = forIdeas ? r.queue.some(id => !r.waiting.get(id)?.startsWith('等待前置 ')) : r.queue.length > 0;
  return !!p.chat?.busy || r.running.size > 0 || queued || !!r.integration?.idle || !!p.flow?.active;
}

function projectKey(dir) {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function busyProject(dir) {
  const matches = p => !dir || projectKey(p.tree.dir) === projectKey(dir);
  if (current && hasWork(current) && matches(current)) return current;
  for (const p of background) {
    if (!hasWork(p)) background.delete(p);
    else if (matches(p)) return p;
  }
}

function trackQueue(p, restore) {
  if (tracked.has(p) || process.env.TREEFLOW_SMOKE) return;
  tracked.add(p);
  const file = path.join(p.tree.dir, '.tree', 'queue.json');
  let previous = '[]';
  function save() {
    const data = JSON.stringify(p.runner.queue);
    if (data === previous) return;
    try {
      fs.writeFileSync(file + '.tmp', data);
      fs.renameSync(file + '.tmp', file);
      previous = data;
    } catch (e) {
      send('toast', '儲存佇列失敗：' + e.message);
    }
  }

  // 恢復整批卡片後才開始監聽，避免 enqueue 的事件覆蓋尚未讀回的佇列。
  try {
    if (!restore) return;
    let saved = [];
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(saved)) throw Error('格式錯誤');
      previous = JSON.stringify(saved);
    } catch (e) {
      saved = [];
      if (e.code !== 'ENOENT') send('toast', '讀取佇列失敗：' + e.message);
    }
    const pending = new Set();
    const quotaWaits = [];
    const interrupted = [];
    const blocked = [];
    for (const card of p.snapshot().cards) {
      if ((saved.includes(card.id) || ['進行中', '等待額度'].includes(card.status)) && p.runner.blockedDispatch(card)) continue;
      if (card.status === '待辦' || card.status === '卡住') pending.add(card.id);
      if (card.status === '等待額度' && require('./core/cards').lastAttempt(card)?.handoff?.until) quotaWaits.push(card.id);
      if (card.status !== '進行中') continue;
      const attempts = p.cards.get(card.id).attempts || [];
      const repeated = require('./core/cards').lastAttempt({ attempts })?.type === '中斷';
      const entry = { type: '中斷', time: new Date().toISOString(), note: '上次執行未完成，開啟方案時偵測到中斷' };
      p.cards.update(card.id, {
        status: repeated ? '卡住' : '待辦', attempts: [...attempts, entry],
      });
      (repeated ? blocked : interrupted).push(card.id);
    }
    const ids = new Set([...interrupted, ...saved.filter(id => pending.has(id)), ...quotaWaits]);
    let count = 0;
    for (const id of ids) {
      try {
        p.runner.enqueue(id);
        count++;
      } catch (e) {
        send('toast', id + ' 恢復排隊失敗：' + e.message);
      }
    }
    save();
    if (count) send('toast', '已恢復排隊 ' + count + ' 張卡（優先處理中斷的卡）');
    if (blocked.length) send('toast', blocked.join('、') + ' 連續中斷兩次，已標為卡住');
  } finally {
    p.runner.on('changed', save);
  }
}

function detach() {
  if (current && hasWork(current)) background.add(current);
  watcher?.close();
  watcher = null;
  current?.runner.off('changed', pushProject);
  current?.runner.off('preview', pushPreview);
  if (flowListener) current?.flow?.off('changed', flowListener);
  flowListener = null;
  if (current?.chat) {
    try { current.chat.stopInbox(); } catch {}
    if (chatListener) current.chat.off('message', chatListener);
    if (editedListener) current.chat.off('edited', editedListener);
  }
  chatListener = null;
  editedListener = null;
  current = null;
}

let importModels = null;
// 各家 AI 登入／滿載狀態（只用登入狀態指令與執行錯誤判斷，不讀權杖）
const aiHealth = new (require('./core/ai-health').Health)();
let healthTimer = null;
require('./core/any-ai').setHealth(aiHealth, () => registry ? registry.settings() : {});
aiHealth.on('change', ({ provider, usable, status, from }) => {
  if (!require('./core/ai-health').AUTO.includes(provider)) return;
  if (from === '未確認') return; // 剛開啟的第一次檢查；本來就沒有的那家不跳提醒
  try {
    const p = current;
    const text = usable ? '🔑 ' + provider + ' 已恢復可用，自動派工會照原本的偏好重新使用它。'
      : status === '滿載' ? '⏳ ' + provider + ' 服務暫時滿載，這幾分鐘自動派工會改用其他可用的 AI。'
      : '🔑 ' + provider + ' ' + status + '：自動派工先改用其他可用的 AI；指定 ' + provider + ' 的卡會等你重新登入。請到「待你處理」按「登入 ' + provider + '」。';
    p?.chat?.add('system', '系統', text);
    send('toast', text);
  } catch {}
});
function attach(project, restore = false) {
  let previous = watchState({ cards: project.cards.all(), root: project.tree.root });
  const nextWatcher = createWatcher(
    project.tree.dir,
    () => {
      const snapshot = project.snapshot();
      const next = watchState(snapshot);
      const wake = project.runner.queue.length && !confirmationOnly(previous, next);
      previous = next;
      if (wake) project.runner.pump();
      pushProject();
    },
    (entry) => send('log', entry),
    project.runner,
    (msg) => send('toast', msg)
  );
  detach();
  watcher = nextWatcher;
  current = project;
  background.delete(project);
  current.runner.settings = registry.settings();
  project.runner.health = aiHealth;
  if (!healthTimer && !process.env.TREEFLOW_SMOKE) {
    healthTimer = setInterval(() => aiHealth.refresh({ force: true }).catch(() => {}), 15 * 60 * 1000);
    healthTimer.unref?.();
    aiHealth.refresh({ force: true }).catch(() => {});
  }
  if (!project.runner.modelHook) {
    project.runner.modelHook = true;
    project.runner.on('model-ready', ({ cardId, file }) => {
      if (registry.settings().robloxAutoImport === false || !importModels || !rb.target(project)?.placeId) return;
      rb.exclusive(() => importModels(project, [file], cardId)).catch(e => project.runner.log(cardId, 'info', '自動匯入 Roblox 失敗：' + e.message));
    });
  }
  current.chat.settings = current.runner.settings;
  const { ModelTest } = require('./core/model-test');
  current.modelTest = new ModelTest(project);
  const { FileAgent } = require('./core/file-agent');
  current.fileAgent = new FileAgent({
    tree: project.tree,
    cards: project.cards,
    runner: project.runner,
    settings: registry.settings(),
    chat: project.chat,
  });
  trackQueue(project, restore);
  current.runner.on('changed', pushProject);
  if (project.flow) {
    flowListener = () => { clearTimeout(flowPush); flowPush = setTimeout(pushProject, 150); };
    project.flow.on('changed', flowListener);
    if (!project.flowSay) { project.flowSay = true; project.flow.on('say', text => project.chat?.add('system', '系統', text)); }
  }
  current.runner.on('preview', pushPreview);
  current.runner.on('integration-passed', () => autoUploadTest?.(project));
  if (project.chat) {
    chatListener = (m) => { send('chat:message', m); if (m.role === 'agent') pushProject(); };
    project.chat.on('message', chatListener);
    editedListener = m => send('chat:edited', m);
    project.chat.on('edited', editedListener);
    if (!process.env.TREEFLOW_SMOKE) project.chat.watchInbox();
  }
}

async function detectHumanEdits() {
  if (process.env.TREEFLOW_SMOKE) return;
  const p = current;
  if (!p) return;
  try {
    if (p.runner.running.size > 0) return; // 執行中由 runner 自己處理
    const changed = await p.history.commitAll('偵測到人類修改', { by: '人類' });
    if (current !== p) return; // 不把上一個方案的變動交給剛匯入的方案
    const real = changed.filter((c) => c.action !== '加入追蹤');
    if (real.length) {
      send('toast', `偵測到你改了：${real.map((c) => c.name).join('、')}（已自動存版）`);
      for (const c of real) if (c.action !== '刪除') describeLater(c.fileId);
      pushProject();
    }
  } catch (e) {
    send('toast', `版本同步失敗：${e.message}`);
  }
}

function describeLater(fileId) {
  const { describeFile } = require('./core/describe');
  const p = current;
  describeFile(p.tree, fileId, registry.settings())
    .then(() => p === current && pushProject())
    .catch((e) => send('toast', `寫說明失敗：${e.message}`));
}

function createWindow(prev = null) {
  const { BrowserWindow } = require('electron');
  // 自動更新重開：照原本視窗狀態顯示（縮小的保持縮小、不搶焦點）
  const plan = require('./core/update').windowPlan(prev);
  win = new BrowserWindow({
    show: false,
    ...(plan.bounds ? { x: plan.bounds.x, y: plan.bounds.y, width: plan.bounds.width, height: plan.bounds.height } : { width: 1400, height: 900 }),
    minWidth: 480,
    minHeight: 600,
    title: '樹狀工作流',
    backgroundColor: '#f6f7f9',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => {
    if (plan.maximize && plan.action !== 'minimized') win.maximize();
    if (plan.action === 'minimized') { win.showInactive(); win.minimize(); }
    else if (plan.action === 'showInactive') win.showInactive();
    else win.show();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('focus', detectHumanEdits);
}

// 開發用：介面檔案變動時自動重載（打包版不啟用），重載後回到同一個方案
function watchRenderer() {
  const { app } = require('electron');
  if (app.isPackaged && !process.env.TREEFLOW_SMOKE) return null;
  let timer = null;
  let watcher = null;
  try {
    watcher = fs.watch(path.join(__dirname, 'renderer'), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!win || win.isDestroyed()) return;
        // 借用更新後的還原流程：重載後開回原方案與分頁
        updateState = { justUpdated: true, notice: null, resumeDir: current ? current.tree.dir : null };
        win.webContents.reload();
      }, 300);
    });
    watcher.on('error', () => {});
  } catch {
    return null;
  }
  return watcher;
}

// 所有 IPC 都包一層：錯誤以 { error } 回傳給介面顯示
function handle(name, fn) {
  const { ipcMain } = require('electron');
  ipcMain.handle(name, async (_e, ...args) => {
    try {
      if (process.env.TREEFLOW_SMOKE) {
        if (name === 'card:reject' && args[2]?.redo === true) throw Error('截圖模式停用此操作');
        if (name === 'secret:status' || name === 'claudeToken:status') return { ok: true, data: false };
        if (/^github:(?!status)/.test(name)) throw Error('截圖模式停用此操作');
        if (/^(chat:(send|edit)|agent:send|integration:run|card:(run|recheck|reassign)|modeltest:start|tree:(describe|addFiles)|roblox:(?!status)|secret:|claudeToken:)/.test(name)) throw Error('截圖模式停用此操作');
      }
      if (!['secret:set', 'claudeToken:set', 'github:connect'].includes(name)) require('./core/secrets').rejectKeys(args);
      if (rb.busy() && /^project:(open|create|import|rescan|close)$/.test(name)) throw Error('請等發版結束');
      if (current?.runner.integration?.idle && /^roblox:(?!status)/.test(name)) throw Error('請等整合驗收結束');
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

function need() {
  if (!current) throw new Error('還沒有開啟方案');
  return current;
}

function registerIpc() {
  const { dialog, shell } = require('electron');
  const { Project } = require('./core/project');
  const { checkProvider } = require('./core/runner');
  const { normalize, validate } = require('./core/cards');
  const { app, safeStorage } = require('electron');
  // 隔離草稿含原始碼，存在 TreeFlow 資料夾，不放進方案的 .tree。
  process.env.TREEFLOW_DRAFTS ||= path.join(app.getPath('userData'), 'drafts');
  process.env.TREEFLOW_USERDATA ||= app.getPath('userData');
  const vault = require('./core/secrets').secrets(app.getPath('userData'), safeStorage);
  const claudeToken = vault.named('CLAUDE_OAUTH_TOKEN');
  require('./core/claude').setTokenProvider(() => claudeToken.get() || '');
  if (!process.env.TREEFLOW_SMOKE) {
    const quota = require('./core/quota');
    require('./core/reserve').configure({ settings: () => registry.settings(),
      read: (provider, force) => (provider === 'Claude' ? quota.readClaude : quota.readGpt)(registry.settings(), { force }) });
  }
  registerGithub(vault);
  for (const method of ['set', 'clear', 'status']) {
    handle('secret:' + method, vault[method]);
    handle('claudeToken:' + method, claudeToken[method]);
  }
  handle('tree:setTools', (id, tools) => {
    need().tree.setTools(id, tools);
    pushProject();
  });
  for (const action of ['setStages', 'setLock', 'resolve', 'setFullAuto']) {
    handle('plan:' + action, (...args) => {
      const p = need();
      p.runner.plan[action](...args);
      return p.snapshot();
    });
  }
  // 靈感清單：一次多句靈感，全自動開發依序做完。
  const ideas = require('./core/ideas');
  const ideaCall = fn => (...args) => { const p = need(); fn(p, ...args); pushProject(); return p.snapshot(); };
  handle('work:confirm', (target, on) => need().confirmWork(target, on));
  handle('ideas:add', ideaCall((p, text) => ideas.add(p.tree, text)));
  handle('ideas:remove', ideaCall((p, id) => ideas.remove(p.tree, id)));
  handle('ideas:move', ideaCall((p, id, to) => ideas.move(p.tree, id, to)));
  handle('ideas:answer', ideaCall((p, id, reply) => ideas.answer(p.tree, id, reply)));
  handle('ideas:run', ideaCall((p, on) => {
    if (on && p.tree.root?.fullAuto !== true) throw Error('請先開啟全自動開發');
    ideas.setRunning(p.tree, on);
    if (typeof setTimeout === 'function') setTimeout(ideaTick, 500);
  }));
  let ideaBusy = false;
  function ideaTick() {
    const p = current;
    if (!p || ideaBusy || playing) return;
    ideaBusy = true;
    try {
      const r = ideas.tick(p, { busy: () => hasWork(p, true) });
      for (const text of r.say || []) p.chat?.add('system', '系統', text);
      if (r.prompt) p.chat?.send(r.prompt, { from: '靈感清單', ideaId: r.ideaId }).catch(() => {});
      if (r.say?.length) pushProject();
    } catch (e) {
      current?.chat?.add('system', '系統', '靈感清單錯誤：' + e.message);
    } finally { ideaBusy = false; }
  }
  if (typeof setInterval === 'function') setInterval(ideaTick, 20000).unref?.();
  // 照圖示跑的流程：存圖、開關、確認、打勾、退回
  const flowCall = fn => (...args) => { const p = need(), r = fn(p.flow, ...args); return { snapshot: p.snapshot(), result: r }; };
  handle('flow:save', flowCall((f, graph) => f.save(graph)));
  handle('flow:reset', flowCall(f => f.reset()));
  handle('flow:enable', flowCall((f, on) => f.enable(on === true)));
  handle('flow:confirm', flowCall((f, id) => { f.confirm(id); }));
  handle('flow:tick', flowCall((f, id) => { f.tick(id); }));
  handle('flow:back', flowCall((f, id, note) => { f.back(id, note); }));
  handle('flow:cancel', async id => {
    const p = need();
    await p.flow.cancel(id);
    return { snapshot: p.snapshot() };
  });
  const library = require('./core/library');
  const plainFn = e => ({ name: e.name, params: e.params, file: e.file, desc: e.desc, ret: e.ret, words: e.words, usedBy: e.usedBy.length, open: e.open });
  handle('flow:library', query => {
    const p = need();
    library.sync(p.tree);
    const all = library.entries(p.tree.dir), q = String(query || '').trim().slice(0, 200);
    return { total: all.length, rows: (q ? library.rank(all, q) : all.slice(-6).reverse()).map(plainFn) };
  });
  // 函式庫分頁和重新分類都回傳同一份清單。
  function libraryAll(p) {
    library.sync(p.tree);
    return library.grouped(p.tree, p.flow.data.features.map(f => ({ name: f.name, files: p.flow.filesOf(f) }))).map(g => ({ name: g.name, what: g.what || '', rows: g.rows.map(plainFn) }));
  }
  handle('flow:libraryAll', () => libraryAll(need()));
  handle('flow:organize', async () => {
    const p = need();
    await p.flow.organize();
    return libraryAll(p);
  });
  // 卡片跑完由 changed 觸發；定時再看一次，等額度或重開後才接得上
  function flowTick() {
    for (const p of new Set([current, ...background])) if (p?.flow && !playing) {
      try { p.flow.kick(); } catch (e) { p.chat?.add('system', '系統', '流程錯誤：' + e.message); }
    }
  }
  if (typeof setInterval === 'function') {
    setInterval(flowTick, 3000).unref?.();
    // 閒下來時替沒有說明的函式補說明，每半小時最多一批
    setInterval(() => { const p = current; if (p?.flow?.data.jobs.length && !hasWork(p)) p.flow.enrich(30).catch(() => {}); }, 30 * 60 * 1000).unref?.();
  }
  handle('tree:setIntegration', (id, checks) => {
    const p = need();
    if (p.runner.integration.running === id) throw Error('請等整合驗收結束再修改指令');
    p.tree.setIntegration(id, checks);
    return p.snapshot();
  });
  handle('integration:run', async id => {
    const p = need();
    await p.runner.integration.manual(id);
    return current === p ? p.snapshot() : null;
  });
  handle('roblox:status', () => ({ ...rb.status(need()), dir: need().tree.dir }));
  function rescan(p, initial) {
    if (current !== p || hasWork(p)) throw Error('方案已切換或有任務卡、整合驗收執行中');
    const updated = Project.reimportFolder(p.tree.dir, registry.settings());
    const tree = updated.tree;
    if (initial) {
      const branch = tree.allBranches().find(b => tree.branchDir(b.id) === path.join(tree.dir, 'src')) ||
        tree.addBranch('root', 'src');
      branch.dir = 'src';
      tree.setTools(branch.id, rb.tools);
      rb.save(updated, 'config', { ...rb.config(updated), branchId: branch.id });
    }
    attach(updated);
    relinkAgents(updated.tree);
    pushProject();
    return updated;
  }
  function releaseProject(dir) {
    const p = need();
    if (dir !== p.tree.dir) throw Error('方案已切換');
    return p;
  }
  handle('roblox:target', (dir,input) => rb.exclusive(() => rb.setTarget(releaseProject(dir),input)));
  handle('roblox:connect', async dir => {
    const p = releaseProject(dir);
    if (rb.config(p)) return;
    await rb.connect(p,{ key:vault.get() });
    rescan(p,true);
  });
  async function uploadTest(dir,choice,revision) {
    const p = releaseProject(dir), key = vault.get();
    const result = await rb.syncBase(p,{ key,choice,revision });
    if (result.needsChoice) return result;
    const updated = rescan(p,false);
    const record = await rb.buildRelease(updated);
    releaseProject(dir);
    const action = await rb.uploadTest(updated,record.version,{ key,expectedRevision:result.revision });
    return { ...action, version:record.version, mapUpdated:result.mapUpdated };
  }
  handle('roblox:test', uploadTest);
  // 建模完成或手動選檔：上傳成 Roblox 模型資產，Studio 開著就放進「TreeFlow匯入」資料夾（只放測試，不發布）
  importModels = async (p, files, cardId = null) => {
    const mi = require('./core/model-import');
    const say = text => { if (cardId) p.runner.log(cardId, 'info', text); p.chat?.add('system', '系統', text); };
    const t = rb.target(p);
    if (!t?.placeId) throw Error('這個方案還沒設定 Roblox 遊戲，無法匯入模型');
    const key = vault.get();
    const out = [];
    for (const file of files) {
      const name = path.basename(file).replace(/\.[^.]+$/, '');
      try {
        const r = await mi.importModel({ dir: p.tree.dir, file, name, key, placeId: t.placeId,
          blender: require('./core/blender').findBlender(registry.settings()),
          mcpFactory: () => new (require('./core/studio-sync').StudioMcp)().start(), log: say });
        say('📦 ' + name + '：資產 ' + r.assetId + (r.placed ? '，已放進 ' + r.studio + ' 的 Workspace/' + mi.FOLDER + '（只在 Studio，尚未發布）' : '，Studio 沒開，等下次 Studio 開著時再放進去'));
        out.push({ file, ...r });
      } catch (e) {
        const msg = require('./core/secrets').redact(e.message);
        say('📦 ' + name + ' 匯入 Roblox 失敗：' + msg);
        out.push({ file, error: msg, missing: e.missing });
      }
    }
    return out;
  };
  handle('roblox:importModel', (dir, files) => {
    const p = releaseProject(dir);
    if (!Array.isArray(files) || !files.length || files.some(f => typeof f !== 'string' || !/\.(glb|fbx|blend)$/i.test(f) || !fs.existsSync(f))) throw Error('請選 .glb、.fbx 或 .blend 檔');
    return rb.exclusive(() => importModels(p, files));
  });
  handle('roblox:pickModels', async () => {
    const { dialog } = require('electron');
    const r = await dialog.showOpenDialog(win, { title: '選擇要匯入 Roblox 的 3D 模型', properties: ['openFile', 'multiSelections'], filters: [{ name: '3D 模型', extensions: ['glb', 'fbx', 'blend'] }] });
    return r.canceled ? [] : r.filePaths;
  });
  // Studio 熱同步：Studio 開著這個場景時，把腳本直接寫進 Studio。
  const studioSync = require('./core/studio-sync');
  // Studio 開著時順便把之前 Studio 沒開而沒放進去的模型補放
  async function placePendingModels(p) {
    const t = rb.target(p);
    if (!t?.placeId || !fs.existsSync(require('./core/model-import').pendingFile(p.tree.dir))) return;
    const mcp = await new studioSync.StudioMcp().start().catch(() => null);
    if (!mcp) return;
    try {
      const done = await require('./core/model-import').placePending({ dir: p.tree.dir, placeId: t.placeId, mcp });
      if (done.length) p.chat?.add('system', '系統', '📦 已把 ' + done.map(x => x.name).join('、') + ' 放進 Studio 的 Workspace/TreeFlow匯入（尚未發布）');
    } catch {} finally { mcp.close(); }
  }
  handle('studio:sync', (dir, choice) => rb.exclusive(async () => {
    const p = releaseProject(dir), r = await studioSync.hotSync(p, { choice });
    if (!r.offline) await placePendingModels(p);
    return r;
  }));
  function hotSyncMessage(r) {
    if (r.needsChoice) return 'Studio 熱同步暫停：' + r.studio + ' 裡這些腳本在 Studio 也被改過，沒有覆蓋：' +
      r.conflicts.join('、') + '。請到「發版」分頁選「用 Studio 的」或「用 TreeFlow 的」。';
    if (!r.updated.length && !r.pulled?.length) return 'Studio 熱同步：' + r.studio + ' 已經是最新的腳本。';
    return 'Studio 熱同步完成：已把 ' + r.updated.length + ' 個腳本寫進 ' + r.studio +
      (r.pulled?.length ? '，並把 ' + r.pulled.length + ' 個 Studio 版本拉回本地' : '') +
      (r.mode === 'Play' ? '。目前在試玩中，停止後再按一次「開始」就會用新腳本。' : '。按「開始」就能試玩。') +
      '（地圖沒有動；在 Studio 按 Ctrl+Z 可以復原這次同步）';
  }
// AI 試玩：熱同步後，讓只能試玩的 Claude 在 Studio 走一遍「能玩」那一輪。
  const playtest = require('./core/playtest');
  let playing = null;
  async function aiPlaytest(p, force) {
    const say = text => p.chat?.add('system', '系統', text);
    if (playing) return say('AI 試玩已經在進行中。');
    playing = (async () => {
      try {
        const settings = registry.settings();
        if (!force && (settings.aiPlaytest || 'auto') !== 'auto') return;
        if (!force) say('AI 試玩：開始在 Studio 試玩（約幾分鐘，結束會自動停止試玩）…');
        const r = await playtest.run(p, { settings, force });
        if (r.skipped && !force) return say(playtest.summary(r));
        const rows = playtest.record(p, r);
        say(playtest.summary(r));
        const fix = playtest.repairRequest(rows);
        if (fix?.stop) say('AI 試玩已連續失敗多次，先停下自動修正，請看一下上面的問題再決定。');
        else if (fix && current === p && p.tree.root?.fullAuto === true) p.chat.send(fix.text, { from: 'AI 試玩' }).catch(() => {});
        return r;
      } catch (e) {
        say('AI 試玩失敗：' + require('./core/secrets').redact(e.message));
      } finally { playing = null; }
    })();
    return playing;
  }
  handle('studio:playtest', () => aiPlaytest(need(), true));
  handle('studio:playtests', () => { try { return JSON.parse(fs.readFileSync(path.join(need().tree.dir, '.tree', 'playtest.json'), 'utf8')); } catch { return []; } });
  // 全自動開發：整合驗收通過後自動上傳測試版（只存版本、不發布）。有衝突或失敗就停下，在對話裡說明。
  autoUploadTest = async p => {
    const say = text => p.chat?.add('system', '系統', text);
    try {
      while (p.runner.integration?.idle) await p.runner.integration.idle.catch(() => {});
      if (current !== p || !rb.config(p) || p.tree.root?.fullAuto !== true) return;
      // 觸發整合的那張卡會等整合跑完才離開執行中，所以先等一下再判斷是不是真的還有卡在跑。
      for (let i = 0; i < 30 && hasWork(p); i++) await new Promise(r => setTimeout(r, 2000));
      if (current !== p) return;
      if (hasWork(p)) return say('全自動：還有任務卡在跑，這次先不上傳測試版。');
      if (registry.settings().studioHotSync !== false) {
        let r;
        try { r = await rb.exclusive(() => studioSync.hotSync(p)); }
        catch (e) { say('Studio 熱同步失敗，改上傳測試版：' + require('./core/secrets').redact(e.message)); }
        if (r && !r.offline) {
          say(hotSyncMessage(r));
          await rb.exclusive(() => placePendingModels(p)).catch(() => {});
          if (!r.needsChoice) await aiPlaytest(p, false);
          return;
        }
      }
      say('全自動：整合驗收通過，開始上傳 Roblox 測試版（不發布）…');
      const r = await uploadTest(p.tree.dir);
      if (r.needsChoice) return say('全自動上傳暫停：線上版本和本地都有改動（' +
        r.changes.map(c => c.file).slice(0, 8).join('、') + '）。請到「發版」分頁決定要保留哪一邊。');
      say('全自動：測試版上傳完成，TreeFlow 版本 v' + r.version + '，Roblox 版本 ' + (r.revisionId ?? '未知') +
        '。玩家還看不到，請在 Studio 打開測試；要給玩家玩請到「發版」按發布。');
    } catch (e) {
      say('全自動上傳測試版失敗：' + require('./core/secrets').redact(e.message));
    }
  };
  handle('roblox:acceptLoss', hash => {
    const p = need(), c = rb.config(p);
    if (hash !== rb.lossHash(c.loss)) throw Error('設定清單已變更');
    rb.save(p, 'config', { ...c, acceptLoss: hash });
  });
  for (const method of ['uploadTest', 'publish']) handle('roblox:' + method, (version, confirmRevision, dir) => {
    const p = need();
    if (dir !== p.tree.dir) throw Error('方案已切換，請重新確認版本');
    return rb[method](p, version, { key: vault.get(), confirmRevision });
  });
  // ---- 方案 ----
  const localAI = require('./core/local-ai');
  handle('localAI:status', () => localAI.status());
  handle('localAI:login', async key => {
    const r = await localAI.login(key);
    // 使用者在登入視窗完成後，幾次自動重新檢查
    for (const ms of [30000, 90000, 180000, 300000]) setTimeout(() => aiHealth.refresh({ force: true }).catch(() => {}), ms).unref?.();
    return r;
  });
  handle('aiHealth:get', () => aiHealth.summary());
  handle('refs:regenerate', id => { checkId(id, /^T-\d+$/); return need().runner.regenerateRefs(id); });
  handle('aiHealth:refresh', () => process.env.TREEFLOW_SMOKE ? aiHealth.summary() : aiHealth.refresh({ force: true }));
  handle('home', () => ({ projects: registry.list(), settings: registry.settings(), packaged: app.isPackaged }));
  handle('project:create', async (name) => {
    if (!name || !name.trim()) throw new Error('請輸入方案名稱');
    const r = await dialog.showOpenDialog(win, {
      title: '選擇（或新建）一個空資料夾來放這個方案',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = Project.create(r.filePaths[0], name.trim(), registry.settings());
    registry.add(p.tree.dir, name.trim());
    attach(p);
    await p.history.init();
    return p.snapshot();
  });
  handle('project:import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '選擇要匯入的資料夾（已有方案時直接開啟）',
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    // 匯入與重新掃描都不主動產生檔案說明。
    const active = busyProject(r.filePaths[0]);
    if (active) {
      if (active !== current) attach(active);
      return active.snapshot();
    }
    const p = Project.importFolder(r.filePaths[0], registry.settings());
    await p.history.init();
    registry.add(p.tree.dir, p.tree.root.name);
    const target = busyProject(p.tree.dir) || p;
    if (target !== current) attach(target, target === p);
    return target.snapshot();
  });
  handle('project:rescan', () => {
    const p = need();
    if (hasWork(p)) {
      throw new Error('還有任務卡正在執行或排隊，請等任務結束後再重新掃描資料夾');
    }
    const updated = Project.reimportFolder(p.tree.dir, registry.settings());
    attach(updated);
    relinkAgents(updated.tree);
    return updated.snapshot();
  });
  handle('project:open', async (dir) => {
    const active = busyProject(dir);
    if (active && active === current) return active.snapshot();
    const p = active || Project.open(dir, registry.settings());
    registry.add(p.tree.dir, p.tree.root.name);
    attach(p, !active);
    setTimeout(() => {
      if (current === p) detectHumanEdits();
    }, 300);
    return p.snapshot();
  });
  handle('project:close', () => {
    if (current && current.runner.running.size) throw new Error('還有任務卡在執行，請先停止');
    detach();
    return registry.list();
  });
  handle('project:forget', (dir) => {
    registry.forget(dir);
    return registry.list();
  });
  handle('project:snapshot', () => need().snapshot());

  const getQuota = require('./core/quota-status').createQuotaReader();
  handle('quota:status', (force) => getQuota(current?.tree.dir || app.getPath('userData'),
    registry.settings(), force === true, !!process.env.TREEFLOW_SMOKE));

  handle('quota:antigravity', force => process.env.TREEFLOW_SMOKE
    ? { provider: 'Antigravity', known: true, time: '2026-12-25T13:00:39Z',
        buckets: [{ group: 'Gemini Models', window: 'weekly', left: 55.2, resetsAt: '2026-12-26T13:00:39Z' }] }
    : require('./core/quota').readAgyUsage(registry.settings().agyCmd, undefined, force === true));

  // ---- 設定 ----
  handle('models:list', () => {
    const { app } = require('electron');
    const s = registry.settings();
    const smoke = !!process.env.TREEFLOW_SMOKE;
    return require('./core/models').catalog({ cache: path.join(app.getPath('userData'), 'models-cache.json'),
      claudeExe: s.claudeCmd && require('path').isAbsolute(s.claudeCmd) ? s.claudeCmd : undefined,
      agyExe: smoke ? undefined : require('./core/local-ai').findAgy(s.agyCmd), agyList: smoke ? null : undefined });
  });
  handle('settings:save', (patch) => {
    const s = registry.saveSettings(patch);
    if (current) {
      current.runner.settings = s;
      current.chat.settings = s;
      if (current.fileAgent) current.fileAgent.settings = s;
    }
    current && current.runner.pump();
    return s;
  });

  // ---- 即時預覽 ----
  // 歷次預覽（diff、圖片）存在 .tree/previews/<卡號>.jsonl，每行一筆
  handle('preview:list', (cardId) => {
    if (!/^T-\d+$/.test(cardId)) throw new Error('卡號格式錯誤');
    const f = path.join(need().tree.dir, '.tree', 'previews', cardId + '.jsonl');
    if (!fs.existsSync(f)) return [];
    return parseLogs(fs.readFileSync(f, 'utf8'), cardId).slice(-200);
  });
  // 讀方案資料夾內的音效，畫面自己解碼播放
  handle('preview:sound', (rel) => {
    const dir = need().tree.dir, abs = path.resolve(dir, rel), r = path.relative(dir, abs);
    if (r.startsWith('..') || path.isAbsolute(r) || !/\.(?:mp3|ogg|wav|flac)$/i.test(abs) || require('./core/private').isPrivate(dir, abs)) throw new Error('只能聽方案資料夾內的音效');
    if (fs.statSync(abs).size > 20 * 1024 * 1024) throw new Error('音效檔太大');
    return fs.readFileSync(abs).toString('base64');
  });
  // 讀方案資料夾內的圖片，轉成 data URL（畫面的 CSP 只允許 data: 圖片）
  handle('preview:image', (rel) => {
    const dir = need().tree.dir;
    const abs = path.resolve(dir, rel);
    const r = path.relative(dir, abs);
    if (r.startsWith('..') || path.isAbsolute(r)) throw new Error('只能讀方案資料夾內的圖片');
    const ext = path.extname(abs).toLowerCase();
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext];
    if (!mime) throw new Error('不支援的圖片格式');
    return `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
  });

  // ---- 總管對話 ----
  handle('chat:messages', () => need().chat.messages());
  handle('chat:send', (text, opts) => need().chat.send(text, { dialog: true,
    quote: typeof opts?.quote === 'string' ? opts.quote : undefined }));
  handle('chat:edit', (id, text) => need().chat.edit(id, text, { dialog: true }));
  handle('chat:archive', () => {
    const chat = need().chat;
    return chat.enqueue(() => chat.archive());
  });
  handle('chat:context', () => need().chat.contextStatus());
  handle('chat:model', () => {
    const s = registry.settings();
    return { ...need().chat.modelStatus(), def: { provider: s.chatProvider || 'Claude', model: s.chatModel || 'sonnet' } };
  });
  // 只讀 TreeFlow 自己的紀錄和額度，不會叫 AI
  handle('usage:periods', async () => {
    const reserve = require('./core/reserve'), held = {};
    for (const p of ['Claude', 'GPT']) { const hit = await reserve.check(p); if (hit) held[p] = hit; }
    return { ...require('./core/usage').periods(registry.list().map(p => p.dir), current?.tree.dir), held };
  });
  handle('chat:setModel', (provider, model) => {
    if (aiHealth.summary().some(a => a.provider === provider && a.needsLogin)) throw Error(provider + ' 還沒登入，請先登入');
    return need().chat.setModel(provider, model);
  });
  handle('chat:rotate', () => need().chat.requestRotation());
  handle('chat:setAutoDispatch', (on) => {
    const s = registry.saveSettings({ autoDispatch: !!on });
    if (current) {
      current.runner.settings = s;
      if (current.chat) current.chat.settings = s;
      if (current.fileAgent) current.fileAgent.settings = s;
    }
    return s;
  });

  // ---- 檔案 agent ----
  // 只接受檔案節點（type 為 file），分支與根節點不能當成檔案 agent 的對象
  function fileOf(fileId) {
    const p = need();
    if (p.tree.get(fileId).type !== 'file') throw new Error('只能對檔案節點使用 agent');
    return p;
  }
  handle('agent:messages', (fileId) => agents.messages(fileOf(fileId).tree, fileId));
  handle('agent:send', async (fileId, text) => await fileOf(fileId).fileAgent.send(fileId, text));
  handle('agent:memory', (fileId) => agents.readMemory(fileOf(fileId).tree, fileId));
  handle('agent:status', () => agents.status(need().tree));

  // ---- 樹 ----
  handle('tree:addBranch', (parentId, name, description) => {
    if (!name || !name.trim()) throw new Error('請輸入分支名稱');
    need().tree.addBranch(parentId, name.trim(), (description || '').trim());
    return need().snapshot();
  });
  handle('tree:rename', (id, name) => {
    if (!name || !name.trim()) throw new Error('名稱不可空白');
    need().tree.rename(id, name.trim());
    return need().snapshot();
  });
  handle('tree:setDescription', (id, text) => {
    need().tree.setDescription(id, (text || '').trim());
    return need().snapshot();
  });
  handle('tree:remove', (id) => {
    need().tree.remove(id);
    return need().snapshot();
  });
  handle('tree:move', (id, parentId) => {
    need().tree.move(id, parentId);
    return need().snapshot();
  });
  handle('tree:addFiles', async (branchId, paths) => {
    const p = need();
    const added = [];
    const errors = [];
    for (const f of paths || []) {
      try {
        if (fs.statSync(f).isDirectory()) {
          errors.push(`${path.basename(f)} 是資料夾，請拖檔案進來`);
          continue;
        }
        added.push(p.tree.addFile(branchId, f));
      } catch (e) {
        errors.push(`${path.basename(f)}：${e.message}`);
      }
    }
    if (added.length) {
      require('./core/private').scan(p.tree);
      await p.history.commitAll('加入檔案', { by: '人類' });
      for (const f of added) describeLater(f.id);
    }
    return { snapshot: p.snapshot(), errors };
  });
  handle('tree:pickFiles', async (branchId) => {
    const r = await dialog.showOpenDialog(win, { title: '選擇要加入的檔案', properties: ['openFile', 'multiSelections'] });
    if (r.canceled) return null;
    return r.filePaths;
  });
  // 私人檔案只能由使用者在介面加鎖或解鎖
  handle('private:set', (file, on) => {
    if (typeof on !== 'boolean') throw new Error('設定無效');
    const p = need();
    require('./core/private').setManual(p.tree, file, on);
    return p.snapshot();
  });
  handle('tree:describe', (fileId) => {
    describeLater(fileId);
    return true;
  });
  handle('file:open', async (fileId) => {
    const f = need().tree.get(fileId);
    const err = await shell.openPath(need().tree.absPath(f));
    if (err) throw new Error(err);
    return true;
  });
  // 簡單模式的檔案檢視：唯讀讀取樹上的檔案（太大只讀前面）
  handle('file:read', (fileId) => {
    checkId(fileId);
    const t = need().tree;
    const f = t.get(fileId);
    if (!f || f.type !== 'file') throw new Error('不是檔案');
    const abs = t.absPath(f);
    const size = fs.statSync(abs).size;
    const max = 400 * 1024;
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(Math.min(size, max));
      fs.readSync(fd, buf, 0, buf.length, 0);
      if (buf.includes(0)) return { binary: true, size };
      return { text: buf.toString('utf8'), size, truncated: size > max };
    } finally { fs.closeSync(fd); }
  });
  handle('tree:refs', () => require('./core/refs').refs(need().tree));
  handle('file:reveal', (fileId) => {
    const f = need().tree.get(fileId);
    shell.showItemInFolder(need().tree.absPath(f));
    return true;
  });

  // ---- 任務卡 ----
  const defaultAI = (s, provider) => {
    const anyAi = require('./core/any-ai');
    if (s.autoModel !== false && (!provider || provider === '自動')) return anyAi.noClaude() ? 'GPT' : '自動';
    if (provider) return provider;
    return anyAi.standIn(s.defaultProvider === 'Gemini' && s.showGemini !== true ? 'Claude' : s.defaultProvider);
  };
  handle('card:create', (fields) => {
    const s = registry.settings();
    const data = { ...fields, provider: defaultAI(s, fields.provider),
      model: fields.model ?? (s.autoModel === false ? s.defaultModel : '') };
    checkProvider(data.provider);
    need().cards.create(data);
    return need().snapshot();
  });
  handle('card:quick', (branchId, fields = {}) => {
    const p = need();
    if (p.tree.get(branchId).type !== 'branch') throw new Error('只能在分支上叫 agent');
    const s = registry.settings();
    const { provider, checks } = normalize({
      provider: defaultAI(s, fields.provider),
      checks: fields.checks,
    });
    checkProvider(provider);
    const card = p.cards.create({
      target: branchId,
      goal: (fields.goal || '').trim(),
      // 可讀可寫留空：範圍自動＝這個分支子樹
      provider,
      model: (fields.model || '').trim() || (s.autoModel === false && provider === 'Claude' ? 'sonnet' : ''),
      checks,
      humanReview: checks.length === 0,
    });
    p.runner.enqueue(card.id);
    return { id: card.id, snapshot: p.snapshot() };
  });
  handle('card:update', (id, fields) => {
    const p = need();
    const c = p.cards.get(id);
    if (!['待辦', '卡住'].includes(c.status)) throw new Error('只有「待辦」或「卡住」的卡可以修改');
    checkProvider(fields.provider, c.provider);
    validate(normalize({ ...c, ...fields }));
    p.cards.update(id, { ...fields, ...('checks' in fields && { checksReviewed: true }) });
    return p.snapshot();
  });
  handle('card:yaml', (id) => need().cards.toYaml(need().cards.get(id)));
  handle('card:run', (id) => {
    need().runner.enqueue(id);
    return need().snapshot();
  });
  handle('card:recheck', async id => {
    const p = need();
    if (rb.busy()) throw Error('請等發版動作完成');
    await p.runner.recheck(id);
    return p === current ? p.snapshot() : null;
  });
  handle('card:stop', (id) => {
    const p = need(), j = p.flow.owner(id);
    if (j?.status === '進行中') {
      p.flow.stop(j, '你停止了 ' + id + '，要怎麼繼續？', '說說看要怎麼改，或直接取消');
      p.flow.store();
    }
    p.runner.stop(id);
    return p.snapshot();
  });
  for (const action of ['cancel', 'restore']) handle('card:' + action, (id, note) => {
    need().runner[action](id, note);
    return need().snapshot();
  });
  handle('card:approve', (id) => {
    need().runner.approve(id);
    return need().snapshot();
  });
  handle('card:reject', (id, note, opts) => {
    need().runner.reject(id, note, opts);
    return need().snapshot();
  });
  handle('card:reassign', (id, provider) => {
    need().runner.reassign(id, provider);
    return need().snapshot();
  });
  handle('card:logs', (id) => {
    try {
      return watcher.history(id);
    } catch {
      return [];
    }
  });

  function checkId(id, pattern = /^[a-zA-Z0-9_-]+$/) {
    if (typeof id !== 'string' || !pattern.test(id)) throw Error('ID 格式錯誤');
  }
  handle('card:decide', async (id, answer) => {
    checkId(id, /^T-\d+$/);
    const p = need();
    const before = p.cards.get(id);
    const pick = before.decision === require('./core/runner').REF_PICK;
    if (pick) p.runner.checkDispatch(before);
    const card = await p.cards.decide(id, answer);
    if (pick) p.runner.afterRefPick(id, answer);
    if (current === p) pushProject();
    return card;
  });

  const skills = require('./core/skills');
  handle('skill:read', (id) => {
    checkId(id);
    return skills.read(need().tree, id);
  });
  handle('skill:save', (id, patch) => {
    checkId(id);
    const p = need();
    if (p.tree.get(id)?.type !== 'branch') throw Error('只能在分支上儲存技能');
    return skills.save(p.tree, id, patch);
  });
  handle('skill:search', (text) => skills.search(need().tree, text));
  handle('stats:summary', () => {
    const p = need();
    return require('./core/stats').summary(p.tree, p.cards);
  });
  handle('retro:list', () => need().runner.retro.list());
  handle('retro:approve', (id, text) => {
    checkId(id);
    return need().runner.retro.approve(id, text);
  });
  handle('retro:reject', (id) => {
    checkId(id);
    return need().runner.retro.reject(id);
  });
  handle('modeltest:start', (cardId, candidates) => {
    checkId(cardId, /^T-\d+$/);
    return need().modelTest.start(cardId, candidates);
  });
  handle('modeltest:reveal', (id) => {
    checkId(id);
    return need().modelTest.reveal(id);
  });
  handle('modeltest:table', () => require('./core/model-test').table(need().tree));

  // ---- 版本 ----
  handle('history:versions', (fileId) => need().history.versions(fileId));
  handle('history:changes', () => need().history.changes(300));
  handle('history:restore', async (fileId, oid) => {
    if (need().runner.running.size) throw new Error('有任務卡正在執行，請等它結束再退回');
    await need().history.restore(fileId, oid);
    return need().snapshot();
  });
}

// ---- 自動軟更新 ----
let updateState = { justUpdated: false, notice: null };
let lastTyping = 0;

function startAutoUpdate() {
  const backups = require('./core/backups');
  const notices = new Set();
  function notifyOnce(message) {
    if (notices.has(message)) return;
    notices.add(message);
    send('toast', '備份整理失敗：' + message);
  }
  function maintain(fn) {
    try { fn(); } catch (e) { notifyOnce(e.message); }
  }
  const { app } = require('electron');
  const upd = require('./core/update');
  if (!app.isPackaged) return; // 直接跑開發版時不需要
  const dataDir = app.getPath('userData');
  const appRoot = app.getAppPath();
  let lastSig = '';
  let tested = null;
  let warned = '';
  let busy = false;
  const warn = (sig, text) => {
    if (warned === sig) return;
    warned = sig;
    send('toast', text);
  };
  const tick = async () => {
    const s = registry.settings();
    if (busy || s.autoUpdate === false || readyTimer || fs.existsSync(upd.markerPath(dataDir))) return;
    const devRoot = s.devSourceDir || upd.guessDevRoot(appRoot);
    if (!devRoot || !fs.existsSync(devRoot)) return;
    busy = true;
    try {
      const d = upd.diff(devRoot, appRoot);
      if (d.held) {
        lastSig = '';
        tested = null;
        return;
      }
      const root = path.join(devRoot, backups.ROOT);
      maintain(() => backups.migrateLegacy(root, path.join(dataDir, 'update-backups')).forEach(notifyOnce));
      maintain(() => backups.archiveOld(root, s.keepUpdateBackups));
      if (!d.changed.length && !d.removed.length) return;
      const sig = d.sig;
      if (upd.failedVersion(dataDir, sig)) return;
      if (sig !== lastSig) {
        lastSig = sig; // 等檔案穩定（下一輪沒再變）才處理，避免抄到寫一半的檔
        return;
      }
      if (d.needsRebuild) return warn(sig, '新版本改了相依套件，需要重新打包，自動更新先略過');
      if (tested?.sig !== sig) {
        const t = await upd.runTests(devRoot);
        // 測試期間可能又改了檔案或放了暫停檔，下一輪從頭確認。
        const now = registry.settings();
        if (now.autoUpdate === false || now.devSourceDir !== s.devSourceDir || upd.diff(devRoot, appRoot).sig !== sig) {
          lastSig = '';
          tested = null;
          return;
        }
        tested = { sig, ok: t.ok };
      }
      if (!tested.ok) return warn(sig, '偵測到新版本，但測試沒過，先不更新');
      if (Date.now() - lastTyping < 20000) return; // 使用者在打字
      if (rb.busy()) return;
      const blocked = () => d.rendererOnly ? '' : upd.blocker([current, ...background]);
      const why = blocked();
      if (why) return warn(sig + why, '新版本準備好了，' + why + '，做完會自動更新');
      backups.ensureRoot(root);
      const backupDir = backups.newAutoBackupDir(root);
      if (blocked()) return;
      upd.apply(devRoot, appRoot, d, backupDir);
      maintain(() => backups.recordAuto(root, backupDir));
      maintain(() => backups.archiveOld(root, s.keepUpdateBackups, backupDir));
      if (d.rendererOnly) {
        updateState = { justUpdated: true, notice: null, resumeDir: current?.tree.dir || null };
        rendererGuard(() => {
          upd.rollback(appRoot, backupDir, dataDir);
          updateState = { justUpdated: false, notice: '新畫面載入失敗，已自動退回上一版' };
          win.webContents.reload();
        });
        win.webContents.reload();
      } else {
        upd.writeMarker(dataDir, { backupDir, resumeDir: current ? current.tree.dir : null, window: upd.windowState(win) });
        app.relaunch();
        app.exit(0);
      }
    } catch (e) {
      send('toast', `自動更新失敗：${e.message}`);
    } finally {
      busy = false;
    }
  };
  setTimeout(tick, 5000);
  setInterval(tick, 15000);
}

let readyTimer = null;
function rendererGuard(onFail) {
  clearTimeout(readyTimer);
  readyTimer = setTimeout(() => {
    readyTimer = null;
    onFail();
  }, 20000);
}

// ---------- GitHub：每次自動更新成功後上傳這一版（測試版）；這台電腦仍從開發版更新 ----------
let github = null;
function registerGithub(vault) {
  const { app } = require('electron');
  const gh = require('./core/github'), upd = require('./core/update');
  const key = vault.named('GITHUB_TOKEN');
  const devRoot = () => registry.settings().devSourceDir || upd.guessDevRoot(app.getAppPath());
  const me = () => {
    const plans = registry.list(), secrets = [];
    for (const name of ['ROBLOX_API_KEY', 'CLAUDE_OAUTH_TOKEN', 'GITHUB_TOKEN']) { try { const v = vault.named(name).get(); if (v) secrets.push(v); } catch {} }
    const own = path.resolve(devRoot() || app.getAppPath());
    return { dirs: [...plans.map(p => p.dir), own], secrets,
      plans: plans.filter(p => path.resolve(p.dir) !== own).flatMap(p => [p.name, path.basename(p.dir)]) };
  };
  const connected = () => !!key.status();
  const pub = github = new gh.Publisher({ dir: path.join(app.getPath('userData'), 'github'), token: () => connected() ? key.get() : '', me });
  pub.connected = connected;
  pub.start = () => connected() ? pub.flush().then(last => {
    if (last && !last.ok && last.at !== pub.told) { pub.told = last.at; send('toast', 'GitHub 上傳沒有完成：' + last.error); }
    return last;
  }) : Promise.resolve(null);
  let found = null, installing = false;
  const status = () => {
    const s = pub.state();
    return { repo: gh.REPO, connected: connected(), enabled: s.enabled !== false, waiting: s.queue.length, busy: !!pub.job, last: s.last || null, show: s.show || null,
      dev: !!devRoot(), build: gh.buildInfo(app.getAppPath()) };
  };
  handle('github:status', status);
  handle('github:connect', async token => {
    const value = String(token || '').trim();
    if (!/^github_pat_[A-Za-z0-9_]{20,250}$/.test(value)) throw Error('格式不對，請用只限這個專案的權杖（github_pat_ 開頭）');
    await gh.client({ token: value }).whoami(); // 先確認能用再存
    key.set(value);
    queueLatest(devRoot());
    pub.start();
    return status();
  });
  handle('github:disconnect', () => { key.clear(); return status(); });
  handle('github:enable', on => { pub.save({ enabled: on === true }); if (on === true) { queueLatest(devRoot()); pub.start(); } return status(); });
  handle('github:retry', async () => { await pub.start(); return status(); });
  handle('github:showFolder', async () => {
    const root = devRoot();
    if (!root) throw Error('這台電腦沒有開發資料夾');
    const dir = path.join(root, gh.SHOW_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const err = await require('electron').shell.openPath(dir);
    if (err) throw Error(err);
  });
  handle('github:preview', () => {
    const root = devRoot();
    if (!root) throw Error('這台電腦沒有開發資料夾，不會上傳');
    return pub.preview({ appRoot: app.getAppPath(), devRoot: root, zip: lastBuild(root)?.file });
  });
  handle('github:check', async () => {
    found = await pub.client().latest();
    const can = gh.canInstall(found, gh.buildInfo(app.getAppPath()), { devRoot: devRoot() });
    return { ...can, tag: found?.tag, time: found?.time, notes: found?.notes };
  });
  handle('github:install', async () => {
    const appRoot = app.getAppPath();
    const can = gh.canInstall(found, gh.buildInfo(appRoot), { devRoot: devRoot() });
    if (!can.ok) throw Error(can.why);
    if (!app.isPackaged || installing) throw Error('現在不能更新');
    if (rb.busy() || busyProject()) throw Error('請等工作做完再更新');
    installing = true;
    const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'treeflow-update-'));
    try {
      const zip = path.join(dir, 'update.zip'), next = path.join(dir, 'app');
      await pub.client().download(found, zip);
      await gh.extractApp(zip, next);
      const d = upd.diff(next, appRoot);
      if (d.needsRebuild) throw Error('這版換了相依套件，請下載完整的 zip');
      if (busyProject()) throw Error('請等工作做完再更新');
      const backupDir = path.join(app.getPath('userData'), 'update-backups', 'github-' + Date.now());
      upd.apply(next, appRoot, d, backupDir);
      if (fs.existsSync(path.join(next, 'build.json'))) fs.copyFileSync(path.join(next, 'build.json'), path.join(appRoot, 'build.json'));
      upd.writeMarker(app.getPath('userData'), { backupDir, resumeDir: current ? current.tree.dir : null, window: upd.windowState(win) });
      app.relaunch();
      app.exit(0);
    } finally { installing = false; fs.rmSync(dir, { recursive: true, force: true }); }
  });
  if (app.isPackaged && !process.env.TREEFLOW_SMOKE) {
    setTimeout(() => pub.start().catch(() => {}), 60000);
    setInterval(() => pub.start().catch(() => {}), gh.RETRY);
    // 展示資料夾：放進檔案就自動上傳
    setInterval(async () => {
      try {
        const root = connected() && devRoot(), r = root && await pub.show(root);
        if (r) send('toast', r.ok ? '展示已更新到 GitHub' + (r.skipped.length ? '，有 ' + r.skipped.length + ' 個檔案不是網頁檔，沒有放上去' : '') : '展示沒有上傳：' + r.error);
      } catch {}
    }, 10000);
  }
}
function lastBuild(devRoot) {
  try {
    return fs.readFileSync(path.join(devRoot, '打包', '打包紀錄.jsonl'), 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } })
      .findLast(r => r?.ok && r.tag && fs.existsSync(r.file)) || null;
  } catch { return null; }
}
function queueLatest(devRoot) {
  const row = devRoot && lastBuild(devRoot);
  if (row) publishBuild(devRoot, row, false);
}
function publishBuild(devRoot, row, start = true) {
  if (!github?.connected() || !row.tag) return;
  // 上傳失敗只記原因、稍後再試，不影響本機更新
  try {
    github.enqueue({ appRoot: require('electron').app.getAppPath(), devRoot, zip: row.file, tag: row.tag, time: row.time });
    if (start) github.start().catch(() => {});
  } catch (e) { send('toast', 'GitHub 上傳沒有準備好：' + e.message); }
}

let packing = false;
async function autoPack() {
  const { app } = require('electron');
  const s = registry.settings();
  if (packing || s.autoPack === false) return;
  const upd = require('./core/update');
  const devRoot = s.devSourceDir || upd.guessDevRoot(app.getAppPath());
  if (!devRoot) return;
  // 開發資料夾放 .tree/pack-hold 時暫停自動打包（例如正在跑對照測試）
  if (fs.existsSync(path.join(devRoot, '.tree', 'pack-hold'))) return;
  packing = true;
  try {
    const r = await require('./core/pack').pack({ appRoot: app.getAppPath(), outDir: path.join(devRoot, '打包'), keep: Number(s.keepPackages) || 0 });
    if (!r.ok) send('toast', '自動打包沒有完成：' + r.error);
    else publishBuild(devRoot, r);
  } finally { packing = false; }
}

function registerUpdateIpc() {
  const { app, ipcMain } = require('electron');
  const upd = require('./core/update');
  handle('update:status', () => {
    const out = { ...updateState, notice: updateState.notice || upd.takeNotice(app.getPath('userData')) };
    updateState = { justUpdated: false, notice: null };
    return out;
  });
  ipcMain.on('ui:ready', () => {
    // 剛自動更新完、新版畫面成功載入：背景打包一份 zip（失敗不影響更新）
    const justUpdated = !!readyTimer || fs.existsSync(upd.markerPath(app.getPath('userData')));
    if (justUpdated && app.isPackaged) setTimeout(() => autoPack().catch(() => {}), 15000);
    clearTimeout(readyTimer);
    readyTimer = null;
    upd.clearMarker(app.getPath('userData'));
  });
  ipcMain.on('ui:activity', () => (lastTyping = Date.now()));
}

function start({ boot } = {}) {
  const { app } = require('electron');
  const { Registry } = require('./core/project');
  if (process.env.TREEFLOW_DATA) app.setPath('userData', process.env.TREEFLOW_DATA);
  if (boot && boot.marker) updateState = { justUpdated: true, notice: null, resumeDir: boot.marker.resumeDir || null };

  app.whenReady().then(() => {
    if (process.env.TREEFLOW_SMOKE) {
      require('electron').session.defaultSession.webRequest.onBeforeRequest((details, cb) =>
        cb({ cancel: !/^(file|data|blob|about):/.test(details.url) }));
    }
    registry = new Registry(app.getPath('userData'));
    registerIpc();
    registerUpdateIpc();
    createWindow(boot?.marker?.window || null);
    if (boot && boot.marker) rendererGuard(() => {
      // 新版重開後畫面沒回報就緒：退回並再重開一次
      const upd = require('./core/update');
      try { upd.rollback(app.getAppPath(), boot.marker.backupDir, app.getPath('userData')); } catch {}
      upd.clearMarker(app.getPath('userData'));
      upd.writeNotice(app.getPath('userData'), '新版本畫面沒有正常開啟，已自動退回上一版');
      app.relaunch();
      app.exit(0);
    });
    if (!process.env.TREEFLOW_SMOKE) startAutoUpdate();
    if (!process.env.TREEFLOW_SMOKE || process.env.TREEFLOW_SMOKE_WATCH === '1') watchRenderer();
    // 開發用：自動截圖後結束（TREEFLOW_SMOKE=輸出資料夾）
    if (process.env.TREEFLOW_SMOKE) require('./smoke')(win, process.env.TREEFLOW_SMOKE);
  });

  app.on('window-all-closed', () => {
    if (current) for (const id of current.runner.running.keys()) current.runner.stop(id);
    detach();
    app.quit();
  });
}

module.exports.start = start;

if (require.main === module && process.versions.electron && process.type === 'browser') start();
