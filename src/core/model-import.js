// 建模完成後自動匯入 Roblox：.blend → .glb → Open Cloud Assets API 上傳成 Model 資產 → Studio 開著就插入「TreeFlow匯入」資料夾。
// 只用 asset:read / asset:write，不碰發布、Robux、刪除、帳號管理。上傳的資產是永久的，所以同一個檔案（hash）只上傳一次。
// 金鑰只在記憶體裡傳給 Roblox，不寫入任何紀錄。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { childEnv } = require('./child-env');

const FOLDER = 'TreeFlow匯入';
const BASE = 'https://apis.roblox.com';
const cacheFile = dir => path.join(dir, '.tree', 'roblox', 'model-assets.json');
const pendingFile = dir => path.join(dir, '.tree', 'roblox', 'pending-models.json');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1)); };
const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const hide = (text, key) => (key ? String(text).split(key).join('＊＊＊') : String(text));

// Blender：套用修改器後匯出 GLB，回報三角形數
const EXPORT_PY = String.raw`
import bpy, sys, json
out = sys.argv[sys.argv.index('--') + 1]
tris = 0
dg = bpy.context.evaluated_depsgraph_get()
for ob in bpy.context.scene.objects:
    if ob.type == 'MESH' and not ob.hide_render:
        m = ob.evaluated_get(dg).to_mesh()
        m.calc_loop_triangles()
        tris += len(m.loop_triangles)
        ob.evaluated_get(dg).to_mesh_clear()
bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_apply=True)
print('TFEXPORT ' + json.dumps({'tris': tris}))
`;
function exportGlb({ blender, blend, out, timeoutMs = 180000 }) {
  let cmd = blender;
  let args = ['-b', blend, '-Y', '--python-expr', EXPORT_PY, '--', out];
  const env = childEnv();
  if (/\.(c|m)?js$/i.test(blender)) { cmd = process.execPath; args = [blender, ...args]; env.ELECTRON_RUN_AS_NODE = '1'; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, env, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      const info = String(stdout || '').match(/^TFEXPORT (.*)$/m);
      let tris = null;
      try { tris = info ? JSON.parse(info[1]).tris : null; } catch {}
      if (err || !fs.existsSync(out)) return resolve({ ok: false, error: err?.killed ? '匯出逾時' : String(stderr || err?.message || '沒有產生 .glb').trim().split('\n').slice(-2).join(' ') });
      resolve({ ok: true, file: out, tris });
    });
  });
}

// 用官方 introspect 確認金鑰有 asset:read、asset:write，並取得金鑰擁有者（上傳到這個帳號名下）
async function checkAssetKey({ key, fetch = globalThis.fetch, baseUrl = BASE }) {
  const res = await fetch(baseUrl + '/api-keys/v1/introspect', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: key }), redirect: 'manual', signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw Error('金鑰檢查失敗（HTTP ' + res.status + '）');
  const info = await res.json();
  const scopes = Array.isArray(info.scopes) ? info.scopes : [];
  const has = op => scopes.some(s => s.name === 'asset' && s.operations?.includes(op));
  const missing = ['read', 'write'].filter(op => !has(op)).map(op => 'asset:' + op);
  if (info.enabled === false) missing.unshift('金鑰已停用');
  if (info.expired) missing.unshift('金鑰已過期');
  return { missing, userId: info.authorizedUserId ? String(info.authorizedUserId) : '', scopes: scopes.map(s => s.name + ':' + (s.operations || []).join(',')) };
}

