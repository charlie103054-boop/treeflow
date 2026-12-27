'use strict';

module.exports = function register({ handle, need, registry, active, busy, history, checkId, pushProject }) {
  const { checkProvider } = require('../core/runner');
  const { normalize, validate } = require('../core/cards');
  // ---- 任務卡 ----
  const defaultAI = (s, provider) => {
    const anyAi = require('../core/any-ai');
    if (s.autoModel !== false && (!provider || provider === '自動')) return anyAi.noClaude() ? 'GPT' : '自動';
    if (provider) return provider;
    return anyAi.standIn(s.defaultProvider === 'Gemini' && s.showGemini !== true ? 'Claude' : s.defaultProvider);
  };
  handle('card:create', (fields) => {
    const s = registry.settings();
    const data = { ...fields, provider: defaultAI(s, fields.provider),
      model: fields.model ?? (s.autoModel === false ? s.defaultModel : '') };
    checkProvider(data.provider);
    need().cards.create(data);
    return need().snapshot();
  });
  handle('card:quick', (branchId, fields = {}) => {
    const p = need();
    if (p.tree.get(branchId).type !== 'branch') throw new Error('只能在分支上叫 agent');
    const s = registry.settings();
    const { provider, checks } = normalize({
      provider: defaultAI(s, fields.provider),
      checks: fields.checks,
    });
    checkProvider(provider);
    const card = p.cards.create({
      target: branchId,
      goal: (fields.goal || '').trim(),
      // 可讀可寫留空：範圍自動＝這個分支子樹
      provider,
      model: (fields.model || '').trim() || (s.autoModel === false && provider === 'Claude' ? 'sonnet' : ''),
      checks,
      humanReview: checks.length === 0,
    });
    p.runner.enqueue(card.id);
    return { id: card.id, snapshot: p.snapshot() };
  });
  handle('card:update', (id, fields) => {
    const p = need();
    const c = p.cards.get(id);
    if (!['待辦', '卡住'].includes(c.status)) throw new Error('只有「待辦」或「卡住」的卡可以修改');
    checkProvider(fields.provider, c.provider);
    validate(normalize({ ...c, ...fields }));
    p.cards.update(id, { ...fields, ...('checks' in fields && { checksReviewed: true }) });
    return p.snapshot();
  });
  handle('card:yaml', (id) => need().cards.toYaml(need().cards.get(id)));
  const action = method => (id, ...args) => {
    const p = need();
    p.runner[method](id, ...args);
    return p.snapshot();
  };
  handle('card:run', action('enqueue'));
  handle('card:recheck', async id => {
    const p = need();
    if (busy()) throw Error('請等發版動作完成');
    await p.runner.recheck(id);
    return p === active() ? p.snapshot() : null;
  });
  handle('card:stop', (id) => {
    const p = need(), j = p.flow.owner(id);
    if (j?.status === '進行中') {
      p.flow.stop(j, '你停止了 ' + id + '，要怎麼繼續？', '說說看要怎麼改，或直接取消');
      p.flow.store();
    }
    p.runner.stop(id);
    return p.snapshot();
  });
  for (const method of ['cancel','restore','approve','reject','reassign'])
    handle('card:' + method, action(method));
  handle('card:logs', (id) => {
    try {
      return history(id);
    } catch {
      return [];
    }
  });
  handle('card:decide', async (id, answer) => {
    checkId(id, /^T-\d+$/);
    const p = need();
    const before = p.cards.get(id);
    const pick = before.decision === require('../core/runner').REF_PICK;
    if (pick) p.runner.checkDispatch(before);
    const card = await p.cards.decide(id, answer);
    if (pick) p.runner.afterRefPick(id, answer);
    if (active() === p) pushProject();
    return card;
  });
};
