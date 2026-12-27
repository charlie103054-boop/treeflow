// 即時預覽：從還沒寫完的 JSON 取出欄位、行比對、把預覽事件送出並存檔。
'use strict';

const fs = require('fs');
const path = require('path');

const ESC = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '/': '/', '\\': '\\', '"': '"' };

// 從可能還沒寫完的 JSON 字串裡，取出指定字串欄位目前的值；找不到欄位回傳 null。
function partialField(partialJson, key) {
  const s = String(partialJson || '');
  const re = new RegExp('"' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\s*:\\s*"');
  const m = re.exec(s);
  if (!m) return null;
  let out = '';
  let i = m.index + m[0].length;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') break;
    if (c !== '\\') {
      out += c;
      i++;
      continue;
    }
    const n = s[i + 1];
    if (n === undefined) break; // 結尾的跳脫字元還沒寫完
    if (n === 'u') {
      const hex = s.slice(i + 2, i + 6);
      if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 6;
      continue;
    }
    out += n in ESC ? ESC[n] : n;
    i += 2;
  }
  return out;
}

function toLines(text) {
  const s = String(text ?? '');
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const MAX_LINES = 4000;

// 行比對：回傳 [{ t:'+'|'-'|' ', line }]
function lineDiff(before, after) {
  const a = toLines(before);
  const b = toLines(after);
  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    return [...a.map((line) => ({ t: '-', line })), ...b.map((line) => ({ t: '+', line }))];
  }
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const n = x.length;
  const m = y.length;
  const w = m + 1;
  const dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = x[i] === y[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out = a.slice(0, start).map((line) => ({ t: ' ', line }));
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ t: ' ', line: x[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      out.push({ t: '-', line: x[i++] });
    } else {
      out.push({ t: '+', line: y[j++] });
    }
  }
  while (i < n) out.push({ t: '-', line: x[i++] });
  while (j < m) out.push({ t: '+', line: y[j++] });
  for (let k = endA; k < a.length; k++) out.push({ t: ' ', line: a[k] });
  return out;
}

class PreviewRecorder {
  // dir：存 <卡號>.jsonl 的資料夾（.tree/previews）
  constructor({ dir, cardId, emit }) {
    this.dir = dir;
    this.cardId = cardId;
    this.emit = emit || (() => {});
    this.lastStream = 0;
    this.pending = null;
    this.timer = null;
  }

  send(e) {
    try {
      this.emit(e);
    } catch {}
  }

  save(e) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(path.join(this.dir, `${this.cardId}.jsonl`), JSON.stringify(e) + '\n');
    } catch {}
  }

  // 每 200ms 最多送一次；中間的更新先留著，時間到補送最新的。
  stream(file, text) {
    this.pending = { file, text };
    const wait = 200 - (Date.now() - this.lastStream);
    if (wait <= 0) return this.flushStream();
    if (!this.timer) {
      this.timer = setTimeout(() => this.flushStream(), wait);
      if (this.timer.unref) this.timer.unref();
    }
  }

  flushStream() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    const { file, text } = this.pending;
    this.pending = null;
    this.lastStream = Date.now();
    this.send({ cardId: this.cardId, file, kind: 'stream', text, time: new Date().toISOString() });
  }

  diff(file, before, after) {
    const e = { cardId: this.cardId, file, kind: 'diff', diff: lineDiff(before, after), time: new Date().toISOString() };
    this.send(e);
    this.save(e);
    return e;
  }

  image(file, imageRel) {
    const e = { cardId: this.cardId, file, kind: 'image', image: imageRel, time: new Date().toISOString() };
    this.send(e);
    this.save(e);
    return e;
  }
}

module.exports = { partialField, lineDiff, PreviewRecorder, toLines };
