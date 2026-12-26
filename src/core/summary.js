// 介面摘要：程式（不叫 AI）替每個程式檔抽出「一句說明＋對外提供的函式／類別／方法與參數」。
// 任務卡上的「參考」檔只給摘要，不給原始碼，省下大量 token。
// 摘要存在 .tree/summaries/<相對路徑>.summary.md，原始檔比摘要新就重算。
'use strict';

const fs = require('fs');
const path = require('path');

const priv = require('./private');

const MAX_READ = 512 * 1024;

function clean(params) {
  return String(params || '').replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
}

// 檔案開頭的註解當作說明（第一段，最多兩行）
function headComment(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length && (!lines[i].trim() || /^#!|^['"]use strict['"]/.test(lines[i].trim()))) i++;
  for (; i < lines.length && out.length < 2; i++) {
    const t = lines[i].trim();
    const m = t.match(/^(?:\/\/+|#+|--+|;+|\/\*+|\*+(?!\/))\s?(.*?)(?:\*\/)?$/);
    if (!m || /^\*\/$/.test(t)) break;
    if (m[1].trim()) out.push(m[1].trim());
    else if (out.length) break;
  }
  return out.join(' ');
}

function jsSummary(text) {
  const lines = text.split(/\r?\n/);
  const fns = new Map(); // name -> params
  const classes = new Map(); // name -> [method signatures]
  const exported = new Set();
  let cls = null;
  let clsIndent = 0;
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, '');
    const indent = raw.length - raw.trimStart().length;
    let m;
    if (cls && indent <= clsIndent && /^\s*}/.test(raw)) cls = null;
    if ((m = line.match(/^(\s*)(export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)/))) {
      cls = m[3];
      clsIndent = m[1].length;
      classes.set(cls, []);
      if (m[2]) exported.add(cls);
      continue;
    }
    if (cls && indent === clsIndent + 2 &&
      (m = line.match(/^\s*(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?\*?([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*{/)) &&
      !['if', 'for', 'while', 'switch', 'catch', 'function'].includes(m[1]) && !m[1].startsWith('_')) {
      classes.get(cls).push(`${m[1]}(${clean(m[2])})`);
      continue;
    }
    if (indent > 0) continue;
    if ((m = line.match(/^(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/))) {
      fns.set(m[2], clean(m[3]));
      if (m[1]) exported.add(m[2]);
    } else if ((m = line.match(/^(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*)?\(([^)]*)\)\s*(?:=>|{)/))) {
      fns.set(m[2], clean(m[3]));
      if (m[1]) exported.add(m[2]);
    } else if ((m = line.match(/^(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/))) {
      fns.set(m[2], m[3]);
      if (m[1]) exported.add(m[2]);
    } else if ((m = line.match(/^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/))) {
      exported.add(m[1]);
    }
  }
  // module.exports = { a, b: c } / module.exports = X / exports.x = ...
  for (const me of text.matchAll(/^module\.exports\s*=\s*{([^}]*)}/gm)) {
    for (const part of me[1].split(',')) {
      const [k, v] = part.split(':').map((s) => s && s.trim());
      if (!k || !/^[A-Za-z_$][\w$]*$/.test(k)) continue;
      exported.add(k);
      if (v && /^[A-Za-z_$][\w$]*$/.test(v) && v !== k && fns.has(v) && !fns.has(k)) fns.set(k, fns.get(v));
    }
  }
  const single = text.match(/module\.exports\s*=\s*([A-Za-z_$][\w$]*)\s*;?\s*$/m);
  if (single) exported.add(single[1]);
  for (const m of text.matchAll(/^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gm)) exported.add(m[1]);
  return { fns, classes, exported };
}

function genericSummary(text, ext) {
  const fns = new Map();
  const classes = new Map();
  const exported = new Set();
  const lines = text.split(/\r?\n/);
  let cls = null;
  let clsIndent = 0;
  for (const raw of lines) {
    const indent = raw.length - raw.trimStart().length;
    let m;
    if (ext === '.py') {
      if (cls && indent <= clsIndent && raw.trim()) cls = null;
      if ((m = raw.match(/^(\s*)class\s+(\w+)/))) {
        cls = m[2];
        clsIndent = m[1].length;
        classes.set(cls, []);
        if (!cls.startsWith('_')) exported.add(cls);
      } else if ((m = raw.match(/^(\s*)(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)/))) {
        if (cls && m[1].length > clsIndent) {
          if (!m[2].startsWith('_') || m[2] === '__init__') classes.get(cls).push(`${m[2]}(${clean(m[3])})`);
        } else if (!m[1].length) {
          fns.set(m[2], clean(m[3]));
          if (!m[2].startsWith('_')) exported.add(m[2]);
        }
      }
    } else if (ext === '.lua' || ext === '.luau') {
      if ((m = raw.match(/^\s*(local\s+)?function\s+([\w.:]+)\s*\(([^)]*)\)/))) {
        fns.set(m[2], clean(m[3]));
        if (!m[1]) exported.add(m[2]);
      }
    } else if (ext === '.go') {
      if ((m = raw.match(/^func\s+(?:\([^)]*\)\s*)?(\w+)\s*\(([^)]*)\)/))) {
        fns.set(m[1], clean(m[2]));
        if (/^[A-Z]/.test(m[1])) exported.add(m[1]);
      }
    } else if ((m = raw.match(/^\s*(?:public\s+|static\s+|export\s+|inline\s+|virtual\s+|async\s+|override\s+|private\s+|protected\s+|internal\s+)*(?:class|struct|interface)\s+(\w+)/))) {
      classes.set(m[1], []);
      exported.add(m[1]);
    } else if (indent <= 4 && (m = raw.match(/^\s*(?:[\w:<>,*&\[\]]+\s+)+\**(\w+)\s*\(([^;{)]*)\)\s*(?:const\s*)?(?:{|$)/)) &&
      !['if', 'for', 'while', 'switch', 'return', 'else'].includes(m[1])) {
      fns.set(m[1], clean(m[2]));
      if (!/\b(private|static)\b/.test(raw)) exported.add(m[1]);
    }
  }
  return { fns, classes, exported };
}

const CODE_EXT = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py', '.lua', '.luau', '.go', '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.java', '.kt', '.swift', '.rs']);

function looksText(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

// 回傳摘要文字（Markdown）。name 用來判斷副檔名和顯示，description 是樹上已有的說明（可空）。
function summarizeText(text, name, description = '') {
  const ext = path.extname(name).toLowerCase();
  const lines = text.split(/\r?\n/);
  const desc = (description || '').trim() || headComment(lines) || '（無說明）';
  const out = [`# ${name}（介面摘要，非原始碼）`, `說明：${desc}`, `行數：${lines.length}`];
  if (!CODE_EXT.has(ext)) {
    if (ext === '.json') {
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) out.push(`最上層鍵：${Object.keys(obj).slice(0, 40).join('、')}`);
      } catch {}
    } else if (ext === '.md') {
      const heads = lines.filter((l) => /^#{1,3}\s/.test(l)).slice(0, 30);
      if (heads.length) out.push('標題：', ...heads.map((h) => '- ' + h.replace(/^#+\s*/, '')));
    }
    return out.join('\n') + '\n';
  }
  const isJs = ['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx'].includes(ext);
  const { fns, classes, exported } = isJs ? jsSummary(text) : genericSummary(text, ext);
  const pub = [];
  const internal = [];
  for (const [cname, methods] of classes) {
    const entry = [`- class ${cname}`, ...methods.map((s) => `  - ${s}`)];
    (exported.has(cname) || !isJs ? pub : internal).push(...entry);
  }
  for (const [fname, params] of fns) {
    (exported.has(fname) ? pub : internal).push(`- ${fname}(${params})`);
  }
  for (const name2 of exported) {
    if (!fns.has(name2) && !classes.has(name2)) pub.push(`- ${name2}`);
  }
  out.push('對外提供：', ...(pub.length ? pub : ['- （無）']));
  if (internal.length) out.push('內部函式：', ...internal);
  return out.join('\n') + '\n';
}

function keyOf(projectDir, abs) {
  let rel = path.relative(projectDir, path.resolve(abs));
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    rel = path.join('_外部', path.resolve(abs).replace(/[:\\/]+/g, '_'));
  }
  return rel.split(path.sep).join('/');
}

// 確保摘要是最新的，回傳摘要檔路徑。原始檔不存在時回傳 null。
function summaryFile(projectDir, abs, { description = '' } = {}) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const out = path.join(projectDir, '.tree', 'summaries', keyOf(projectDir, abs) + '.summary.md');
  // 私人檔案的摘要只有介面，每次重算，不沿用以前的內容摘要
  if (priv.isPrivate(projectDir, abs)) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, '<!-- 私人 -->\n' + priv.interfaceText(projectDir, abs));
    return out;
  }
  const meta = `<!-- 來源 ${st.size} ${Math.floor(st.mtimeMs)} ${description.replace(/-->/g, '')} -->`;
  try {
    const old = fs.readFileSync(out, 'utf8');
    if (old.startsWith(meta + '\n')) return out;
  } catch {}
  let text;
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, MAX_READ));
    fs.readSync(fd, buf, 0, buf.length, 0);
    text = looksText(buf)
      ? summarizeText(buf.toString('utf8'), path.basename(abs), description)
      : `# ${path.basename(abs)}（二進位檔）\n說明：${description || '（無說明）'}\n大小：${st.size} bytes\n`;
  } finally {
    fs.closeSync(fd);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, meta + '\n' + text);
  return out;
}

// 只要文字（不含第一行的來源標記）
function summaryOf(projectDir, abs, opts) {
  const f = summaryFile(projectDir, abs, opts);
  if (!f) return null;
  return fs.readFileSync(f, 'utf8').replace(/^<!--.*-->\n/, '');
}

module.exports = { summarizeText, summaryFile, summaryOf, keyOf };
