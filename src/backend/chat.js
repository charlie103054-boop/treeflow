'use strict';

module.exports = function register({ handle, need, registry, aiHealth, active }) {
  handle('chat:messages', () => need().chat.messages());
  handle('chat:send', (text, opts) => need().chat.send(text, { dialog: true,
    quote: typeof opts?.quote === 'string' ? opts.quote : undefined }));
  handle('chat:edit', (id, text) => need().chat.edit(id, text, { dialog: true }));
  handle('chat:archive', () => {
    const chat = need().chat;
    return chat.enqueue(() => chat.archive());
  });
  handle('chat:context', () => need().chat.contextStatus());
  handle('chat:model', () => {
    const s = registry.settings();
    return { ...need().chat.modelStatus(), def: { provider: s.chatProvider || 'Claude', model: s.chatModel || 'sonnet' } };
  });
  // 只讀 TreeFlow 自己的紀錄和額度，不會叫 AI
  handle('usage:periods', async () => {
    const reserve = require('../core/reserve'), held = {};
    for (const p of ['Claude', 'GPT']) { const hit = await reserve.check(p); if (hit) held[p] = hit; }
    return { ...require('../core/usage').periods(registry.list().map(p => p.dir), active()?.tree.dir), held };
  });
  handle('chat:setModel', (provider, model) => {
    if (aiHealth.summary().some(a => a.provider === provider && a.needsLogin)) throw Error(provider + ' 還沒登入，請先登入');
    return need().chat.setModel(provider, model);
  });
  handle('chat:rotate', () => need().chat.requestRotation());
  handle('chat:setAutoDispatch', (on) => {
    const s = registry.saveSettings({ autoDispatch: !!on });
    if (active()) {
      active().runner.settings = s;
      if (active().chat) active().chat.settings = s;
      if (active().fileAgent) active().fileAgent.settings = s;
    }
    return s;
  });
};
