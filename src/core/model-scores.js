'use strict';
function category(card) {
  const s = card.goal || '';
  if (/測試|驗收|test\b/i.test(s)) return '測試';
  if (/修正|修復|修好|錯誤|bug|fix\b/i.test(s)) return '修錯';
  if (/面板|畫面|介面|動畫|音效|模型|UI\b/i.test(s)) return '呈現';
  if (/重構|拆分|整理|移除|刪掉/.test(s)) return '維護';
  return '功能';
}

function efficiency(task, rows, provider, model) {
  if (!task.category || !task.tier) return null;
  const valid = rows.filter(r => r.category === task.category && r.ext === task.ext &&
    r.level === task.level && r.tier === task.tier && r.provider === provider &&
    r.model === (model || '預設') && ['通過','卡住'].includes(r.result) &&
    r.inputTokens > 0 && r.outputTokens >= 0 && r.cardId)
    .sort((a,b) => Date.parse(b.time) - Date.parse(a.time)).slice(0,20);
  const wins = valid.filter(r => r.result === '通過').length;
  if (new Set(valid.map(r => r.cardId)).size < require('./limits').minDistinctCards || !wins) return null;
  return { provider, model, count: valid.length, rate: wins / valid.length,
    retries: valid.reduce((n,r) => n + (+r.retries || 0),0) / valid.length,
    tokens: Math.round(valid.reduce((n,r) => n + Number(r.inputTokens) + Number(r.outputTokens),0) / wins) };
}
module.exports = { category, efficiency };
