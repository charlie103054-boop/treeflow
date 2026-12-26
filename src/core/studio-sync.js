// Studio 熱同步：Studio 開著這個場景時，透過 Roblox 官方 Studio MCP 把 TreeFlow 的腳本直接寫進 Studio。
// 只動 src 底下 TreeFlow 管的腳本；地圖、模型不碰；Studio 裡被改過的腳本不覆蓋，先停下讓人選。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createHash } = require('crypto');
const rb = require('./roblox');

const norm = s => String(s ?? '').replace(/\r\n/g, '\n');
const sha = s => createHash('sha256').update(norm(s)).digest('hex');
const key = p => JSON.stringify(p);
const stateFile = p => path.join(p.tree.dir, '.tree', 'roblox', 'studio.json');

function defaultCommand() {
  const dir = path.join(process.env.LOCALAPPDATA || '', 'Roblox');
  // 用完整路徑：有些環境（NoDefaultCurrentDirectoryInExePath）不會在目前資料夾找批次檔。
  const bat = path.join(dir, 'mcp.bat');
  return { file: 'cmd.exe', args: ['/d', '/c', bat], cwd: dir, exists: fs.existsSync(bat) };
}

// 最小的 MCP stdio 用戶端，只用 tools/call。
class StudioMcp {
  constructor(command = defaultCommand()) { this.command = command; this.id = 0; this.wait = new Map(); }
  async start() {
    if (!this.command.exists) throw Error('找不到 Roblox Studio MCP（%LOCALAPPDATA%\\Roblox\\mcp.bat），請確認 Studio 已更新');
    this.child = spawn(this.command.file, this.command.args, { cwd: this.command.cwd, windowsHide: true });
    let buf = '';
    this.child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { const m = JSON.parse(line); this.wait.get(m.id)?.(m); this.wait.delete(m.id); } catch {}
      }
    });
    this.child.on('exit', () => { for (const r of this.wait.values()) r({ error: { message: 'Studio MCP 已結束' } }); this.wait.clear(); });
    await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'treeflow', version: '1' } });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return this;
  }
  request(method, params, ms = 120000) {
    return new Promise((resolve, reject) => {
      const n = ++this.id;
      const timer = setTimeout(() => { this.wait.delete(n); reject(Error('Studio MCP 沒有回應')); }, ms);
      this.wait.set(n, m => { clearTimeout(timer); m.error ? reject(Error(m.error.message)) : resolve(m.result); });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
    });
  }
  async call(name, args) {
    const r = await this.request('tools/call', { name, arguments: args });
    const text = (r?.content || []).map(c => c.text || '').join('');
    if (r?.isError) throw Error(text || 'Studio 工具失敗');
    return text;
  }
  close() { try { this.child?.kill(); } catch {} }
}

async function findStudio(mcp, placeId) {
  const { studios = [] } = JSON.parse(await mcp.call('list_roblox_studios', {}));
  return studios.find(s => Number(s.placeId) === Number(placeId) && /^(Edit|Play)$/.test(s.mode)) || null;
}

function longString(text) {
  // 結尾的 ] 也可能和收尾符號接成 ]]，所以檢查第一個收尾符號是否剛好落在字串結尾。
  let n = 0;
  const close = () => ']' + '='.repeat(n) + ']';
  while ((text + close()).indexOf(close()) !== text.length) n++;
  const eq = '='.repeat(n);
  return '[' + eq + '[' + text + ']' + eq + ']';
}

// Studio MCP 的回傳大約 80 KB 就會被截斷，所以先問長度，再分段讀（每段不切開 UTF-8 字元）。
const READ_BUDGET = 40000;
const luau = async (mcp, studioId, code) =>
  JSON.parse(await mcp.call('execute_luau', { code, datamodel_type: 'Edit', studio_id: studioId, timeout: 60 }));

