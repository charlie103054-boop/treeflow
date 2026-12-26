// 安全的 Markdown 顯示：只用 DOM 建元素、只放純文字，不解析也不執行任何 HTML 或腳本。
// 支援：標題、粗體、斜體、行內程式碼、清單（含核取方塊）、引言、分隔線、表格、程式碼區塊（顏色＋複製）、連結（點了只複製網址）。
window.TFMd = (() => {
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  function copy(text, btn) {
    const done = () => { if (btn) { const t = btn.textContent; btn.textContent = '已複製'; setTimeout(() => { btn.textContent = t; }, 1200); } };
    try { navigator.clipboard.writeText(text).then(done, done); } catch { done(); }
  }

  // 行內：**粗**、*斜*、`碼`、[文字](網址)、~~刪除~~
  const INLINE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|~~[^~\n]+~~|(?<![*\w])\*[^*\n]+\*(?!\w))/g;
  function inline(text, parent) {
    let last = 0;
    for (const m of String(text).matchAll(INLINE)) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      const t = m[0];
      if (t.startsWith('**') || t.startsWith('__')) inline(t.slice(2, -2), parent.appendChild(el('strong')));
      else if (t.startsWith('`')) parent.append(el('code', 'md-ic', t.slice(1, -1)));
      else if (t.startsWith('~~')) inline(t.slice(2, -2), parent.appendChild(el('del')));
      else if (t.startsWith('[')) {
        const mm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t);
        const a = el('span', 'md-link', mm[1]);
        a.title = mm[2] + '（點一下複製網址）';
        a.addEventListener('click', () => copy(mm[2]));
        parent.append(a);
      } else inline(t.slice(1, -1), parent.appendChild(el('em')));
      last = m.index + t.length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
    return parent;
  }

  function codeBlock(lang, lines) {
    const box = el('div', 'md-pre');
    const head = el('div', 'md-pre-head');
    head.append(el('span', 'md-lang', lang || '程式碼'));
    const btn = el('button', 'md-copy', '複製');
    btn.type = 'button';
    btn.addEventListener('click', () => copy(lines.join('\n'), btn));
    head.append(btn);
    const code = el('pre', 'md-code');
    lines.forEach((ln, i) => {
      const row = el('div');
      if (ln && window.TFPreview?.highlight && !/^(任務卡|問題|靈感|加入靈感|text|md|markdown)?$/.test(lang)) window.TFPreview.highlight(row, ln);
      else row.textContent = ln || ' ';
      code.append(row);
      if (i > 2000) return;
    });
    box.append(head, code);
    // 任務卡用卡片樣式，方便閱讀
    if (lang === '任務卡') box.classList.add('md-card');
    return box;
  }

  function table(rows) {
    const cells = r => r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
    const t = el('table', 'md-table');
    const head = cells(rows[0]);
    const tr = t.appendChild(el('thead')).appendChild(el('tr'));
    head.forEach(c => inline(c, tr.appendChild(el('th'))));
    const body = t.appendChild(el('tbody'));
    for (const r of rows.slice(2)) {
      const row = body.appendChild(el('tr'));
      cells(r).forEach(c => inline(c, row.appendChild(el('td'))));
    }
    const wrap = el('div', 'md-table-wrap');
    wrap.append(t);
    return wrap;
  }

  // 把一段 Markdown 變成 DOM；extra(line) 可以處理特殊行（回傳元素就用它）
  function render(src, { extra } = {}) {
    const root = el('div', 'md');
    const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    let list = null;
    let para = null;
    const flush = () => { list = null; para = null; };
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(line);
      if (fence) {
        flush();
        const body = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
        i++;
        root.append(codeBlock(fence[2], body));
        continue;
      }
      const special = extra?.(line);
      if (special) { flush(); root.append(special); i++; continue; }
      if (!line.trim()) { flush(); i++; continue; }
      let m;
      if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) { flush(); root.append(inline(m[2], el('h' + Math.min(6, m[1].length + 2), 'md-h'))); i++; continue; }
      if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { flush(); root.append(el('hr')); i++; continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
        flush();
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
        root.append(table(rows));
        continue;
      }
      if ((m = /^\s*>\s?(.*)$/.exec(line))) {
        flush();
        const q = el('blockquote');
        while (i < lines.length && (m = /^\s*>\s?(.*)$/.exec(lines[i]))) { inline(m[1], q.appendChild(el('div'))); i++; }
        root.append(q);
        continue;
      }
      if ((m = /^(\s*)([-*+•]|\d+[.)])\s+(.*)$/.exec(line))) {
        para = null;
        const ordered = /\d/.test(m[2]);
        const depth = Math.floor(m[1].replace(/\t/g, '  ').length / 2);
        if (!list || list.ordered !== ordered || list.depth !== depth) {
          list = { node: el(ordered ? 'ol' : 'ul', 'md-list'), ordered, depth };
          list.node.style.marginLeft = depth * 16 + 'px';
          root.append(list.node);
        }
        const li = list.node.appendChild(el('li'));
        const task = /^\[([ xX])\]\s+(.*)$/.exec(m[3]);
        if (task) { li.classList.add('md-task'); li.append(el('span', 'md-check', task[1].trim() ? '☑' : '☐')); inline(' ' + task[2], li); }
        else inline(m[3], li);
        i++;
        continue;
      }
      list = null;
      if (!para) { para = el('p'); root.append(para); } else para.append(el('br'));
      inline(line, para);
      i++;
    }
    return root;
  }

  return { render, inline: (t) => inline(t, el('span')) };
})();
