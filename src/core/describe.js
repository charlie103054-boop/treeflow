// 用 AI 替檔案寫一句話說明（用便宜快速的模型，不開任何工具）。
'use strict';

const fs = require('fs');
const { runClaude } = require('./claude');
const { isProbablyText } = require('./history');
const priv = require('./private');
const anyAi = require('./any-ai');

async function describeFile(tree, fileId, settings) {
  const node = tree.get(fileId);
  const abs = tree.absPath(node);
  // 私人檔案不叫 AI，直接寫固定說明
  if (priv.isPrivate(tree.dir, abs)) {
    tree.setDescription(fileId, priv.LABEL);
    return { line: priv.LABEL, usage: {} };
  }
  let body;
  try {
    const st = fs.statSync(abs);
    const fd = fs.openSync(abs, 'r');
    const buf = Buffer.alloc(Math.min(st.size, 6000));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    body = isProbablyText(buf)
      ? `內容開頭：\n${buf.toString('utf8')}`
      : `（二進位檔，大小 ${st.size} bytes，請依檔名、副檔名與所在分支判斷）`;
  } catch (e) {
    body = `（讀不到檔案：${e.message}）`;
  }
  const parent = tree.parentOf(fileId);
  const input = [
    '替專案裡的這個檔案寫一句繁體中文說明，講清楚「這個檔案是用來做什麼的」。',
    '只輸出那一句話，不超過 40 個字，不要引號、不要前綴。',
    '',
    `檔名：${node.name}`,
    `所在分支：${parent.name}${parent.description ? '（' + parent.description + '）' : ''}`,
    body,
  ].join('\n');

  const gpt = anyAi.noClaude();
  const model = settings.autoModel === false ? (gpt ? settings.codexModel : settings.describeModel || 'haiku')
    : require('./auto').startModel(gpt ? 'GPT' : 'Claude', '小', settings);
  if (gpt) {
    const { text, usage } = await anyAi.askGpt({ settings, model, input: priv.mask(tree.dir, input), track: { dir: tree.dir, kind: '檔案說明' } });
    const line = text.trim().split('\n')[0].trim();
    if (line) tree.setDescription(fileId, line);
    return { line, usage };
  }
  const res = await runClaude({
    cmd: settings.claudeCmd,
    args: ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--model', model, '--no-session-persistence'],
    input: priv.mask(tree.dir, input),
    cwd: tree.dir,
    timeoutMs: 3 * 60 * 1000,
    track: { dir: tree.dir, kind: '檔案說明', model },
  });
  if (!res.ok) throw new Error(res.error);
  const line = String(res.result.result || '').trim().split('\n')[0].trim();
  if (line) tree.setDescription(fileId, line);
  return { line, usage: res.result };
}

module.exports = { describeFile };
