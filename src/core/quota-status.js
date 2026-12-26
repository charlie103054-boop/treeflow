'use strict';
const fs = require('fs');
const path = require('path');

function createQuotaReader(read = (tree, settings) => require('./auto').autoStatus(tree, settings)) {
  let last;
  const active = new Map();
  return async function getQuota(dir, settings, force, demo) {
    const providers = ['Claude', 'GPT'];
    if (demo) return providers.map((provider, i) => ({
      provider, known: true, h5: 18 + i * 10, week: 30 + i, weekPerWindow: 8,
      h5ResetsAt: '2030-01-01T05:00:00Z', weekResetsAt: '2030-01-05T00:00:00Z',
      today: { total: 10 + i, used: 3 + i, left: 7, days: 4 }, plan: { windows: 0.875 },
    }));
    const key = JSON.stringify([dir, settings.claudeCmd, settings.codexCmd,
      settings.claudeWeekReserve, settings.gptWeekReserve, settings.h5Reserve]);
    if (active.has(key)) return active.get(key);
    if (!force && last?.key === key && Date.now() < last.until) return last.rows;
    const job = Promise.resolve().then(async () => {
      fs.mkdirSync(path.join(dir, '.tree'), { recursive: true });
      const rows = await read({ dir }, settings);
      last = { key, rows, until: Date.now() + 60000 };
      return rows;
    }).catch(() => providers.map(provider => ({ provider, known: false, error: '讀取額度失敗' })))
      .finally(() => active.delete(key));
    active.set(key, job);
    return job;
  };
}
module.exports = { createQuotaReader };