async function upload({ file, name, key, userId, fetch = globalThis.fetch, baseUrl = BASE, interval = 2000, timeout = 180000, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const form = new FormData();
  form.append('request', JSON.stringify({ assetType: 'Model', displayName: String(name).slice(0, 50),
    description: '由 TreeFlow 建模後自動上傳', creationContext: { creator: { userId } } }));
  form.append('fileContent', new Blob([fs.readFileSync(file)], { type: 'model/gltf-binary' }), path.basename(file));
  const res = await fetch(baseUrl + '/assets/v1/assets', { method: 'POST', headers: { 'x-api-key': key }, body: form, redirect: 'manual', signal: AbortSignal.timeout(120000) });
  const text = await res.text();
  if (!res.ok) throw Error((res.status === 401 || res.status === 403 ? '金鑰沒有上傳資產的權限（需要 asset:read、asset:write）' : '上傳失敗') + '（HTTP ' + res.status + '）：' + hide(text, key).slice(0, 300));
  let op = JSON.parse(text);
  const end = Date.now() + timeout;
  while (!op.done) {
    if (Date.now() > end) throw Error('Roblox 處理模型逾時，稍後可在 Creator Dashboard 查看');
    await sleep(interval);
    const r = await fetch(baseUrl + '/assets/v1/' + String(op.path || 'operations/' + op.operationId).replace(/^\//, ''), { headers: { 'x-api-key': key }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw Error('查詢上傳進度失敗（HTTP ' + r.status + '）');
    op = await r.json();
  }
  if (op.error) throw Error('Roblox 拒絕這個模型：' + hide(JSON.stringify(op.error), key).slice(0, 300));
  const assetId = op.response?.assetId;
  if (!assetId) throw Error('上傳完成但沒有拿到資產編號');
  return String(assetId);
}

// 擺進 Studio（編輯模式）的「TreeFlow匯入」資料夾，全部固定（Anchored）
async function placeInStudio({ mcp, studioId, assetId, name }) {
  const lua = code => mcp.call('execute_luau', { code, datamodel_type: 'Edit', studio_id: studioId, timeout: 60 });
  await lua(`local f=workspace:FindFirstChild("${FOLDER}") if not f then f=Instance.new("Folder") f.Name="${FOLDER}" f.Parent=workspace end return "ok"`);
  await mcp.call('insert_asset', { assetId: String(assetId), assetName: name, assetType: 'Model', datamodel_type: 'Edit', studio_id: studioId, parentPath: 'game.Workspace.' + FOLDER });
  await lua(`local f=workspace:FindFirstChild("${FOLDER}") local o=f and f:FindFirstChild(${JSON.stringify(name)})
if o then for _,d in o:GetDescendants() do if d:IsA("BasePart") then d.Anchored=true end end if o:IsA("BasePart") then o.Anchored=true end end
return o and "ok" or "missing"`);
}

// 主流程。key 由呼叫者從金鑰庫取出傳入；mcpFactory 回傳已 start 的 StudioMcp（或 null）。
async function importModel({ dir, file, name, key, placeId, blender, mcpFactory, fetch, baseUrl, log = () => {}, sleep }) {
  if (!key) throw Error('尚未設定 Roblox 金鑰');
  let glb = file, tris = null;
  if (/\.blend$/i.test(file)) {
    if (!blender) throw Error('找不到 Blender，無法匯出 .glb');
    const out = path.join(dir, '.tree', 'roblox', 'models', path.basename(file).replace(/\.blend$/i, '') + '.glb');
    const r = await exportGlb({ blender, blend: file, out });
    if (!r.ok) throw Error('匯出 .glb 失敗：' + r.error);
    glb = r.file; tris = r.tris;
    log('已匯出 ' + path.basename(glb) + (tris != null ? '（' + tris + ' 個三角形' + (tris > 20000 ? '，超過 Roblox 單一網格 2 萬的建議上限，可能被拆開或拒絕' : '') + '）' : ''));
  }
  if (!/\.(glb|fbx|gltf)$/i.test(glb)) throw Error('只能匯入 .glb / .fbx / .blend');
  const hash = sha(glb);
  const cache = readJson(cacheFile(dir), {});
  let assetId = cache[hash]?.assetId, reused = !!assetId;
  if (!assetId) {
    const k = await checkAssetKey({ key, fetch, baseUrl });
    if (k.missing.length) {
      const e = Error('Roblox 金鑰還缺：' + k.missing.join('、') + '。請到 Creator Dashboard → Open Cloud → API Keys，編輯這把金鑰，在「Access Permissions」加入 Assets API，勾選 Read 和 Write 後儲存。');
      e.missing = k.missing;
      throw e;
    }
    assetId = await upload({ file: glb, name, key, userId: k.userId, fetch, baseUrl, sleep });
    cache[hash] = { assetId, name, file: path.basename(glb), time: new Date().toISOString() };
    writeJson(cacheFile(dir), cache);
  }
  log((reused ? '這個模型之前上傳過，沿用資產 ' : '已上傳成 Roblox 模型資產 ') + assetId);
  let placed = false, studio = '';
  const mcp = mcpFactory ? await mcpFactory().catch(() => null) : null;
  try {
    const found = mcp && placeId ? await require('./studio-sync').findStudio(mcp, placeId).catch(() => null) : null;
    if (found) {
      await placeInStudio({ mcp, studioId: found.id, assetId, name });
      placed = true; studio = found.name || 'Studio';
    }
  } finally { mcp?.close?.(); }
  if (!placed) {
    const pend = readJson(pendingFile(dir), []);
    if (!pend.some(x => x.assetId === assetId)) pend.push({ assetId, name, time: new Date().toISOString() });
    writeJson(pendingFile(dir), pend);
  }
  return { assetId, reused, placed, studio, glb, tris };
}

// Studio 打開後把還沒擺進去的模型補放進去
async function placePending({ dir, placeId, mcp }) {
  const pend = readJson(pendingFile(dir), []);
  if (!pend.length) return [];
  const found = await require('./studio-sync').findStudio(mcp, placeId);
  if (!found) return [];
  const done = [];
  for (const x of pend) {
    try { await placeInStudio({ mcp, studioId: found.id, assetId: x.assetId, name: x.name }); done.push(x); } catch {}
  }
  writeJson(pendingFile(dir), pend.filter(x => !done.includes(x)));
  return done;
}

module.exports = { importModel, placePending, checkAssetKey, upload, exportGlb, placeInStudio, FOLDER, cacheFile, pendingFile };
