// 在背景執行 OpenAI Codex 命令列（codex exec），用使用者自己的 ChatGPT 訂閱登入。
// Codex 沒有 Claude Code 那種逐檔檢查的 hook，所以改用「隔離工作區」：
// 程式把卡上的檔案複製到 .tree/run/<卡號>/ws，Codex 只在那裡工作（--sandbox workspace-write），
// 跑完由程式只把「可寫」清單裡的檔案抄回原位，其他變動一律丟掉並記錄。
'use strict';
const { childEnv } = require('./child-env');
const backups = require('./backups');
const ledger = require('./usage');
const { zero } = ledger;

const fs = require('fs');
const path = require('path');
const { aiSpawn: spawn } = require('./child-env');
const { norm, nearestPath } = require('./tree');
const { isWithin, inScopeDir, allowedDir, scriptAllowed, blacklisted, specLocked, decide, isSecret } = require('./guard');
const { keyOf } = require('./summary');
const priv = require('./private');

function runCodex(options = {}) {
  return require('./reserve').guarded('GPT', options, (watch, profile) => startGPT(options, watch, profile));
}

function startGPT({ cmd = 'codex', args = [], input = '', cwd, env, timeoutMs = 30 * 60 * 1000, onEvent = () => {}, onSpawn = () => {}, track }, watch, profile) {
  return new Promise((done) => {
    const started = Date.now();
    const entry = ledger.begin(track, 'GPT', profile?.id);
    const resolve = (res) => {
      // 中途停掉時 Codex 不會回報用量，改讀它自己的紀錄；接續舊對話時也只算這一輪。
      const usage = (track && ledger.codexSession(res.threadId, started, profile?.home)) || res.usage;
      entry.end(usage, res.ok ? '成功' : res.timedOut ? '逾時' : completed ? '失敗' : '中斷');
      done({ ...res, usage });
    };
    let completed = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: require('./accounts').environment('GPT', profile, childEnv(env)), windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: `無法啟動 ${cmd}：${e.message}`, events: [], usage: zero() });
      return;
    }
    onSpawn(child);
    watch?.spawned(child);
    const events = [];
    const usage = zero();
    let threadId = null;
    let failure = null;
    let lastMessage = '';
    let buf = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    const handle = (ev) => {
      events.push(ev);
      if (ev.type === 'thread.started' && ev.thread_id) {
        threadId = ev.thread_id;
        entry.session(threadId);
      }
      if (ev.type === 'turn.completed' && ev.usage) {
        completed = true;
        ledger.add(usage, ledger.codexTokens(ev.usage));
      }
      if (ev.type === 'turn.failed') failure = (ev.error && ev.error.message) || '執行失敗';
      if (ev.type === 'error') failure = ev.message || '執行失敗';
      if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message') lastMessage = ev.item.text || '';
      onEvent(ev);
      watch?.event(ev);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          handle(JSON.parse(line));
        } catch {
          onEvent({ type: 'raw', text: line });
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        error: e.code === 'ENOENT' ? `找不到 ${cmd}。請確認已安裝 Codex CLI（npm i -g @openai/codex）並登入，或在設定裡填對指令位置。` : e.message,
        events,
        usage,
        threadId,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) {
        try {
          handle(JSON.parse(buf.trim()));
        } catch {}
      }
      let error = null;
      if (timedOut) error = '超過時間上限，已停止';
      else if (failure) error = String(failure).slice(0, 2000);
      else if (code !== 0) error = (stderr.trim() || `codex 結束碼 ${code}`).slice(-2000);
      resolve({ ok: !error, error, events, usage, threadId, lastMessage, timedOut, code });
    });
    child.stdin.end(input);
  });
}

function describeCodexEvent(ev) {
  if (ev.type === 'raw') return ev.text;
  if (ev.type !== 'item.completed' || !ev.item) return null;
  const it = ev.item;
  if (it.type === 'agent_message') return it.text || null;
  if (it.type === 'command_execution') return `🔧 執行 ${it.command || ''}`.trim();
  if (it.type === 'file_change') {
    const ch = Array.isArray(it.changes) ? it.changes.map((c) => `${c.kind || ''} ${path.basename(c.path || '')}`.trim()).join('、') : '';
    return `🔧 改檔 ${ch}`.trim();
  }
  if (it.type === 'web_search') return '⛔ 試圖上網搜尋';
  return null;
}

// ---- 隔離工作區 ----

// 找最近的已知對應位置，新建的子目錄和檔案沿用同一份相對路徑。
function mappedPath(file, mapping) {
  const p = nearestPath(file, mapping);
  return p && path.join(mapping.get(norm(p)), path.relative(p, file));
}

