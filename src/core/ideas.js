// 靈感清單：使用者一次丟多句靈感，全自動開發依序做完。
// 卡住或需要使用者決定的先標「等你決定」並跳過，全部做完寫一份總結。
'use strict';
const fs = require('fs');
const path = require('path');

const STALL_MS = 15 * 60 * 1000; // 開始後這麼久還沒拆出任何卡，就當作卡住
const DONE = ['完成', '已取消'];

const list = tree => (tree.root.ideas ||= []);
const current = tree => list(tree).find(i => i.status === '進行中');

function add(tree, text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, '').trim()).filter(Boolean);
  if (!lines.length) throw Error('請輸入至少一句靈感');
  const ideas = list(tree);
  let n = ideas.reduce((m, i) => Math.max(m, Number(String(i.id).slice(2)) || 0), 0);
  for (const line of lines) ideas.push({ id: 'I-' + String(++n).padStart(3, '0'), text: line.slice(0, 500), status: '待做' });
  tree.save();
  return ideas;
}

// 拖曳排序：把 id 移到 to 這個位置
function move(tree, id, to) {
  const ideas = list(tree);
  const i = ideas.findIndex(x => x.id === id);
  if (i < 0) throw Error('找不到靈感 ' + id);
  const [item] = ideas.splice(i, 1);
  ideas.splice(Math.max(0, Math.min(ideas.length, Number(to) || 0)), 0, item);
  tree.save();
}

function remove(tree, id) {
  const ideas = list(tree);
  const i = ideas.findIndex(x => x.id === id);
  if (i < 0) throw Error('找不到靈感 ' + id);
  if (ideas[i].status === '進行中') throw Error('進行中的靈感不能刪除，請先暫停清單');
  ideas.splice(i, 1);
  tree.save();
}

// 使用者回答了「等你決定」的題目：把答案接在靈感後面，重新排回待做。
function answer(tree, id, reply) {
  const idea = list(tree).find(x => x.id === id);
  if (!idea || idea.status !== '等你決定') throw Error('這個靈感沒有在等你決定');
  idea.text += '\n（你的決定：' + String(reply || '').trim().slice(0, 500) + '）';
  idea.status = '待做';
  delete idea.confirmed;
  delete idea.question; delete idea.suggestion;
  tree.save();
}

function setRunning(tree, on) {
  if (on) tree.root.ideasRunning = true; else delete tree.root.ideasRunning;
  tree.save();
}

function startPrompt(idea, index, total, flow = false) {
  if (flow) return [`靈感清單第 ${index}/${total} 項（${idea.id}）：${idea.text}`,
    '請用 ```功能 區塊把這一項變成功能（已經有同一個功能就寫「接續」）。使用者按了依序做，會直接開始，不用再確認。',
    '這一項的功能都做好後，程式會自動接下一項，你不用等。',
    '如果這一項會改變方向，或你無法決定，就不要輸出功能，改輸出：',
    '```靈感\n狀態: 等你決定\n問題: 一句話的問題\n建議: 建議答案\n```'].join('\n');
  return [`靈感清單第 ${index}/${total} 項（${idea.id}）：${idea.text}`,
    '請照設計摘要做完這一項：先用 ```階段 設定階段，再拆卡（會自動派工）。',
    '這一項的卡全部完成、整合驗收通過後，程式會自動接下一項，你不用等。',
    '如果這一項會改遊戲方向、需要改鎖定規格，或你無法決定，就不要拆卡，改輸出：',
    '```靈感\n狀態: 等你決定\n問題: 一句話的問題\n建議: 建議答案\n```',
    '你在這一項自己做的重要決定，請用 ```靈感 區塊的「決定:」清單記下（可和狀態一起寫，也可單獨寫）。'].join('\n');
}

