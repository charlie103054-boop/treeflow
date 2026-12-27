'use strict';

const levels = ['小', '中', '大'];

function tier(task) {
  const kind = typeof task === 'string' ? task : task.kind || task.type;
  if (['檔案說明', '函式說明'].includes(kind)) return { tier: '小', why: kind };
  if (['功能拆工作', '函式分類', '看圖判斷'].includes(kind)) return { tier: '中', why: kind };
  const { lines = 0, goalLength = 0, uses = 0, writes = 1, integrationFailure } = task;
  if (integrationFailure) return { tier: '大', why: '整合驗收失敗，需修正' };
  if (lines > 800) return { tier: '大', why: '大檔案，' + lines + ' 行' };
  if (uses >= 8) return { tier: '大', why: '依賴較多，' + uses + ' 個' };
  if (writes >= 5) return { tier: '大', why: '要改 ' + writes + ' 個檔案' };
  if (lines <= 200 && goalLength <= 400 && uses <= 2 && writes === 1)
    return { tier: '小', why: '小改動，' + lines + ' 行' };
  if (writes !== 1) return { tier: '中', why: '可寫檔案 ' + writes + ' 個' };
  if (uses > 2) return { tier: '中', why: '有 ' + uses + ' 個依賴' };
  if (goalLength > 400) return { tier: '中', why: '工作說明 ' + goalLength + ' 字' };
  return { tier: '中', why: '中等改動，' + lines + ' 行' };
}

function learn(tier, rows, settings = {}) {
  const index = levels.indexOf(tier);
  const recent = level => rows.filter(r => {
    if (r.model == null) return r.tier === level;
    const name = r.model === '預設' ? '' : r.model;
    const provider = r.provider || (['haiku', 'sonnet', 'opus'].includes(name) ? 'Claude' : 'GPT');
    return name === model(provider, level, settings);
  }).slice(0, 5);
  const current = recent(tier);
  const passed = current.filter(r => r.result === '通過').length;
  if (index < 2 && current.length >= 3 && passed < current.length / 2) return levels[index + 1];
  if (index > 0 && passed === 5 && current.every(r => r.retries === 0) &&
      !recent(levels[index - 1]).some(r => r.result === '卡住')) return levels[index - 1];
  return tier;
}

function ladder(settings = {}) {
  return settings.modelLadder ?? [
    { provider: 'GPT', model: settings.codexSmallModel || 'gpt-6-luna' },
    { provider: 'GPT', model: settings.codexModel || '' },
    ...['haiku', 'sonnet', 'opus'].map(model => ({ provider: 'Claude', model })),
  ];
}

function model(provider, tier, settings = {}) {
  const models = ladder(settings).filter(l => l.provider === provider);
  const index = provider === 'GPT' ? Number(tier === '大') : Number(tier !== '小');
  return models[Math.min(index, models.length - 1)]?.model;
}

module.exports = { tier, learn, model, ladder };