// 方案內保留相對路徑，外部資料夾整棵放到「_外部」，避免同一檔案出現兩份。
function wsLayout(projectDir, wsDir, absPaths, dirs = []) {
  const map = new Map();
  const folders = new Map();
  let n = 0;
  let external;
  function locate(abs) {
    const mapped = mappedPath(abs, folders);
    if (mapped) return mapped;
    if (isWithin(projectDir, abs) && !isWithin(path.join(projectDir, '.tree'), abs)) {
      return path.join(wsDir, path.relative(projectDir, abs));
    }
    if (!external) {
      // 方案根目錄也可能有自己的「_外部」，兩者不能共用工作區路徑。
      const paths = [...dirs, ...absPaths];
      let name = '_外部';
      let suffix = 1;
      while (fs.existsSync(path.join(projectDir, name)) || paths.some((p) => isWithin(path.join(projectDir, name), p))) {
        name = `_外部_${++suffix}`;
      }
      external = path.join(wsDir, name);
    }
    return path.join(external, `${++n}_${path.basename(abs)}`);
  }
  for (const dir of [...dirs].sort((a, b) => a.length - b.length)) {
    const ws = locate(dir);
    folders.set(norm(dir), ws);
    map.set(dir, ws);
  }
  for (const abs of absPaths) {
    if (!map.has(abs)) map.set(abs, locate(abs));
  }
  return map;
}

const SKIP_DIRS = new Set(['.tree', '.git', 'node_modules']);

// 重疊的範圍僅走訪一次。不跟隨符號連結，也不進入工作區本身所在的 .tree。
function walkDirs(dirs, onFile, onDir = () => {}, onSkip = () => {}, allow = () => true) {
  const seen = new Set();
  function walk(dir, root) {
    const key = norm(dir);
    if (seen.has(key) || !allow(dir)) return;
    seen.add(key);
    if (SKIP_DIRS.has(path.basename(key)) || backups.inBackup(dir)) return onSkip(dir);
    onDir(dir, root);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, root);
      else if (e.isFile()) { if (allow(p)) onFile(p, root); }
      else onSkip(p);
    }
  }
  for (const dir of dirs) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir, dir);
  }
}

