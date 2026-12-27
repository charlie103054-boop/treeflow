'use strict';
const { childEnv } = require('./child-env');

const { aiSpawn } = require('./child-env');
const { findCodex } = require('./codex');

function unknown(provider, error = '無法讀取額度') {
  return { provider, known: false, h5: null, week: null, h5ResetsAt: null,
    weekResetsAt: null, error, time: new Date().toISOString() };
}

function quota(provider, short, week) {
  if (![short, week].every(w => Number.isFinite(w?.used) && w.used >= 0 && w.used <= 100 && w.reset)) {
    return unknown(provider);
  }
  return { provider, known: true, h5: short.used, week: week.used,
    h5ResetsAt: short.reset, weekResetsAt: week.reset, error: null, time: new Date().toISOString() };
}

const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
function nextReset(month, day, hour, minute, zone, now) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric',
    hourCycle: 'h23', hour: 'numeric', minute: 'numeric'
  });
  // 把當地鐘面時間當作 UTC，兩者之差就是當時的時區偏移。
  function local(ms) {
    const p = Object.fromEntries(fmt.formatToParts(ms).map(x => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  }
  const start = new Date(local(now)).getUTCFullYear();
  for (let year = start; year <= start + 1; year++) {
    const wall = Date.UTC(year, month, day, hour, minute);
    if (new Date(wall).getUTCMonth() !== month) return null;
    // 夏令時間結束時同一鐘面時間可能出現兩次。
    for (const probe of [wall - 86400000, wall + 86400000]) {
      const ms = wall - (local(probe) - probe);
      if (local(ms) !== wall) continue;
      if (ms > now) return new Date(ms).toISOString();
    }
  }
}

function parseClaudeUsage(text, now = Date.now()) {
  try {
    const lines = text.trim().split(/\r?\n/).map(s => s.trim());
    function window(label) {
      const rows = lines.filter(s => s.startsWith(label));
      if (rows.length !== 1) return null;
      const m = /^(\d{1,3})% used · [^·]+ · resets ([A-Z][a-z]{2}) (\d{1,2}), (1[0-2]|0?[1-9])(?::([0-5]\d))?(am|pm) \(([^()]+)\)$/.exec(rows[0].slice(label.length).trim());
      if (!m || !months.includes(m[2])) return null;
      const hour = Number(m[4]) % 12 + (m[6] === 'pm' ? 12 : 0);
      return { used: Number(m[1]), reset: nextReset(months.indexOf(m[2]), Number(m[3]),
        hour, Number(m[5] || 0), m[7], Number(now)) };
    }
    return quota('Claude', window('Current session:'), window('Current week (all models):'));
  } catch {
    return unknown('Claude');
  }
}

function parseGptLimits(limits) {
  function window(minutes) {
    const w = [limits?.primary, limits?.secondary].find(x => x?.windowDurationMins === minutes);
    if (!Number.isSafeInteger(w?.resetsAt) || w.resetsAt <= 0) return null;
    const date = new Date(w.resetsAt * 1000);
    if (Number.isFinite(date.getTime())) return { used: w.usedPercent, reset: date.toISOString() };
  }
  return quota('GPT', window(300), window(10080));
}

function query(provider, cmd, spawn, env = childEnv()) {
  return new Promise(resolve => {
    const claude = provider === 'Claude';
    const args = claude ? ['-p', '/usage', '--output-format', 'json'] : ['app-server'];
    const child = spawn(cmd, args, { env, windowsHide: true, shell: false });
    let done = false;
    const timer = setTimeout(() => finish(unknown(provider, '讀取逾時')), 20000);
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
      if (child.exitCode === null) child.kill();
    }
    const fail = () => finish(unknown(provider));
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
    child.stderr.resume();
    let buf = '';
    child.stdout.setEncoding('utf8');
    if (claude) {
      child.stdout.on('data', chunk => { buf += chunk; });
      child.on('close', code => {
        if (done) return;
        try {
          const r = JSON.parse(buf);
          if (r.is_error === true && /authenticate|OAuth/i.test(JSON.stringify([r.result, r.message, r.error, r.errors]))) {
            return finish(unknown(provider, '需要重新登入'));
          }
          if (code === 0 && r.num_turns === 0 && r.is_error === false) {
            if (!/Current session:/.test(String(r.result))) return finish(unknown(provider, NO_PLAN));
            return finish(parseClaudeUsage(r.result));
          }
        } catch {}
        fail();
      });
      child.stdin.end();
      return;
    }

    let initialized = false;
    const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
    child.on('close', fail);
    child.stdout.on('data', chunk => {
      buf += chunk;
      let end;
      while (!done && (end = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, end).trim();
        buf = buf.slice(end + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && !initialized) {
            if (msg.error) return fail();
            initialized = true;
            send({ method: 'initialized' });
            send({ id: 2, method: 'account/rateLimits/read' });
          } else if (msg.id === 2 && initialized) {
            if (msg.error) return fail();
            finish(parseGptLimits(msg.result?.rateLimits));
          }
        } catch { return fail(); }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'treeflow', version: '1.0.0' } } });
  });
}

