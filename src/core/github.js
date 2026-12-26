// 把每個成功更新的版本放上 GitHub，並從 GitHub 檢查更新。
// 每一版都標成測試版（pre-release）。只新增版本：不 force push、不刪舊版。上傳前掃描原始碼和 zip，發現個人資料或金鑰就停。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { openZip } = require('./unzip');
const { SECRET, EXCLUDE, exeOwner } = require('./pack');

const REPO = 'charlie103054-boop/treeflow';
const MANIFEST = 'treeflow-update.json';
const RETRY = 30 * 60 * 1000, SHOW_RETRY = 60 * 1000; // 展示很小，網路恢復後很快就能補傳
const sha = (type, data) => crypto.createHash(type).update(data).digest('hex');
const gitSha = data => crypto.createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
async function fileSha256(file) {
  const sum = crypto.createHash('sha256');
  for await (const part of fs.createReadStream(file)) sum.update(part);
  return sum.digest('hex');
}

// ---------- 白名單：只有 TreeFlow 自己的程式、腳本和說明；測試只留在本機 ----------
const ALLOW = /^(?:src\/.+\.(?:js|cjs|css|html|md|json|luau?|toml|py)|scripts\/[\w.-]+\.js|package\.json|package-lock\.json|README\.md)$/;
function sourceFiles(appRoot, devRoot) {
  const files = new Map(), skipped = [];
  const add = (root, rel) => {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) return;
    if (fs.lstatSync(file).isDirectory()) {
      for (const e of fs.readdirSync(file)) add(root, rel + '/' + e);
    } else if (ALLOW.test(rel) && !EXCLUDE.test(path.basename(rel)) && fs.lstatSync(file).isFile()) files.set(rel, fs.readFileSync(file));
    else skipped.push(rel);
  };
  // 程式碼取自已套用的正式版，腳本與說明取自開發資料夾
  for (const rel of ['src', 'package.json']) add(appRoot, rel);
  for (const rel of ['scripts', 'package-lock.json', 'README.md']) add(devRoot, rel);
  return { files, skipped };
}

// ---------- 展示資料夾：開發資料夾的「展示」對應 GitHub 的 demo/，只收網頁用的文字檔 ----------
const SHOW_DIR = '展示', SHOW = 'demo/';
const SHOW_OK = /\.(?:html|css|js|json|md|txt)$/i, SHOW_MAX = 5 * 1024 * 1024;
function showFiles(devRoot) {
  const files = new Map(), skipped = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name), name = rel + e.name;
      if (e.name.startsWith('.') || EXCLUDE.test(e.name) || !e.isDirectory() && !e.isFile()) skipped.push(name);
      else if (e.isDirectory()) walk(file, name + '/');
      else if (!SHOW_OK.test(e.name) || fs.statSync(file).size > SHOW_MAX) skipped.push(name);
      else files.set(SHOW + name, fs.readFileSync(file));
    }
  };
  const top = path.join(devRoot, SHOW_DIR);
  if (fs.existsSync(top) && fs.lstatSync(top).isDirectory()) walk(top, '');
  return { files, skipped };
}
// 檔名也要掃，方案名稱可能只出現在檔名裡
function scanShow(files, me) {
  const scan = scanner(me);
  return [...files].flatMap(([rel, data]) => [...new Set([...scan(rel, data), ...scan(rel + '.txt', Buffer.from(rel)).map(x => x.replace('.txt（', '（'))])]);
}
const setHash = files => sha('sha1', [...files].map(([p, d]) => p + ' ' + gitSha(d)).sort().join('\n'));

