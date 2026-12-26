// 各家 AI 可選的模型清單：盡量從本機 CLI 讀（讀不到才用內建清單），只讀模型名稱，不讀任何登入資料、不呼叫模型。
// GPT 的推理強度寫成「模型@強度」，例如 gpt-6-sol@high，執行時轉成 Codex 的 --effort。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLAUDE_ALIASES = [
  { id: 'haiku', label: 'haiku（自動最新・最省）' },
  { id: 'sonnet', label: 'sonnet（自動最新）' },
  { id: 'opus', label: 'opus（自動最新・最強）' },
  { id: 'fable', label: 'fable（自動最新）' },
];
const CLAUDE_BUILTIN = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5-5',
  'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-haiku-4-5'];
const CODEX_BUILTIN = [
  { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], def: 'medium' },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], def: 'medium' },
];
const GEMINI_ALIASES = [
  { id: 'auto', label: 'auto（自動）' }, { id: 'pro', label: 'pro（自動最新）' },
  { id: 'flash', label: 'flash（自動最新）' }, { id: 'flash-lite', label: 'flash-lite（自動最新・最省）' },
];
const GEMINI_BUILTIN = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const UNVERIFIED = '未驗證沙盒，勿派真卡';

// Claude 系列排序：fable > opus > sonnet > haiku，同系列新的在前
const FAMILY = { fable: 0, opus: 1, sonnet: 2, haiku: 3 };
function claudeOrder(a, b) {
  const pa = a.match(/^claude-(\w+)-(.*)$/), pb = b.match(/^claude-(\w+)-(.*)$/);
  if (FAMILY[pa[1]] !== FAMILY[pb[1]]) return FAMILY[pa[1]] - FAMILY[pb[1]];
  const v = (s) => s.split('-').map(Number);
  const [x, y] = [v(pa[2]), v(pb[2])];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
  return 0;
}

// 從 claude.exe 本體找出它認得的模型 ID（只比對字串，不執行）
async function scanClaude(exe) {
  const found = new Set();
  const re = /claude-(fable|opus|sonnet|haiku)-(\d)(?:-(\d{1,2}))?(?![\d-])/g;
  await new Promise((resolve) => {
    let tail = '';
    const s = fs.createReadStream(exe, { encoding: 'latin1', highWaterMark: 4 << 20 });
    s.on('data', (chunk) => {
      const text = tail + chunk;
      for (const m of text.matchAll(re)) if (Number(m[2]) >= 4) found.add(m[0]);
      tail = text.slice(-40);
    });
    s.on('error', resolve);
    s.on('close', resolve);
  });
  return [...found].sort(claudeOrder);
}

function readCodexCache(home) {
  const j = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'models_cache.json'), 'utf8'));
  return (j.models || []).filter((m) => m.slug && m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => ({ id: m.slug, label: m.display_name || m.slug, def: m.default_reasoning_level || '',
      efforts: (m.supported_reasoning_levels || []).map((x) => x.effort).filter((e) => !['ultra', 'persistent'].includes(e)) }));
}

function scanGemini(roaming) {
  const dir = path.join(roaming, 'npm', 'node_modules', '@google', 'gemini-cli', 'bundle');
  const found = new Set();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!text.includes('DEFAULT_GEMINI_MODEL')) continue;
    for (const m of text.matchAll(/"(gemini-\d+(?:\.\d+)?-(?:pro|flash|flash-lite)(?:-preview)?)"/g)) found.add(m[1]);
  }
  return [...found].sort((a, b) => parseFloat(b.slice(7)) - parseFloat(a.slice(7)) || a.localeCompare(b));
}

function runAgyModels(exe, timeout = 30000) {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile(exe, ['models'], { timeout, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      const rows = String(out).split(/\r?\n/).map((l) => l.split('\t')).filter((p) => p.length >= 2 && /^[\w.-]+$/.test(p[0]))
        .map(([id, label]) => ({ id, label: label.trim() }));
      resolve(rows.length ? rows : null);
    });
  });
}

// 回傳 { groups: [{ provider, title, models:[{id,label,efforts?,def?}], source, available, note }] }
// opts 可注入假資料做測試：{ home, roaming, claudeExe, agyExe, agyList, cache }
async function catalog(opts = {}) {
  const home = opts.home || os.homedir();
  const roaming = opts.roaming || process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const cacheFile = opts.cache;
  let cache = {};
  try { if (cacheFile) cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  const groups = [];

  // Claude
  let claudeIds = CLAUDE_BUILTIN, claudeSrc = '內建清單';
  const exe = opts.claudeExe ?? path.join(home, '.local', 'bin', 'claude.exe');
  try {
    const st = fs.statSync(exe);
    const key = st.size + ':' + st.mtimeMs;
    if (cache.claude?.key === key) claudeIds = cache.claude.ids;
    else {
      const ids = await scanClaude(exe);
      if (ids.length) { claudeIds = ids; cache.claude = { key, ids }; }
    }
    claudeSrc = '從 Claude Code 讀取';
  } catch {}
  groups.push({ provider: 'Claude', title: 'Claude（Claude Code）', source: claudeSrc, available: exists(exe) || claudeSrc === '內建清單',
    models: [...CLAUDE_ALIASES, ...claudeIds.map((id) => ({ id, label: id }))] });

  // GPT / Codex
  let codex = CODEX_BUILTIN, codexSrc = '內建清單';
  try { const c = readCodexCache(home); if (c.length) { codex = c; codexSrc = '從 Codex 讀取（你的帳號可用）'; } } catch {}
  groups.push({ provider: 'GPT', title: 'GPT（Codex）', source: codexSrc, available: exists(path.join(home, '.codex', 'auth.json')), models: codex });

  // Gemini CLI
  let gem = GEMINI_BUILTIN, gemSrc = '內建清單';
  try { const g = scanGemini(roaming); if (g.length) { gem = g; gemSrc = '從 Gemini CLI 讀取'; } } catch {}
  groups.push({ provider: 'Gemini', title: 'Gemini（CLI）', source: gemSrc, note: UNVERIFIED,
    available: exists(path.join(home, '.gemini', 'oauth_creds.json')),
    models: [...GEMINI_ALIASES, ...gem.map((id) => ({ id, label: id }))] });

  // Antigravity：用 `agy models` 列出（只列清單，不用額度），6 小時內用快取
  let agy = cache.agy?.list || [], agySrc = agy.length ? '從 Antigravity 讀取' : '讀不到';
  const fresh = cache.agy && Date.now() - cache.agy.at < 6 * 3600e3;
  if (!fresh) {
    const list = opts.agyList !== undefined ? opts.agyList : (opts.agyExe && exists(opts.agyExe) ? await runAgyModels(opts.agyExe) : null);
    if (list?.length) { agy = list; agySrc = '從 Antigravity 讀取'; cache.agy = { at: Date.now(), list }; }
  }
  groups.push({ provider: 'Antigravity', title: 'Antigravity（反重力）', source: agySrc, note: UNVERIFIED,
    available: agy.length > 0, models: agy });

  if (cacheFile) try { fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(cache)); } catch {}
  return { groups };
}

// 「gpt-6-sol@high」→ Codex 參數
function codexModelArgs(model) {
  if (!model) return [];
  const [id, effort] = String(model).split('@');
  const out = id ? ['-m', id] : [];
  if (effort && /^[a-z]+$/.test(effort)) out.push('--effort', effort);
  return out;
}

module.exports = { catalog, codexModelArgs, scanClaude, claudeOrder, CLAUDE_BUILTIN, UNVERIFIED };