const NO_PLAN = '用量資料裡沒有 5 小時與每週額度';
const NOT_SIGNED_IN = 'Claude 未登入';
const TOKEN_NO_PLAN = '長效權杖沒有讀額度的權限，跑過一次 Claude 後會顯示最近的數字';

// claude auth status --json 只讀本機登入狀態，不呼叫模型。回傳 true、false 或 null（無法判斷）。
function loggedIn(cmd, spawn, env = childEnv()) {
  return new Promise(resolve => {
    let child, out = '', done = false;
    const timer = setTimeout(() => finish(null), 10000);
    function finish(v) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
      if (child && child.exitCode === null) child.kill();
    }
    try { child = spawn(cmd, ['auth', 'status', '--json'], { env, windowsHide: true, shell: false }); }
    catch { return finish(null); }
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream?.on('error', () => finish(null));
    child.stderr?.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', c => { out += c; });
    child.on('close', () => {
      try {
        const r = JSON.parse(out);
        finish(r.loggedIn === true ? true : r.loggedIn === false ? false : null);
      } catch { finish(null); }
    });
    child.stdin?.end();
  });
}

// 長效權杖讀不到 /usage，改記下 Claude 執行時回報的 rate_limit_event。
// 不同版本的欄位不一樣：有的在 unifiedWindows 裡分 five_hour、seven_day，有的只有一個 rateLimitType。
const OBSERVED_MAX_AGE = 6 * 3600 * 1000;
function observedFile() {
  return process.env.TREEFLOW_USERDATA ? require('path').join(process.env.TREEFLOW_USERDATA, 'claude-rate.json') : null;
}
let observed = null;
function loadObserved() {
  if (observed) return observed;
  try { observed = JSON.parse(require('fs').readFileSync(observedFile(), 'utf8')); } catch { observed = {}; }
  return observed;
}
function percent(v) {
  if (!Number.isFinite(v) || v < 0) return null;
  return Math.round((v <= 1 ? v * 100 : v) * 10) / 10;
}
function resetIso(v) {
  if (typeof v === 'string' && Number.isFinite(Date.parse(v))) return new Date(v).toISOString();
  if (!Number.isFinite(v) || v <= 0) return null;
  return new Date(v < 1e12 ? v * 1000 : v).toISOString();
}
function observeClaude(info, now = Date.now()) {
  if (!info || typeof info !== 'object') return;
  const data = loadObserved();
  const windows = info.unifiedWindows && typeof info.unifiedWindows === 'object'
    ? Object.entries(info.unifiedWindows) : [[info.rateLimitType, info]];
  for (const [type, w] of windows) {
    const key = /five|5h|session/i.test(type || '') ? 'h5' : /seven|week/i.test(type || '') ? 'week' : null;
    if (!key || !w) continue;
    data[key] = { used: percent(w.utilization), reset: resetIso(w.resetsAt), status: w.status || info.status || '', time: now };
  }
  try {
    const file = observedFile();
    if (file) require('fs').writeFileSync(file, JSON.stringify(data));
  } catch {}
}
function fromObserved(now = Date.now()) {
  const data = loadObserved();
  const fresh = w => w && now - w.time < OBSERVED_MAX_AGE && w.reset && Date.parse(w.reset) > now;
  if (fresh(data.h5) && fresh(data.week) && data.h5.used != null && data.week.used != null) {
    return { ...quota('Claude', data.h5, data.week), source: '執行時回報' };
  }
  return null;
}
function resetObserved() { observed = null; }

