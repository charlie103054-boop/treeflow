'use strict';

const path = require('node:path');
const fs = require('node:fs');
const balance = require('./balance');
const quota = require('./quota');
const choose = require('./choose');
const { ladder } = choose;

// 使用者可以暫時讓 Claude「不用省」：到 claudeFreeUntil 之前取消每日平均與每週保留，只留 5 小時保留線。
function claudeFree(settings = {}, now = Date.now()) {
  const until = Date.parse(settings.claudeFreeUntil);
  return Number.isFinite(until) && +new Date(now) < until;
}

function status(provider, quotas, rows, settings, now, estimate = {}) {
  const q = quotas[provider];
  const base = { provider, known: false, error: '無法讀取額度', h5: null, week: null,
    h5ResetsAt: null, weekResetsAt: null, ...q, ...estimate };
  if (!q?.known) return { ...base, today: { total: 0, used: 0, left: 0, days: 0 }, plan: null };
  const start = new Date(now).setHours(0, 0, 0, 0);
  const first = rows.find(r => r.provider === provider && Date.parse(r.time) >= start &&
    Date.parse(r.time) <= now && (!r.weekResetsAt || Date.parse(r.weekResetsAt) > now));
  const free = provider === 'Claude' && claudeFree(settings, now);
  const reserve = free ? 0 : provider === 'Claude' ? settings.claudeWeekReserve ?? 40 : settings.gptWeekReserve ?? 0;
  const dayStart = first?.week ?? q.week;
  const today = free
    ? { total: Math.max(0, 100 - dayStart), used: Math.max(0, q.week - dayStart), left: Math.max(0, 100 - q.week), days: 1, free: true }
    : balance.dailyBudget({ ...q, dayStartWeek: dayStart, reserve, now });
  const plan = balance.plan({ ...q, left: today.left, weekPerWindow: estimate.weekPerWindow,
    h5Reserve: settings.h5Reserve ?? 10, now });
  return { ...base, error: null, today, plan };
}

function same(a, b) {
  return a.provider === b.provider && (a.model === '預設' ? '' : a.model) === b.model;
}

function firstModel(provider, settings, now = Date.now()) {
  if (provider === 'Claude') return claudeFree(settings, now) ? 'sonnet' : 'haiku';
  return settings.autoEscalate === false ? settings.codexModel || '' : settings.codexSmallModel || 'gpt-6-luna';
}

function startModel(provider, tier, settings, now = Date.now()) {
  if (settings.autoModel === false || !tier) return firstModel(provider, settings, now);
  if (provider === 'Claude' && tier === '小' && claudeFree(settings, now)) tier = '中';
  return choose.model(provider, tier, settings);
}

const { category, efficiency } = require('./model-scores');

function forTask(provider, card, experience, settings, now) {
  const { tier, why = tier } = card;
  if (settings.autoModel === false || !tier) return { model: firstModel(provider, settings, now) };
  const rows = experience.filter(r => r.provider === provider && r.tier === tier &&
    r.ext === card.ext && r.level === card.level && ['通過', '卡住'].includes(r.result)).reverse()
    .sort((a,b) => Date.parse(b.time) - Date.parse(a.time));
  const initial = startModel(provider, tier, settings, now);
  let learned = choose.learn(tier, rows, settings);
  let model = startModel(provider, learned, settings, now);
  if (tier === '小' && learned === '中' && model === initial) {
    learned = '大';
    model = startModel(provider, learned, settings, now);
  }
  return { tier, model, why: why + (model === initial ? '' : '，依經驗改用' + learned + '模型') };
}

function recovery(q, settings, now) {
  if (!q.known) return '';
  const reserve = q.provider === 'Claude' ? settings.claudeWeekReserve ?? 40 : settings.gptWeekReserve ?? 0;
  const week = Date.parse(q.weekResetsAt);
  const daily = q.week >= 100 - reserve ? week : Math.min(week, new Date(now).setHours(24,0,0,0));
  const reset = Math.max(q.today.left > 0 ? now : daily, q.plan.h5Left > 0 ? now : Date.parse(q.h5ResetsAt));
  return reset > now ? new Date(reset).toISOString() : '';
}