// AI 回覆裡的 ```靈感 區塊：記錄決定，或把目前這項標成等你決定。
function applyBlock(tree, y) {
  const idea = current(tree);
  if (!idea) throw Error('目前沒有進行中的靈感');
  const decisions = Array.isArray(y.決定) ? y.決定.map(String) : y.決定 ? [String(y.決定)] : [];
  if (decisions.length) idea.decisions = [...(idea.decisions || []), ...decisions].slice(-20);
  if (String(y.狀態 || '').includes('等你決定')) {
    idea.status = '等你決定';
    idea.question = String(y.問題 || '需要你決定方向').slice(0, 300);
    idea.suggestion = String(y.建議 || '').slice(0, 300);
    idea.endedAt = new Date().toISOString();
  }
  tree.save();
  return idea;
}

function integrationResults(p, cards) {
  const { tree, runner } = p;
  // 沒設根驗收時，只看這批卡實際經過的分支。完全沒設就不必等紀錄。
  if (runner?.integration && !tree.root.integration?.checks?.length) {
    const results = new Map();
    for (const c of cards) {
      if (c.status === '已取消' || !tree.has(c.target)) continue;
      for (let n = tree.get(c.target); n; n = tree.parentOf(n.id)) {
        if (n.integration?.checks?.length && !results.has(n.id)) results.set(n.id, runner.integration.latest(n));
      }
    }
    return [...results.values()];
  }
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(tree.dir, '.tree', 'integration.json'), 'utf8')).root || [];
    return [rows.at(-1)];
  } catch { return [null]; }
}

// 只等明確接手這次失敗的卡，等接手卡完成才收掉原卡。
function replaced(card, cards) {
  const failedAt = Date.parse(require('./cards').lastAttempt(card)?.time);
  return cards.some(c => c.replaces === card.id && !['已取消', '卡住'].includes(c.status) && Date.parse(c.createdAt) >= failedAt);
}

