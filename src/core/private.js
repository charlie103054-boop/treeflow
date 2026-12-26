// 私人檔案：自動判斷哪些檔案 AI 不能讀，並產生「介面說明」（欄位名稱＋使用它的函式，不含內容）。
// 只限制 TreeFlow 啟動的 AI；不搬動、不改名、不改權限，使用者和自己的程式照常讀寫。
// 鉤子（guard.js）也用這支程式，所以只能依賴 Node 內建模組。
'use strict';

const fs = require('fs');
const path = require('path');
const backups = require('./backups');

const FILE = 'private.json';
const LABEL = '私人檔案，AI 讀不到內容';
const MASK = '[私人內容已遮蔽]';
const MAX_WALK = 50000;
const MAX_DATA = 20 * 1024 * 1024;

const SKIP_DIRS = new Set(['.tree', '.git', 'node_modules', '__pycache__']);
const PROFILE_DIR = /browser-chrome|chrome-profile|user data/i;
const PERSONAL_DIR = /^(?:記憶庫|科目|小說|日記|私人|對話|對話紀錄|聊天紀錄|行事曆|private|diary|memories)(?:[_\s-]|$)/i;
const PRIVATE_NAME = /^(?:config\.json|links\.txt|\.env(?:\..*)?|id_rsa|id_ed25519|\.npmrc|\.netrc|\.pypirc)$|\.(?:pem|key|p12|pfx|ics|sqlite3?|db)$|token\.|credential|cookie|password|secret/i;
const PERSONAL_DATA = /^(?:memory|memories|diary|calendar|對話|聊天|記憶|日記|行事曆).*\.(?:jsonl?|txt|csv)$/i;
const PROGRAM_DATA = /^(?:package(?:-lock)?|tsconfig.*|jsconfig|project|project\.tree|default\.project|manifest|composer|\..*rc)\.json$/i;
const CODE = /\.(?:js|cjs|mjs|jsx|ts|tsx|py|lua|luau|go|c|h|cpp|hpp|cc|cs|java|kt|swift|rs|rb|php|sh|bat|cmd|ps1|html?|css|vue)$/i;
const DATA = /\.(?:jsonl?|txt|ini|cfg|conf|toml|ya?ml|xml|csv|tsv|log|old|bak|properties|md)$|^[^.]+$/i;
const PERSONAL_EXT = /\.(?:jsonl?|txt|csv)$/i;

