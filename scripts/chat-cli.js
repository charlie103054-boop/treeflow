#!/usr/bin/env node
'use strict';

// 命令列與方案 AI 對話：只使用 Node 內建模組。
// 送出：追加到 <方案>/.tree/chat/inbox.jsonl
// 接收：讀取 <方案>/.tree/chat/outbox.jsonl 中晚於送出時間的新訊息

const fs = require('fs');
const path = require('path');

const POLL_MS = 500;
const DEFAULT_WAIT_SECONDS = 120;
const DEFAULT_FROM = '手機';

const USAGE = [
  '用法：',
  '  node scripts/chat-cli.js <方案資料夾> "訊息" [--from 手機] [--wait 秒數(預設120)]',
  '  node scripts/chat-cli.js <方案資料夾> --watch',
  '',
  '說明：',
  '  --from   訊息來源標示，預設為「手機」',
  '  --wait   等待方案 AI 回覆的秒數，預設 120；0 表示送出後不等待',
  '  --watch  持續顯示方案 AI 回覆，按 Ctrl+C 結束',
].join('\n');

// 從 <方案>/project.tree.json 讀取 root.name；讀不到時用「方案 AI」。
function projectName(folder) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(folder, 'project.tree.json'), 'utf8'));
    const name = data && data.root && data.root.name;
    if (typeof name === 'string' && name.trim()) return name;
  } catch {}
  return '方案 AI';
}

function chatDir(folder) {
  return path.join(folder, '.tree', 'chat');
}

function outboxFile(folder) {
  return path.join(chatDir(folder), 'outbox.jsonl');
}

// 把訊息追加到 inbox.jsonl，回傳送出時間（ISO 字串）。
function send(folder, text, opts) {
  const options = opts || {};
  const from = options.from || DEFAULT_FROM;
  const dir = chatDir(folder);
  fs.mkdirSync(dir, { recursive: true });
  const time = new Date().toISOString();
  const line = JSON.stringify({ time: time, from: from, text: String(text) }) + '\n';
  fs.appendFileSync(path.join(dir, 'inbox.jsonl'), line, 'utf8');
  return time;
}

// 讀取 outbox 中 time 晚於 since 的訊息（since 為 ISO 字串，省略則全部回傳）。
function readNew(folder, since) {
  let raw;
  try {
    raw = fs.readFileSync(outboxFile(folder), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const sinceMs = since === undefined || since === null ? -Infinity : Date.parse(since);
  const result = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) continue;
    let msg;
    try {
      msg = JSON.parse(s);
    } catch (e) {
      continue; // 可能是寫到一半的行，下次再讀
    }
    if (!msg || typeof msg !== 'object') continue;
    const t = Date.parse(msg.time);
    if (Number.isNaN(t) || !(t > sinceMs)) continue;
    result.push(msg);
  }
  return result;
}

function formatMsg(msg, name) {
  const label = msg.role === 'system' ? '[系統]' : '[' + name + ']';
  return label + ' ' + msg.text;
}

function laterTime(a, b) {
  return Date.parse(b) > Date.parse(a) ? b : a;
}

// 印出 cursor 之後的新訊息，回傳新的 cursor 與是否遇到 agent 回覆。
function printNew(folder, cursor, out) {
  const msgs = readNew(folder, cursor);
  const name = projectName(folder);
  let next = cursor;
  let gotAgent = false;
  for (let i = 0; i < msgs.length; i++) {
    out(formatMsg(msgs[i], name));
    next = laterTime(next, msgs[i].time);
    if (msgs[i].role === 'agent') gotAgent = true;
  }
  return { cursor: next, gotAgent: gotAgent };
}

function fail(message) {
  return { error: message };
}

function parseArgs(argv) {
  const r = {
    folder: null,
    message: null,
    from: DEFAULT_FROM,
    wait: DEFAULT_WAIT_SECONDS,
    watch: false,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--watch') {
      r.watch = true;
    } else if (a === '--from' || a === '--wait') {
      const v = argv[i + 1];
      if (v === undefined || v.indexOf('--') === 0) return fail(a + ' 需要一個值。');
      i++;
      if (a === '--from') {
        if (!v.trim()) return fail('--from 不可為空。');
        r.from = v;
      } else {
        const n = Number(v);
        if (v.trim() === '' || !Number.isFinite(n) || n < 0) {
          return fail('--wait 必須是 0 或正數的秒數。');
        }
        r.wait = n;
      }
    } else if (a.indexOf('--') === 0) {
      return fail('不認識的參數：' + a);
    } else {
      pos.push(a);
    }
  }
  if (pos.length < 1) return fail('請提供方案資料夾。');
  if (pos.length > 2) return fail('參數太多。');
  r.folder = pos[0];
  r.message = pos.length === 2 ? pos[1] : null;
  if (r.watch) {
    if (r.message !== null) return fail('--watch 模式不需要訊息內容。');
  } else if (r.message === null || !r.message.trim()) {
    return fail('請提供要送出的訊息。');
  }
  return r;
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

// 回傳結束代碼：0 成功、1 參數錯誤、2 等待逾時。
async function main(argv, io) {
  const args = argv || [];
  const out = (io && io.out) || function (s) { console.log(s); };
  const err = (io && io.err) || function (s) { console.error(s); };

  const parsed = parseArgs(args);
  if (parsed.error) {
    err(parsed.error);
    err(USAGE);
    return 1;
  }

  const name = projectName(parsed.folder);

  if (parsed.watch) {
    out('開始監看' + name + '回覆，按 Ctrl+C 結束。');
    let cursor = new Date().toISOString();
    // 持續執行直到 Ctrl+C 結束程序
    for (;;) {
      cursor = printNew(parsed.folder, cursor, out).cursor;
      await sleep(POLL_MS);
    }
  }

  const sentAt = send(parsed.folder, parsed.message, { from: parsed.from });

  if (parsed.wait === 0) {
    out('已送出，未等待' + name + '回覆。');
    return 0;
  }

  out('已送出，等待' + name + '回覆…');
  const deadline = Date.now() + parsed.wait * 1000;
  let cursor = sentAt;
  for (;;) {
    const result = printNew(parsed.folder, cursor, out);
    cursor = result.cursor;
    if (result.gotAgent) return 0;
    if (Date.now() >= deadline) {
      out('等待逾時，' + name + '還沒回覆');
      return 2;
    }
    await sleep(POLL_MS);
  }
}

module.exports = { send, readNew, main };

if (require.main === module) {
  main(process.argv.slice(2)).then(function (code) {
    process.exitCode = code;
  });
}