function next({ current, tried = [], card, tier = card?.tier, quotas = {}, samples = [], settings = {}, now = Date.now(), handoff = false, health = null }) {
  now = +new Date(now);
  // 沒登入、登入失效或滿載的供應商視同暫時不能用
  const read = p => { const q = status(p, quotas, samples, settings, now); return health && !health.usable(p) ? { ...q, known: false, error: health.label(p) } : q; };
  const waits = new Map();
  // 額度交接不受升級順序限制，指定供應商的卡只等原供應商。
  if (handoff) {
    const q = read(current.provider);
    if (!q.known) return { unknown: true };
    if (!(q.today.left <= 0 || q.plan.h5Left <= 0)) return { keep: true };
    waits.set(q.provider, recovery(q, settings, now));
    if (card.provider === '自動') {
      const provider = current.provider === 'GPT' ? 'Claude' : 'GPT';
      const other = read(provider);
      if (other.known && other.today.left > 0 && other.plan.h5Left > 0)
        return { provider, model: startModel(provider, tier, settings, now), reason: current.provider + ' 額度不足，改由 ' + provider + ' 接手' };
      waits.set(provider, recovery(other, settings, now));
    }
    return waitResult(waits);
  }
  const levels = ladder(settings);
  const index = levels.findIndex(l => same(current, l));
  if (settings.autoEscalate === false || ['Gemini','Antigravity'].includes(current.provider) || index < 0)
    return { stop: true, reason: '此模型不升級' };
  for (const level of levels.slice(index + 1)) {
    const { provider, model } = level;
    if (!['GPT', 'Claude'].includes(provider) || (card.provider !== '自動' && provider !== current.provider) ||
        same(current, level) || [...tried].some(t => typeof t === 'string' ? t === model || t === provider + ':' + model : same(t, level))) continue;
    const q = read(provider);
    if (q.known && q.today.left > 0 && q.plan.h5Left > 0)
      return { provider, model, reason: '同級修正仍失敗' };
    waits.set(provider, recovery(q, settings, now));
  }
  return waits.size ? waitResult(waits) : { stop: true, reason: '已到最高級' };
}

function waitResult(waits) {
  const reasons = [...waits].map(([p, iso]) => p + (iso ? ' 預計恢復 ' + iso : ' 恢復時間未知'));
  return { stop: true, reason: '額度不足，' + reasons.join('、'), waits: Object.fromEntries(waits),
    until: [...waits.values()].filter(Boolean).sort()[0] || '' };
}