// 真正的金鑰格式與私人行事曆網址
const STRONG = [
  /sk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/, /AIza[\w-]{35}/, /gh[pousr]_[A-Za-z0-9]{36}/, /github_pat_\w{30,}/,
  /xox[baprs]-[\w-]{20,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /eyJ[\w-]{15,}\.eyJ[\w-]{15,}\.[\w-]{15,}/,
  /(?:webcal|https?):\/\/[^\s"']*(?:caldav\.icloud\.com\/published|calendar\/ical\/)[^\s"']+/i,
];
const SECRET_KEY = /(?:api[_-]?key|access[_-]?key|private[_-]?key|key|token|secret|passw(?:or)?d|pwd|cookie|金鑰|密碼|權杖)$/i;
const KEYED = /["']?([\w\u4e00-\u9fff-]+)["']?\s*[:=：]\s*["']?([^\s"',;}]{12,})/g;
const PLACEHOLDER = /^(?:your|xxx|<|\$\{|example|changeme|process\.|os\.)/i;

const win = process.platform === 'win32';
const slash = p => p.split(path.sep).join('/');
const fold = p => win ? p.toLowerCase() : p;

// 去掉 Windows 會自動忽略的尾點、尾空白與資料流名稱
function clean(abs) {
  if (!win) return path.resolve(abs);
  const p = path.resolve(abs), root = path.parse(p).root;
  return root + p.slice(root.length).replace(/:.*/, '').replace(/[. ]+(?=\\|$)/g, '');
}
function relKey(dir, abs) {
  const rel = path.relative(path.resolve(dir), abs);
  return fold(slash(rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel));
}
const outside = (dir, abs) => {
  const rel = path.relative(path.resolve(dir), abs);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
};

// 檔案壞掉時直接丟錯：判斷不出來就當成不能讀，不能默默放行。
function load(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, '.tree', FILE), 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return { manual: {}, items: [] };
    throw Error('讀不到私人檔案清單：' + e.message);
  }
  let data;
  try { data = JSON.parse(text); } catch {}
  if (!data || typeof data.manual !== 'object' || !data.manual || !Array.isArray(data.items)) throw Error('私人檔案清單（.tree/' + FILE + '）壞掉了');
  return data;
}

function save(dir, data) {
  const file = path.join(dir, '.tree', FILE);
  const text = JSON.stringify(data, null, 1);
  try { if (fs.readFileSync(file, 'utf8') === text) return; } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function hasSecret(text, code) {
  if (STRONG.some(re => re.test(text))) return true;
  if (code) return false;
  for (const [, key, value] of text.matchAll(KEYED)) {
    if (SECRET_KEY.test(key) && /[A-Za-z]/.test(value) && /\d/.test(value) && !PLACEHOLDER.test(value)) return true;
  }
  return false;
}

function isChat(text) {
  const lines = text.split('\n').filter(l => l.trim()).slice(0, 5);
  return lines.length > 0 && lines.every(l => {
    try {
      const o = JSON.parse(l);
      return o && typeof o === 'object' && ('role' in o || 'who' in o || 'from' in o) && ['text', 'content', 'message'].some(k => k in o);
    } catch { return false; }
  });
}

const contentCache = new Map(); // 路徑 -> { stamp, reason }
// 依內容判斷；讀不到就算私人
function byContent(abs, stat) {
  const name = path.basename(abs);
  const code = CODE.test(name);
  if (!code && !DATA.test(name)) return null;
  if (code && /(?:^|[\\/])(?:tests?|fixtures?)[\\/]/i.test(abs)) return null;
  const stamp = stat.size + ':' + stat.mtimeMs;
  const old = contentCache.get(abs);
  if (old?.stamp === stamp) return old.reason;
  let reason = null;
  if (stat.size > MAX_DATA) reason = code ? null : '檔案太大，無法確認內容';
  else {
    try {
      const text = fs.readFileSync(abs, 'utf8');
      if (hasSecret(text, code)) reason = '內容有金鑰或私人連結';
      else if (/\.jsonl$/i.test(name) && isChat(text)) reason = '對話紀錄';
    } catch { return '讀不到內容，無法確認'; }
  }
  contentCache.set(abs, { stamp, reason });
  return reason;
}

function fileReason(abs, stat) {
  const name = path.basename(abs);
  if (PROGRAM_DATA.test(name)) return byContent(abs, stat);
  if (PRIVATE_NAME.test(name) && !CODE.test(name)) return '設定、金鑰或資料庫檔';
  if (PERSONAL_DATA.test(name)) return '個人紀錄';
  return byContent(abs, stat);
}

const lstat = p => fs.lstatSync(p, { throwIfNoEntry: false });

// 跟對話紀錄或個人資料庫放在一起的資料檔，也當成個人資料（方案最上層除外）
function besideChat(dir, abs) {
  const folder = path.dirname(abs), name = path.basename(abs);
  if (folder === path.resolve(dir) || !PERSONAL_EXT.test(name) || PROGRAM_DATA.test(name)) return false;
  return fs.readdirSync(folder, { withFileTypes: true }).some(e => {
    if (!e.isFile()) return false;
    if (/\.sqlite3?$/i.test(e.name)) return true;
    const p = path.join(folder, e.name);
    const s = /\.jsonl$/i.test(e.name) && lstat(p);
    return !!s && byContent(p, s) === '對話紀錄';
  });
}

function autoReason(dir, abs) {
  const stat = lstat(abs);
  if (stat?.isDirectory()) return PERSONAL_DIR.test(path.basename(abs)) ? '個人資料夾' : null;
  if (!stat?.isFile()) return null; // 還不存在的檔案沒有內容可外洩
  return fileReason(abs, stat) || (besideChat(dir, abs) ? '跟對話紀錄放在一起的資料' : null);
}

// 從檔案往上找：最近的一次手動設定優先，其次是自動判斷。
// 祖先資料夾本身是私人就整個算私人，除非底下有更近的手動解鎖。
function lookup(dir, target, data = load(dir)) {
  const root = path.resolve(dir);
  let abs = clean(target);
  for (;;) {
    const key = relKey(root, abs);
    if (Object.hasOwn(data.manual, key)) return data.manual[key] === 'lock' ? { path: key, reason: '你手動加鎖', manual: true } : null;
    const atRoot = fold(abs) === fold(root);
    if (!atRoot) {
      const reason = autoReason(root, abs);
      if (reason) return { path: key, reason };
    }
    const up = path.dirname(abs);
    if (atRoot || up === abs || outside(root, abs)) return null;
    abs = up;
  }
}

function privateItem(dir, abs, data) {
  const hit = lookup(dir, abs, data);
  if (hit) return hit;
  // 8.3 短檔名、連結：用實際路徑再查一次
  let real;
  try { real = fs.realpathSync.native(clean(abs)); } catch { return null; }
  if (fold(real) === fold(clean(abs))) return null;
  let realRoot = path.resolve(dir);
  try { realRoot = fs.realpathSync.native(realRoot); } catch {}
  const rel = path.relative(realRoot, real);
  return lookup(dir, outside(realRoot, real) ? real : path.join(path.resolve(dir), rel), data);
}
const isPrivate = (dir, abs, data) => !!privateItem(dir, abs, data);

// 走訪整個方案；遇到私人資料夾就記一筆、不再往下（底下有手動解鎖的除外）
function walk(dir, { onFile = () => {}, from = dir, data = load(dir) } = {}) {
  const root = path.resolve(dir);
  const items = [];
  let count = 0;
  const unlockedBelow = key => Object.entries(data.manual).some(([k, v]) => v === 'unlock' && k.startsWith(key + '/'));
  const add = (abs, folder, hit) => items.push({ path: slash(path.relative(root, abs)), dir: folder, reason: hit.reason, ...(hit.manual && { manual: true }) });
  function visit(folder) {
    for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
      const abs = path.join(folder, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name.toLowerCase()) || PROFILE_DIR.test(e.name) || backups.isBackupDir(abs)) continue;
        const hit = lookup(root, abs, data);
        if (hit && !unlockedBelow(relKey(root, abs))) { add(abs, true, hit); continue; }
        visit(abs);
      } else if (e.isFile()) {
        if (++count > MAX_WALK) throw Error('檔案太多，無法確認哪些是私人檔案');
        const hit = lookup(root, abs, data);
        if (hit) add(abs, false, hit); else onFile(abs);
      }
    }
  }
  const start = path.resolve(from);
  if (lstat(start)?.isDirectory()) visit(start);
  return items;
}

// 重新判斷並存檔；順便清掉以前替這些檔案產生的摘要和說明。
function scan(tree) {
  const dir = tree.dir;
  const data = load(dir);
  const items = walk(dir, { data });
  for (const f of tree.allFiles()) {
    const abs = tree.absPath(f);
    if (!outside(dir, abs)) continue;
    const hit = lookup(dir, abs, data);
    if (hit) items.push({ path: slash(abs), dir: false, reason: hit.reason, ...(hit.manual && { manual: true }) });
  }
  save(dir, { version: 1, manual: data.manual, items });
  maskCache.delete(path.resolve(dir));
  const summaries = path.join(dir, '.tree', 'summaries');
  for (const item of items) {
    if (path.isAbsolute(item.path)) continue;
    try { fs.rmSync(path.join(summaries, item.path + (item.dir ? '' : '.summary.md')), { recursive: true, force: true }); } catch {}
  }
  const locked = items.filter(i => !i.dir).length && tree.allFiles().filter(f => f.description && f.description !== LABEL);
  for (const f of locked || []) {
    const text = mask(dir, f.description);
    if (text !== f.description) tree.setDescription(f.id, isPrivate(dir, tree.absPath(f), data) ? LABEL : text);
  }
  return items;
}

// 只由介面呼叫。on：true 加鎖、false 解鎖、null 回到自動判斷
function setManual(tree, rel, on) {
  if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')) throw Error('路徑無效');
  const abs = clean(path.resolve(tree.dir, rel));
  if (outside(tree.dir, abs) ? !tree.findFileByAbs(abs) : relKey(tree.dir, abs) === '' || /^\.tree(?:\/|$)/i.test(relKey(tree.dir, abs))) throw Error('不能設定這個路徑');
  const data = load(tree.dir);
  const key = relKey(tree.dir, abs);
  if (on === null) delete data.manual[key]; else data.manual[key] = on ? 'lock' : 'unlock';
  save(tree.dir, data);
  return scan(tree);
}

// 給畫面用：上次判斷的結果＋手動解鎖過的
function list(dir) {
  try {
    const { items, manual } = load(dir);
    return { items, unlocked: Object.keys(manual).filter(k => manual[k] === 'unlock') };
  } catch (e) { return { items: [], unlocked: [], error: e.message }; }
}

// ---------- 介面說明 ----------
const FIELD = /^[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff-]{0,39}$/;
function fields(abs) {
  const name = path.basename(abs);
  const stat = lstat(abs);
  if (!stat?.isFile() || stat.size > 5 * 1024 * 1024) return [];
  const out = new Map(); // 欄位 -> 型別
  const ok = k => FIELD.test(k) && !hasSecret(k, true) && !(/\d/.test(k) && k.length > 24);
  const type = v => v === null ? 'null' : Array.isArray(v) ? '清單' : { string: '文字', number: '數字', boolean: '是否', object: '物件' }[typeof v];
  const take = (o, prefix, depth) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return take(o.find(x => x && typeof x === 'object'), prefix + '[].', depth);
    for (const [k, v] of Object.entries(o)) {
      if (!ok(k) || out.size >= 60) continue;
      out.set(prefix + k, type(v));
      if (v && typeof v === 'object' && depth < 2) take(v, prefix + k + (Array.isArray(v) ? '' : '.'), depth + 1);
    }
  };
  try {
    if (/\.json$/i.test(name)) take(JSON.parse(fs.readFileSync(abs, 'utf8')), '', 0);
    else if (/\.jsonl$/i.test(name)) take(JSON.parse(fs.readFileSync(abs, 'utf8').split('\n').find(l => l.trim()) || '{}'), '', 0);
    else if (/\.(?:ini|cfg|conf|toml|properties|env)$|^\.env/i.test(name)) {
      for (const m of fs.readFileSync(abs, 'utf8').matchAll(/^\s*([\w-]+)\s*=/gm)) if (ok(m[1]) && out.size < 60) out.set(m[1], '文字');
    }
  } catch {} // 格式錯誤就沒有欄位，錯誤訊息可能帶內容，不往外傳
  return [...out].map(([k, t]) => k + '（' + t + '）');
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FUNC = [
  /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(([^)]*)/, /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(([^)]*)/,
  /^(\s*)(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?\(?([^)=]*)\)?\s*=>/, /^(\s*)(?:local\s+)?function\s+([\w.:]+)\s*\(([^)]*)/,
];
const params = s => String(s || '').split(',').map(p => p.trim().split(/[=:\s]/)[0].replace(/[^\w$*.]/g, '')).filter(Boolean).join(', ');

// 找出哪些函式用到這個檔案：直接寫檔名，或用了指向它的常數
function users(sources, base) {
  const literal = new RegExp('["\'`/\\\\]' + escapeRe(base) + '["\'`/\\\\]', 'i');
  const out = [];
  for (const { rel, text } of sources) {
    if (!literal.test(text)) continue;
    const lines = text.split(/\r?\n/);
    const consts = [];
    for (const l of lines) {
      const m = literal.test(l) && /^(?:export\s+)?(?:const\s+|let\s+|var\s+|local\s+)?([A-Za-z_$][\w$]*)\s*=/.exec(l);
      if (m) consts.push(m[1]);
    }
    const used = l => literal.test(l) || consts.some(c => new RegExp('(?:^|[^\\w$.])' + escapeRe(c) + '(?![\\w$])').test(l));
    let fn = null;
    const seen = new Set();
    for (const l of lines) {
      const indent = l.length - l.trimStart().length;
      const m = FUNC.map(re => re.exec(l)).find(Boolean);
      if (m) fn = { indent: m[1].length, sig: m[2] + '(' + params(m[3]) + ')' };
      else if (fn && l.trim() && indent <= fn.indent && !/^\s*[)}\]]/.test(l)) fn = null;
      if (fn && used(l) && !seen.has(fn.sig)) seen.add(fn.sig);
    }
    if (seen.size) out.push({ file: rel, functions: [...seen].slice(0, 8) });
  }
  return out.slice(0, 8);
}