// ---------- 掃描 ----------
const EMAIL = /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const SAFE_EMAIL = /@(?:users\.noreply\.github\.com|(?:[\w-]+\.)*example\.(?:com|org|net))$/i;
const TOKEN = /github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}/;
const TEXT = /\.(?:js|cjs|mjs|json|md|txt|html|css|luau?|ya?ml|toml|py|ts|map)$|\/fake-[a-z]+$/i;
// me：這台電腦的個人字串。secrets 是已存的金鑰原文，只在記憶體裡比對。
// 各方案的 Roblox 遊戲、體驗和帳號編號：讀不懂的檔案就停，不當成沒有
function robloxIds(dirs = []) {
  const ids = new Set();
  const walk = dir => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const e of list) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) walk(file);
      else if (/\.jsonl?$/i.test(e.name))
        for (const m of fs.readFileSync(file, 'utf8').matchAll(/"(?:placeId|universeId|creatorId|userId|groupId)"\s*:\s*"?(\d{5,})/g)) ids.add(m[1]);
    }
  };
  for (const d of dirs) if (d) walk(path.join(d, '.tree', 'roblox'));
  return [...ids];
}
// 方案名稱、資料夾名、其他 GitHub 專案名：整串和拆開的每一段都比對，工具本身的名稱和一般用字除外
const COMMON = /^(?:treeflow|樹狀工作流|roblox|desktop|downloads|documents|projects?|project|新方案|新專案|未命名)$/i;
function planWords(names = []) {
  const long = w => /[^\x00-\x7f]/.test(w) ? w.length >= 3 : w.length >= 6;
  return [...new Set(names.filter(Boolean).flatMap(n => [n, ...n.split(/[\s_｜|()（）\-]+/)]).map(n => n.trim()).filter(n => long(n) && !COMMON.test(n)))];
}
// 這台電腦上其他方案連到的 GitHub 專案名
function repoNames(dirs = []) {
  return dirs.flatMap(d => {
    try { return [...fs.readFileSync(path.join(d, '.git', 'config'), 'utf8').matchAll(/url\s*=\s*\S*[/:]([^/\s]+?)(?:\.git)?\s*$/gm)].map(m => m[1]); } catch { return []; }
  });
}
function scanner(me = {}) {
  const ids = robloxIds(me.dirs), game = ids.length ? RegExp('(?<!\\d)(?:' + ids.join('|') + ')(?!\\d)') : null;
  const home = me.home ?? os.homedir(), user = me.user ?? os.userInfo().username;
  const paths = [home, ...(me.dirs || [])].filter(p => p && p.length > 4)
    .flatMap(p => [p, p.replace(/\\/g, '/'), p.replace(/\\/g, '\\\\')]);
  const name = user && user.length > 3 ? RegExp('(?<![A-Za-z])' + user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z])', 'i') : null;
  const plans = planWords([...(me.plans || []), ...repoNames(me.dirs)]).map(p => p.toLowerCase());
  const keys = (me.secrets || []).filter(s => s && s.length > 10);
  return (rel, data, own = true) => {
    const hit = [];
    if (keys.some(k => data.includes(k))) hit.push('含有已存的金鑰');
    if (paths.some(p => data.includes(p) || data.includes(Buffer.from(p, 'utf16le')))) hit.push('含有本機路徑');
    if (/(?:^|\/)TreeFlow\.exe$/i.test(rel)) {
      if (exeOwner(data)?.clean === false) hit.push('版權欄有個人名稱');
      if ([user, ...(me.plans || [])].some(p => p?.length > 3 && data.includes(Buffer.from(p, 'utf16le')))) hit.push('含有使用者或方案名稱');
    }
    if (own && (TEXT.test(rel) || !path.extname(rel))) {
      const text = data.toString('utf8');
      if (SECRET.test(text) || TOKEN.test(text)) hit.push('有像金鑰的字樣');
      if (name?.test(text)) hit.push('含有電腦使用者名稱');
      if ((text.match(EMAIL) || []).some(m => !SAFE_EMAIL.test(m))) hit.push('含有信箱');
      if (game?.test(text)) hit.push('含有你的 Roblox 編號');
      const low = text.toLowerCase();
      if (plans.some(p => low.includes(p))) hit.push('含有方案名稱');
    }
    return hit.map(why => rel + '（' + why + '）');
  };
}
function scanFiles(files, me) {
  const scan = scanner(me);
  return [...files].flatMap(([rel, data]) => ALLOW.test(rel) ? scan(rel, data) : [rel + '（不在允許清單）']);
}
async function scanZip(file, me) {
  const scan = scanner(me), zip = await openZip(file), problems = [];
  try {
    for (const e of zip.entries) {
      const vendor = !/(?:^|\/)resources\/app\/(?!node_modules\/)/.test(e.name);
      if (e.name.split('/').some(p => p === '.tree' || p === '.git') || !vendor && e.name.split('/').some(p => EXCLUDE.test(p))) {
        problems.push(e.name + '（不該出現的檔案）');
        continue;
      }
      problems.push(...scan(e.name, await zip.read(e), !vendor));
      await new Promise(setImmediate); // 不卡住畫面
    }
    return { problems, count: zip.entries.length };
  } finally { await zip.close(); }
}

