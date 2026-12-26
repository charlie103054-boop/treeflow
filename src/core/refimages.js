// 建模前先生參考圖：用 Antigravity CLI 的生圖工具，依任務目標生三視圖＋一張透視圖。
// 安全：在全新、空的暫存資料夾執行，只給提示文字；檔案讀寫、命令、網址、MCP 全部禁止
// （2026-12-25 實測：這組 deny 能擋住讀寫暫存資料夾以外的檔案和命令）。
// 生成的圖片在 Antigravity 自己的資料夾（~/.gemini/antigravity-cli/brain/<對話>/），由 TreeFlow 複製進卡的資料夾。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { childEnv } = require('./child-env');
const ledger = require('./usage');

const DENY = ['command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'read_file(*)', 'write_file(*)'];
const VIEWS = [['front', '正面'], ['side', '側面'], ['top', '上方'], ['perspective', '透視']];
const IMG = /\.(png|jpe?g|webp)$/i;

function brainRoot() {
  return process.env.TREEFLOW_AGY_BRAIN || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function prompt(goal) {
  return [
    'You are making REFERENCE IMAGES for a 3D modeler. Use your image generation tool.',
    'Subject (from the task, may be Chinese): ' + String(goal).slice(0, 1200),
    'Generate exactly 4 images of the SAME design, consistent proportions and details, plain light-grey background, no text, no watermark, square:',
    '1) front orthographic view  2) side orthographic view  3) top orthographic view  4) three-quarter perspective view.',
    'Name or describe each image with its view (front, side, top, perspective). Do not do anything else and do not try to read or write files.',
  ].join('\n');
}

// 從檔名或回覆文字猜是哪個視角
function viewOf(name, text) {
  const s = (name + ' ' + (text || '')).toLowerCase();
  for (const [key, label] of VIEWS) if (s.includes(key)) return { key, label };
  if (/three.quarter|3.4|iso/.test(s)) return { key: 'perspective', label: '透視' };
  return null;
}

// 回傳 { ok, images:[{file,label}], error, usage }
function generate({ agy, goal, outDir, model = '', timeoutMs = 10 * 60 * 1000, track, onSpawn = () => {} }) {
  const fake = /\.(c|m)?js$/i.test(agy);
  if (!fake && (process.env.NODE_TEST_CONTEXT || process.env.TREEFLOW_TEST === '1' || process.env.TREEFLOW_SMOKE))
    return Promise.resolve({ ok: false, images: [], error: '測試與截圖模式不呼叫真的生圖', usage: ledger.zero() });
  return new Promise((done) => {
    const entry = ledger.begin(track, 'Antigravity');
    const usage = ledger.zero();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'treeflow-refimg-'));
    const started = Date.now() - 2000;
    const convs = new Set();
    let text = '', stderr = '', buf = '', timedOut = false;
    const finish = (res) => {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
      entry.end(usage, res.ok ? '成功' : timedOut ? '逾時' : '失敗');
      done({ ...res, usage });
    };
    const args = ['-p', prompt(goal), '--no-server', '--disable-slash-commands', '--mode', 'accept-edits',
      '--settings', JSON.stringify({ permissions: { deny: DENY } }), '--output-format', 'stream-json', ...(model ? ['--model', model] : [])];
    let cmd = agy;
    const env = childEnv();
    if (/\.(c|m)?js$/i.test(agy)) { // 測試用：以 node 腳本代替 agy
      cmd = process.execPath;
      args.unshift(agy);
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    let child;
    try { child = spawn(cmd, args, { cwd: work, env, windowsHide: true }); } catch (e) { return finish({ ok: false, images: [], error: '無法啟動 Antigravity：' + e.message }); }
    onSpawn(child);
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const handle = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.event === 'init' && ev.conversation_id) convs.add(ev.conversation_id);
      const u = ev.step_update;
      if (!u) return;
      if (typeof u.text_delta === 'string') text += u.text_delta;
      for (const s of u.subagent_info?.subagents || []) if (s.conversation_id) convs.add(s.conversation_id);
      if (u.usage) {
        usage.inputTokens += Number(u.usage.input_tokens) || 0;
        usage.cachedTokens += Number(u.usage.cache_read_tokens) || 0;
        usage.outputTokens += (Number(u.usage.output_tokens) || 0) + (Number(u.usage.thinking_tokens) || 0);
      }
    };
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach(handle);
    });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, images: [], error: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf) handle(buf);
      // 只收這次對話（含生圖子代理）資料夾裡、這次才產生的圖片
      const root = brainRoot();
      const found = [];
      for (const id of convs) {
        if (!/^[\w-]{8,64}$/.test(id)) continue;
        const dir = path.join(root, id);
        let names = [];
        try { names = fs.readdirSync(dir); } catch { continue; }
        for (const n of names) {
          const f = path.join(dir, n);
          try { if (IMG.test(n) && fs.statSync(f).isFile() && fs.statSync(f).mtimeMs >= started) found.push({ f, t: fs.statSync(f).mtimeMs }); } catch {}
        }
      }
      const order = x => { const v = viewOf(path.basename(x.f)); const i = v ? VIEWS.findIndex(([k]) => k === v.key) : -1; return i < 0 ? 99 : i; };
      found.sort((a, b) => order(a) - order(b) || a.t - b.t);
      if (!found.length) return finish({ ok: false, images: [], error: timedOut ? '生圖逾時' : (text.match(/(HTTP \d{3}[^\n]*|No capacity[^\n]*)/)?.[1] || stderr.trim().split('\n').slice(-2).join(' ') || '沒有產生圖片（代碼 ' + code + '）') });
      fs.mkdirSync(outDir, { recursive: true });
      const used = new Set();
      const images = found.slice(0, 6).map((x, i) => {
        let v = viewOf(path.basename(x.f));
        if (!v || used.has(v.key)) v = VIEWS.map(([key, label]) => ({ key, label })).find(w => !used.has(w.key)) || { key: 'extra' + i, label: '參考 ' + (i + 1) };
        used.add(v.key);
        const out = path.join(outDir, `ref-${i + 1}-${v.key}${path.extname(x.f).toLowerCase()}`);
        fs.copyFileSync(x.f, out);
        return { file: out, label: '參考圖：' + v.label };
      });
      finish({ ok: true, images, error: null });
    });
  });
}

module.exports = { generate, prompt, DENY, viewOf, brainRoot };
