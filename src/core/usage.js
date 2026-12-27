// AI 用量總帳：每叫一次 AI 就在 .tree/ai-usage.jsonl 記一行，只有數字，不存對話內容。
// 開始時先記「開始」，結束時（含中途停掉、逾時、失敗）記「結束」。
// TreeFlow 在執行中被關掉時只會留下「開始」，下次開方案再從 CLI 自己的紀錄補算。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const FILE = 'ai-usage.jsonl';
// inputTokens 是全部輸入，已包含 cachedTokens（讀快取）和 cacheWriteTokens（寫快取）。
const FIELDS = ['inputTokens', 'cachedTokens', 'cacheWriteTokens', 'outputTokens', 'costUsd'];
const num = v => (Number.isFinite(v) && v > 0 ? v : 0);

function zero() {
  return Object.fromEntries(FIELDS.map(f => [f, 0]));
}

function add(total, more) {
  for (const f of FIELDS) total[f] = num(total[f]) + num(more?.[f]);
  return total;
}

function claudeTokens(u = {}) {
  const cachedTokens = num(u?.cache_read_input_tokens);
  const cacheWriteTokens = num(u?.cache_creation_input_tokens);
  return {
    inputTokens: num(u?.input_tokens) + cachedTokens + cacheWriteTokens,
    cachedTokens, cacheWriteTokens, outputTokens: num(u?.output_tokens), costUsd: 0,
  };
}

// OpenAI 的 input_tokens 已含快取、output_tokens 已含思考（reasoning），不可再加一次。
function codexTokens(u = {}) {
  return {
    inputTokens: num(u?.input_tokens), cachedTokens: num(u?.cached_input_tokens),
    cacheWriteTokens: num(u?.cache_write_input_tokens), outputTokens: num(u?.output_tokens), costUsd: 0,
  };
}

// 沒有 result 時（中途停掉），改加總每則回覆的用量。同一則訊息會重複出現，只算最後一次。
function claudeMessages(events) {
  const last = new Map();
  for (const e of events || []) {
    if (e?.type === 'assistant' && e.message?.usage) last.set(e.message.id || Symbol(), e.message.usage);
  }
  const total = zero();
  for (const u of last.values()) add(total, claudeTokens(u));
  return total;
}

function claudeRun(result, events) {
  if (!result?.usage) return claudeMessages(events);
  return { ...claudeTokens(result.usage), costUsd: num(result.total_cost_usd) };
}

// Claude 接續舊對話時，回報的美元是整段對話的累計，要減掉先前的才是這一次的。
const claudeCosts = new Map();
function claudeCost(session, reported, dir, account = 'default') {
  if (!session || !reported) return reported;
  const key = JSON.stringify([account, session]);
  let before = claudeCosts.get(key);
  if (before == null && dir) {
    // 舊紀錄沒有 costTotal，它的 costUsd 就是當時的累計。
    const last = read(dir).filter(r => r.phase === '結束' && (r.account || 'default') === account && r.session === session && r.costUsd > 0).at(-1);
    before = last?.costTotal ?? last?.costUsd;
  }
  claudeCosts.set(key, reported);
  return before > 0 && reported >= before ? reported - before : reported;
}

function jsonLines(file) {
  const rows = [];
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return rows; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 寫到一半的行略過 */ }
  }
  return rows;
}

const names = dir => { try { return fs.readdirSync(dir); } catch { return []; } };
const safeId = id => typeof id === 'string' && /^[\w-]{8,}$/.test(id);

// 從 Codex 自己的紀錄讀某段對話在 since 之後用了多少；找不到就回 null。
function codexSession(id, since = 0, home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  if (!safeId(id)) return null;
  const root = path.join(home, 'sessions');
  for (const y of names(root).sort().reverse()) for (const m of names(path.join(root, y)).sort().reverse()) {
    for (const d of names(path.join(root, y, m)).sort().reverse()) {
      const dir = path.join(root, y, m, d);
      const name = names(dir).find(n => n.endsWith(`-${id}.jsonl`));
      if (!name) continue;
      // 紀錄裡是累計值，所以用「最後」減「開始前」。
      let before = null, last = null;
      for (const row of jsonLines(path.join(dir, name))) {
        const total = row?.payload?.type === 'token_count' && row.payload.info?.total_token_usage;
        if (!total) continue;
        if (Date.parse(row.timestamp) < since) before = total;
        else last = total;
      }
      if (!last) return null;
      const used = codexTokens(last);
      const base = codexTokens(before || {});
      if (used.inputTokens >= base.inputTokens) for (const f of FIELDS) used[f] = Math.max(0, used[f] - base[f]);
      return used;
    }
  }
  return null;
}

function claudeSession(id, since = 0, home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')) {
  if (!safeId(id)) return null;
  const root = path.join(home, 'projects');
  for (const p of names(root)) {
    const file = path.join(root, p, id + '.jsonl');
    if (!fs.existsSync(file)) continue;
    const rows = jsonLines(file).filter(r => Date.parse(r?.timestamp) >= since);
    return rows.some(r => r.type === 'assistant' && r.message?.usage) ? claudeMessages(rows) : null;
  }
  return null;
}

function append(dir, row) {
  // 記帳失敗不能影響 AI 執行。
  try {
    const folder = path.join(dir, '.tree');
    if (!fs.existsSync(folder)) return;
    fs.appendFileSync(path.join(folder, FILE), JSON.stringify(row) + '\n');
  } catch { /* 略過 */ }
}

