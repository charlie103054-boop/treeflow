'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { isWithin } = require('./guard');
const { compareRbxl } = require('./rbxl');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const tools = ['check', 'build', 'upload', 'publish'];
const limit = 20 * 1024 ** 2;
const read = fs.readFileSync;
const mkdir = dir => fs.mkdirSync(dir, { recursive: true });
const fail = msg => { throw Error(msg); };
function id(n) {
  if (!['string', 'number'].includes(typeof n) || !/^[1-9]\d*$/.test(String(n)) || !Number.isSafeInteger(Number(n))) fail('ID 必須是正整數');
  return Number(n);
}

// 接受 Place ID 或遊戲網址，並向 Roblox 公開介面查出所屬的 Universe ID（不需要金鑰）。
async function lookupPlace(input, fetch = globalThis.fetch) {
  const text = String(input ?? '').trim();
  const m = /^(\d+)$/.exec(text) || /^https:\/\/(?:www\.|web\.)?roblox\.com\/(?:[a-z-]+\/)?games\/(\d+)(?:[/?#]|$)/i.exec(text);
  if (!m) fail(text ? 'Place ID 只能是數字，或貼上遊戲網址' : '請填 Place ID');
  let placeId;
  try { placeId = id(m[1]); } catch { fail('Place ID 不正確，應為正整數'); }
  let data;
  try {
    const res = await fetch('https://apis.roblox.com/universes/v1/places/' + placeId + '/universe', { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw Error();
    data = await res.json();
  } catch { fail('無法向 Roblox 查詢這個場景，請確認網路後再試'); }
  if (!data.universeId) fail('Roblox 上找不到 Place ID ' + placeId + '，請確認有沒有填錯');
  return { placeId, universeId: id(data.universeId) };
}

function safe(root, rel) {
  let file = root;
  for (const part of rel.split('/')) {
    if (!part || /[\\:\x00-\x1f]|[. ]$/.test(part)) fail('非法路徑 ' + rel);
    file = path.join(file, part);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fail('拒絕符號連結 ' + rel);
  }
  return file;
}
const meta = (p, name) => safe(p.tree.dir, '.tree/roblox/' + name);
function load(p, name, fallback) {
  const file = meta(p, name + '.json');
  return fs.existsSync(file) ? JSON.parse(read(file)) : fallback;
}
function save(p, name, data) {
  const file = meta(p, name + '.json');
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: 'wx' });
  fs.renameSync(tmp, file);
}
function config(p) {
  return load(p, 'config', null);
}

async function runLune(script, jobDir, settings = {}) {
  if (!['check','extract','build'].includes(script)) fail('未知工具');
  const appRoot = path.resolve(__dirname, '../..');
  const dev = settings.devSourceDir || require('./update').guessDevRoot(appRoot) || appRoot;
  const exe = path.resolve(settings.lunePath || path.join(dev, '工具/lune/lune.exe'));
  if (sha(read(exe)) !== '78e4ad166e37f7997954403b0f84e521fa8bc2f20c3823e5f4c2ba67ce942a18') fail('Lune SHA-256 不符');
  const env = {};
  for (const k of ['SystemRoot','WINDIR','TEMP','TMP']) if (process.env[k]) env[k] = process.env[k];
  const file = script + '.luau';
  fs.copyFileSync(path.join(__dirname, '../roblox', file), path.join(jobDir, file), fs.constants.COPYFILE_EXCL);
  await new Promise((resolve, reject) => {
    const child = spawn(exe, ['run', file], { cwd: jobDir, env, windowsHide: true, timeout: 120000 });
    let error = '';
    child.stdout.resume();
    child.stderr.on('data', b => { error = (error + b).slice(-4000); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(Error(error || 'Lune 逾時或失敗')));
  });
}

async function job(p, script, base, input) {
  const root = meta(p, 'jobs');
  mkdir(root);
  const dir = fs.mkdtempSync(path.join(root, 'job-'));
  try {
    if (base) fs.writeFileSync(path.join(dir, 'base.rbxl'), base);
    if (input) fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify(input));
    await runLune(script, dir, p.runner.settings);
    const bytes = file => read(safe(dir, file));
    const json = file => JSON.parse(bytes(file));
    if (script === 'check') return json('errors.json');
    if (script === 'build') return bytes('out.rbxl');
    return { ...json('scripts.json'), ...json('structure.json'), loss: compareRbxl(base, bytes('roundtrip.rbxl')) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function encode(name) {
  if (!name) return '%EMPTY';
  const special = /^(init|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
  const end = Array.from(name.trimEnd()).length;
  return Array.from(name, (s, i) => {
    if (!(special && i === 0) && !/[.%<>:"/\\|?*\x00-\x1f\x7f]/.test(s) && !(s === ' ' && i >= end)) return s;
    return [...Buffer.from(s)].map(b => '%' + b.toString(16).toUpperCase().padStart(2,'0')).join('');
  }).join('');
}
const decode = s => s === '%EMPTY' ? '' : decodeURIComponent(s);
const suffix = { Script: '.server.lua', LocalScript: '.client.lua', ModuleScript: '.lua' };
function filename(s) {
  return 'src/' + s.path.map(encode).join('/') + (s.hasChildren ? '/init' : '') + suffix[s.className];
}
function parse(file) {
  const parts = file.split('/');
  if (parts.shift() !== 'src') fail('腳本必須在 src');
  const m = /^(.+?)(?:\.(server|client))?\.luau?$/.exec(parts.pop());
  if (!m) fail('非法腳本檔名 ' + file);
  if (m[1] !== 'init') parts.push(m[1]);
  if (parts.length < 2 || parts.some(s => encode(decode(s)) !== s)) fail('請用 %XX 編碼 ' + file);
  return { file, path: parts.map(decode), className: m[2] === 'server' ? 'Script' : m[2] ? 'LocalScript' : 'ModuleScript' };
}
function unique(rows) {
  const seen = new Map(), names = new Set();
  for (const row of rows) {
    const key = JSON.stringify(row.path);
    if (names.has(key)) fail('重複腳本 ' + key);
    names.add(key);
    let prefix = '';
    for (const part of row.file.split('/')) {
      prefix += '/' + part;
      const lower = prefix.toUpperCase();
      if (seen.has(lower) && seen.get(lower) !== prefix) fail('Windows 大小寫撞名 ' + prefix);
      seen.set(lower, prefix);
    }
  }
}

function local(p, include = () => true) {
  const rows = [];
  function walk(rel) {
    const dir = safe(p.tree.dir, rel);
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = rel + '/' + entry.name;
      const abs = safe(p.tree.dir, file);
      if (entry.isDirectory()) walk(file);
      else if (/\.luau?$/i.test(file) && include(abs)) rows.push({ ...parse(file), source: read(abs, 'utf8') });
    }
  }
  walk('src');
  unique(rows);
  return rows;
}

const lossHash = loss => sha(JSON.stringify([...loss].sort()));
const index = rows => new Map(rows.map(s => [JSON.stringify(s.path), s]));
const snapshot = rows => rows.map(({ path, className, source }) => ({ path, className, sha256:sha(source) }));
function idle(p) {
  if (p.runner.running.size || p.runner.queue.length) fail('請等任務卡結束');
}
function target(p) {
  const c = config(p);
  return c ? { placeId:c.placeId, universeId:c.universeId, name:c.name || '' } : load(p,'target',null);
}
async function setTarget(p, input, fetch) {
  const ids = await lookupPlace(input, fetch);
  if (target(p)) fail('已有目標場景');
  mkdir(meta(p,'jobs'));
  save(p,'target',{ ...ids, name:'' });
}
// 帶上 Roblox 自己說的原因；金鑰由上層統一遮蔽。
async function responseError(res, permission) {
  let said = '';
  try {
    const text = (await res.text()).slice(0, 2000);
    try {
      const j = JSON.parse(text), e = j.errors?.[0] || j.error || j;
      said = [e.code, e.message].filter(v => v != null && v !== '').join(' ');
    } catch { said = text.trim().startsWith('<') ? '' : text; }
  } catch {}
  const e = Error(res.status + ' ' + (messages[res.status] || '請求失敗或拒絕轉址') +
    ([401,403].includes(res.status) ? '（這一步需要 ' + permission + '）' : '') + (said ? '\nRoblox 回應：' + said.slice(0, 300) : ''));
  e.status = res.status;
  throw e;
}

const needed = [
  ['universe','publish','發布','universeId'], ['universe-places','write','上傳測試版','universeId'],
  ['asset','read','查最新版本','userId'], ['legacy-asset','manage','下載場景',null],
];
// 用官方 introspect 查這把金鑰實際有哪些權限，逐項指出缺什麼。結果不含金鑰。
async function checkKey(t, o) {
  const res = await (o.fetch || fetch)((o.baseUrl || 'https://apis.roblox.com') + '/api-keys/v1/introspect', {
    method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify({ apiKey:o.key }),
    redirect:'manual', signal:AbortSignal.timeout(20000) });
  if (!res.ok) await responseError(res, '有效的金鑰');
  const info = await res.json(), problems = [];
  if (info.enabled === false) problems.push('金鑰是停用狀態，請到 Roblox 金鑰頁面啟用');
  if (info.expired) problems.push('金鑰已過期，請重新產生');
  if (t.creatorId && info.authorizedUserId && String(t.creatorId) !== String(info.authorizedUserId))
    problems.push('這把金鑰是用另一個 Roblox 帳號建立的，請改用擁有遊戲的帳號建立');
  const scopes = Array.isArray(info.scopes) ? info.scopes : [];
  for (const [name, op, use, kind] of needed) {
    const hits = scopes.filter(s => s.name === name && s.operations?.includes(op));
    if (!hits.length) { problems.push('缺少 ' + name + ' 的 ' + op + ' 權限（' + use + '用）'); continue; }
    const want = kind === 'universeId' ? t.universeId : info.authorizedUserId;
    const ids = s => [s[kind + 's'], s[kind]].flat().filter(v => v != null).map(String);
    const limited = s => ['universeIds','universeId','userIds','userId','groupIds','groupId'].some(k => s[k] != null);
    if (kind && want && !hits.some(s => !limited(s) || ids(s).some(v => v === '*' || v === String(want))))
      problems.push(name + ' 的 ' + op + ' 沒有選到' + (kind === 'universeId' ? '這個遊戲' : '你自己的帳號') + '（' + use + '用）');
  }
  return { problems, scopes:scopes.map(s => s.name + ':' + (s.operations || []).join(',')) };
}
async function explain(p, t, o, e) {
  if (![401,403].includes(e.status)) return e.message;
  let text;
  const report = { time:new Date().toISOString(), error:redact(e.message, o.key) };
  try {
    Object.assign(report, await checkKey(t, o));
    text = report.problems.length ? '金鑰檢查結果：\n- ' + report.problems.join('\n- ')
      : '金鑰檢查結果：4 項權限都有，問題可能在 IP 限制，或金鑰不是用擁有遊戲的帳號建立的';
  } catch (x) { report.check = redact(x.message, o.key); text = '金鑰檢查失敗：' + x.message; }
  try { save(p, 'last-check', report); } catch {}
  return text + '\n' + e.message;
}
async function cloud(o, route, permission, signal = AbortSignal.timeout(120000)) {
  if (!o.key) fail('尚未設定金鑰');
  if (!/^[\x21-\x7e]+$/.test(o.key)) fail('金鑰格式錯誤');
  const res = await (o.fetch || fetch)((o.baseUrl || 'https://apis.roblox.com') + route,
    { headers:{ 'x-api-key':o.key }, redirect:'manual', signal });
  if (!res.ok) await responseError(res, permission);
  return res.json();
}
async function latest(place, o) {
  const result = await cloud(o, '/assets/v1/assets/' + id(place) + '/versions?maxPageSize=1', 'asset:read');
  const versions = result.assetVersions ?? result.versions;
  const v = Array.isArray(versions) && versions[0];
  return id(v?.revisionId ?? v?.versionNumber ?? v?.path?.match(/\/(\d+)$/)?.[1] ?? fail('無法判讀最新版本'));
}
async function download(place, revision, o) {
  const signal = AbortSignal.timeout(120000);
  const permission = 'legacy-asset:manage';
  const data = await cloud(o, '/asset-delivery-api/v1/assetId/' + id(place) + '/version/' + id(revision), permission, signal);
  let url;
  try { url = new URL(data.location); } catch { fail('無效的場景下載網址'); }
  if (url.username || url.password || url.href.includes(o.key) ||
      (!(url.protocol === 'https:' && /(^|\.)(rbxcdn|roblox)\.com$/.test(url.hostname)) &&
       url.origin !== o.allowedOrigin)) fail('拒絕不明下載來源');
  const res = await (o.fetch || fetch)(url.href, { redirect:'manual', signal });
  if (!res.ok) await responseError(res, permission);
  const max = 200 * 1024 ** 2;
  if (+res.headers?.get('content-length') > max) {
    await res.body?.cancel();
    fail('場景超過 200 MB');
  }
  if (!res.body) fail('下載內容不是二進位 Roblox 場景 (.rbxl)');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > max) fail('場景超過 200 MB');
    chunks.push(chunk);
  }
  let bytes = Buffer.concat(chunks);
  if (bytes[0] === 31 && bytes[1] === 139) {
    try { bytes = require('zlib').gunzipSync(bytes, { maxOutputLength:max }); }
    catch { fail('場景 gzip 損壞或超過 200 MB'); }
  }
  if (bytes.subarray(0,8).toString() !== '<roblox!') fail('下載內容不是二進位 Roblox 場景 (.rbxl)');
  return bytes;
}

// 所有替換先寫同目錄暫存檔，保留原檔直到整批完成。
function applyFiles(p, files) {
  const undo = [], garbage = [], backups = [];
  try {
    for (const [rel, content] of files) {
      const file = safe(p.tree.dir, rel);
      mkdir(path.dirname(file));
      const tmp = file + '.' + crypto.randomUUID();
      if (content != null) {
        garbage.push(tmp);
        fs.writeFileSync(tmp, content, { flag:'wx' });
      }
      if (fs.existsSync(file)) {
        if (!fs.statSync(file).isFile()) fail('路徑衝突 ' + rel);
        const backup = tmp + '.bak';
        fs.renameSync(file, backup);
        undo.push(() => fs.renameSync(backup, file));
        backups.push(backup);
      }
      if (content != null) {
        fs.renameSync(tmp, file);
        undo.push(() => fs.unlinkSync(file));
      }
    }
    garbage.push(...backups);
  } catch (e) {
    let rollback;
    for (const restore of undo.reverse()) {
      try { restore(); } catch (error) { rollback = error; }
    }
    if (rollback) fail('還原失敗，已保留備份：' + rollback.message);
    throw e;
  } finally {
    for (const file of garbage) try { fs.rmSync(file,{ force:true }); } catch {}
  }
}
async function extract(p, bytes) {
  const data = await job(p,'extract',bytes);
  if (data.duplicates.length) fail('同名物件造成重複路徑 ' + JSON.stringify(data.duplicates));
  const rows = Object.values(data.scripts).map(s => ({ ...s, file:filename(s) }));
  for (const s of rows) parse(s.file);
  unique(rows);
  return { ...data, rows };
}
async function importBase(p, base, options = {}) {
  const old = config(p), revision = options.revision;
  if (!Buffer.isBuffer(base) && !/\.rbxl$/i.test(base)) fail('只支援二進位 .rbxl');
  const bytes = Buffer.isBuffer(base) ? base : read(safe(p.tree.dir,base));
  const data = await extract(p,bytes);
  const rows = data.rows, incoming = index(rows);
  let synced = load(p,'synced',null);
  if (old && !synced) synced = { scripts:snapshot((await extract(p,read(safe(p.tree.dir,old.base)))).rows) };
  const before = index(old ? synced.scripts : []);
  const existing = local(p), here = index(existing);
  const changes = [], files = new Map();
  const same = (s,b) => s && b && s.className === b.className && sha(s.source) === b.sha256;
  for (const key of new Set([...incoming.keys(), ...before.keys()])) {
    const s = incoming.get(key), b = before.get(key), l = here.get(key);
    if (same(s,b)) continue;
    if (!old && l && (s.source !== l.source || s.className !== l.className)) fail('本地內容不同，已中止\n' + l.file);
    const kind = !s ? 'Studio 刪除' : !b ? 'Studio 新增' : same(l,b) ? 'Studio 改過' : '兩邊都改過';
    changes.push({ file:l?.file || s?.file || filename(b), kind });
    if (options.choice === 'studio' || (!l && !b)) {
      const file = l && l.className === s?.className ? l.file : s?.file;
      if (l && l.file !== file) files.set(l.file,null);
      if (s) files.set(file,s.source);
    }
  }
  idle(p);
  if (old && changes.length) {
    if (!['studio','local'].includes(options.choice) || options.choiceRevision !== revision)
      return { needsChoice:true, revision, changes };
    const current = await latest(old.placeId,options);
    if (current !== revision) return { stale:current };
    idle(p);
    if (JSON.stringify(local(p)) !== JSON.stringify(existing)) fail('本地腳本有變動，請重試');
    if (options.choice === 'studio') {
      for (const l of existing) {
        const abs = safe(p.tree.dir,l.file);
        if (files.has(l.file) && !p.tree.findFileByAbs(abs)) p.tree.addFile(old.branchId,abs);
      }
      await p.history.commitAll('採用 Studio 腳本前');
      idle(p);
    }
    if (JSON.stringify(local(p)) !== JSON.stringify(existing)) fail('本地腳本有變動，請重試');
  }
  unique([...existing.filter(s => !files.has(s.file)), ...[...files].filter(([,v]) => v != null).map(([f]) => parse(f))]);
  const prefix = '.tree/roblox/';
  if (revision) {
    base = prefix + 'bases/r' + revision + '.rbxl';
    files.set(base,bytes);
  }
  const json = (name,value) => files.set(prefix + name + '.json',JSON.stringify(value,null,2));
  files.set('遊戲結構.md', '# 遊戲結構（共 ' + data.total + '，最多列 5000）\n\n' +
    Object.values(data.objects).map(o => '- ' + o.className + ' ' + JSON.stringify(o.path)).join('\n'));
  json('map', rows.map(({ file,path,className }) => ({ file,path,className })));
  json('synced',{ revision, scripts:snapshot(rows) });
  const accepted = old?.acceptLoss && old.acceptLoss === old.hash ? lossHash(old.loss) : old?.acceptLoss;
  const bases = [...new Set([revision,...(old?.bases || [])])].filter(Number.isSafeInteger);
  for (const n of bases.slice(3)) files.set(prefix + 'bases/r' + n + '.rbxl',null);
  json('config',{ bases:bases.slice(0,3), universeId:id(options.universeId), placeId:id(options.placeId), name:options.name || '',
    base, baseRevision:revision, src:'src', branchId:old?.branchId, acceptLoss:accepted || null,
    hash:sha(bytes), loss:data.loss, syncedAt:new Date().toISOString() });
  mkdir(safe(p.tree.dir,'src'));
  applyFiles(p,files);
  return { revision, mapUpdated:!!old && !changes.length };
}
function sync(p,o,initial) {
  return exclusive(async () => {
    try {
      idle(p);
      const t = target(p);
      if (!t || !o.key) fail('請先設定遊戲網址與金鑰');
      if (initial && config(p)) return {};
      if (!initial && !config(p)) fail('尚未連接');
      let revision = await latest(t.placeId,o);
      const synced = load(p,'synced',null);
      idle(p);
      if (!initial && synced?.revision === revision) return { revision };
      if (!initial) {
        const own = releases(p).find(r => r.placeId === t.placeId &&
          r.actions.some(a => a.status === '成功' && a.revisionId === revision));
        if (own) {
          save(p,'synced',{ revision, scripts:releaseScripts(p,own) });
          return { revision };
        }
      }
      const bytes = await download(t.placeId,revision,o);
      const result = await importBase(p,bytes,{ ...o,...t,choiceRevision:o.revision,revision });
      if (!result.stale) return result;
      revision = result.stale;
      return await importBase(p,await download(t.placeId,revision,o),{ ...t,revision });
    } catch (e) { fail(redact(await explain(p,target(p),o,e),o.key)); }
  });
}

function authorize(p, tool) {
  const c = config(p);
  if (!c || !p.tree.toolAllowed(c.branchId, tool) ||
      p.tree.branchDir(c.branchId) !== safe(p.tree.dir, 'src')) fail('分支未開啟 ' + tool);
  const bytes = read(safe(p.tree.dir, c.base));
  if (sha(bytes) !== c.hash) fail('場景檔已變動，請重新同步');
  if (c.loss.length && c.acceptLoss !== lossHash(c.loss) && (c.baseRevision || c.acceptLoss !== c.hash))
    fail('有些進階設定，自動上傳時可能無法完整保留，請先確認遺失清單');
  return bytes;
}
async function checkSyntax(p, files) {
  let rows;
  if (Array.isArray(files) && typeof files[0] === 'string') {
    const selected = new Set(files.map(f => path.resolve(p.tree.dir, f)));
    rows = local(p, abs => selected.has(abs));
    if (rows.length !== selected.size) fail('檔案不在 src 或不存在');
  } else rows = typeof files === 'function' ? local(p, files) : files || local(p);
  if (!rows.length) return;
  const errors = await job(p, 'check', null, rows);
  if (errors.length) fail(errors.map(e => e.file + ':' + e.line + ' ' + e.message).join('\n'));
}
// 重新開啟方案時沒有活躍的請求，無法從本地推斷遠端是否已完成。
const releases = p => load(p, 'releases', []);
let busy = false, activeSeq, progress = '';
const studioBusy = 'Roblox 不讓存檔：這個場景可能正在 Studio 開著（Team Create 編輯中）。請關掉 Studio 裡的場景，等 1～2 分鐘再按一次上傳。';
async function exclusive(fn) {
  if (busy) fail('發版中，請稍候');
  busy = true;
  try { return await fn(); } finally { busy = false; activeSeq = undefined; progress = ''; }
}

async function previewBytes(p) {
  const base=authorize(p,'build'),set=local(p);
  const keys=new Set(set.map(s=>JSON.stringify(s.path)));
  const remove=load(p,'map').filter(s=>!keys.has(JSON.stringify(s.path)));
  return job(p,'build',base,{set,remove});
}
function buildRelease(p) {
  return exclusive(async () => {
    if (p.runner.running.size || p.runner.queue.length) fail('請等任務卡結束');
    const bytes = authorize(p, 'build');
    const branchId = config(p).branchId;
    const folders = p.tree.allBranches().filter(b => !p.tree.isInSubtree(branchId, b.id))
      .map(b => p.tree.branchDir(b.id)).filter(d => isWithin(path.join(p.tree.dir, 'src'), d));
    for (const file of p.tree.allFiles()) {
      const abs = p.tree.absPath(file);
      if (/\.luau?$/i.test(abs) && isWithin(path.join(p.tree.dir, 'src'), abs) &&
          !p.tree.isInSubtree(branchId, file.id)) fail('腳本已移出分支 ' + file.path);
    }
    if (folders.length) fail('資料夾已移出分支 ' + folders.join('、'));
    const rows = local(p);
    await checkSyntax(p, rows);
    await p.history.commitAll('Roblox 建置');
    const oid = await require('isomorphic-git').resolveRef({ fs, dir: p.history.dir, ref: 'HEAD' });
    if (JSON.stringify(rows) !== JSON.stringify(local(p))) fail('建置期間腳本有變動，請重試');
    const keys = new Set(rows.map(s => JSON.stringify(s.path)));
    const remove = load(p, 'map').filter(s => !keys.has(JSON.stringify(s.path)));
    const out = await job(p, 'build', bytes, { set: rows, remove });
    if (out.length > limit) fail('場景超過 20 MB');
    const list = releases(p);
    mkdir(meta(p, 'builds'));
    let version = (list.at(-1)?.version || 0) + 1;
    while (fs.existsSync(meta(p, 'builds/v' + version))) version++;
    const dir = meta(p, 'builds/v' + version);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'place.rbxl'), out);
    for (const s of rows) {
      const file = safe(dir, s.file);
      mkdir(path.dirname(file));
      fs.writeFileSync(file, s.source);
    }
    const record = { version, oid, scripts:snapshot(rows), time: new Date().toISOString(), sha256: sha(out), placeId: config(p).placeId, actions: [] };
    save(p, 'releases', [...list, record]);
    return record;
  });
}

function redact(value, key) {
  return key ? String(value).split(key).join('{{ROBLOX_API_KEY}}') : String(value);
}
const messages = { 401:'金鑰無效', 403:'金鑰權限不足', 404:'找不到場景或操作', 413:'檔案過大', 429:'請求過多，請稍後再試' };
function releaseScripts(p,record) {
  return record.scripts || snapshot(local({ tree:{ dir:meta(p,'builds/v' + id(record.version)) } }));
}
function upload(p, version, published, options) {
  return exclusive(async () => {
    authorize(p, published ? 'publish' : 'upload');
    const placeId = id(config(p).placeId);
    const list = releases(p);
    const record = list.find(r => r.version === id(version) && r.placeId === placeId);
    if (!record) fail('版本不存在');
    if (published && !record.actions.some(a => a.type === '測試版' && a.status === '成功')) fail('必須先成功上傳測試版');
    const file = read(meta(p, 'builds/v' + record.version + '/place.rbxl'));
    if (sha(file) !== record.sha256 || file.length > limit) fail('版本檔案已變動');
    const { key, baseUrl = 'https://apis.roblox.com', fetch = globalThis.fetch, timeout = 180000, interval = 1500, retryWaits = [30000,60000,120000] } = options;
    if (!key) fail('尚未設定金鑰');
    if (!/^[\x21-\x7e]+$/.test(key)) fail('金鑰格式錯誤');
    const asset = '/assets/' + placeId;
    let action, deadline, rejected = false;
    async function request(route, body) {
      const res = await fetch(baseUrl + '/assets/v1' + route, {
        method: body ? 'PATCH' : 'GET', headers: { 'x-api-key': key }, redirect: 'manual', body,
        signal: AbortSignal.timeout(deadline ? Math.max(1, deadline - Date.now()) : 180000),
      });
      if (!res.ok) {
        rejected = !!body && res.status < 500;
        try { await responseError(res, published ? 'universe:publish' : 'universe-places:write'); }
        catch (e) {
          if (body && (res.status === 409 || res.status === 429 || res.status >= 500)) e.retry = true;
          if (body && res.status === 409) e.message = studioBusy;
          throw e;
        }
      }
      return res.json();
    }
    try {
      const form = new FormData();
      form.append('request', JSON.stringify({ assetId: placeId, assetType: 'Place', published }));
      form.append('fileContent', new Blob([file], { type:'application/octet-stream' }), 'place.rbxl');
      const last = list.filter(r => r.placeId === placeId).flatMap(r => r.actions).sort((a,b) => a.seq - b.seq).at(-1);
      const test = record.actions.filter(a => a.type === '測試版' && a.status === '成功').at(-1);
      const currentRevision = await latest(placeId,options);
      if (!published && options.expectedRevision != null) {
        if (options.expectedRevision !== currentRevision) fail('Roblox 版本又變了，請重新按上傳');
      } else if ((!published || test.revisionId !== currentRevision) && options.confirmRevision !== currentRevision)
        return { needsConfirm:true, currentRevision };
      authorize(p, published ? 'publish' : 'upload');
      action = { type: published ? '發布' : '測試版', time: new Date().toISOString(), seq: (last?.seq || 0) + 1, status:'上傳中' };
      activeSeq = action.seq;
      record.actions.push(action);
      save(p, 'releases', list);
      const attempt = async () => {
        deadline = undefined;
        rejected = false;
        const op = await request(asset, form);
        if (!/^operations\/[\w-]+$/.test(op.path)) fail('無法取得操作編號');
        deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          const poll = await request('/' + op.path);
          if (Date.now() >= deadline) fail('輪詢逾時');
          if (poll.error) {
            rejected = true;
            if (/server is busy/i.test(poll.error.message)) throw Object.assign(Error(studioBusy), { retry:true });
            fail(poll.error.code + ' ' + poll.error.message);
          }
          if (poll.done === true) {
            if (poll.response?.isPublished !== published) fail('發布狀態不符');
            action.revisionId = id(poll.response.revisionId);
            action.status = '成功';
            const scripts = releaseScripts(p,record);
            save(p,'synced',{ revision:action.revisionId, scripts });
            return action;
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(interval, Math.max(0, deadline - Date.now()))));
        }
        fail('輪詢逾時');
      };
      for (let n = 0; ; n++) {
        try { return await attempt(); } catch (e) {
          if (!e.retry || n >= retryWaits.length) throw e;
          progress = (e.message === studioBusy ? '場景可能正在 Studio 開著，請先關掉它。' : 'Roblox 忙碌。') +
            '等 ' + Math.round(retryWaits[n] / 1000) + ' 秒後第 ' + (n + 1) + ' 次重試…（最多 ' + retryWaits.length + ' 次）';
          await new Promise(resolve => setTimeout(resolve, retryWaits[n]));
          progress = '第 ' + (n + 1) + ' 次重試上傳中…';
          authorize(p, published ? 'publish' : 'upload');
          // 關 Studio 時可能會存出新版本，重試前一定要重查，不能蓋掉。
          if (await latest(placeId,options) !== currentRevision)
            fail('等待時 Roblox 上出現了新版本（可能是關閉 Studio 時存的），已停止以免蓋掉。請再按一次上傳。');
        }
      }
    } catch (e) {
      const error = redact(e.name === 'TimeoutError' ? '請求逾時' : await explain(p,target(p),{ ...options,baseUrl,fetch },e), key);
      if (action) Object.assign(action, { error, status: rejected ? '失敗' : '狀態不明' });
      fail(error);
    } finally {
      if (action) save(p, 'releases', list);
    }
  });
}

function status(p) {
  const list = releases(p);
  for (const r of list) for (const a of r.actions) {
    if (a.status === '上傳中' && (!activeSeq || a.seq !== activeSeq)) a.status = '狀態不明';
  }
  const c = config(p), synced = load(p,'synced',null);
  return { progress, config:c, target:target(p), revision:synced?.revision || c?.baseRevision,
    syncedAt:list.flatMap(r => r.actions).find(a => a.revisionId && a.revisionId === synced?.revision)?.time || c?.syncedAt,
    lossHash:c && lossHash(c.loss), releases:list };
}
module.exports = { previewBytes, checkKey, lookupPlace, tools, config, target, save, status, exclusive, busy: () => busy, runLune, importBase, setTarget, lossHash,
  connect:(p,o) => sync(p,o,true), syncBase:(p,o) => sync(p,o,false),
  checkSyntax, buildRelease, compareRbxl, encode, decode, filename, parse, redact, local,
  publish: (p,v,o) => upload(p,v,true,o), uploadTest: (p,v,o) => upload(p,v,false,o) };