function pick({ card = {}, tier = card.tier, why = card.why, quotas = {}, samples = [], experience = [], settings = {}, now, health = null }) {
  now = +new Date(now);
  const tomorrow = new Date(now).setHours(24, 0, 0, 0);
  const reasons = [];
  const times = [];
  const available = ['Claude', 'GPT'].map(p => status(p, quotas, samples, settings, now))
    .filter(q => {
      if (health && !health.usable(q.provider)) { reasons.push(q.provider + ' ' + health.label(q.provider)); times.push(now + 5 * 60 * 1000); return false; }
      if (!q.known) reasons.push(q.provider + ' ' + q.error);
      else {
        const daily = q.today.left <= 0;
        const short = q.plan.h5Left <= 0;
        if (!daily && !short) return true;
        reasons.push(q.provider + (daily ? ' 今日額度用完' : ' 五小時已達保留線'));
        times.push(Math.max(daily ? tomorrow : now, short ? Date.parse(q.h5ResetsAt) || tomorrow : now));
      }
      return false;
    });
  if (!available.length) return { wait: true, until: new Date(times.length ? Math.min(...times) : now + 300000).toISOString(),
    reason: reasons.join('、') };
  const task = { ...card, tier, why };
  const sameTier = r => settings.autoModel === false || !tier || !r.tier || r.tier === tier;
  const choice = (provider, reason) => {
    const selected = forTask(provider, task, experience, settings, now);
    return { provider, model: selected.model, ...(selected.tier && { tier: selected.tier }),
      reason: selected.why ? selected.why + '；' + reason : reason };
  };
  if (available.length === 1) return choice(available[0].provider, reasons.join('、'));
  if (available.some(q => q.provider === 'Claude') && claudeFree(settings, now))
    return choice('Claude', '今天 Claude 不用省，優先用 Claude');
  const [claude, gpt] = available;
  if (task.category && tier && settings.autoModel !== false && settings.autoEscalate !== false) {
    const ranked = available.map(q => efficiency(task, experience, q.provider,
      forTask(q.provider, task, experience, settings, now).model));
    if (ranked.every(Boolean)) {
      ranked.sort((a,b) => b.rate - a.rate || a.retries - b.retries || a.tokens - b.tokens);
      const [best, other] = ranked;
      if (best.rate >= .8 && (best.rate > other.rate || best.retries < other.retries || best.tokens < other.tokens * .9))
        return choice(best.provider, task.category + '交件經驗（通過率／平均重試／每次通過 Token）：' +
          ranked.map(r => r.provider + ' ' + (r.model || '預設') + ' ' + r.count + ' 筆 ' +
            Math.round(r.rate*100) + '%／' + r.retries.toFixed(1) + '／' + r.tokens).join('，'));
    }
  }
  const extensions = (card.ext || '(無)').split(',');
  function history(provider) {
    const { model } = forTask(provider, task, experience, settings, now);
    const rows = experience.filter(r => r.provider === provider &&
      sameTier(r) &&
      (settings.autoEscalate === false || !r.model || r.model === model) && r.level === card.level &&
      (r.ext || '(無)').split(',').some(ext => extensions.includes(ext)));
    const summary = rows.find(r => r.count >= 5);
    if (summary) return summary;
    const recent = rows.filter(r => ['通過', '卡住'].includes(r.result)).reverse()
      .sort((a,b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, 5);
    if (recent.length === 5) return { costUsd: recent.reduce((s,r) => s + r.costUsd, 0) / 5,
      passRate: recent.filter(r => r.result === '通過').length / 5 };
  }
  const c = history('Claude'), g = history('GPT');
  if (!c || !g) {
    const fraction = q => q.today.left / q.today.total;
    const provider = fraction(claude) >= fraction(gpt) ? 'Claude' : 'GPT';
    if (!tier || settings.autoModel === false) return choice(provider, '經驗不足，依今日剩餘額度比例選擇');
    return choice(provider, fraction(claude) === fraction(gpt) ? '今日剩餘比例相同，優先用 Claude' : provider + ' 今天剩得比較多');
  }
  // GPT 沒有美元報價，以 Claude 歷史平均單次費用為基準，按週餘量調整。
  const prices = experience.filter(r => r.provider === 'Claude' && sameTier(r) && r.costUsd > 0);
  const baseline = prices.reduce((sum, r) => sum + r.costUsd, 0) / prices.length || c.costUsd;
  const expected = c.passRate ? c.costUsd / c.passRate : Infinity;
  const gptCost = g.passRate ? baseline / g.passRate : Infinity;
  return choice(expected / (100 - claude.week) <= gptCost / (100 - gpt.week) ? 'Claude' : 'GPT',
    '依最近五次通過率、Claude 期望花費 ' + expected.toFixed(3) + ' 美元及 GPT 每週剩餘 ' + (100 - gpt.week) + '% 選擇');
}

async function snapshot(tree, settings, { force = true } = {}) {
  const quotas = await quota.readAll(settings, { force });
  const file = path.join(tree.dir, '.tree', 'usage.jsonl');
  const previous = balance.samples(file);
  for (const q of Object.values(quotas)) {
    if (!q.known) continue;
    const last = previous.findLast(r => r.provider === q.provider && (r.account || 'default') === (q.account || 'default'));
    // addSample 會忽略數值相同的樣本，跨日仍須留下第一筆。
    if (last && last.h5 === q.h5 && last.week === q.week &&
        Date.parse(last.time) < new Date(q.time).setHours(0, 0, 0, 0)) {
      fs.appendFileSync(file, JSON.stringify(q) + '\n');
    } else balance.addSample(file, q);
  }
  const samples = balance.samples(file).filter(r => (r.account || 'default') === (quotas[r.provider]?.account || 'default'));
  return { quotas, samples, now: Date.now() };
}

async function autoStatus(tree, settings = {}) {
  const { quotas, samples, now } = await snapshot(tree, settings);
  return ['Claude', 'GPT'].map(p => status(p, quotas, samples, settings, now, balance.ratio(samples, p)));
}

module.exports = { category, efficiency, claudeFree, ladder, startModel, forTask, next, pick, snapshot, autoStatus };