function sourcesOf(dir) {
  const out = [];
  walk(dir, { onFile(abs) {
    if (!CODE.test(abs) || /\.(?:css|bat|cmd)$/i.test(abs) || out.length >= 3000) return;
    const stat = lstat(abs);
    if (!stat || stat.size > 1024 * 1024) return;
    try { out.push({ rel: slash(path.relative(path.resolve(dir), abs)), text: fs.readFileSync(abs, 'utf8') }); } catch {}
  } });
  return out;
}

function interfaceOf(dir, target, sources) {
  const abs = clean(path.resolve(dir, target));
  const folder = lstat(abs)?.isDirectory() === true;
  return { path: relKey(dir, abs) && slash(outside(dir, abs) ? abs : path.relative(path.resolve(dir), abs)), dir: folder,
    fields: folder ? [] : fields(abs), users: users(sources || sourcesOf(dir), path.basename(abs)) };
}

function interfaceText(dir, target, sources) {
  const i = interfaceOf(dir, target, sources);
  return [`# ${path.basename(i.path)}（${LABEL}；以下是介面，不是內容）`,
    ...(i.dir ? ['類型：整個資料夾'] : []),
    ...(i.fields.length ? ['欄位：' + i.fields.join('、')] : []),
    i.users.length ? '要用它的資料，請呼叫：' : '程式裡沒有找到使用它的函式；需要時請開卡新增一個讀取函式，不要直接讀檔。',
    ...i.users.map(u => `- ${u.file}：${u.functions.join('、')}`)].join('\n') + '\n';
}