// track：{ dir, kind, cardId, model }。沒有給就不記帳。
function begin(track, provider, account = 'default') {
  if (!track?.dir) return { session() {}, end() {} };
  const id = crypto.randomUUID();
  const info = { id, account, kind: track.kind || '其他', ...(track.cardId && { cardId: track.cardId }), provider, model: track.model || '預設',
    ...(track.images > 0 && { images_viewed: track.images }) };
  const time = new Date().toISOString();
  append(track.dir, { phase: '開始', time, ...info, pid: process.pid });
  let session, done = false;
  return {
    session(value) {
      if (!value || value === session) return;
      session = value;
      append(track.dir, { phase: '對話', id, session });
    },
    end(usage, result) {
      if (done) return;
      done = true;
      append(track.dir, { phase: '結束', time: new Date().toISOString(), startedAt: time, ...info,
        ...(session && { session }), ...add(zero(), usage), ...(usage?.costTotal && { costTotal: usage.costTotal }), result });
    },
  };
}

const read = dir => jsonLines(path.join(dir, '.tree', FILE));

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 開方案時補上「程式被關掉」的執行。讀不到 CLI 紀錄的標成用量不明，不假裝是 0。
function recover(dir, options = {}) {
  const rows = read(dir);
  const ended = new Set(rows.filter(r => r.phase === '結束').map(r => r.id));
  const sessions = new Map(rows.filter(r => r.phase === '對話').map(r => [r.id, r.session]));
  const fixed = [];
  for (const row of rows) {
    if (row.phase !== '開始' || ended.has(row.id) || alive(row.pid)) continue;
    const { phase, time, pid, ...info } = row;
    const session = sessions.get(row.id);
    const lookup = info.provider === 'GPT' ? codexSession : info.provider === 'Claude' ? claudeSession : () => null;
    const named = info.account && info.account !== 'default';
    const home = named ? require('./accounts').homes(info.provider).find(p=>p.id===info.account)?.home : options.home;
    const usage = named && !home ? null : lookup(session, Date.parse(time), home);
    const end = { phase: '結束', time: new Date().toISOString(), startedAt: time, ...info,
      ...(session && { session }), ...add(zero(), usage), result: '程式關閉', ...(!usage && { unknown: true }) };
    append(dir, end);
    ended.add(row.id);
    fixed.push(end);
  }
  return fixed;
}

// 加總：全部、依用途。unknown 是查不到用量的次數。
const cache = new Map();
function summary(dir) {
  // 畫面每次更新都會呼叫，檔案沒變就用上次的結果。
  const stat = fs.statSync(path.join(dir, '.tree', FILE), { throwIfNoEntry: false });
  const stamp = stat ? `${stat.size}:${stat.mtimeMs}` : '';
  if (cache.get(dir)?.stamp === stamp) return cache.get(dir).value;
  const empty = () => ({ ...zero(), calls: 0, unknown: 0 });
  const total = empty(), kinds = {}, groups = new Map();
  for (const row of read(dir)) {
    if (row.phase !== '結束') continue;
    const account = row.account || '未分帳', key = JSON.stringify([row.provider,account,row.model]);
    if (!groups.has(key)) groups.set(key,{provider:row.provider,account,model:row.model,...empty()});
    for (const t of [total, kinds[row.kind] ??= empty(), groups.get(key)]) {
      add(t, row);
      t.calls++;
      if (row.unknown) t.unknown++;
    }
  }
  const value = { total, kinds, accounts: [...groups.values()] };
  cache.set(dir, { stamp, value });
  return value;
}

// 今天、本週（星期一 00:00 起，照這台電腦的時間）和這個方案主要對話的 token。
// 總數和任務卡相同：全部輸入（含讀寫快取）加輸出。同一次呼叫只算一次；沒有紀錄回 null，不當成 0。
function periods(dirs, chatDir, now = new Date()) {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const week = new Date(day);
  week.setDate(day.getDate() - (day.getDay() + 6) % 7);
  const empty = () => ({ today: null, week: null });
  const out = { talk: null, ...empty(), cached: 0, providers: {} }, seen = new Set();
  for (const dir of new Set(dirs.map(d => path.resolve(d)))) for (const row of read(dir)) {
    if (row.phase !== '結束' || row.unknown || seen.has(row.id)) continue;
    seen.add(row.id);
    const n = num(row.inputTokens) + num(row.outputTokens), at = Date.parse(row.time);
    if (row.kind === '方案對話' && chatDir && path.resolve(chatDir) === dir) out.talk = (out.talk || 0) + n;
    if (!(at >= week) || at > +now) continue;
    out.cached += num(row.cachedTokens);
    for (const t of [out, out.providers[row.provider] ??= empty()]) {
      t.week = (t.week || 0) + n;
      if (at >= day) t.today = (t.today || 0) + n;
    }
  }
  return out;
}

// 額外紀錄（例如卡裡渲染了幾張圖給 AI 看），不含內容
function note(dir, row) { append(dir, row); }

module.exports = { note, FILE, zero, add, claudeTokens, codexTokens, claudeMessages, claudeRun, claudeCost, codexSession, claudeSession, begin, recover, summary, periods, read };
