// Claude Code 的 PreToolUse 鉤子：每次 agent 要用工具前都會先跑這支程式。
// 可寫的檔案和資料夾也可讀，清單以外的操作一律擋下。
// 範圍檔的位置由環境變數 TREEFLOW_SCOPE 指定，agent 自己改不到。
// 這支程式不依賴任何套件，由 Electron 以 ELECTRON_RUN_AS_NODE=1 執行（或任何 node）。
'use strict';
const backups = require('./backups');
const priv = require('./private');

const fs = require('fs');
const path = require('path');

const SEARCH_TOOLS = new Set(['Glob', 'Grep', 'LS']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

function norm(p, base) {
  const r = path.resolve(base || '.', p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

// 以完整路徑段比對，避免把 helper2 當成 helper 的子目錄，也排除跨磁碟的路徑。
function isWithin(dir, target) {
  const rel = path.relative(dir, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function inScopeDir(dir, target) {
  if (!isWithin(dir, target)) return false;
  // 新檔案可能尚不存在，仍要檢查已存在的父目錄，避免經由連結跳出範圍。
  let current = dir;
  for (const part of path.relative(dir, target).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) return false;
  }
  return true;
}

// 機密與系統檔案：deny 開啟時，不論範圍清單怎麼寫都擋下。
const SECRET_SEGMENTS = new Set(['.tree', '.git', 'node_modules']);
const SECRET_FOLDERS = ['browser-chrome', 'chrome-profile', 'user data'];
const SECRET_NAMES = ['token', 'credential', 'cookie', 'password', 'secret'];

function isSecret(p, skipTree = false) {
  const parts = p.split(/[\\/]/).filter(Boolean).map((s) => s.toLowerCase());
  if (parts.some((s) => SECRET_SEGMENTS.has(s) && !(skipTree && s === '.tree'))) return true;
  if (parts.some((s) => SECRET_FOLDERS.some((f) => s.includes(f)))) return true;
  const name = parts[parts.length - 1] || '';
  return name === '.env' || name.startsWith('.env.') || SECRET_NAMES.some((n) => name.includes(n));
}

// 排除資料夾內，只有更深或同層的明列分支能重新開放權限。
function allowedDir(target, dirs = [], { excludeDirs = [], excludeFiles = [] } = {}) {
  const t = norm(target);
  const owners = dirs.filter((d) => inScopeDir(d, t));
  return owners.length > 0 && !excludeFiles.some((f) => norm(f) === t) &&
    !excludeDirs.some((e) => isWithin(e, t) && !owners.some((d) => isWithin(e, d)));
}

// 比對完整路徑及實體檔，避免透過連結、Windows 尾點或資料流繞過鎖定。
function lockMatcher(scope) {
  if (!scope.locked?.length) return () => false;
  const key = file => {
    const p = norm(file, scope.projectDir);
    if (process.platform !== 'win32') return p;
    const root = path.parse(p).root;
    return root + p.slice(root.length).replace(/:.*/, '').replace(/[. ]+(?=\\|$)/g, '');
  };
  const identity = file => {
    const stat = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
    return stat?.isFile() ? stat.dev + '/' + stat.ino : null;
  };
  // 一次同步掃描只建一次索引，不跨輪次快取檔案身分。
  const names = new Set(scope.locked.map(key));
  let ids;
  return target => {
    const dest = key(target);
    if (names.has(dest)) return true;
    ids ??= new Set([...names].map(identity).filter(Boolean));
    return ids.has(identity(dest));
  };
}

function specLocked(scope, target) {
  return lockMatcher(scope)(target);
}

function blacklisted(scope, target) {
  // 根目錄的可寫授權也不能改寫人類設定的整合指令。隔離工作區寫回時共用此檢查。
  if (scope.projectDir && /^project\.tree\.json(?:\.tmp)?[. ]*(?::.*)?$/i.test(path.relative(scope.projectDir, target))) return true;
  if (scope.projectDir && priv.isPrivate(scope.projectDir, target)) return true;
  if (!scope.blacklist?.length) return false;
  const rel = path.relative(scope.projectDir, target).replace(/\\/g, '/');
  return scope.blacklist.some(pattern => {
    const glob = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
    const source = glob.replace(/[.+^$(){}|[\]\\]/g, '\\$&')
      .replace(/\*\*\/|\*\*|\*|\?/g, token => ({
        '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]'
      })[token]);
    return new RegExp('^' + source + '$', process.platform === 'win32' ? 'i' : '')
      .test(glob.includes('/') ? rel : path.basename(rel));
  });
}

function scriptAllowed(scope, target) {
  return !scope.roblox || (/\.luau?$/i.test(target) && !path.relative(scope.projectDir, target).includes(':') &&
    isWithin(path.join(scope.projectDir, 'src'), target) && inScopeDir(scope.projectDir, target));
}

function decide(input, scope, locked = null) {
  const tool = input.tool_name;
  const ti = input.tool_input || {};
  const cwd = input.cwd || scope.projectDir;
  if (scope.images) {
    const file = ti.file_path;
    if (tool === 'Read' && typeof file === 'string' && scope.images.includes(file) &&
        fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && norm(fs.realpathSync(file)) === norm(file)) return { ok: true };
    return { ok: false, why: '只能讀取本輪驗收截圖' };
  }
  // 本卡渲染給 AI 看的圖（在 .tree 裡，平常不能讀）：只開放清單上的實體檔
  if (tool === 'Read' && scope.renderImages?.length && typeof ti.file_path === 'string') {
    const t = norm(ti.file_path, cwd);
    if (scope.renderImages.includes(t) && fs.lstatSync(t, { throwIfNoEntry: false })?.isFile() && norm(fs.realpathSync(t)) === t) return { ok: true };
  }
  const search = SEARCH_TOOLS.has(tool);
  const read = tool === 'Read' || search;
  if (!read && !WRITE_TOOLS.has(tool)) return { ok: false, why: `任務卡沒有開放 ${tool} 這個工具` };
  const target = search ? ti.path : ti.file_path || ti.notebook_path || ti.path;
  if (!target) return { ok: false, why: search ? '搜尋時必須指定路徑' : '必須指定檔案' };
  const t = norm(target, cwd);
  if (scope.deny && scope.projectDir && !isSecret(t)) {
    const hit = search ? priv.searchHit(scope.projectDir, t, tool === 'Grep' ? ti.glob : ti.pattern) : priv.privateItem(scope.projectDir, t);
    if (hit) return { ok: false, private: true, why: priv.denyText(scope.projectDir, hit.path, hit) +
      (search ? '搜尋請加副檔名篩選（' + (tool === 'Grep' ? 'glob' : 'pattern') + ' 用 **/*.py、**/*.js），或指定不含私人檔案的子資料夾。' : '') };
  }
  if (!read && (locked || lockMatcher(scope))(t)) return { ok: false, why: '規格已鎖定：' + target };
  if (!read && blacklisted(scope, t)) return { ok: false, why: '技能黑名單禁止寫入' };
  if (!read && !scriptAllowed(scope, t)) return { ok: false, why: 'Roblox 方案只能寫入 src 下的腳本' };
  if (backups.inBackup(t)) return { ok: false, why: '這是備份資料夾，不能讀寫' };
  if (tool === 'Glob' && ti.pattern && (path.isAbsolute(ti.pattern) || ti.pattern.split(/[\\/]/).includes('..'))) {
    return { ok: false, why: '搜尋模式不可使用絕對路徑或跳到上層資料夾' };
  }

  if (tool === 'Grep' || tool === 'Glob') {
    const child = path.join(t, backups.ROOT);
    const project = scope.projectDir && path.join(norm(scope.projectDir), backups.ROOT);
    const parts = (ti.pattern || '').split(/[\\/]/);
    const first = parts[0];
    const fixed = tool === 'Glob' && parts.length > 1 && first && first !== '.' &&
      first !== backups.ROOT && !/[*?[\]{}()!+@]/.test(first);
    const start = fixed ? path.join(t, first) : t;
    if ((!fixed && backups.isBackupDir(child)) ||
        (project && isWithin(start, project) && backups.isBackupDir(project))) {
      return { ok: false, why: '搜尋會掃到備份資料夾，請改為指定子資料夾（例如 src）' };
    }
  }
  // 根目錄分支也不能讓工具透過資料夾權限改寫鉤子本身的範圍檔。
  const internal = scope.projectDir && isWithin(path.join(scope.projectDir, '.tree'), t);
  // 方案 AI 專用：唯讀開放 .tree 內的卡片、紀錄、摘要等，其餘 .tree 內容與所有寫入仍擋下。
  if (scope.chatRead && scope.deny && read && scope.projectDir) {
    const root = norm(scope.projectDir);
    const tdir = path.join(root, '.tree');
    const okDirs = ['cards', 'logs', 'summaries', 'chat'].map((d) => path.join(tdir, d));
    const okFiles = [path.join(tdir, 'experience.jsonl'), path.join(root, 'project.tree.json')];
    const hit = okFiles.includes(t) || okDirs.some((d) => isWithin(d, t));
    if (hit) {
      if (!inScopeDir(root, t) || isSecret(t, true)) return { ok: false, why: '這是機密或系統檔案，不能讀寫' };
      return { ok: true };
    }
  }
  const allowed = (files = [], dirs = []) =>
    files.some((p) => norm(p) === t) || (!internal && allowedDir(t, dirs, scope));
  if (allowed(scope.write, scope.writeDirs) || (read && allowed(scope.read, scope.readDirs))) {
    if (tool === 'Grep') {
      const dirs = [...(scope.writeDirs || []), ...(scope.readDirs || [])];
      const excluded = [...(scope.excludeDirs || []), ...(scope.excludeFiles || [])];
      if (excluded.some((p) => isWithin(t, p) && !allowedDir(p, dirs, scope) &&
          ![...(scope.write || []), ...(scope.read || [])].some((f) => norm(f) === norm(p)))) {
        return { ok: false, why: '搜尋會讀到其他分支，請改為指定檔案或子資料夾' };
      }
    }
    // 範圍內的機密與系統檔案仍一律擋下；範圍外的路徑維持原本的清單訊息。
    if (scope.deny && isSecret(t)) return { ok: false, why: '這是機密或系統檔案，不能讀寫' };
    return { ok: true };
  }
  if (!internal && [...(scope.writeDirs || []), ...(read ? scope.readDirs || [] : [])].some((d) => inScopeDir(d, t))) {
    return { ok: false, why: '這個路徑屬於其他分支，不在這張卡的範圍' };
  }
  const list = read ? '「可讀」或「可寫」' : '「可寫」';
  return { ok: false, why: `這個路徑不在任務卡的${list}清單裡：${target}` };
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (raw += d));
  process.stdin.on('end', () => {
    let result;
    try {
      const scope = JSON.parse(fs.readFileSync(process.env.TREEFLOW_SCOPE, 'utf8'));
      result = decide(JSON.parse(raw), scope);
      if (result.why?.startsWith('規格已鎖定') && scope.lockLog) {
        fs.appendFileSync(scope.lockLog, JSON.stringify({ time: new Date().toISOString(), kind: 'blocked', text: result.why }) + '\n');
      }
    } catch (e) {
      result = { ok: false, why: `範圍檢查失敗，為安全起見擋下：${e.message}` };
    }
    if (result.ok) {
      process.exit(0);
    }
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: result.why,
        },
      })
    );
    process.exit(0);
  });
}

if (require.main === module) main();

module.exports = { decide, scriptAllowed, isWithin, inScopeDir, allowedDir, blacklisted, lockMatcher, specLocked, isSecret };
