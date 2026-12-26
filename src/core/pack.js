// 每次自動更新成功後，把正式版打包成一份可以給別人用的 zip。
// 規則和手動打包一樣：不放任何機密、使用者資料或方案資料；發現可疑內容就中止這份並記錄。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

// 不打包的檔名或資料夾（設定和登入資料本來就在 %APPDATA%，不在程式資料夾；這裡多一層保險）
const EXCLUDE = /^(\.tree|\.git|secrets?\.json|Local State|.*\.env|update-hold|update-pending\.json|drafts|.*\.log)$/i;
// 看起來像金鑰或權杖的字樣
const SECRET = /sk-ant-[a-z]{2,4}\d{0,2}-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|AIza[0-9A-Za-z_-]{30,}|ghp_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const TEXT = /\.(js|cjs|mjs|json|md|txt|html|css|luau?|yaml|yml)$/i;

// 檢查程式資料夾（不含 node_modules）裡有沒有機密或寫死的使用者路徑
function scan(appRoot) {
  const problems = [];
  const home = os.homedir();
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(appRoot, p);
      if (e.isDirectory()) { if (e.name !== 'node_modules') { if (EXCLUDE.test(e.name)) problems.push(rel + '（不該出現的資料夾）'); else walk(p); } continue; }
      if (EXCLUDE.test(e.name)) { problems.push(rel + '（不該出現的檔案）'); continue; }
      if (!TEXT.test(e.name) || fs.statSync(p).size > 2 * 1024 * 1024) continue;
      const text = fs.readFileSync(p, 'utf8');
      if (SECRET.test(text)) problems.push(rel + '（有像金鑰的字樣）');
      else if (home && home.length > 4 && text.includes(home)) problems.push(rel + '（寫死了使用者資料夾路徑）');
    }
  };
  walk(appRoot);
  return problems;
}

function copyClean(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (EXCLUDE.test(e.name)) continue;
    const a = path.join(src, e.name), b = path.join(dest, e.name);
    if (e.isDirectory()) copyClean(a, b);
    else if (e.isFile()) fs.copyFileSync(a, b);
  }
}

const pad = n => String(n).padStart(2, '0');
function fileName(now, version) {
  const d = new Date(now);
  return 'TreeFlow-' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()) + (version ? '-v' + version : '') + '.zip';
}
function uniquePath(dir, name) {
  let p = path.join(dir, name);
  for (let i = 2; fs.existsSync(p); i++) p = path.join(dir, name.replace(/\.zip$/, '_' + i + '.zip'));
  return p;
}

// 用 PowerShell 壓縮（Windows 內建），在背景跑
function zipWithPowerShell(folder, out) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const q = s => "'" + String(s).replace(/'/g, "''") + "'";
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Compress-Archive -Path ${q(folder)} -DestinationPath ${q(out)} -CompressionLevel Optimal`], { windowsHide: true });
    let err = '';
    ps.stderr.on('data', d => { err += d; });
    ps.on('error', reject);
    ps.on('close', code => code === 0 ? resolve() : reject(Error('壓縮失敗：' + err.slice(-300))));
  });
}

function record(outDir, row) {
  try { fs.mkdirSync(outDir, { recursive: true }); fs.appendFileSync(path.join(outDir, '打包紀錄.jsonl'), JSON.stringify(row) + '\n'); } catch {}
}

// 只刪我們自己產生的 TreeFlow-*.zip，保留最新 keep 份；keep 為 0 表示全部保留
// 執行檔屬性裡的版權名稱（UTF-16）。發出去的那份換成同長度的中性文字，不帶個人名稱。
function exeOwner(data) {
  const key = Buffer.from('LegalCopyright\0', 'utf16le'), found = data.indexOf(key);
  if (found < 0) return null;
  let at = found + key.length, end;
  while (at + 1 < data.length && at < found + key.length + 4 && !data.readUInt16LE(at)) at += 2;
  for (end = at; end + 1 < data.length && data.readUInt16LE(end); end += 2);
  const neutral = 'TreeFlow'.padEnd((end - at) / 2).slice(0, (end - at) / 2);
  return { at, neutral, clean: data.toString('utf16le', at, end) === neutral };
}
function cleanExe(file) {
  if (!fs.existsSync(file)) return;
  const data = fs.readFileSync(file), o = exeOwner(data);
  if (!o || o.clean) return;
  Buffer.from(o.neutral, 'utf16le').copy(data, o.at);
  fs.writeFileSync(file, data);
}

function prune(outDir, keep) {
  if (!(keep > 0)) return [];
  const zips = fs.readdirSync(outDir).filter(n => /^TreeFlow-\d{4}-\d{2}-\d{2}.*\.zip$/.test(n))
    .map(n => ({ n, t: fs.statSync(path.join(outDir, n)).mtimeMs })).sort((a, b) => b.t - a.t);
  const gone = zips.slice(keep).map(z => z.n);
  for (const n of gone) fs.unlinkSync(path.join(outDir, n));
  return gone;
}

// appRoot = …\TreeFlow-win32-x64\resources\app；整個程式資料夾在往上兩層
async function pack({ appRoot, outDir, keep = 0, now = Date.now(), zip = zipWithPowerShell, readme }) {
  const appDir = path.resolve(appRoot, '..', '..');
  const row = { time: new Date(now).toISOString(), ok: false };
  let stage = null;
  try {
    const problems = scan(appRoot);
    if (problems.length) throw Error('發現可能的機密，這份不打包：' + problems.slice(0, 5).join('、'));
    let version = '';
    try { version = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).version || ''; } catch {}
    fs.mkdirSync(outDir, { recursive: true });
    const out = uniquePath(outDir, fileName(now, version));
    stage = fs.mkdtempSync(path.join(os.tmpdir(), 'treeflow-pack-'));
    const folder = path.join(stage, 'TreeFlow');
    copyClean(appDir, folder);
    cleanExe(path.join(folder, 'TreeFlow.exe'));
    const guide = readme || path.join(appRoot, 'src', 'pack', '使用說明.md');
    if (fs.existsSync(guide)) fs.copyFileSync(guide, path.join(folder, '使用說明.md'));
    // 版本資訊只放進 zip，不放進開發資料夾，免得被當成有新版
    const d = new Date(now);
    row.tag = 'v' + (version || '0') + '-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
    const inner = path.join(folder, 'resources', 'app');
    if (fs.existsSync(inner)) fs.writeFileSync(path.join(inner, 'build.json'), JSON.stringify({ tag: row.tag, time: row.time }));
    await zip(folder, out);
    row.ok = true;
    row.file = out;
    row.size = fs.statSync(out).size;
    row.removed = prune(outDir, keep);
  } catch (e) {
    row.error = e.message;
  } finally {
    if (stage) try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    record(outDir, row);
  }
  return row;
}

module.exports = { pack, scan, prune, fileName, EXCLUDE, SECRET, exeOwner, cleanExe };
