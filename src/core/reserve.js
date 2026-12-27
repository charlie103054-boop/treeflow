'use strict';
// 額度保留線：每次啟動 Claude 或 GPT 前、執行期間都由程式檢查，到線就停。
// 讀取方式由 main.js 注入；沒注入（測試、指令列）就不檢查。
let read = null;
let settings = () => ({});
let every = 120000;

function configure(options = {}) {
  read = options.read || null;
  settings = options.settings || (() => ({}));
  every = options.every || 120000;
}

function line(q, s = {}, now = Date.now()) {
  if (!q?.known) return null;
  const free = q.provider === 'Claude' && Date.parse(s.claudeFreeUntil) > now;
  const week = free ? 0 : q.provider === 'Claude' ? s.claudeWeekReserve ?? 40 : s.gptWeekReserve ?? 0;
  const h5 = s.h5Reserve ?? 10;
  const stop = (name, used, reserve, reset) => ({ provider: q.provider,
    until: Date.parse(reset) > now ? reset : new Date(now + 300000).toISOString(),
    reason: q.provider + ' ' + name + '額度剩 ' + Math.round((100 - used) * 10) / 10 + '%，已到保留線 ' + reserve + '%' });
  if (q.week >= 100 - week) return stop('本週', q.week, week, q.weekResetsAt);
  if (q.h5 >= 100 - h5) return stop('五小時', q.h5, h5, q.h5ResetsAt);
  return null;
}

async function check(provider, force = false) {
  if (!read) return null;
  // 讀不到額度時照舊執行，不因查詢故障擋住工作。
  try { return line(await read(provider, force), settings()); } catch { return null; }
}

const back = t => new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const failed = hit => ({ ok: false, quota: true, until: hit.until, error: hit.reason + '，' + back(hit.until) + ' 恢復', result: null, events: [], usage: undefined });

// Account selection is pinned for the child lifetime, including mid-run quota checks.
function guarded(provider, options, start) {
  const accounts = require('./accounts');
  const profiles = accounts.homes(provider);
  if (!read || (options.ignoreReserve && !profiles.length)) return start(null);
  return Promise.resolve().then(async () => {
    const unavailable = () => ({reason:provider + ' 帳戶額度無法確認',until:new Date(Date.now()+60000).toISOString()});
    let profile, hit;
    if (!profiles.length) hit = await check(provider);
    else {
      const q = await read(provider, false).catch(()=>null);
      profile = profiles.find(p => p.id === q?.account);
      hit = !q?.known || (q.account && !profile) ? unavailable() : line(q, settings());
      const owner = accounts.owner(provider, options.args || [], options.track?.dir);
      if (!hit && owner && owner !== (profile?.id || 'default'))
        return {...failed({reason:'帳戶切換，需重新交接',until:new Date().toISOString()}),accountChanged:true};
    }
    if (hit) return failed(hit);
    let child, due = null, killed = null;
    const kill = () => {
      if (!due || killed || !child) return;
      killed = due;
      child.kill();
    };
    const timer = setInterval(async () => {
      if (due) return kill(); // 一直等不到安全點，下一次檢查就停
      if (!profiles.length) due = await check(provider, true);
      else {
        const q = await read(provider, true, profile || {primary:true}).catch(()=>null);
        due = q?.known ? line(q,settings()) : unavailable();
      }
    }, every);
    timer.unref?.();
    return Promise.resolve().then(() => start({
      spawned: c => { child = c; },
      // 工具結果已回來、或一個項目做完，才是可以停的地方。
      event: ev => { if (ev?.type === 'user' || ev?.type === 'item.completed') kill(); },
    }, profile)).then(async res => {
      if (!killed) return res;
      const next = profiles.length && await read(provider,true).catch(()=>null);
      const accountChanged = !!(next?.known && !line(next,settings()) && next.account !== profile?.id);
      return { ...res, ok:false, quota:true, accountChanged, until:killed.until, error:killed.reason };
    }).finally(()=>clearInterval(timer));
  });
}

module.exports = { configure, check, line, guarded };
