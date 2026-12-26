'use strict';

function childEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'CLAUDE_CODE_OAUTH_TOKEN') delete env[key];
  }
  return env;
}

// 測試不可沿用使用者的 CLI 設定。假 CLI 用目前的 Node 執行，避開 PATH 搜尋。
function aiSpawn(cmd, args, options) {
  if (process.env.NODE_TEST_CONTEXT || process.env.TREEFLOW_TEST === '1') {
    const path = require('path');
    const fixtures = ['fake-claude', 'fake-codex'].map(f => path.resolve(__dirname, '../../test', f));
    if (fixtures.includes(cmd)) {
      return require('child_process').spawn(process.execPath, [cmd, ...args], {
        ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    }
    if (cmd !== process.execPath || args[0] !== '-e') {
      throw Error('測試禁止啟動真實 AI：找不到已登記的替身 ' + path.basename(cmd));
    }
  }
  return require('cross-spawn').spawn(cmd, args, options);
}

module.exports = { childEnv, aiSpawn };