function sameFile(a, b) {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

// 把真實檔案複製進工作區（每次執行前都重抄，確保看到的是最新版）
// refs：參考檔，只放介面摘要（.summary.md）到 _參考摘要/，不放原始碼
function prepareWorkspace(projectDir, wsDir, readAbs, writeAbs, readDirs = [], writeDirs = [], refs = [], scope = {}) {
  fs.rmSync(wsDir, { recursive: true, force: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const listed = priv.load(projectDir);
  const dirs = [...new Set([...writeDirs, ...readDirs])];
  const files = new Set([...writeAbs, ...readAbs]);
  const layout = wsLayout(projectDir, wsDir, files, dirs);
  // 空分支的實體資料夾可能還不存在，仍要提供工作區位置。
  for (const dir of dirs) if (!backups.inBackup(dir)) fs.mkdirSync(layout.get(dir), { recursive: true });
  const toWs = (p, root) => path.join(layout.get(root), path.relative(root, p));
  walkDirs(dirs, (file, root) => {
    files.add(file);
    layout.set(file, toWs(file, root));
  }, (dir, root) => fs.mkdirSync(toWs(dir, root), { recursive: true }),
  undefined, (p) => allowedDir(p, dirs, scope) && !priv.isPrivate(projectDir, p, listed));
  const snapshot = new Map();
  for (const abs of files) {
    // 私人檔案不進工作區，AI 只拿得到提示裡的介面說明
    if (backups.inBackup(abs) || priv.isPrivate(projectDir, abs, listed)) continue;
    const ws = layout.get(abs);
    fs.mkdirSync(path.dirname(ws), { recursive: true });
    if (fs.existsSync(abs)) {
      fs.copyFileSync(abs, ws);
      snapshot.set(norm(ws), fs.readFileSync(ws));
    }
  }
  const refPaths = new Map();
  for (const ref of refs) {
    const ws = path.join(wsDir, '_參考摘要', keyOf(projectDir, ref.abs) + '.summary.md');
    fs.mkdirSync(path.dirname(ws), { recursive: true });
    fs.writeFileSync(ws, ref.text);
    snapshot.set(norm(ws), fs.readFileSync(ws));
    refPaths.set(ref.abs, ws);
  }
  return { layout, snapshot, refPaths };
}

// 隔離工作區中斷時只保存可寫差異，不寫回原檔。恢復必須重新符合當前權限及基準。
// 草稿含完整原始碼，放在方案資料夾外（TreeFlow 資料夾的 drafts），分享 .tree 時不會帶出去。
// 方案內只留檔名、大小與差異片段，方便人工核對。
function draftFolder(dir, id) {
  if (!/^T-\d+$/.test(id)) throw Error('交接卡號格式錯誤');
  const root = process.env.TREEFLOW_DRAFTS || path.join(require('os').tmpdir(), 'treeflow-drafts');
  const key = require('crypto').createHash('sha256').update(norm(path.resolve(dir))).digest('hex').slice(0, 16);
  return path.join(root, key, id);
}
function staging(dir, id) {
  return path.join(draftFolder(dir, id), 'draft.json');
}
function legacyStaging(dir, id) {
  return path.join(dir, '.tree', 'handoff', id, 'draft.json');
}
function summaryFile(dir, id) {
  return path.join(dir, '.tree', 'handoff', id, 'draft-summary.json');
}
function diffSnippet(before, after, max = 20) {
  const { redact } = require('./secrets');
  const old = new Set(String(before ?? '').split(/\r?\n/));
  const lines = String(after).split(/\r?\n/).filter(l => !old.has(l));
  const shown = lines.slice(0, max).map(l => '+ ' + redact(l).slice(0, 200));
  if (lines.length > max) shown.push('…另有 ' + (lines.length - max) + ' 行');
  return shown.join('\n');
}
function fingerprint(bytes) {
  return bytes == null ? null : require('crypto').createHash('sha256').update(bytes).digest('hex');
}
function resumeDraft(dir, id, wsDir, layout, snapshot, scope) {
  let file = staging(dir, id);
  if (!fs.existsSync(file)) file = legacyStaging(dir, id); // 舊版放在方案內，接手時照樣讀
  if (!fs.existsSync(file)) return [];
  const paths = new Map([...layout].map(([abs,ws]) => [norm(abs), ws]));
  const skipped = [];
  for (const { abs, base, data } of JSON.parse(fs.readFileSync(file, 'utf8'))) {
    const ws = mappedPath(abs, paths);
    if (!ws || !inScopeDir(wsDir, ws) || fingerprint(snapshot.get(norm(ws))) !== base ||
        !decide({ tool_name: 'Write', tool_input: { file_path: abs } }, scope).ok) {
      skipped.push(abs);
      continue;
    }
    fs.mkdirSync(path.dirname(ws), { recursive: true });
    fs.writeFileSync(ws, Buffer.from(data, 'base64'));
  }
  return skipped;
}
function settleWorkspace(dir, id, wsDir, layout, snapshot, scope, pause) {
  const file = staging(dir, id);
  const draft = pause ? [] : null;
  const result = collectWorkspace(wsDir, layout, snapshot, scope.write, scope.writeDirs, scope, draft);
  const legacy = legacyStaging(dir, id);
  if (draft) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    require('./context').atomic(file, draft);
    const paths = new Map([...layout].map(([abs, ws]) => [norm(abs), ws]));
    const summary = draft.map(d => {
      const after = Buffer.from(d.data, 'base64');
      const ws = mappedPath(d.abs, paths);
      const before = ws ? snapshot.get(norm(ws)) : null;
      return { file: path.relative(dir, d.abs).split(path.sep).join('/'), bytes: after.length,
        base: d.base, diff: isSecret(d.abs) ? '' : diffSnippet(before, after.toString('utf8')) };
    });
    fs.mkdirSync(path.dirname(summaryFile(dir, id)), { recursive: true });
    require('./context').atomic(summaryFile(dir, id), { cardId: id, time: new Date().toISOString(),
      note: '完整草稿存在 TreeFlow 資料夾，不在方案內', files: summary });
    // 舊版留在方案內的全文草稿，改存到方案外。
    if (fs.existsSync(legacy)) {
      fs.renameSync(legacy, path.join(path.dirname(file), 'legacy-' + require('crypto').randomUUID() + '.json'));
    }
    result.staged = draft.map(d => d.abs);
  } else {
    for (const old of [file, legacy]) {
      if (!fs.existsSync(old)) continue;
      fs.mkdirSync(draftFolder(dir, id), { recursive: true });
      fs.renameSync(old, path.join(draftFolder(dir, id), 'saved-' + require('crypto').randomUUID() + '.json'));
    }
    if (fs.existsSync(summaryFile(dir, id))) {
      fs.renameSync(summaryFile(dir, id), path.join(path.dirname(summaryFile(dir, id)), 'summary-done-' + Date.now() + '.json'));
    }
  }
  return result;
}

// 跑完後：可寫的檔案抄回原位；其他變動丟掉並回報
function collectWorkspace(wsDir, layout, snapshot, writeAbs, writeDirs = [], scope = {}, draft = null) {
  const writeSet = new Set(writeAbs.map(norm));
  const copied = [];
  const discarded = [];
  const wsToAbs = new Map([...layout].map(([abs, ws]) => [norm(ws), abs]));
  const discard = (f) => discarded.push(path.relative(wsDir, f));
  walkDirs([wsDir], (f) => {
    const before = snapshot.get(norm(f));
    if (before && before.equals(fs.readFileSync(f))) return;
    const abs = mappedPath(f, wsToAbs);
    if (!abs && scope.projectDir && scope.locked?.length) {
      // 超出範圍的檔案沒有映射，仍記下對方案內鎖定路徑的嘗試。
      const candidate = path.join(scope.projectDir, path.relative(wsDir, f));
      if (specLocked(scope, candidate)) (scope.violations ??= []).push(candidate);
      return discard(f);
    }
    if (abs && (specLocked(scope, abs) || blacklisted(scope, abs))) {
      (scope.violations ??= []).push(abs);
      return discard(f);
    }
    if (abs && scriptAllowed(scope, abs) && !backups.inBackup(abs) && (!scope.deny || !isSecret(abs)) &&
        (writeSet.has(norm(abs)) || allowedDir(abs, writeDirs, scope))) {
      if (draft) {
        draft.push({ abs, base: fingerprint(before), data: fs.readFileSync(f).toString('base64') });
        return;
      }
      // 僅回寫仍符合當輪基準的檔案，人類同時修改的內容優先。
      const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) return discard(f);
      if ((stat ? !before || !before.equals(fs.readFileSync(abs)) : before) && !sameFile(f, abs)) {
        (scope.conflicts ??= []).push(abs);
        return discard(f);
      }
      if (!fs.existsSync(abs) || !sameFile(f, abs)) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.copyFileSync(f, abs);
        copied.push(abs);
      }
    } else {
      discard(f);
    }
  }, undefined, discard);
  return { copied, discarded };
}

