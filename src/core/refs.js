// 方案內部的引用：找出每個檔案 require / import 了樹上哪些其他檔案。
// 只比對樹上有的檔案；Roblox 內建服務、外部套件等找不到對應檔案的引用一律忽略。
'use strict';
const fs = require('fs');
const path = require('path');

const CODE = /\.(lua|luau|js|cjs|mjs|ts|tsx|jsx|py)$/i;
const MAX = 400 * 1024;
const cache = new Map(); // abs -> { mtime, names }

// 從一段程式碼抓出被引用的模組名稱
function names(text, ext) {
  const out = new Set();
  if (/^\.(lua|luau)$/i.test(ext)) {
    for (const m of text.matchAll(/\brequire\s*\(([^)]*\)?)\)/g)) {
      const words = m[1].match(/[A-Za-z_][\w]*/g) || [];
      const last = [...m[1].matchAll(/["']([^"']+)["']/g)].map(x => x[1]).pop() || words.filter(w => !/^(script|Parent|game|WaitForChild|FindFirstChild|GetService)$/.test(w)).pop();
      if (last) out.add(last);
    }
  } else if (/^\.py$/i.test(ext)) {
    for (const m of text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) out.add(String(m[1] || m[2]).split('.').pop());
  } else {
    for (const m of text.matchAll(/(?:require\s*\(\s*|from\s+|import\s+)['"]([^'"]+)['"]/g)) {
      if (!/^[.\/]/.test(m[1])) continue; // 套件，不是方案內部的檔案
      out.add(path.basename(m[1]).replace(/\.\w+$/, ''));
    }
  }
  return [...out];
}

const baseNames = file => {
  const b = path.basename(file).replace(/\.\w+$/, '');
  return [...new Set([b, b.replace(/\.(server|client)$/i, '')])];
};

function refs(tree) {
  const files = tree.allFiles();
  const byName = new Map();
  for (const f of files) for (const b of baseNames(f.name)) {
    if (!byName.has(b)) byName.set(b, []);
    byName.get(b).push(f.id);
  }
  const out = {};
  for (const f of files) {
    if (!CODE.test(f.name)) continue;
    let abs, st;
    try { abs = tree.absPath(f); st = fs.statSync(abs); } catch { continue; }
    if (st.size > MAX) continue;
    let hit = cache.get(abs);
    if (!hit || hit.mtime !== st.mtimeMs) {
      let text = '';
      try { text = fs.readFileSync(abs, 'utf8'); } catch {}
      hit = { mtime: st.mtimeMs, names: names(text, path.extname(f.name)) };
      cache.set(abs, hit);
    }
    const targets = [];
    for (const n of hit.names) {
      const ids = (byName.get(n) || []).filter(id => id !== f.id);
      if (ids.length === 1 && !targets.includes(ids[0])) targets.push(ids[0]);
    }
    if (targets.length) out[f.id] = targets;
  }
  return out;
}

module.exports = { refs, names };
