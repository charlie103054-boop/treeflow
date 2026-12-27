'use strict';
const context = require('./context');

module.exports = function header(chat, text = '') {
  const all = chat.cards.all();
  const build = () => {
    const lines = ['【樹大綱】', chat.outlineText(false), '', '【介面摘要索引】'];
    const idx = chat.summaryIndex(120);
    lines.push(...(idx.length ? idx : ['（沒有程式檔）']));
    lines.push('', '【任務卡狀態】');
    if (!all.length) lines.push('（目前沒有任務卡）');
    for (const c of all) lines.push(chat.cardLine(c));
    const logs = chat.recentLogs(all);
    if (logs.length) lines.push('', '【最近完成或卡住的卡】', ...logs);
    lines.push('', ...(chat.flow?.enabled ? [] : [`【自動派工】${chat.settings.autoDispatch ? '開' : '關'}`]), '');
    return lines.join('\n');
  };
  const cap = Math.min(20000, Math.floor(context.budget(chat.settings) * 0.38));
  if (chat.settings.focusContext !== false && all.length > require('./limits').focusAboveCards &&
      !/全部|所有|整體|全局|總覽|全案|整個|列出|進度|統計|overview|\ball\b/i.test(text)) {
    const chosen = new Set(text.toUpperCase().match(/T-\d+/g) || []);
    const words = new Set(text.match(/[a-zA-Z_]\w{4,}/g) || []);
    for (const m of text.matchAll(/(?=([\u3400-\u9fff]{2}))/g)) words.add(m[1]);
    for (const c of all) {
      const title = c.goal + ' ' + (chat.tree.get(c.target)?.name || '');
      const hits = [...words].filter(w => title.includes(w));
      if (hits.some(w => w.length >= 5) || hits.length >= 2) chosen.add(c.id);
    }
    const byId = new Map(all.map(c => [c.id,c]));
    if (chosen.size) for (const c of all) {
      if (c.decision || c.status === '進行中') chosen.add(c.id);
    }
    for (const id of chosen) for (const dep of byId.get(id)?.dependsOn || []) chosen.add(dep);
    if (chosen.size && chosen.size < all.length / 2 && [...chosen].every(id => byId.has(id))) {
      const subset = [...chosen].map(id => byId.get(id));
      const focus = ['【任務卡狀態】相關 ' + subset.length + ' / ' + all.length + ' 張，非完整清單',
        ...subset.map(c => chat.cardLine(c)), '【介面摘要索引】',
        ...chat.summaryIndex(12, new Set(subset.map(c => c.target))),
        '【最近結果】', ...chat.recentLogs(subset),
        '需要其他內容時用 Read 核對 project.tree.json 與 .tree/cards/<卡號>.yaml',
        ...(chat.flow?.enabled ? [] : ['【自動派工】' + (chat.settings.autoDispatch ? '開' : '關')])].join('\n');
      if (focus.length < cap && focus.length < all.length * 70) return focus;
    }
  }
  const full = chat.tree.allFiles().length < 150 && all.length <= 80 ? build() : '';
  if (full && full.length <= cap) return full;
  const ids = new Set((text.toUpperCase().match(/T-\d+/g) || []));
  const priority = c => ids.has(c.id) ? 0 : c.decision || c.status === '進行中' ? 1 :
    ['完成','已取消'].includes(c.status) ? 3 : 2;
  const cards = [...all].reverse().sort((a,b) => priority(a) - priority(b));
  return [
    '【任務卡狀態】共 ' + all.length + ' 張，優先列出本輪提及與未結案卡片',
    context.clip(cards.slice(0, 100).map(c => chat.cardLine(c)).join('\n'), Math.floor(cap * .40)),
    '【樹大綱】', context.clip(chat.outlineText(true), Math.floor(cap * .22)),
    '【介面摘要索引】', context.clip(chat.summaryIndex(40).join('\n'), Math.floor(cap * .16)),
    '【最近結果】', context.clip(chat.recentLogs(all).join('\n'), Math.floor(cap * .12)),
    '（已精簡，可用 Read 核對 project.tree.json 與 .tree/cards/<卡號>.yaml）',
    ...(chat.flow?.enabled ? [] : ['【自動派工】' + (chat.settings.autoDispatch ? '開' : '關')]),
  ].join('\n');
};