// 使用者自己的 Codex 設定可能掛了 MCP 伺服器與外掛，它們在沙箱外執行，會讓任務卡繞過隔離。
// 所以整份設定不載入，只帶回模型、推理強度與 Windows 沙箱，並關掉會連外或操作電腦的功能。
function isolationArgs(home = process.env.CODEX_HOME || path.join(require('os').homedir(), '.codex')) {
  let text = '';
  try { text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch {}
  const tables = text.split(/^[ \t]*(?=\[)/m);
  const value = (body, key) => new RegExp('^[ \\t]*' + key + '[ \\t]*=[ \\t]*"([\\w.:/-]+)"', 'm').exec(body || '')?.[1];
  const keep = {
    model: value(tables[0], 'model'),
    model_reasoning_effort: value(tables[0], 'model_reasoning_effort'),
    'windows.sandbox': value(tables.find((t) => /^\[windows\]/.test(t)), 'sandbox'),
    approval_policy: 'never',
    web_search: 'disabled',
  };
  const out = ['--ignore-user-config'];
  for (const [k, v] of Object.entries(keep)) if (v) out.push('-c', `${k}="${v}"`);
  for (const f of ['apps', 'plugins', 'multi_agent', 'image_generation', 'computer_use', 'browser_use']) out.push('--disable', f);
  return out;
}

// Windows 版 Codex 有時不在 PATH，而是裝在 %LOCALAPPDATA%\OpenAI\Codex\bin\<版本>\codex.exe
function findCodex(cmd) {
  if (cmd && cmd !== 'codex') {
    // 桌面版更新會更換版本目錄。自訂指令則照原設定使用。
    const base = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    if (!base || fs.existsSync(cmd) || path.dirname(path.dirname(cmd)).toLowerCase() !== base.toLowerCase()
      || path.basename(cmd).toLowerCase() !== 'codex.exe') return cmd;
  }
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return 'codex';
  const base = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
  try {
    const hits = fs
      .readdirSync(base)
      .map((d) => path.join(base, d, 'codex.exe'))
      .filter((f) => fs.existsSync(f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (hits.length) return hits[0];
  } catch {}
  return 'codex';
}

module.exports = { draftFolder, resumeDraft, settleWorkspace, findCodex, isolationArgs, runCodex, describeCodexEvent, wsLayout, walkDirs, prepareWorkspace, collectWorkspace };