async function readScripts(mcp, studioId, paths) {
  const find = `local function find(p) local o=game:GetService(p[1]) for i=2,#p do o=o and o:FindFirstChild(p[i]) end
  if o and o:IsA("LuaSourceContainer") then return o end end`;
  const meta = await luau(mcp, studioId, `--META
local H=game:GetService("HttpService") ${find} local out={}
for _,p in H:JSONDecode(${longString(JSON.stringify(paths))}) do local o=find(p)
  table.insert(out,{exists=o~=nil,len=o and #o.Source or 0}) end
return H:JSONEncode(out)`);
  const out = paths.map((p, i) => ({ path: p, exists: !!meta[i]?.exists, source: '' }));
  const pos = meta.map(m => (m?.exists && m.len > 0 ? 1 : null));
  for (;;) {
    const batch = [];
    let budget = READ_BUDGET;
    for (let i = 0; i < paths.length && budget >= 16; i++) {
      if (pos[i] == null) continue;
      const n = Math.min(budget, meta[i].len - pos[i] + 1);
      batch.push({ i, path: paths[i], start: pos[i], n });
      budget -= n;
    }
    if (!batch.length) break;
    const res = await luau(mcp, studioId, `--SLICE
local H=game:GetService("HttpService") ${find} local out={}
for _,r in H:JSONDecode(${longString(JSON.stringify(batch))}) do
  local s=find(r.path).Source local a=r.start local b=math.min(#s,a+r.n-1)
  while b<#s and b>a do local c=string.byte(s,b+1) if c>=128 and c<192 then b-=1 else break end end
  table.insert(out,{i=r.i,piece=string.sub(s,a,b),next=b+1})
end
return H:JSONEncode(out)`);
    for (const r of res) {
      out[r.i].source += r.piece;
      pos[r.i] = r.next > meta[r.i].len ? null : r.next;
    }
  }
  return out;
}

async function writeScripts(mcp, studioId, rows) {
  const data = rows.map(r => ({ path: r.path, className: r.className, source: norm(r.source) }));
  const code = `local H=game:GetService("HttpService") local SES=game:GetService("ScriptEditorService")
local CHS=game:GetService("ChangeHistoryService") local rec=CHS:TryBeginRecording("TreeFlow 熱同步")
local done={}
for _,r in H:JSONDecode(${longString(JSON.stringify(data))}) do
  local o=game:GetService(r.path[1])
  for i=2,#r.path-1 do local n=o:FindFirstChild(r.path[i]) if not n then n=Instance.new("Folder") n.Name=r.path[i] n.Parent=o end o=n end
  local s=o:FindFirstChild(r.path[#r.path])
  if not s then s=Instance.new(r.className) s.Name=r.path[#r.path] s.Parent=o end
  local src=r.source
  local ok=pcall(function() SES:UpdateSourceAsync(s,function() return src end) end)
  if not ok then s.Source=src end
  table.insert(done,table.concat(r.path,"/"))
end
if rec then CHS:FinishRecording(rec,Enum.FinishRecordingOperation.Commit) end
return H:JSONEncode(done)`;
  return JSON.parse(await mcp.call('execute_luau', { code, datamodel_type: 'Edit', studio_id: studioId, timeout: 120 }));
}

// 上次同步時兩邊一致的內容。沒有紀錄時用最後一次成功上傳的建置檔。
function baseline(p) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(p), 'utf8'));
    return new Map(s.scripts.map(r => [key(r.path), r.sha256]));
  } catch {}
  const dir = path.join(p.tree.dir, '.tree', 'roblox', 'builds');
  const releases = (() => { try { return JSON.parse(fs.readFileSync(path.join(p.tree.dir, '.tree', 'roblox', 'releases.json'), 'utf8')); } catch { return []; } })();
  const last = releases.filter(r => r.actions?.some(a => a.status === '成功')).at(-1);
  if (!last || !fs.existsSync(path.join(dir, 'v' + last.version))) return new Map();
  const rows = rb.local({ tree: { dir: path.join(dir, 'v' + last.version) } });
  return new Map(rows.map(r => [key(r.path), sha(r.source)]));
}

function saveBaseline(p, rows, studio) {
  fs.mkdirSync(path.dirname(stateFile(p)), { recursive: true });
  fs.writeFileSync(stateFile(p), JSON.stringify({ time: new Date().toISOString(), studio,
    scripts: rows.map(r => ({ path: r.path, sha256: sha(r.source) })) }, null, 2));
}

