'use strict';
const fs = require('fs');
const { norm } = require('./tree');
const { summaryOf } = require('./summary');
const context = require('./context');

module.exports = function catalog(runner, writeAbs, refEntries, fullAbs = [], max = 120, card = null) {
  const skip = new Set(fullAbs.map(norm));
  const items = [];
  for (const abs of writeAbs) if (!skip.has(norm(abs))) { skip.add(norm(abs)); items.push({ abs, tag: '可寫' }); }
  if (refEntries.length) {
    for (const abs of runner.expand(refEntries).files) {
      if (!skip.has(norm(abs))) { skip.add(norm(abs)); items.push({ abs, tag: '參考' }); }
    }
  }
  if (!items.length) return '';
  const lines = [
    '',
    '介面摘要目錄（程式自動產生，不是原始碼）：',
    '- 先看摘要決定要動哪些檔案，只讀你真的需要的「可寫」檔案全文，不要逐一打開。',
    '- 「參考」檔只能看摘要、不能讀也不能改，照摘要裡的函式名稱與參數使用。',
  ];
  items.sort((a,b) => Number(b.tag === '參考') - Number(a.tag === '參考'));
  items.forEach(({ abs, tag }, i) => {
    const node = runner.tree.findFileByAbs(abs);
    const rel = runner.tree.relOf(abs);
    let text = i < max ? summaryOf(runner.tree.dir, abs, { description: node?.description || '' }) : null;
    if (text && tag === '可寫' && card && runner.settings.focusContext !== false) {
      const wanted = new Set([card.goal, card.details, ...(card.provides || []), ...(card.uses || [])]
        .join(' ').match(/[A-Za-z_]\w*/g) || []);
      const rows = text.split('\n');
      const matches = rows.filter(row => {
        const m = /^- (?:class\s+)?([\w$.:]+)/.exec(row);
        return m && wanted.has(m[1].split(/[.:]/).pop());
      });
      if (matches.length && rows.length > matches.length + 6)
        text = [rows[0], '任務提及的函式（節選，請讀可寫檔核對其他定義）', ...matches].join('\n');
      if (matches.length && runner.settings.compactDelivery !== false && /\.luau?$/i.test(abs)) {
        try {
          const source = fs.readFileSync(abs, 'utf8').split('\n');
          const hints = [];
          source.forEach((line, index) => {
            const name = /^\s*(?:local\s+)?function\s+([\w.:]+)\s*\(/.exec(line)?.[1];
            if (name && wanted.has(name.split(/[.:]/).pop())) hints.push(name + ' L' + (index + 1));
          });
          if (hints.length) text += '\n先用 Read 的 offset 和 limit 讀取附近 ' + require('./limits').luaReadLines + ' 行，必要再擴大：' + hints.slice(0,6).join('、');
        } catch {}
      }
    }
    if (text) lines.push('', `## [${tag}] ${rel}`, text.split('\n').slice(1).join('\n').trim());
    else lines.push(`- [${tag}] ${rel}${node?.description ? ' — ' + node.description : fs.existsSync(abs) ? '' : '（新檔，尚未存在）'}`);
  });
  return context.clip(lines.join('\n'), Math.min(24000, Math.floor(context.budget(runner.settings) * 0.35)));
};