const cache = new Map();
const accounts = require('./accounts');
function read(provider, cmd, force, spawn, profile) {
  const key = profile ? provider + ':' + profile.home : provider;
  const entry = cache.get(key);
  if (!force && entry?.cmd === cmd && Date.now() < entry.until) return entry.value;
  const fail = () => unknown(provider);
  const env = accounts.environment(provider,profile,childEnv());
  const primary = !profile && provider === 'Claude' && accounts.homes(provider).length;
  const value = query(provider, cmd, spawn, primary ? require('./claude').claudeEnv(env) : env).catch(fail).then(async first => {
    if (profile || primary || provider !== 'Claude' || first.known) return first;
    const env = require('./claude').claudeEnv(childEnv());
    if (env.CLAUDE_CODE_OAUTH_TOKEN) {
      const second = await query(provider, cmd, spawn, env).catch(fail);
      if (second.known) return second;
      // 長效權杖沒有讀額度的權限（/usage 會被拒），改用最近一次執行時回報的數字。
      return fromObserved() || unknown(provider, TOKEN_NO_PLAN);
    }
    const signedIn = await loggedIn(cmd, spawn).catch(() => null);
    return signedIn === false ? unknown(provider, NOT_SIGNED_IN) : first;
  });
  cache.set(key, { cmd, value, until: Date.now() + 60000 });
  return value;
}

function readClaude(settings = {}, { force = settings.force, spawn = aiSpawn } = {}) {
  return read('Claude', settings.claudeCmd || 'claude', force, spawn);
}
function readGpt(settings = {}, { force = settings.force, spawn = aiSpawn } = {}) {
  return read('GPT', findCodex(settings.codexCmd), force, spawn);
}
function available(provider, settings = {}, {force, spawn = aiSpawn, pinned} = {}) {
  const cmd = provider === 'Claude' ? settings.claudeCmd || 'claude' : findCodex(settings.codexCmd);
  const lookup = profile => read(provider, cmd, force, spawn, profile);
  if (pinned) return lookup(pinned.primary ? undefined : pinned);
  return accounts.select(provider, settings, lookup);
}
async function readAll(settings, options) {
  const [Claude, GPT] = await Promise.all([available('Claude', settings, options), available('GPT', settings, options)]);
  return { Claude, GPT };
}

const { findAgy, localCommand } = require('./local-ai');
let agyCache;
function readAgyUsage(cmd, run = localCommand, force = false) {
  const cached = agyCache;
  if (cached && cached.cmd === cmd && cached.run === run &&
      (!cached.until || (!force && cached.until > Date.now()))) return cached.value;
  const entry = agyCache = { cmd, run };
  entry.value = queryAgy(cmd, run).then(result => {
    entry.until = Date.now() + (result.known ? 300000 : 60000);
    return result;
  });
  return entry.value;
}

async function queryAgy(cmd, run) {
  const provider = 'Antigravity';
  const fail = reason => ({ provider, known: false, error: '讀不到額度：' + reason });
  let result;
  try {
    result = await run(findAgy(cmd), ['usage', '--json'], false, 15000);
  } catch { return fail('指令無法執行'); }
  if (result?.code !== 0) return fail(result?.code === 'ENOENT' ? '找不到程式' : '指令失敗');
  let data;
  try { data = JSON.parse(result.out); } catch { return fail('格式不符'); }
  const groups = data?.command?.data?.groups;
  if (data?.status !== 'SUCCESS' || data.command?.name !== 'usage' || !Array.isArray(groups)) return fail('格式不符');
  const buckets = [];
  for (const group of groups) {
    if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) continue;
    for (const b of group.buckets) {
      const left = b?.remaining_fraction;
      if (!Number.isFinite(left) || left < 0 || left > 1 || typeof b.window !== 'string' || !b.window) continue;
      buckets.push({ group: group.name, window: b.window, left: Math.round(left * 1000) / 10,
        resetsAt: typeof b.reset_time === 'string' ? b.reset_time : null });
    }
  }
  return buckets.length ? { provider, known: true, buckets, time: new Date().toISOString() } : fail('沒有有效資料');
}

module.exports = { available, readAgyUsage, observeClaude, fromObserved, resetObserved, NO_PLAN, NOT_SIGNED_IN, TOKEN_NO_PLAN, loggedIn, readClaude, readGpt, readAll, parseClaudeUsage, parseGptLimits };
