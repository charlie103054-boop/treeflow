// 有哪家就用哪家：沒有 Claude（沒裝、沒登入、登入失效）但有 GPT 時，原本固定用 Claude 的小工作改由 GPT 做。
// 兩家都有，或還不知道狀態時，一律照舊用 Claude。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const BAD = new Set(['未安裝', '未登入', '登入失效']);
const CMD = { Claude: 'claudeCmd', GPT: 'codexCmd' };
const none = () => ({});
let health = null, settings = none;
const setHealth = (h, read) => { health = h || null; settings = read || none; };
// 狀態檢查只看標準位置；裝在別處（設定填了路徑，或在 PATH 裡）不算沒裝
function elsewhere(p) {
  const cmd = settings()[CMD[p]] || (p === 'Claude' ? 'claude' : 'codex');
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd);
  return (process.env.PATH || '').split(path.delimiter).some(d => d && ['.exe', '.cmd', ''].some(x => fs.existsSync(path.join(d, cmd + x))));
}
const missing = p => {
  const s = health?.get(p).status;
  return BAD.has(s) && !(s === '未安裝' && settings !== none && elsewhere(p));
};
const noClaude = () => missing('Claude') && !missing('GPT') && health.get('GPT').status === 'ok';
const standIn = p => p === 'Claude' && noClaude() ? 'GPT' : p;

// 只給文字（可附圖），在空的暫存資料夾、唯讀沙箱裡問一次；思考量用低的，省額度
async function askGpt({ settings = {}, input, images = [], track, timeoutMs = 3 * 60 * 1000, onSpawn }) {
  const codex = require('./codex'), model = settings.codexModel || '';
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-ask-'));
  try {
    const res = await codex.runCodex({ cmd: codex.findCodex(settings.codexCmd), cwd, input, timeoutMs, ...(onSpawn ? { onSpawn } : {}), track: { ...track, model },
      args: ['exec', '--json', '--skip-git-repo-check', ...images.flatMap(f => ['-i', f]), '--sandbox', 'read-only', ...codex.isolationArgs(),
        '-c', 'model_reasoning_effort="low"', '-C', cwd, ...require('./models').codexModelArgs(model), '-'] });
    if (!res.ok || !res.lastMessage) throw Error(res.error || 'GPT 沒有回覆');
    return { text: res.lastMessage, usage: res.usage };
  } finally { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
module.exports = { setHealth, missing, noClaude, standIn, askGpt };