// 放進提示的簡短清單：只列有函式可以呼叫的
function brief(dir, limit = 3000) {
  const { items } = list(dir);
  if (!items.length) return '';
  const sources = sourcesOf(dir);
  const lines = ['【私人檔案】以下檔案你讀不到，也不要叫使用者貼內容。需要資料就呼叫列出的函式：'];
  for (const item of items) {
    const i = interfaceOf(dir, item.path, sources);
    if (!i.users.length) continue;
    const line = `- ${i.path}${i.dir ? '/' : ''}：${i.users.slice(0, 3).map(u => u.file + ' 的 ' + u.functions.slice(0, 4).join('、')).join('；')}` +
      (i.fields.length ? `（欄位：${i.fields.slice(0, 15).join('、')}）` : '');
    if (lines.join('\n').length + line.length > limit) { lines.push('- 其餘省略'); break; }
    lines.push(line);
  }
  return lines.length > 1 ? lines.join('\n') : lines[0].replace(/。.*/, '。') + '\n' + items.slice(0, 20).map(i => '- ' + i.path).join('\n');
}

function denyText(dir, target, item) {
  let hint = '';
  try {
    const i = interfaceOf(dir, target);
    if (i.users.length) hint = '需要它的資料請呼叫：' + i.users.slice(0, 4).map(u => u.file + ' 的 ' + u.functions.slice(0, 4).join('、')).join('；') + '。';
    if (i.fields.length) hint += '欄位：' + i.fields.slice(0, 20).join('、') + '。';
  } catch {}
  return `「${item.path}」是${LABEL}（${item.reason}）。` + (hint || '程式裡沒有找到使用它的函式。');
}

