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

// start(watch) 負責真正啟動。使用者自己送出的訊息可用 ignoreReserve，保留的額度本來就是留給使用者的。
function guarded(provider, options, start) {
  if (!read || options.ignoreReserve) return start(null);
  return check(provider).then(hit => {
    if (hit) return failed(hit);
    let child, due = null, killed = null;
    const kill = () => {
      if (!due || killed || !child) return;
      killed = due;
      child.kill();
    };
    const timer = setInterval(async () => {
      if (due) return kill(); // 一直等不到安全點，下一次檢查就停
      due = await check(provider, true);
    }, every);
    timer.unref?.();
    return start({
      spawned: c => { child = c; },
      // 工具結果已回來、或一個項目做完，才是可以停的地方。
      event: ev => { if (ev?.type === 'user' || ev?.type === 'item.completed') kill(); },
    }).then(res => {
      clearInterval(timer);
      return killed ? { ...res, ok: false, quota: true, until: killed.until, error: killed.reason } : res;
    });
  });
}

module.exports = { configure, check, line, guarded };
