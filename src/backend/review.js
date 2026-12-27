'use strict';

module.exports = function register({ handle, need, checkId }) {

  const skills = require('../core/skills');
  handle('skill:read', (id) => {
    checkId(id);
    return skills.read(need().tree, id);
  });
  handle('skill:save', (id, patch) => {
    checkId(id);
    const p = need();
    if (p.tree.get(id)?.type !== 'branch') throw Error('只能在分支上儲存技能');
    return skills.save(p.tree, id, patch);
  });
  handle('skill:search', (text) => skills.search(need().tree, text));
  handle('stats:summary', () => {
    const p = need();
    return require('../core/stats').summary(p.tree, p.cards);
  });
  handle('retro:list', () => need().runner.retro.list());
  handle('retro:approve', (id, text) => {
    checkId(id);
    return need().runner.retro.approve(id, text);
  });
  handle('retro:reject', (id) => {
    checkId(id);
    return need().runner.retro.reject(id);
  });
  handle('modeltest:start', (cardId, candidates) => {
    checkId(cardId, /^T-\d+$/);
    return need().modelTest.start(cardId, candidates);
  });
  handle('modeltest:reveal', (id) => {
    checkId(id);
    return need().modelTest.reveal(id);
  });
  handle('modeltest:table', () => require('../core/model-test').table(need().tree));

  // ---- 版本 ----
  handle('history:versions', (fileId) => need().history.versions(fileId));
  handle('history:changes', () => need().history.changes(300));
  handle('history:restore', async (fileId, oid) => {
    if (need().runner.running.size) throw new Error('有任務卡正在執行，請等它結束再退回');
    await need().history.restore(fileId, oid);
    return need().snapshot();
  });
};
