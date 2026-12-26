// 版本與檔案追蹤。
// 樹上的檔案可以在磁碟任何位置，所以不直接對原檔用 git，而是把每個文字檔複製一份到
// .tree/history/files/<節點id>/<檔名>，在 .tree/history 裡用 git（isomorphic-git，免安裝）存版本。
// 不會碰到使用者自己原本的 git 專案。大型二進位檔（.blend 等）只記錄雜湊，不存版本。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const git = require('isomorphic-git');

const priv = require('./private');

const MAX_TEXT_BYTES = 5 * 1024 * 1024;

function isProbablyText(buf) {
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) return false;
  let bad = 0;
  for (const b of sample) if (b < 9 || (b > 13 && b < 32)) bad++;
  return bad / Math.max(sample.length, 1) < 0.05;
}

function sha(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function readOrNull(p) {
  try {
    return fs.readFileSync(p);
  } catch {
    return null;
  }
}

class History {
  constructor(tree) {
    this.tree = tree;
    this.dir = path.join(tree.dir, '.tree', 'history');
    this.hashFile = path.join(this.dir, 'hashes.json');
    this.changeLog = path.join(tree.dir, '.tree', 'changes.jsonl');
  }

  async init() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(path.join(this.dir, '.git'))) {
      await git.init({ fs, dir: this.dir, defaultBranch: 'main' });
    }
  }

  mirrorRel(file) {
    return `files/${file.id}/${file.name}`;
  }

  hashes() {
    try {
      return JSON.parse(fs.readFileSync(this.hashFile, 'utf8'));
    } catch {
      return {};
    }
  }

  // 目前每個檔案的雜湊（給執行前後比對）
  snapshot(files = this.tree.allFiles()) {
    const out = {};
    for (const f of files) {
      const buf = readOrNull(this.tree.absPath(f));
      out[f.id] = buf ? sha(buf) : null;
    }
    return out;
  }

  recordChange(entry) {
    fs.mkdirSync(path.dirname(this.changeLog), { recursive: true });
    fs.appendFileSync(this.changeLog, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
  }

  changes(limit = 200) {
    try {
      const lines = fs.readFileSync(this.changeLog, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).map((l) => JSON.parse(l)).reverse();
    } catch {
      return [];
    }
  }

  // 把所有檔案的現況同步進版本庫。by：'人類' 或 agent 名稱。回傳有變動的檔案清單。
  // filter(abs) 為 false 的檔案這次不提交，保留到下次（並行的卡只提交自己範圍內的變動）。
  // 同一時間只跑一次提交，避免兩張卡同時寫版本庫。
  commitAll(message, opts = {}) {
    const run = () => this._commitAll(message, opts);
    this._chain = (this._chain || Promise.resolve()).then(run, run);
    return this._chain;
  }

  async _commitAll(message, { by = '人類', cardId = null, model = null, filter = null } = {}) {
    await this.init();
    const known = this.hashes();
    const next = {};
    const changed = [];

    for (const f of this.tree.allFiles()) {
      if (filter && !filter(this.tree.absPath(f))) {
        if (f.id in known) next[f.id] = known[f.id];
        continue;
      }
      const buf = readOrNull(this.tree.absPath(f));
      const h = buf ? sha(buf) : null;
      next[f.id] = h;
      const before = known[f.id];
      if (before === h) continue;
      const action = before == null ? (h == null ? null : '建立') : h == null ? '刪除' : '修改';
      if (!action) continue;
      // 第一次看到的既有檔案算「加入」，不算建立
      const act = before === undefined && h != null ? '加入追蹤' : action;
      changed.push({ fileId: f.id, name: f.name, path: f.path, action: act });

      const rel = this.mirrorRel(f);
      const mirrorAbs = path.join(this.dir, rel);
      if (h == null) {
        if (fs.existsSync(mirrorAbs)) {
          fs.rmSync(mirrorAbs);
          await git.remove({ fs, dir: this.dir, filepath: rel });
        }
      } else if (buf.length <= MAX_TEXT_BYTES && isProbablyText(buf) && !priv.isPrivate(this.tree.dir, this.tree.absPath(f))) {
        fs.mkdirSync(path.dirname(mirrorAbs), { recursive: true });
        fs.writeFileSync(mirrorAbs, buf);
        await git.add({ fs, dir: this.dir, filepath: rel });
      }
    }
    // 從樹上移除的檔案：不再追蹤，但版本紀錄保留
    for (const id of Object.keys(known)) if (!(id in next)) next[id] = undefined;

    fs.writeFileSync(this.hashFile, JSON.stringify(Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)), null, 1));
    if (changed.length === 0) return [];

    for (const c of changed) this.recordChange({ ...c, by, cardId, model });
    const tag = cardId ? `[${cardId}] ` : '';
    const detail = changed.map((c) => `${c.action} ${c.name}`).join('、');
    await git.commit({
      fs,
      dir: this.dir,
      message: `${tag}${message}\n\n由：${by}${model ? `（${model}）` : ''}\n${detail}`,
      author: { name: by, email: 'treeflow@local' },
    });
    return changed;
  }

  // 某個檔案的歷史版本
  async versions(fileId) {
    await this.init();
    const f = this.tree.get(fileId);
    try {
      const commits = await git.log({ fs, dir: this.dir, filepath: this.mirrorRel(f), force: true });
      return commits.map((c) => ({
        oid: c.oid,
        message: c.commit.message.split('\n')[0],
        by: c.commit.author.name,
        time: new Date(c.commit.author.timestamp * 1000).toISOString(),
      }));
    } catch {
      return [];
    }
  }

  async readVersion(fileId, oid) {
    const f = this.tree.get(fileId);
    const { blob } = await git.readBlob({ fs, dir: this.dir, oid, filepath: this.mirrorRel(f) });
    return Buffer.from(blob);
  }

  // 退回到某個版本：寫回原檔，再存一個「還原」版本
  async restore(fileId, oid) {
    const f = this.tree.get(fileId);
    const buf = await this.readVersion(fileId, oid);
    const abs = this.tree.absPath(f);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    return this.commitAll(`還原 ${f.name} 到 ${oid.slice(0, 7)}`, { by: '人類' });
  }
}

module.exports = { History, isProbablyText, sha };
