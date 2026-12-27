'use strict';

module.exports = function register({ handle, need, agents }) {
  // ---- 檔案 agent ----
  // 只接受檔案節點（type 為 file），分支與根節點不能當成檔案 agent 的對象
  function fileOf(fileId) {
    const p = need();
    if (p.tree.get(fileId).type !== 'file') throw new Error('只能對檔案節點使用 agent');
    return p;
  }
  handle('agent:messages', (fileId) => agents.messages(fileOf(fileId).tree, fileId));
  handle('agent:send', async (fileId, text) => await fileOf(fileId).fileAgent.send(fileId, text));
  handle('agent:memory', (fileId) => agents.readMemory(fileOf(fileId).tree, fileId));
  handle('agent:status', () => agents.status(need().tree));

  // ---- 樹 ----
  handle('tree:addBranch', (parentId, name, description) => {
    if (!name || !name.trim()) throw new Error('請輸入分支名稱');
    need().tree.addBranch(parentId, name.trim(), (description || '').trim());
    return need().snapshot();
  });
  handle('tree:rename', (id, name) => {
    if (!name || !name.trim()) throw new Error('名稱不可空白');
    need().tree.rename(id, name.trim());
    return need().snapshot();
  });
  handle('tree:setDescription', (id, text) => {
    need().tree.setDescription(id, (text || '').trim());
    return need().snapshot();
  });
  handle('tree:remove', (id) => {
    need().tree.remove(id);
    return need().snapshot();
  });
  handle('tree:move', (id, parentId) => {
    need().tree.move(id, parentId);
    return need().snapshot();
  });
};
