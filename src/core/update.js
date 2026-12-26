// 自動軟更新：開發用原始碼比執行中的 resources\app 新時，先跑測試，過了就自動套用。
// 只動到畫面（src/renderer）→ 重新載入畫面；動到核心 → 等沒有卡在跑、使用者沒在打字時自動重啟。
// 套用前把舊檔備份到 .tree 以外的資料夾，啟動失敗會自動退回。
'use strict';
const { childEnv } = require('./child-env');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SKIP = new Set(['node_modules', '.tree', '.git']);

// 回傳 rel → 絕對路徑（只收 src/ 底下的檔案和 package.json）
function listFiles(root) {
  const out = new Map();
  const walk = (dir) => {
    // 掃描失敗不能當成整個資料夾被刪掉。
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(path.relative(root, p).split(path.sep).join('/'), p);
    }
  };
  walk(path.join(root, 'src'));
  const pkg = path.join(root, 'package.json');
  if (fs.existsSync(pkg)) out.set('package.json', pkg);
  return out;
}

// 開發版放了這個檔就暫停自動更新：AI 或人改到一半時先放，改完測完再拿掉。
function holdPath(devRoot) { return path.join(devRoot, '.tree', 'update-hold'); }
function held(devRoot) { return fs.existsSync(holdPath(devRoot)); }

// 比較兩邊；內容指紋涵蓋所有來源檔，套用時只寫入這次比對過的內容。
function diff(devRoot, appRoot) {
  if (held(devRoot)) return { changed: [], removed: [], rendererOnly: false, needsRebuild: false, held: true };
  const pkg = fs.readFileSync(path.join(devRoot, 'package.json'));
  const source = JSON.parse(pkg.toString('utf8'));
  const installed = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  if (typeof source.name !== 'string' || !source.name.trim() || source.name !== installed.name) throw Error('開發資料夾的套件名稱不符');
  const dev = listFiles(devRoot);
  for (const rel of ['package.json', 'src/boot.js', 'src/main.js']) {
    if (!dev.has(rel) || !fs.statSync(dev.get(rel)).size) throw Error('開發資料夾缺少完整的 ' + rel);
  }
  const app = listFiles(appRoot);
  const changed = [];
  const removed = [];
  const files = new Map(), hash = crypto.createHash('sha256');
  for (const rel of [...dev.keys()].sort()) {
    const bytes = rel === 'package.json' ? pkg : fs.readFileSync(dev.get(rel));
    hash.update(JSON.stringify([rel, bytes.length])).update(bytes);
    const q = app.get(rel);
    if (!q || !bytes.equals(fs.readFileSync(q))) {
      changed.push(rel);
      files.set(rel, bytes);
    }
  }
  for (const rel of app.keys()) if (!dev.has(rel)) removed.push(rel);
  const all = [...changed, ...removed];
  // 相依套件變了，node_modules 也要換，軟更新做不到
  const needsRebuild = JSON.stringify(source.dependencies || {}) !== JSON.stringify(installed.dependencies || {});
  return {
    sig: hash.digest('hex'),
    files,
    changed,
    removed,
    rendererOnly: all.length > 0 && all.every(isRendererFile),
    needsRebuild,
  };
}

function isRendererFile(rel) {
  return rel.startsWith('src/renderer/');
}

// 套用：舊檔備份到 backupDir，新檔抄進 appRoot。回傳 backupDir。
function apply(devRoot, appRoot, d, backupDir) {
  if (d.held || held(devRoot)) throw Error('開發資料夾已暫停更新');
  fs.mkdirSync(backupDir, { recursive: true });
  const manifest = { time: new Date().toISOString(), sig: d.sig, changed: d.changed, removed: d.removed, existed: [] };
  for (const rel of [...d.changed, ...d.removed]) {
    const cur = path.join(appRoot, rel);
    if (fs.existsSync(cur)) {
      const bak = path.join(backupDir, 'files', rel);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.copyFileSync(cur, bak);
      manifest.existed.push(rel);
    }
  }
  fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 1));
  try {
    for (const rel of d.changed) {
      const to = path.join(appRoot, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      const tmp = to + '.updating';
      fs.writeFileSync(tmp, d.files.get(rel));
      fs.renameSync(tmp, to);
    }
    for (const rel of d.removed) fs.rmSync(path.join(appRoot, rel), { force: true });
  } catch (e) {
    rollback(appRoot, backupDir);
    throw e;
  }
  return backupDir;
}

// 退回備份：新增的檔案刪掉，原本有的抄回去
function rollback(appRoot, backupDir, dataDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
  const existed = new Set(manifest.existed);
  for (const rel of [...manifest.changed, ...manifest.removed]) {
    const to = path.join(appRoot, rel);
    if (existed.has(rel)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(backupDir, 'files', rel), to);
    } else {
      fs.rmSync(to, { force: true });
    }
  }
  // 只有啟動或畫面載入失敗才記住這一版，手動還原不影響自動更新。
  if (dataDir && manifest.sig) fs.writeFileSync(path.join(dataDir, 'update-failed.txt'), manifest.sig);
}

function failedVersion(dataDir, sig) {
  const file = path.join(dataDir, 'update-failed.txt');
  return fs.existsSync(file) && fs.readFileSync(file, 'utf8') === sig;
}

