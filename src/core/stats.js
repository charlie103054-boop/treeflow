'use strict';

const fs = require('fs');
const path = require('path');
const { Runner, overlap } = require('./runner');
const { CardStore } = require('./cards');

function elapsed(start, end) {
  const ms = end - start;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function stagesOf(tree, cardId) {
  const result = { queueMs: null, aiMs: null, checkMs: null, retryMs: null };
  if (!/^T-\d{3,}$/.test(cardId)) return result;
  let log;
  try {
    log = fs.readFileSync(path.join(tree.dir, '.tree', 'logs', cardId + '.jsonl'), 'utf8');
  } catch { return result; }
  let card;
  try { card = new CardStore(tree.dir).get(cardId); } catch { /* 仍可使用日誌 */ }

  // 只統計最近一次派工，重試輪次不重複計入首輪 AI 與驗收。
  let queued, done, run;
  const rounds = [];
  for (const line of log.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || (event.cardId && event.cardId !== cardId)) continue;
    const { kind, text, time } = event;
    const at = typeof time === 'number' ? time : Date.parse(time);
    if (kind === 'info' && text === '已排入執行佇列') {
      queued = at;
      rounds.length = 0;
      run = done = undefined;
      continue;
    }
    const match = kind === 'info' && /^第\s*(\d+)\s*次執行/.exec(text);
    if (match) {
      const number = Number(match[1]);
      if (number === 1 && rounds.length) {
        rounds.length = 0;
        queued = done = undefined;
      }
      run = { number, start: at };
      rounds.push(run);
    } else if (run && kind === 'usage') run.usage = at;
    else if (run && (kind === 'check-ok' || kind === 'check-fail')) run.check = at;
    else if (kind === 'done') {
      done = at;
      run = undefined;
    }
  }
  const [first, retry] = rounds;
  if (first?.number === 1) {
    result.queueMs = elapsed(queued, first.start);
    result.aiMs = elapsed(first.start, first.usage);
    result.checkMs = elapsed(first.usage, first.check);
  }
  const last = rounds.at(-1);
  const attempt = card?.attempts.filter(a => a?.type === '執行').at(-1);
  const finished = Date.parse(attempt?.time);
  const recorded = finished >= last?.start && attempt?.runs === last.number;
  if (retry?.number === 2 && (done >= last.start || recorded)) {
    const end = last.check ?? (card?.checks.length === 0 ? last.usage : undefined);
    result.retryMs = elapsed(retry.start, end);
  }
  return result;
}

function summary(tree, cards) {
  const runner = new Runner({ tree });
  const stages = [];
  const parallel = [];
  const scopes = [];
  const all = Array.isArray(cards) ? cards : cards.all();
  const completed = new Set(all.filter(c => c.status === '完成').map(c => c.id));
  let unknownScope = false;
  for (const card of all) {
    if (card.status !== '進行中') continue;
    try { scopes.push(runner.expand(runner.writeEntries(card))); }
    catch { unknownScope = true; }
  }
  for (const card of all) {
    for (const [stage, ms] of Object.entries(stagesOf(tree, card.id))) {
      if (ms !== null) stages.push({ cardId: card.id, stage, ms });
    }
    if (unknownScope || card.status !== '待辦' || card.decision?.trim() || card.dependsOn?.some(id => !completed.has(id))) continue;
    let writes;
    try { writes = runner.expand(runner.writeEntries(card)); }
    catch { continue; } // 無法確認範圍的卡不建議並行
    if (scopes.some(scope => overlap(writes, scope))) continue;
    scopes.push(writes);
    parallel.push(card.id);
  }
  return { slowest: stages.sort((a, b) => b.ms - a.ms).slice(0, 5), parallel };
}

module.exports = { stagesOf, summary };
