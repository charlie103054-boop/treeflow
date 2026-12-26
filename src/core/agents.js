// 檔案節點的 agent 資料：記憶、對話紀錄與中繼資料。純資料存取，不呼叫 AI。
// 存放位置：方案資料夾/.tree/agents/<檔案節點 ID>/
//   memory.md   記憶（最多 MAX_MEMORY 字）
//   chat.jsonl  對話紀錄，每行一則訊息
//   meta.json   節點路徑與內容雜湊，供 relink 接回
//   archive/    被覆寫的舊記憶
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_MEMORY = 4000;
const ID_RE = /^[A-Za-z0-9_-]+$/;

function agentsRoot(tree) {
  return path.join(tree.dir, '.tree', 'agents');
}

function agentDir(tree, fileId) {
  const id = String(fileId);
  if (!ID_RE.test(id)) throw new Error(`無效的節點 ID：${id}`);
  return path.join(agentsRoot(tree), id);
}

// 確認節點存在且是檔案節點（節點不在樹上會丟錯）
function fileNode(tree, fileId) {
  const node = tree.get(fileId);
  if (node.type !== 'file') throw new Error(`節點「${node.name}」不是檔案`);
  return node;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fileHash(tree, node) {
  try {
    const abs = tree.absPath(node);
    if (!fs.statSync(abs).isFile()) return null;
    return sha256(fs.readFileSync(abs));
  } catch {
    return null;
  }
}

function readMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
}

function writeMeta(dir, meta) {
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
}

// 寫入資料後呼叫：記下節點目前的路徑與內容雜湊（檔案暫時讀不到就沿用舊雜湊）
function touchMeta(tree, node, dir) {
  const prev = readMeta(dir) || {};
  writeMeta(dir, {
    path: node.path,
    hash: fileHash(tree, node) || prev.hash || null,
    archived: false,
  });
}

function archiveName(kind) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${kind}-${stamp}-${crypto.randomBytes(3).toString('hex')}.md`;
}

function readMemory(tree, fileId) {
  const file = path.join(agentDir(tree, fileId), 'memory.md');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

// 舊記憶先移到 archive/，再寫入新內容
function saveMemory(tree, fileId, text) {
  const body = String(text ?? '');
  const len = Array.from(body).length;
  if (len > MAX_MEMORY) throw new Error(`記憶最多 ${MAX_MEMORY} 字，目前 ${len} 字`);
  const node = fileNode(tree, fileId);
  const dir = agentDir(tree, fileId);
  const archive = path.join(dir, 'archive');
  fs.mkdirSync(archive, { recursive: true });
  const mem = path.join(dir, 'memory.md');
  if (fs.existsSync(mem)) fs.renameSync(mem, path.join(archive, archiveName('memory')));
  fs.writeFileSync(mem, body);
  touchMeta(tree, node, dir);
}

function messages(tree, fileId) {
  const file = path.join(agentDir(tree, fileId), 'chat.jsonl');
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // 略過壞掉的行，不影響其他訊息
    }
  }
  return out;
}

function addMessage(tree, fileId, { role, text, cards } = {}) {
  const node = fileNode(tree, fileId);
  const dir = agentDir(tree, fileId);
  fs.mkdirSync(dir, { recursive: true });
  const msg = {
    role: String(role ?? ''),
    text: String(text ?? ''),
    cards: Array.isArray(cards) ? cards : [],
    time: new Date().toISOString(),
  };
  fs.appendFileSync(path.join(dir, 'chat.jsonl'), JSON.stringify(msg) + '\n');
  touchMeta(tree, node, dir);
  return msg;
}

function status(tree) {
  const out = {};
  for (const n of tree.allFiles()) {
    const dir = agentDir(tree, n.id);
    out[n.id] = {
      memory: fs.existsSync(path.join(dir, 'memory.md')),
      chat: fs.existsSync(path.join(dir, 'chat.jsonl')),
    };
  }
  return out;
}

// 兩個路徑是否在同一資料夾
function sameFolder(a, b) {
  return path.dirname(path.normalize(String(a ?? ''))) === path.dirname(path.normalize(String(b ?? '')));
}

// 資料夾的節點已不在樹上，或節點還在樹上但磁碟檔案已不存在（例如被改名）時，
// 找內容雜湊相同、且尚無自己資料夾的檔案節點，改名接回；同內容有多個候選時優先同資料夾。
// 找不到就在 meta.json 標 archived:true。不刪除任何資料。
// 節點與檔案都還在的，順便更新 meta.json 的路徑與雜湊。
function relink(tree) {
  const root = agentsRoot(tree);
  const result = { moved: [], archived: [] };
  if (!fs.existsSync(root)) return result;

  const byHash = new Map();
  for (const n of tree.allFiles()) {
    const h = fileHash(tree, n);
    if (!h) continue;
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(n);
  }

  for (const name of fs.readdirSync(root)) {
    const dir = path.join(root, name);
    if (!ID_RE.test(name) || !fs.statSync(dir).isDirectory()) continue;
    const meta = readMeta(dir);
    if (!meta) continue;

    const node = tree.has(name) ? tree.get(name) : null;
    if (node && node.type === 'file') {
      const h = fileHash(tree, node);
      if (h) {
        // 節點與檔案都還在：只更新路徑與雜湊，之後改名才對得上
        writeMeta(dir, { ...meta, path: node.path, hash: h, archived: false });
        continue;
      }
    }

    // 節點不在樹上，或檔案已不存在：找接回對象（已有自己資料夾的節點，包括自己，會被排除）
    const candidates = (meta.hash ? byHash.get(meta.hash) || [] : []).filter(
      (n) => !fs.existsSync(path.join(root, n.id)),
    );
    const target = candidates.find((n) => sameFolder(n.path, meta.path)) || candidates[0];
    if (target) {
      const newDir = path.join(root, target.id);
      fs.renameSync(dir, newDir);
      writeMeta(newDir, { ...meta, path: target.path, archived: false });
      result.moved.push({ from: name, to: target.id });
    } else if (!meta.archived) {
      writeMeta(dir, { ...meta, archived: true });
      result.archived.push(name);
    }
  }
  return result;
}

module.exports = {
  MAX_MEMORY,
  readMemory,
  saveMemory,
  messages,
  addMessage,
  status,
  relink,
};
