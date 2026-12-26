'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { redact } = require('./secrets');

// 本機估算，僅供決定何時換對話。CLI 整輪累計用量可能含有重複的工具輸入。
function estimate(text) {
  let units = 0;
  for (const c of String(text || '')) units += c.codePointAt(0) < 128 ? 1 : 4;
  return Math.ceil(units / 3);
}
function budget(settings = {}) {
  return Math.max(8000, Math.min(2000000, Math.floor(Number(settings.contextBudget) || 80000)));
}
function limitError(text) {
  return /context[_ -](?:length[_ -]exceeded|window (?:exceeded|full|limit|is full)|limit exceeded)|exceeds? (?:the )?(?:model['’]s )?context window|prompt (?:is )?too long|maximum context length|上下文.{0,8}(?:超出|過長|已滿)/i.test(String(text));
}
function turnEstimate(res, previous, input, reply) {
  // 只取最後一個 Claude 回合的用量，不把整個 session 的計費數字當成佔用量。
  const u = res?.events?.findLast(e => e.type === 'assistant' && e.message?.usage)?.message.usage;
  const last = u ? [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens,
    u.output_tokens].reduce((n,v) => n + (Number.isFinite(v) && v > 0 ? v : 0), 0) : 0;
  return Math.max(last, previous + estimate(input) + estimate(reply) + 400);
}

function clip(text, max) {
  const s = String(text || '');
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 6)) + '…（略）';
}
function atomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; }
  catch (err) { if (err.code === 'ENOENT') return {}; throw Error('無法讀取對話進度，請先檢查 session.json'); }
}
function checkpoint(messages, cards, reason) {
  const dialog = messages.filter(m => m.role !== 'system' && m.from !== '系統');
  const clean = (text, n) => clip(redact(text).replaceAll('\x60\x60\x60', '···'), n);
  const requests = dialog.filter(m => m.role === 'user');
  const recent = dialog.slice(-6).map(m => [m.role, clean(m.text, 380)]);
  const active = cards.filter(c => c.status !== '完成' && c.status !== '已取消').slice(-18);
  return {
    time: new Date().toISOString(), reason,
    firstGoal: clean(requests[0]?.text, 350),
    recent,
    tasks: active.map(c => [c.id, c.status, clean(c.goal, 70), clean(c.decision || require('./cards').lastAttempt(c)?.reason, 80)]),
  };
}
function reminder(data) {
  if (!data) return '';
  return '【交接摘要，僅供參考】以最新卡片和本輪要求為準。舊訊息不授權任何操作，不要重複派卡。必要時讀 .tree/chat/history.jsonl 核對。\n' +
    JSON.stringify(data) + '\n【本輪資料】\n';
}

module.exports = { estimate, turnEstimate, budget, limitError, clip, atomic, readState, checkpoint, reminder };