// ---------- 更新內容 ----------
const AREAS = [[/^src\/renderer\/whale/, '背景'], [/^src\/renderer\//, '畫面'], [/^src\/core\/(?:chat|context)/, 'AI 對話'],
  [/^src\/core\/(?:quota|reserve|balance|usage)/, '額度'], [/^src\/core\/(?:roblox|rbxl|studio|playtest)/, 'Roblox'],
  [/^src\/core\/(?:github|update|pack|unzip|backups)/, '更新與打包'], [/^src\/core\/(?:cards|runner|auto|ideas|plan)/, '任務卡與派工'], [/^src\//, '核心']];
function firstSection(text) {
  return (/^## [^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(String(text).replace(/\r\n/g, '\n'))?.[1] || '').trim();
}
function notesFor(section, lastHash, changed) {
  if (section && sha('sha1', section) !== lastHash) return section;
  const areas = [...new Set(changed.map(f => AREAS.find(([re]) => re.test(f))?.[1]).filter(Boolean))];
  return areas.length ? '這版調整了：' + areas.join('、') + '。' : '例行更新。';
}

// ---------- GitHub ----------
function client({ token = '', fetch = globalThis.fetch, api = 'https://api.github.com', uploads = 'https://uploads.github.com', repo = REPO } = {}) {
  const root = api + '/repos/' + repo;
  async function call(method, url, { body, type, accept, ok = [] } = {}) {
    if (!url.startsWith(root + '/') && url !== root && url !== api + '/user' && !url.startsWith(uploads + '/repos/' + repo + '/')) throw Error('拒絕連到別的位置');
    let r;
    try {
      r = await fetch(url, { method, body: type ? body : body && JSON.stringify(body), headers: {
        Accept: accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'TreeFlow',
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': type || 'application/json' } : {}) } });
    } catch { throw Error('連不上 GitHub，請檢查網路'); }
    if (r.ok || ok.includes(r.status)) return r;
    let why = '';
    try { why = String((await r.json()).message || '').slice(0, 160); } catch {}
    const say = { 401: 'GitHub 登入失效，請重新連接', 403: 'GitHub 拒絕，權杖的權限可能不夠（需要 Contents 讀寫）', 404: token ? '找不到這個 GitHub 專案，請確認權杖有選到它' : '這個專案是私人的，請先連接 GitHub' }[r.status];
    throw Object.assign(Error((say || 'GitHub 回應 ' + r.status) + (why ? '：' + why : '')), { status: r.status });
  }
  const json = async (...a) => (await call(...a)).json();
  const readRef = async branch => {
    const r = await call('GET', root + '/git/ref/heads/' + branch, { ok: [404, 409] });
    return r.ok ? (await r.json()).object.sha : null;
  };
  const readTree = async head => {
    const base = await json('GET', root + '/git/commits/' + head);
    const t = await json('GET', root + '/git/trees/' + base.tree.sha + '?recursive=1');
    if (t.truncated) throw Error('GitHub 專案的檔案太多，讀不完整，先不更新');
    return t.tree.filter(x => x.type === 'blob');
  };
  // files 是這次負責的檔案，keep 是原樣留著的
  const push = async ({ me, who, head, files, changed, keep, message }) => {
    for (const p of changed) await call('POST', root + '/git/blobs', { body: { content: files.get(p).toString('base64'), encoding: 'base64' } });
    const tree = await json('POST', root + '/git/trees', { body: { tree: [...keep.map(({ path, mode, sha }) => ({ path, mode: mode || '100644', type: 'blob', sha })),
      ...[...files].map(([p, d]) => ({ path: p, mode: '100644', type: 'blob', sha: gitSha(d) }))] } });
    const commit = (await json('POST', root + '/git/commits', { body: { message, tree: tree.sha, parents: [head], author: who, committer: who } })).sha;
    await call('PATCH', root + '/git/refs/heads/' + me.branch, { body: { sha: commit, force: false } });
    return commit;
  };
  const author = me => ({ name: me.login, email: me.id + '+' + me.login + '@users.noreply.github.com' });
  return {
    // 只動 demo/，程式碼和版本都不碰
    async publishShow(files) {
      const me = await this.whoami(), head = await readRef(me.branch);
      if (!head) throw Error('GitHub 專案還沒有第一版，等 TreeFlow 上傳過再放展示');
      const blobs = await readTree(head), old = new Map(blobs.map(x => [x.path, x.sha]));
      const changed = [...files].filter(([p, d]) => old.get(p) !== gitSha(d)).map(([p]) => p);
      const removed = [...old.keys()].filter(p => p.startsWith(SHOW) && !files.has(p));
      if (changed.length || removed.length)
        await push({ me, who: author(me), head, files, changed, keep: blobs.filter(x => !x.path.startsWith(SHOW)), message: '更新展示' });
      return { changed: changed.length, removed: removed.length };
    },
    async whoami() {
      const r = await json('GET', root), u = await json('GET', api + '/user');
      if (r.full_name?.toLowerCase() !== repo.toLowerCase()) throw Error('連到的不是 TreeFlow 專案');
      if (r.permissions?.push === false) throw Error('這個權杖只能讀，請把 Contents 設成 Read and write');
      return { login: u.login, id: u.id, branch: r.default_branch || 'main', private: r.private };
    },
    async publish({ files, tag, title, notes, assets }) {
      const me = await this.whoami();
      const who = author(me);
      const releases = await json('GET', root + '/releases?per_page=100');
      let rel = releases.find(r => r.tag_name === tag);
      if (rel && !rel.draft) return { url: rel.html_url, already: true };
      let head = await readRef(me.branch);
      if (!head) { // 空專案要先有第一個檔案
        const first = files.get('README.md') ? 'README.md' : 'package.json';
        await call('PUT', root + '/contents/' + first, { body: { message: '第一版', content: files.get(first).toString('base64'), author: who, committer: who } });
        head = await readRef(me.branch);
        if (!head) throw Error('GitHub 專案還沒準備好，稍後再試');
      }
      const blobs = await readTree(head), old = new Map(blobs.map(x => [x.path, x.sha]));
      const changed = [...files].filter(([p, d]) => old.get(p) !== gitSha(d)).map(([p]) => p);
      const removed = [...old.keys()].filter(p => !files.has(p) && !p.startsWith(SHOW)); // 展示由 publishShow 管
      const text = typeof notes === 'function' ? notes([...changed, ...removed]) : notes;
      let commit = head;
      if (changed.length || removed.length)
        commit = await push({ me, who, head, files, changed, keep: blobs.filter(x => x.path.startsWith(SHOW)), message: title + '\n\n' + text });
      // 先開草稿，附件都到齊才公開成正式版本，別人不會抓到一半
      if (!rel) rel = await json('POST', root + '/releases', { body: { tag_name: tag, target_commitish: commit, name: title, body: text, draft: true, prerelease: true } });
      const up = String(rel.upload_url).replace(/\{.*$/, '');
      for (const a of assets) {
        const data = a.data || await fs.promises.readFile(a.file);
        const same = (rel.assets || []).find(x => x.name === a.name);
        if (same?.state === 'uploaded' && same.size === data.length) continue;
        if (same) await call('DELETE', root + '/releases/assets/' + same.id); // 只會是草稿裡傳到一半的附件
        await call('POST', up + '?name=' + encodeURIComponent(a.name), { body: data, type: 'application/octet-stream' });
      }
      const done = await json('PATCH', root + '/releases/' + rel.id, { body: { draft: false, prerelease: true } });
      return { url: done.html_url, changed: changed.length, removed: removed.length, notes: text };
    },
    async latest() {
      // 測試版不會出現在 /releases/latest，所以自己挑最新、已公開的那一個
      const rel = (await json('GET', root + '/releases?per_page=30')).filter(r => !r.draft && r.published_at)
        .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0];
      if (!rel) return null;
      const find = n => (rel.assets || []).find(a => a.name === n);
      const sheet = find(MANIFEST);
      if (!sheet) throw Error('最新版本沒有更新資訊，不能自動安裝');
      const m = JSON.parse(await (await call('GET', root + '/releases/assets/' + sheet.id, { accept: 'application/octet-stream' })).text());
      const zip = find(m.zip);
      if (m.repo !== repo || m.tag !== rel.tag_name || !/^[0-9a-f]{64}$/.test(m.sha256) || !zip || zip.size !== m.size || !Number.isFinite(Date.parse(m.time)))
        throw Error('最新版本的更新資訊對不上，不安裝');
      return { ...m, notes: rel.body || '', assetId: zip.id, digest: zip.digest || '' };
    },
    async download(rel, dest) {
      const r = await call('GET', root + '/releases/assets/' + rel.assetId, { accept: 'application/octet-stream' });
      try {
        await require('stream/promises').pipeline(require('stream').Readable.fromWeb(r.body), fs.createWriteStream(dest));
        const got = await fileSha256(dest);
        if (got !== rel.sha256 || rel.digest && rel.digest !== 'sha256:' + got) throw Error('下載的檔案核對不符，已丟棄，沒有更新');
      } catch (e) { fs.rmSync(dest, { force: true }); throw e; }
    },
  };
}

// 從 zip 取出程式碼放到暫存資料夾；之後走原本的套用、備份、退回流程
async function extractApp(zipFile, dest) {
  const zip = await openZip(zipFile);
  try {
    let n = 0;
    for (const e of zip.entries) {
      const rel = /^[^/]+\/resources\/app\/(src\/.+|package\.json|build\.json)$/.exec(e.name)?.[1];
      if (!rel) continue;
      const to = path.resolve(dest, rel);
      if (rel.split('/').includes('..') || !to.startsWith(path.resolve(dest) + path.sep)) throw Error('更新檔含有不正常的路徑，不安裝');
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, await zip.read(e));
      n++;
    }
    if (!fs.existsSync(path.join(dest, 'src/boot.js')) || !fs.existsSync(path.join(dest, 'package.json'))) throw Error('更新檔內容不完整，不安裝');
    return n;
  } finally { await zip.close(); }
}
function buildInfo(appRoot) {
  try { return JSON.parse(fs.readFileSync(path.join(appRoot, 'build.json'), 'utf8')); } catch { return null; }
}
// local：這份程式的 build.json。沒有版本資訊就不動，避免蓋掉比較新的本機版。
function canInstall(rel, local, { devRoot, electron = process.versions.electron } = {}) {
  if (devRoot) return { ok: false, why: '這台電腦從本機開發版自動更新，不用 GitHub 的版本' };
  if (!rel) return { ok: false, why: '還沒有發布任何版本' };
  if (!local?.time) return { ok: false, why: '看不出目前是哪一版，請下載完整的 zip' };
  if (!(Date.parse(rel.time) > Date.parse(local.time))) return { ok: false, why: '已經是最新版' };
  if (rel.electron && electron && rel.electron !== electron) return { ok: false, why: '這版換了底層程式，請下載完整的 zip' };
  return { ok: true };
}

// ---------- 上傳佇列：失敗不影響本機更新，稍後補傳 ----------
class Publisher {
  constructor({ dir, token, me = () => ({}), options = {} }) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.token = token;
    this.me = me;
    this.options = options;
    this.job = null;
  }
  state() {
    try { return { queue: [], ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch { return { enabled: true, queue: [] }; }
  }
  save(patch) {
    const next = { ...this.state(), ...patch };
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(next, null, 1));
    fs.renameSync(this.file + '.tmp', this.file);
    return next;
  }
  client() { return client({ ...this.options, token: this.token() }); }
  // 預演：列出會上傳什麼、掃描結果。不連網。
  async preview({ appRoot, devRoot, zip }) {
    const { files, skipped } = sourceFiles(appRoot, devRoot);
    const problems = scanFiles(files, this.me());
    let entries = 0;
    if (zip) { const r = await scanZip(zip, this.me()); problems.push(...r.problems); entries = r.count; }
    return { files: [...files].map(([name, d]) => ({ name, size: d.length })), skipped, problems, zipEntries: entries };
  }
  // 把這一版的原始碼留一份，開發資料夾後來再改也不影響
  enqueue({ appRoot, devRoot, zip, tag, time }) {
    const s = this.state();
    if (s.enabled === false || s.queue.some(q => q.tag === tag) || s.last?.tag === tag && s.last.ok) return false;
    const { files } = sourceFiles(appRoot, devRoot);
    const folder = path.join(this.dir, 'pending', tag);
    for (const [rel, data] of files) {
      fs.mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
      fs.writeFileSync(path.join(folder, rel), data);
    }
    // 被掃描擋下的那一版不再上傳，由新的一版取代
    const queue = s.last?.blocked ? s.queue.filter(q => q.tag !== s.last.tag) : s.queue;
    this.save({ queue: [...queue, { tag, time, zip, names: [...files.keys()] }] });
    return true;
  }
  flush() {
    this.job ||= this.run().finally(() => { this.job = null; });
    return this.job;
  }
  // 定時呼叫：兩次看到一樣的內容才傳，避免檔案還在複製。同樣內容傳過或被擋下就不重來。
  async show(devRoot, now = Date.now()) {
    const s = this.state();
    if (s.enabled === false || this.job || !this.token()) return null;
    const { files, skipped } = showFiles(devRoot);
    if (!files.size) { this.seen = ''; return null; } // 資料夾不見或清空時不動 GitHub，避免誤刪
    const hash = setHash(files), stable = this.seen === hash;
    this.seen = hash;
    const last = s.show;
    if (!stable || last?.hash === hash && (last.ok || last.blocked || now - Date.parse(last.at) < SHOW_RETRY)) return null;
    this.job = (async () => {
      const row = { hash, count: files.size, skipped: skipped.slice(0, 20), at: new Date(now).toISOString() };
      try {
        const problems = scanShow(files, this.me());
        if (problems.length) throw Object.assign(Error('發現不該公開的內容，沒有上傳：' + problems.slice(0, 5).join('、')), { blocked: true });
        await this.client().publishShow(files);
        return this.save({ show: { ...row, ok: true } }).show;
      } catch (e) { return this.save({ show: { ...row, ok: false, error: e.message, blocked: !!e.blocked } }).show; }
    })().finally(() => { this.job = null; });
    return this.job;
  }
  async run() {
    for (;;) {
      const s = this.state(), item = s.queue[0];
      if (s.enabled === false || !item) return s.last || null;
      try {
        const folder = path.join(this.dir, 'pending', item.tag);
        const files = new Map(item.names.map(n => [n, fs.readFileSync(path.join(folder, n))]));
        if (!fs.existsSync(item.zip)) { // 打包檔已被整理掉，這版沒辦法補傳，換下一版
          this.save({ queue: this.state().queue.filter(q => q.tag !== item.tag), last: { ok: false, tag: item.tag, error: '找不到這一版的 zip，跳過', at: new Date().toISOString() } });
          continue;
        }
        const problems = [...scanFiles(files, this.me()), ...(await scanZip(item.zip, this.me())).problems];
        if (problems.length) throw Object.assign(Error('發現不該公開的內容，已停止上傳：' + problems.slice(0, 5).join('、')), { blocked: true });
        const section = firstSection(files.get('src/pack/更新內容.md') || ''), name = path.basename(item.zip);
        const sheet = Buffer.from(JSON.stringify({ repo: this.options.repo || REPO, tag: item.tag, time: item.time, zip: name,
          size: fs.statSync(item.zip).size, sha256: await fileSha256(item.zip), electron: process.versions.electron || '' }, null, 1));
        const done = await this.client().publish({ files, tag: item.tag, title: 'TreeFlow ' + item.tag,
          notes: changed => {
            const text = notesFor(section, s.notesHash, changed), bad = scanner(this.me())('發布說明.md', Buffer.from('TreeFlow ' + item.tag + '\n' + text));
            if (bad.length) throw Object.assign(Error('發現不該公開的內容，已停止上傳：' + bad.join('、')), { blocked: true });
            return text;
          }, assets: [{ name, file: item.zip }, { name: MANIFEST, data: sheet }] });
        this.save({ queue: this.state().queue.filter(q => q.tag !== item.tag), notesHash: section ? sha('sha1', section) : s.notesHash,
          last: { ok: true, tag: item.tag, url: done.url, at: new Date().toISOString() } });
        fs.rmSync(folder, { recursive: true, force: true });
      } catch (e) {
        return this.save({ last: { ok: false, tag: item.tag, error: e.message, blocked: !!e.blocked, at: new Date().toISOString() } }).last;
      }
    }
  }
}

module.exports = { REPO, MANIFEST, RETRY, ALLOW, SHOW_DIR, sourceFiles, showFiles, scanShow, scanner, scanFiles, scanZip, notesFor, firstSection, client, extractApp, buildInfo, canInstall, Publisher };
