// 樹狀方案的資料模型與範圍規則。
// 一個方案 = 一個資料夾，裡面有 project.tree.json 與 .tree/（記憶、紀錄）。
// 檔案節點只存「相對於方案資料夾」的路徑，檔案本身留在原處。
'use strict';
const backups = require('./backups');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TREE_FILE = 'project.tree.json';

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

function norm(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

// 從檔案或資料夾往上找最近的對應路徑。索引以 norm 後的路徑為鍵。
function nearestPath(p, index) {
  if (!index.size) return null;
  let current = path.resolve(p);
  while (!index.has(norm(current))) {
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return current;
}

function extOf(p) {
  const e = path.extname(p).toLowerCase();
  return e || '(無副檔名)';
}

class Tree {
  constructor(dir, data) {
    this.dir = path.resolve(dir);
    this.root = data.root;
    this.settings = data.settings || {};
    this._index = new Map();
    this._reindex();
  }

  static create(dir, name) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, TREE_FILE);
    if (fs.existsSync(file)) throw new Error('這個資料夾已經有方案了');
    const tree = new Tree(dir, {
      root: { id: 'root', type: 'root', name, description: '', children: [] },
    });
    tree.save();
    return tree;
  }

  static load(dir) {
    const file = path.join(dir, TREE_FILE);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Tree(dir, data);
  }

  save() {
    const file = path.join(this.dir, TREE_FILE);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ root: this.root, settings: this.settings }, null, 2));
    fs.renameSync(tmp, file);
  }

  _reindex() {
    this._index.clear();
    const walk = (node, parent) => {
      this._index.set(node.id, { node, parent });
      for (const c of node.children || []) walk(c, node);
    };
    walk(this.root, null);
  }

  get(id) {
    const e = this._index.get(id);
    if (!e) throw new Error(`找不到節點 ${id}`);
    return e.node;
  }

  parentOf(id) {
    return this.get(id) && this._index.get(id).parent;
  }

  has(id) {
    return this._index.has(id);
  }

  // 只供人類介面設定。每一項都是會在方案根目錄執行的完整指令。
  setIntegration(id, checks) {
    const node = this.get(id);
    if (!['root', 'branch'].includes(node.type)) throw Error('只有分支與方案根節點能設定整合驗收');
    if (!Array.isArray(checks) || [...checks].some(cmd =>
      typeof cmd !== 'string' || !cmd.trim() || /[\r\n\0]/.test(cmd))) {
      throw Error('整合驗收指令必須是非空字串，一行一條');
    }
    require('./secrets').rejectKeys(checks);
    if (checks.length) node.integration = { checks: checks.map(cmd => cmd.trim()) };
    else delete node.integration;
    this.save();
  }

  // ---- 結構操作（人類與根 agent 共用） ----

  setTools(id, tools) {
    const node = this.get(id);
    if (node.type !== 'branch' || !Array.isArray(tools) ||
        tools.some(t => !require('./roblox').tools.includes(t))) throw Error('無效的分支工具');
    node.tools = [...new Set(tools)];
    this.save();
  }

  toolAllowed(id, tool) {
    if (!require('./roblox').tools.includes(tool) || !this.has(id)) return false;
    for (let n = this.get(id); n && n.type === 'branch'; n = this.parentOf(n.id)) {
      if (Array.isArray(n.tools) && n.tools.includes(tool)) return true;
    }
    return false;
  }

  addBranch(parentId, name, description = '') {
    const parent = this.get(parentId);
    if (parent.type === 'file') throw new Error('檔案底下不能再開分支');
    const node = { id: newId(), type: 'branch', name, description, children: [] };
    parent.children.push(node);
    this._reindex();
    this.save();
    return node;
  }

  // absPath 可在磁碟任何位置；存成相對於方案資料夾的路徑
  addFile(parentId, absPath, description = '') {
    const parent = this.get(parentId);
    if (parent.type !== 'branch') throw new Error('檔案只能掛在分支底下');
    const abs = path.resolve(absPath);
    if (backups.inBackup(abs)) throw new Error('不能掛入備份資料夾內的檔案');
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`不是檔案：${abs}`);
    if (this.findFileByAbs(abs)) {
      throw new Error('這個檔案已經在樹裡了');
    }
    const rel = path.relative(this.dir, abs);
    const node = {
      id: newId(),
      type: 'file',
      name: path.basename(abs),
      ext: extOf(abs),
      path: rel.split(path.sep).join('/'),
      description,
    };
    parent.children.push(node);
    this._reindex();
    this.save();
    return node;
  }

  // 只移除樹上的引用，不刪磁碟上的檔案
  remove(id) {
    if (id === this.root.id) throw new Error('不能刪除樹根');
    const parent = this.parentOf(id);
    parent.children = parent.children.filter((c) => c.id !== id);
    this._reindex();
    this.save();
  }

  rename(id, name) {
    this.get(id).name = name;
    this.save();
  }

  setDescription(id, description) {
    this.get(id).description = description;
    this.save();
  }

  move(id, newParentId) {
    if (id === this.root.id) throw new Error('不能移動樹根');
    if (this.isInSubtree(id, newParentId)) throw new Error('不能移到自己底下');
    const node = this.get(id);
    const target = this.get(newParentId);
    if (target.type === 'file') throw new Error('不能移到檔案底下');
    if (node.type === 'file' && target.type !== 'branch') throw new Error('檔案只能掛在分支底下');
    const parent = this.parentOf(id);
    parent.children = parent.children.filter((c) => c.id !== id);
    target.children.push(node);
    this._reindex();
    this.save();
  }

  // ---- 查詢 ----

  absPath(fileNode) {
    return path.resolve(this.dir, fileNode.path);
  }

  allFiles(node = this.root) {
    const out = [];
    const walk = (n) => {
      if (n.type === 'file') out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(node);
    return out;
  }

  childBranches(id) {
    return (this.get(id).children || []).filter((c) => c.type === 'branch');
  }

  ownFiles(id) {
    return (this.get(id).children || []).filter((c) => c.type === 'file');
  }

  isInSubtree(ancestorId, id) {
    let cur = this._index.get(id);
    while (cur) {
      if (cur.node.id === ancestorId) return true;
      cur = cur.parent ? this._index.get(cur.parent.id) : null;
    }
    return false;
  }

  // 給 agent 看的文字版樹：名稱、說明，檔案依副檔名分組
  outline(id = this.root.id) {
    const lines = [];
    const walk = (n, depth) => {
      const pad = '  '.repeat(depth);
      if (n.type === 'file') return;
      const tag = n.type === 'root' ? '方案' : '分支';
      lines.push(`${pad}[${tag}] ${n.name} (id=${n.id})${n.description ? ' — ' + n.description : ''}`);
      const files = (n.children || []).filter((c) => c.type === 'file');
      const groups = new Map();
      for (const f of files) {
        if (!groups.has(f.ext)) groups.set(f.ext, []);
        groups.get(f.ext).push(f);
      }
      for (const [ext, list] of [...groups.entries()].sort()) {
        lines.push(`${pad}  ${ext}`);
        for (const f of list) {
          lines.push(`${pad}    ${f.name} (id=${f.id})${f.description ? ' — ' + f.description : ''}`);
        }
      }
      for (const c of n.children || []) if (c.type !== 'file') walk(c, depth + 1);
    };
    walk(this.get(id), 0);
    return lines.join('\n');
  }

  findFileByAbs(abs) {
    const want = norm(abs);
    return this.allFiles().find((f) => norm(this.absPath(f)) === want) || null;
  }

  // 專案內的相對路徑（給任務卡用）；在專案外就給絕對路徑
  relOf(abs) {
    const rel = path.relative(this.dir, path.resolve(abs));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
    return path.resolve(abs);
  }

  allBranches() {
    const out = [];
    const walk = (n) => {
      if (n.type === 'branch') out.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(this.root);
    return out;
  }

  branchDir(id) {
    const branch = this.get(id);
    if (branch.type !== 'branch') throw new Error(`節點「${branch.name}」不是分支`);
    // 匯入時以空字串代表方案根目錄。
    return branch.dir == null ? this.defaultDirFor(id) : path.resolve(this.dir, branch.dir);
  }

  findBranch(ref) {
    const key = ref.trim();
    if (this.has(key) && this.get(key).type === 'branch') return this.get(key);
    const parts = key.split('/');
    let matches;
    if (parts.length === 1) {
      matches = this.allBranches().filter((b) => b.name === key);
    } else {
      const follow = (names) => names.reduce(
        (parents, name) => parents.flatMap((p) => this.childBranches(p.id).filter((b) => b.name === name)),
        [this.root]
      );
      matches = follow(parts);
      if (!matches.length && parts[0] === this.root.name) matches = follow(parts.slice(1));
    }
    if (!matches.length) throw new Error(`找不到分支「${key}」`);
    if (matches.length > 1) throw new Error(`分支「${key}」名稱重複，請用 / 寫出完整分支路徑或指定分支 ID`);
    return matches[0];
  }

  subtreeFiles(id) {
    return this.allFiles(this.get(id));
  }

  // 新檔案預設放在分支既有檔案的旁邊，沒有的話放在 方案資料夾/分支名稱/
  defaultDirFor(branchId) {
    const files = this.ownFiles(branchId);
    if (files.length) return path.dirname(this.absPath(files[0]));
    const safe = this.get(branchId).name.replace(/[\\/:*?"<>|]/g, '_');
    return path.join(this.dir, safe);
  }
}

module.exports = { Tree, TREE_FILE, extOf, norm, nearestPath };