// choice：'local' 用 TreeFlow 的蓋過 Studio；'studio' 把 Studio 的拉回本地（之後由版本紀錄保存）。
async function hotSync(p, { mcp, choice } = {}) {
  const c = rb.config(p);
  if (!c) throw Error('這個方案還沒連接 Roblox 場景');
  if (p.runner.running.size || p.runner.queue.length) throw Error('請等任務卡結束');
  const own = !mcp;
  mcp ||= await new StudioMcp().start();
  try {
    const studio = await findStudio(mcp, c.placeId);
    if (!studio) return { offline: true };
    const local = rb.local(p);
    const base = baseline(p);
    const remote = new Map((await readScripts(mcp, studio.id, local.map(r => r.path))).map(r => [key(r.path), r]));
    const changes = [], conflicts = [];
    for (const row of local) {
      const r = remote.get(key(row.path));
      if (r?.exists && norm(r.source) === norm(row.source)) continue;
      const known = base.get(key(row.path));
      if (r?.exists && sha(r.source) !== known) conflicts.push({ row, studio: r.source });
      else changes.push(row);
    }
    if (conflicts.length && !['local', 'studio'].includes(choice))
      return { needsChoice: true, studio: studio.name, conflicts: conflicts.map(x => x.row.file), changes: changes.map(r => r.file) };
    const pulled = [];
    if (choice === 'studio') {
      for (const { row, studio: source } of conflicts) {
        fs.writeFileSync(path.join(p.tree.dir, row.file), source);
        pulled.push(row.file);
        row.source = source;
      }
    } else changes.push(...conflicts.map(x => x.row));
    const updated = changes.length ? await writeScripts(mcp, studio.id, changes) : [];
    saveBaseline(p, local, studio.name);
    if (pulled.length) await p.history?.commitAll?.('從 Studio 拉回腳本', { by: '人類' });
    return { studio: studio.name, mode: studio.mode, updated: changes.map(r => r.file), written: updated.length, pulled };
  } finally {
    if (own) mcp.close();
  }
}

module.exports = { StudioMcp, defaultCommand, findStudio, readScripts, writeScripts, hotSync, baseline, longString, sha };

// Studio 試玩檢查：只在 Studio 是編輯模式（沒有人在試玩）時做。
// 開始試玩幾秒、跑 ServerScriptService.TreeFlowSelfTest（有的話）、讀輸出視窗的錯誤，最後一定停止試玩。
const ERROR_LINE = /(error|錯誤|stack begin|attempt to|infinite yield|is not a valid member|failed|exception)/i;
async function smoke(mcp, studio, { seconds = 10, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (studio.mode !== 'Edit') return { skipped: '有人在試玩，先不自動試玩' };
  const marker = '[TreeFlow] 試玩檢查 ' + Date.now();
  await mcp.call('execute_luau', { code: 'print(' + JSON.stringify(marker) + ')', datamodel_type: 'Edit', studio_id: studio.id, timeout: 30 });
  await mcp.call('start_stop_play', { is_start: true, studio_id: studio.id });
  let selfTest = null, clientTest = null, output = '';
  try {
    await sleep(seconds * 1000);
    try {
      const raw = await mcp.call('execute_luau', { datamodel_type: 'Server', studio_id: studio.id, timeout: 120, code:
        `local m=game:GetService("ServerScriptService"):FindFirstChild("TreeFlowSelfTest")
if not m then return "null" end
local ok,res=pcall(function() return require(m).run() end)
return game:GetService("HttpService"):JSONEncode({ok=ok and (type(res)~="table" or res.ok~=false),result=ok and res or tostring(res)})` });
      selfTest = JSON.parse(raw);
    } catch (e) { selfTest = { ok: false, result: '無法執行自我測試：' + e.message }; }
    // 玩家端流程測試（有的話）：用真的 Remote 走一遍可玩的那一輪
    try {
      const raw = await mcp.call('execute_luau', { datamodel_type: 'Client', studio_id: studio.id, timeout: 600, code:
        `local ps=game:GetService("Players").LocalPlayer:WaitForChild("PlayerScripts")
local m=ps:WaitForChild("TreeFlowClientTest",5)
if not m then return "null" end
local ok,res=pcall(function() return require(m).run() end)
return game:GetService("HttpService"):JSONEncode({ok=ok and (type(res)~="table" or res.ok~=false),result=ok and res or tostring(res)})` });
      clientTest = JSON.parse(raw);
    } catch (e) { clientTest = { ok: false, result: '無法執行玩家端測試：' + e.message }; }
    output = await mcp.call('get_console_output', { studio_id: studio.id });
  } finally {
    await mcp.call('start_stop_play', { is_start: false, studio_id: studio.id }).catch(() => {});
  }
  const after = output.slice(output.lastIndexOf(marker) + marker.length);
  const errors = after.split(/\r?\n/).map(l => l.trim()).filter(l => l && ERROR_LINE.test(l) && !l.startsWith('[TreeFlow]')).slice(0, 20);
  return { errors, selfTest, clientTest, ok: !errors.length && selfTest?.ok !== false && clientTest?.ok !== false };
}

module.exports.smoke = smoke;