// 卡片最後一次的錯誤原文，讓使用者和方案 AI 都知道卡在哪裡。
function lastError(dir, cardId) {
  try {
    const rows = fs.readFileSync(path.join(dir, '.tree', 'logs', cardId + '.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const text = rows.filter(r => r.kind === 'error').at(-1)?.text;
    return text ? '（原因：' + String(text).replace(/\s+/g, ' ').slice(0, 200) + '）' : '';
  } catch { return ''; }
}

function summaryText(ideas) {
  const by = s => ideas.filter(i => i.status === s);
  const out = ['# 靈感清單總結', '', '產生時間：' + new Date().toISOString(), ''];
  out.push('## 做完的（' + by('完成').length + '）');
  for (const i of by('完成')) {
    out.push('- ' + i.id + ' ' + i.text.split('\n')[0]);
    for (const c of i.cards || []) out.push('  - ' + c);
    for (const d of i.decisions || []) out.push('  - AI 自己決定：' + d);
  }
  out.push('', '## 跳過、等你決定的（' + by('等你決定').length + '）');
  for (const i of by('等你決定')) out.push('- ' + i.id + ' ' + i.text.split('\n')[0], '  - 問題：' + i.question, ...(i.suggestion ? ['  - 建議：' + i.suggestion] : []));
  if (by('等你看圖').length) {
    out.push('', '## 成品等你看圖的（' + by('等你看圖').length + '）');
    for (const i of by('等你看圖')) out.push('- ' + i.id + ' ' + i.text.split('\n')[0], '  - ' + i.question);
  }
  return out.join('\n') + '\n';
}

function writeSummary(tree, ideas) {
  const text = summaryText(ideas);
  const file = path.join(tree.dir, '.tree', '靈感清單總結.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return text;
}

// 每隔一段時間呼叫：看目前這項是不是做完或卡住，再接下一項。回傳要在對話顯示的訊息與要送給 AI 的提示。
// p 需要 tree、cards；busy() 表示還有卡或整合在跑。
function tick(p, { busy = () => false, now = Date.now() } = {}) {
  const tree = p.tree;
  const ideas = tree.root.ideas || [];
  const out = { say: [] };
  // 「等你看圖」的項目：成品保留（卡完成）就算完成；卡住就改成等你決定；打回重改期間繼續等
  let waitChanged = false;
  for (const w of ideas.filter(i => i.status === '等你看圖')) {
    let card = null;
    try { card = p.cards.get(w.reviewCard); } catch {}
    if (!card || card.status === '完成') {
      Object.assign(w, { status: '完成', cards: [...(w.cards || []), ...(card ? [card.id + ' ' + card.goal] : [])], endedAt: new Date(now).toISOString() });
      delete w.reviewCard;
      out.say.push('靈感清單：' + w.id + ' 你保留了成品，完成。');
      waitChanged = true;
    } else if (card.status === '卡住') {
      Object.assign(w, { status: '等你決定', question: card.id + '「' + card.goal + '」照你的意見重改後卡住了，要怎麼處理？' + lastError(tree.dir, card.id), suggestion: '看一下卡片的執行紀錄，決定要退回重做或換方法' });
      delete w.reviewCard;
      waitChanged = true;
    }
  }
  if (waitChanged) tree.save();
  if (tree.root.ideasRunning !== true || tree.root.fullAuto !== true) {
    if (!waitChanged) return {};
    writeSummary(tree, ideas);
    return out;
  }
  let idea = current(tree);
  if (idea) {
    const since = Date.parse(idea.startedAt);
    // 照流程跑的項目看功能工作的狀態，不看卡片
    // 舊版工作沒有 ideaId，才沿用建立時間判斷；新版的一般聊天會明記 null。
    const jobs = p.flow?.enabled ? p.flow.data.jobs.filter(j => Date.parse(j.createdAt) >= since &&
      (j.ideaId === undefined || j.ideaId === idea.id) && j.status !== '已取消') : [];
    if (jobs.length) {
      const ask = jobs.find(j => j.status === '等你決定');
      if (!ask && jobs.some(j => !['等你打勾', '完成'].includes(j.status))) return out.say.length ? out : {};
      const names = jobs.map(j => p.flow.feature(j.feature)?.name || j.id);
      Object.assign(idea, ask ? { status: '等你決定', question: '「' + (p.flow.feature(ask.feature)?.name || '') + '」：' + ask.ask, suggestion: '在對話裡那張卡回答就會繼續，這裡可以按「不做了」收掉' }
        : { status: '完成', cards: names }, { endedAt: new Date(now).toISOString() });
      out.say.push('靈感清單：' + idea.id + (ask ? ' 需要你決定，先做下一項。' : ' 做好了（' + names.join('、') + '），等你打勾。'));
      tree.save();
      return out;
    }
    const all = p.cards.all().filter(c => !p.flow?.enabled || !p.flow.owner(c.id));
    const cards = all.filter(c => Date.parse(c.createdAt) >= since);
    const dead = cards.filter(c => p.runner?.queue?.includes(c.id)).flatMap(c => p.runner.dependencyWait(c).dead);
    const failed = cards.filter(c => c.status === '卡住' && !p.runner?.queue?.includes(c.id));
    const stuck = failed.find(c => !replaced(c, cards));
    const takenOver = stuck ? [] : failed;
    // 回答後重新排入的項目：AI 看過後沒有再開卡，而先前的卡都結束、整合驗收也過了，就是做完了。
    const first = Date.parse(idea.firstStartedAt);
    const earlier = !cards.length && first < since ? all.filter(c => Date.parse(c.createdAt) >= first) : [];
    const results = integrationResults(p, cards.length ? cards : earlier);
    const passed = results.every(r => r?.ok && Date.parse(r.time) >= (cards.length ? since : first));
    // 成品等你看圖，其他卡都做完了：標「等你看圖」，先做下一項（不花 token、不逾時）
    const review = cards.find(c => c.status === '驗收中' && [...(c.attempts || [])].reverse().find(a => a.type === '執行')?.modelReview);
    if (!stuck && review && !busy() && cards.every(c => DONE.includes(c.status) || c.status === '驗收中')) {
      Object.assign(idea, { status: '等你看圖', reviewCard: review.id, question: review.id + '「' + review.goal + '」的成品等你看圖決定保留或打回', endedAt: new Date(now).toISOString() });
      out.say.push('靈感清單：' + idea.id + ' 成品等你看圖，先做下一項。');
      tree.save();
      idea = null;
    } else if (stuck || dead.length) {
      if (busy()) return out.say.length ? out : {}; // AI 可能正在想辦法接手，等它忙完再判斷
      const question = stuck ? stuck.id + '「' + stuck.goal + '」卡住了，要怎麼處理？' + lastError(tree.dir, stuck.id)
        : '前置卡 ' + dead.join('、') + '，要重做前置卡還是取消後面的卡？';
      Object.assign(idea, { status: '等你決定', question, suggestion: '看一下卡片的執行紀錄，決定要退回重做或換方法', endedAt: new Date(now).toISOString() });
      out.say.push('靈感清單：' + idea.id + ' 卡住，先跳過，記成等你決定。');
    } else if (takenOver.length && !busy() && cards.every(c => DONE.includes(c.status) || takenOver.includes(c))) {
      // 接手的卡做完了：收掉舊卡，整合驗收才會開始跑。
      for (const c of takenOver) p.runner.cancel(c.id, '已由後來的卡接手完成');
      return out.say.length ? out : {};
    } else if (cards.length && cards.every(c => DONE.includes(c.status)) && !busy() && passed) {
      Object.assign(idea, { status: '完成', cards: cards.filter(c => c.status === '完成').map(c => c.id + ' ' + c.goal), endedAt: new Date(now).toISOString() });
      out.say.push('靈感清單：' + idea.id + ' 完成（' + cards.length + ' 張卡）。');
    } else if (cards.length && cards.every(c => DONE.includes(c.status)) && !busy() &&
               results.some(r => r && Date.parse(r.time) >= since && !r.ok && !r.repairId)) {
      // 修正卡已開到上限，不會再有新卡，不能無聲等下去。
      Object.assign(idea, { status: '等你決定', question: '整合驗收修正多次仍沒通過，要怎麼處理？', suggestion: '看整合驗收的錯誤訊息，換方法重做', endedAt: new Date(now).toISOString() });
      out.say.push('靈感清單：' + idea.id + ' 整合驗收修正多次仍沒通過，先跳過，記成等你決定。');
    } else if (earlier.length && now - since > 10000 && !busy() && earlier.every(c => DONE.includes(c.status)) && passed) {
      Object.assign(idea, { status: '完成', cards: earlier.filter(c => c.status === '完成').map(c => c.id + ' ' + c.goal), endedAt: new Date(now).toISOString() });
      out.say.push('靈感清單：' + idea.id + ' 完成（先前的 ' + earlier.length + ' 張卡已做完）。');
    } else if (!cards.length && now - since > STALL_MS) {
      Object.assign(idea, { status: '等你決定', question: 'AI 沒有拆出任務卡，這個靈感要怎麼做？', suggestion: '把靈感寫得更具體一點再排回清單', endedAt: new Date(now).toISOString() });
      out.say.push('靈感清單：' + idea.id + ' 一直沒有拆出卡，先跳過。');
    } else return out.say.length ? out : {};
    tree.save();
  }
  if (busy()) return out;
  const next = ideas.find(i => i.status === '待做');
  if (next) {
    next.status = '進行中';
    next.startedAt = new Date(now).toISOString();
    next.firstStartedAt ||= next.startedAt;
    tree.save();
    const index = ideas.indexOf(next) + 1;
    out.say.push('靈感清單：開始第 ' + index + ' 項 ' + next.id + '：' + next.text.split('\n')[0]);
    out.prompt = startPrompt(next, index, ideas.length, !!p.flow?.enabled);
    out.ideaId = next.id;
    return out;
  }
  // 全部處理完：寫總結並停止
  delete tree.root.ideasRunning;
  tree.save();
  const text = writeSummary(tree, ideas);
  out.say.push('靈感清單全部處理完，總結在 .tree/靈感清單總結.md：\n' + text);
  out.finished = true;
  return out;
}

module.exports = { add, move, remove, answer, setRunning, tick, applyBlock, summaryText, startPrompt, current };