// 自動更新要跑和 npm test 相同的全部測試檔。讀不到 package.json 時改跑 test/ 下所有 .test.js。
function testFiles(devRoot) {
  const exists = f => fs.existsSync(path.join(devRoot, f));
  let listed = [];
  try {
    const script = JSON.parse(fs.readFileSync(path.join(devRoot, 'package.json'), 'utf8')).scripts?.test || '';
    if (/^\s*node\s+--test\s/.test(script)) listed = script.trim().split(/\s+/).slice(2).filter(a => !a.startsWith('-'));
  } catch {}
  const all = fs.readdirSync(path.join(devRoot, 'test')).filter(f => f.endsWith('.test.js')).sort().map(f => 'test/' + f);
  const files = listed.length ? listed : all;
  const missing = files.filter(f => !exists(f));
  if (missing.length) throw Error('package.json 列出的測試檔不存在：' + missing.join('、'));
  return files;
}

// 在開發資料夾跑測試；用目前這個 Electron 當 node
function runTests(devRoot, execPath = process.execPath, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve) => {
    if (!fs.existsSync(path.join(devRoot, 'test', 'core.test.js'))) return resolve({ ok: false, output: '找不到 test/core.test.js' });
    let out = '';
    let tests;
    try { tests = testFiles(devRoot); } catch (e) { return resolve({ ok: false, output: e.message }); }
    const child = spawn(execPath, ['--test', ...tests], {
      cwd: devRoot,
      env: childEnv({ ELECTRON_RUN_AS_NODE: '1', TREEFLOW_TEST: '1' }),
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, output: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: out.slice(-3000) });
    });
  });
}

// 打包版在 <開發資料夾>\TreeFlow-win32-x64\resources\app，往上三層就是開發資料夾
function guessDevRoot(appRoot) {
  const up = path.resolve(appRoot, '..', '..', '..');
  try {
    const a = JSON.parse(fs.readFileSync(path.join(up, 'package.json'), 'utf8'));
    const b = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
    if (a.name === b.name && fs.existsSync(path.join(up, 'src'))) return up;
  } catch {}
  return null;
}

// 啟動標記：重啟前寫入，畫面載入成功後清掉；連續兩次沒清掉就視為新版壞掉，自動退回
function markerPath(dataDir) {
  return path.join(dataDir, 'update-pending.json');
}

// 更新重開後視窗要維持原本的樣子：原本縮到工作列就保持縮小、原本不在前景就不搶焦點、原本放大就放大
function windowState(win) {
  try {
    return { minimized: win.isMinimized(), maximized: win.isMaximized(), focused: win.isFocused(), visible: win.isVisible(), bounds: win.getNormalBounds() };
  } catch { return null; }
}
function windowPlan(prev) {
  if (!prev) return { action: 'show', maximize: false, bounds: null };
  const b = prev.bounds && [b0 => b0.width >= 960, b0 => b0.height >= 600].every(f => f(prev.bounds)) ? prev.bounds : null;
  const action = prev.minimized || prev.visible === false ? 'minimized' : prev.focused ? 'show' : 'showInactive';
  return { action, maximize: !!prev.maximized, bounds: b };
}
function writeMarker(dataDir, info) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(markerPath(dataDir), JSON.stringify({ ...info, boots: 0 }));
}

// 開機時呼叫。回傳 { rolledBack, marker }
function checkMarkerOnBoot(dataDir, appRoot, maxBoots = 2) {
  let m;
  try {
    m = JSON.parse(fs.readFileSync(markerPath(dataDir), 'utf8'));
  } catch {
    return { rolledBack: false, marker: null };
  }
  m.boots = (m.boots || 0) + 1;
  if (m.boots > maxBoots) {
    try {
      rollback(appRoot, m.backupDir, dataDir);
    } catch {}
    fs.rmSync(markerPath(dataDir), { force: true });
    writeNotice(dataDir, '新版本啟動失敗，已自動退回上一版');
    return { rolledBack: true, marker: m };
  }
  fs.writeFileSync(markerPath(dataDir), JSON.stringify(m));
  return { rolledBack: false, marker: m };
}

function clearMarker(dataDir) {
  fs.rmSync(markerPath(dataDir), { force: true });
}

function writeNotice(dataDir, text) {
  try {
    fs.writeFileSync(path.join(dataDir, 'update-notice.txt'), text);
  } catch {}
}

function takeNotice(dataDir) {
  const f = path.join(dataDir, 'update-notice.txt');
  try {
    const t = fs.readFileSync(f, 'utf8');
    fs.rmSync(f, { force: true });
    return t;
  } catch {
    return null;
  }
}

// 有事擋住重開時回傳原因。只是在等前置、等決定、等額度的卡不算：排隊會存檔，重開後自動接回來。
function blocker(projects) {
  for (const p of projects) {
    if (!p) continue;
    if (p.chat?.busy) return '主對話還沒結束';
    const r = p.runner, parked = id => {
      if (r.waiting?.has(id)) return true;
      try { return p.cards.get(id).status === '等待額度'; } catch { return false; }
    };
    if (r.running.size) return '有任務卡正在做';
    if (r.queue.some(id => !parked(id))) return '有任務卡正要開始';
    if (r.integration?.idle) return '正在做整合驗收';
    if (p.flow?.active) return '有功能正在做';
  }
  return '';
}

module.exports = { blocker, windowState, windowPlan, holdPath, held, testFiles,
  listFiles, diff, isRendererFile, apply, rollback, failedVersion, runTests, guessDevRoot,
  writeMarker, checkMarkerOnBoot, clearMarker, writeNotice, takeNotice, markerPath,
};