// 搜尋（Grep / Glob）會不會碰到私人檔案。只要副檔名篩選排除得掉就放行。
function searchHit(dir, start, pattern) {
  const data = load(dir);
  const self = privateItem(dir, start, data);
  if (self) return self;
  if (!lstat(clean(start))?.isDirectory()) return null;
  const items = walk(dir, { from: clean(start), data });
  const m = /(?:^|\/)\*\.(?:(\w+)|\{([\w,]+)\})$/.exec(String(pattern || '').replace(/\\/g, '/'));
  if (!m) return items[0] || null;
  const exts = (m[1] || m[2]).toLowerCase().split(',');
  const match = name => exts.some(e => name.toLowerCase().endsWith('.' + e));
  const contains = folder => fs.readdirSync(folder, { withFileTypes: true })
    .some(e => e.isDirectory() ? contains(path.join(folder, e.name)) : match(e.name));
  return items.find(i => i.dir ? contains(path.resolve(dir, i.path)) : match(i.path)) || null;
}

// ---------- 遮蔽：驗收輸出、紀錄、提示裡不能出現私人檔案的值 ----------
const maskCache = new Map(); // 方案 -> { at, values }
function secretValues(dir) {
  const root = path.resolve(dir);
  const old = maskCache.get(root);
  if (old && Date.now() - old.at < 2000) return old.values;
  const values = new Set();
  const isPath = v => /^(?:[A-Za-z]:[\\/]|\/|~|\.{1,2}[\\/])/.test(v);
  const add = (key, v) => {
    v = String(v).trim();
    const secret = SECRET_KEY.test(key) && v.length >= 6;
    if (!secret && (isPath(v) || v.length < 8 || !(/:\/\/|@/.test(v) || (/[^\x00-\x7f]/.test(v) && v.length >= 10) || (v.length >= 16 && /\d/.test(v) && /[A-Za-z]/.test(v) && !/\s/.test(v))))) return;
    values.add(v);
    const quoted = JSON.stringify(v).slice(1, -1);
    if (quoted !== v) values.add(quoted);
  };
  const leaves = (o, key) => {
    if (typeof o === 'string') { add(key, o); if (o.includes('\n')) o.split(/\r?\n/).forEach(l => add('', l)); }
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) leaves(v, Array.isArray(o) ? key : k);
  };
  for (const item of load(root).items) {
    if (item.dir) continue;
    const abs = path.resolve(root, item.path);
    const stat = lstat(abs);
    if (!stat?.isFile() || stat.size > 1024 * 1024 || !(DATA.test(abs) || /\.(?:env|pem|key|ics)|[\\/][^.\\/]+$/i.test(abs) || CODE.test(abs))) continue;
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    let parsed = false;
    try { if (/\.json$/i.test(abs)) { leaves(JSON.parse(text), ''); parsed = true; } } catch {}
    if (parsed) continue;
    for (const re of STRONG) for (const m of text.matchAll(new RegExp(re.source, re.flags + 'g'))) values.add(m[0]);
    for (const [, k, v] of text.matchAll(KEYED)) if (SECRET_KEY.test(k)) add(k, v);
    if (!CODE.test(abs)) for (const line of text.split(/\r?\n/)) {
      if (/\.jsonl$/i.test(abs)) { try { leaves(JSON.parse(line), ''); } catch {} }
      else { add('', line); for (const word of line.split(/[\s"'<>]+/)) add('', word); }
    }
  }
  const result = [...values].sort((a, b) => b.length - a.length);
  maskCache.set(root, { at: Date.now(), values: result });
  return result;
}

function mask(dir, text) {
  if (typeof text !== 'string' || !text) return text;
  let values;
  // 清單壞掉時鉤子會擋下所有讀取；這裡也不能把沒檢查過的文字送出去
  try { values = secretValues(dir); } catch { throw Error('私人檔案清單讀取失敗，為安全起見停止'); }
  for (const v of values) if (text.includes(v)) text = text.split(v).join(MASK);
  return text;
}

module.exports = { load, FILE, LABEL, MASK, scan, setManual, list, isPrivate, privateItem, interfaceOf, interfaceText, brief, denyText, searchHit, mask };
