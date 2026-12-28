// 方案（一個資料夾）＋ 方案列表 ＋ 設定。
'use strict';
const backups = require('./backups');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Tree, TREE_FILE, extOf, norm } = require('./tree');
const { CardStore, confirmed } = require('./cards');

const ledger = require('./usage');
const { History } = require('./history');
const { Runner, runCheck } = require('./runner');
const { Integration } = require('./integration');
const { Chat } = require('./chat');
const { Flow } = require('./flow');
const priv = require('./private');

const IMPORT_LIMIT = 20000;
const SKIP_MESSAGE = '所選資料夾屬於匯入時會略過的目錄，請選擇其他資料夾';
const SKIP_DIRS = new Set(['node_modules', '.git', '.tree']);
const PROFILE_DIR = /browser-chrome|chrome-profile|user data/i;
const PRIVATE_FILE = /^\.env(?:\.|$)|token|credential|cookie|password|secret/i;

function linkedCards(idea, byId) {
  return (Array.isArray(idea.cards) ? idea.cards : [])
    .map(line => byId.get(/^T-\d+(?=\s|$)/.exec(line)?.[0]))
    .filter(c => c && c.status !== '已取消');
}

function importName(name) {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

// 只掃目錄項目。先確認完整清單未超過上限，再建立或更新方案。
function scanImport(dir) {
  const listed = priv.load(dir);
  const folders = [];
  let count = 0;
  function scan(folder, rel) {
    const name = importName(path.basename(folder));
    if (SKIP_DIRS.has(name) || PROFILE_DIR.test(name) || backups.isBackupDir(folder)) return false;

    const entries = fs.readdirSync(folder, { withFileTypes: true });
    const isProfile =
      entries.some((e) => e.isFile() && /^Local State$/i.test(e.name)) &&
      entries.some((e) => e.isDirectory() && /^Default$/i.test(e.name));
    if (isProfile) return false;

    const files = [];
    const children = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        children.push(entry.name);
      } else if (entry.isFile()) {
        const file = importName(entry.name);
        if (file === TREE_FILE || file.endsWith('.tmp') || PRIVATE_FILE.test(file) || priv.isPrivate(dir, path.join(folder, entry.name), listed)) continue;
        if (++count > IMPORT_LIMIT) {
          throw new Error(`資料夾裡的檔案超過 ${IMPORT_LIMIT} 個，請選範圍小一點的資料夾`);
        }
        files.push(entry.name);
      }
    }
    if (files.length) folders.push({ dir: rel, files });
    for (const child of children) scan(path.join(folder, child), path.posix.join(rel, child));
    return true;
  }
  if (!scan(path.resolve(dir), '')) {
    throw new Error(SKIP_MESSAGE);
  }
  return folders;
}

function mergeImport(tree, folders) {
  const key = (rel) => norm(path.resolve(tree.dir, rel));
  const files = new Set(tree.allFiles().map((f) => key(f.path)));
  const branches = new Map();
  let changed = false;

  // 舊方案沒有 dir，依原有分支名稱推算路徑，不回寫舊節點。
  function indexBranches(parent, parentDir) {
    for (const branch of tree.childBranches(parent.id)) {
      const rootFiles = parent === tree.root && branch.name === '根目錄';
      const dir = branch.dir ?? (rootFiles ? '' : path.posix.join(parentDir, branch.name));
      const k = key(dir);
      if (branch.dir != null || !branches.has(k)) branches.set(k, branch);
      indexBranches(branch, dir);
    }
  }
  indexBranches(tree.root, '');

  // 逐筆呼叫 addBranch、addFile 會反覆重建索引與寫入整棵樹，匯入時合併成一次。
  function append(parent, node) {
    const child = { id: crypto.randomBytes(6).toString('hex'), description: '', ...node };
    parent.children.push(child);
    changed = true;
    return child;
  }

  function branchFor(dir) {
    const k = key(dir);
    if (branches.has(k)) return branches.get(k);
    const parent = dir.includes('/') ? branchFor(path.posix.dirname(dir)) : tree.root;
    const name = dir ? path.posix.basename(dir) : '根目錄';
    const branch = append(parent, { type: 'branch', name, dir, children: [] });
    branches.set(k, branch);
    return branch;
  }

  for (const folder of folders) {
    const branch = branchFor(folder.dir);
    for (const name of folder.files) {
      const rel = path.posix.join(folder.dir, name);
      const fileKey = key(rel);
      if (files.has(fileKey)) continue;
      append(branch, { type: 'file', name, ext: extOf(name), path: rel });
      files.add(fileKey);
    }
  }
  if (changed) {
    tree._reindex();
    tree.save();
  }
}

const DEFAULT_SETTINGS = {
  claudeWeekReserve: 40, gptWeekReserve: 0, h5Reserve: 10,
  askMode: true,
  flowMode: true, // 照圖示跑的流程；每個方案可以在流程畫面關掉
  studioHotSync: true,
  aiPlaytest: 'auto',
  playtestModel: 'haiku',
  keepUpdateBackups: 10,
  autoPack: true,
  cardRender: true,
  refImages: true,
  robloxAutoImport: true,
  modelReview: true,
  refPick: false,
  crossProviderFallback: false,
  refImageTool: 'Antigravity',
  renderLimit: 12,
  renderRes: 512,
  renderMaxRes: 1536,
  keepPackages: 3,
  claudeCmd: 'claude',
  codexCmd: 'codex',
  codexModel: '',
  codexSmallModel: 'gpt-6-luna',
  autoModel: true,
  autoEscalate: true,
  autoHandoff: true,
  modelLadder: null, // 由 auto.ladder 依目前的 GPT 設定建立
  geminiCmd: 'gemini',
  geminiModel: '',
  showGemini: false,
  agyCmd: 'agy',
  agyModel: '',
  defaultProvider: 'Claude',
  defaultModel: 'sonnet',
  describeModel: 'haiku',
  maxParallel: 3,
  visualReview: true,
  alwaysHumanReview: false,
  chatModel: 'sonnet',
  fileAgentModel: 'haiku',
  autoDispatch: false,
  autoContext: true,
  contextBudget: 80000,
  chatAutoReport: true,
};

class Registry {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'projects.json');
    this.settingsFile = path.join(dataDir, 'settings.json');
  }

  read(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  write(file, data) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  }

  settings() {
    return { ...DEFAULT_SETTINGS, ...this.read(this.settingsFile, {}) };
  }

  saveSettings(patch) {
    const s = { ...this.settings(), ...patch };
    delete s.ROBLOX_API_KEY;
    this.write(this.settingsFile, s);
    return s;
  }

  list(light=false) {
    return this.read(this.file, []).map((p) => {
      const exists = fs.existsSync(path.join(p.dir, TREE_FILE));
      let name = p.name;
      let cards = null;
      if (exists && !light) {
        try {
          name = Tree.load(p.dir).root.name;
          const all = new CardStore(p.dir).all();
          cards = { total: all.filter(c => c.status !== '已取消').length, done: all.filter((c) => c.status === '完成').length };
        } catch {}
      }
      return { ...p, name, exists, cards };
    });
  }

  add(dir, name) {
    dir = path.resolve(dir);
    const items = this.read(this.file, []);
    const existing = items.find(p => path.resolve(p.dir) === dir);
    if (existing) existing.name = name;
    else items.unshift({ dir, name, addedAt: new Date().toISOString() });
    this.write(this.file, items);
  }

  forget(dir) {
    dir = path.resolve(dir);
    this.write(
      this.file,
      this.read(this.file, []).filter((p) => path.resolve(p.dir) !== dir)
    );
  }
}

// Optional project-local index. Do not follow links or read the referenced files.
function readFeatureIndex(dir) {
  try {
    const meta = path.join(dir,'.tree'), file = path.join(meta,'feature-index.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512000 || fs.lstatSync(meta).isSymbolicLink()) return [];
    const rows = JSON.parse(fs.readFileSync(file,'utf8'));
    if (!Array.isArray(rows)) return [];
    return rows.filter(r => r && ['name','group','desc','tag'].every(k=>typeof r[k] === 'string') &&
      ['files','cards'].every(k=>Array.isArray(r[k]) && r[k].every(v=>typeof v === 'string')));
  } catch { return []; }
}

class Project {
  constructor(tree, settings, lazy=false) {
    this.tree = tree;
    this.featureIndex = readFeatureIndex(tree.dir);
    // 判斷失敗不擋開啟方案；AI 讀檔時鉤子會再判斷一次，判斷不出來就擋下。
    this.pendingScan=lazy && fs.existsSync(path.join(tree.dir,".tree",priv.FILE));
    try { if(!this.pendingScan) priv.scan(tree); } catch (e) { this.privateError = e.message; }
    this.cards = new CardStore(tree.dir);
    this.history = new History(tree);
    this.runner = new Runner({ tree, cards: this.cards, history: this.history, settings });
    // 只有實際方案監聽卡片狀態，統計與模型盲測的臨時 Runner 不啟動整合驗收。
    this.runner.integration = new Integration(this.runner, runCheck);
    this.cards.onStatusChange = card => this.runner.integration.afterCard(card);
    this.flow = new Flow({ tree, cards: this.cards, runner: this.runner, settings });
    this.runner.flow = this.flow;
    this.flow.featureIndex = this.featureIndex;
    this.chat = new Chat({ tree, cards: this.cards, runner: this.runner, settings, flow: this.flow });
    // 全自動開發：重開方案時收掉只差人類按通過的卡。
    try { this.runner.autoApprove(); } catch {}
  }

  static create(dir, name, settings) {
    const tree = Tree.create(dir, name);
    const p = new Project(tree, settings);
    p.writeGitignore();
    return p;
  }

  static open(dir, settings, lazy=false) {
    let tree;
    try {
      tree = Tree.load(dir);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
        throw new Error(`找不到方案檔 ${TREE_FILE}：${path.resolve(dir, TREE_FILE)}`);
      }
      throw e;
    }
    const p = new Project(tree, settings, lazy);
    try { ledger.recover(dir); } catch {}
    return p;
  }

  static importFolder(dir, settings) {
    if (backups.inBackup(dir)) throw new Error(SKIP_MESSAGE);
    if (fs.existsSync(path.join(dir, TREE_FILE))) return Project.open(dir, settings);
    const folders = scanImport(dir);
    const p = Project.create(dir, path.basename(path.resolve(dir)), settings);
    mergeImport(p.tree, folders);
    return p;
  }

  static reimportFolder(dir, settings) {
    if (backups.inBackup(dir)) throw new Error(SKIP_MESSAGE);
    const p = Project.open(dir, settings);
    mergeImport(p.tree, scanImport(dir));
    return p;
  }

  writeGitignore() {
    // 方案資料夾本身如果也是 git 專案，不要把執行暫存檔收進去
    const f = path.join(this.tree.dir, '.tree', '.gitignore');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (!fs.existsSync(f)) fs.writeFileSync(f, 'run/\nhistory/\nlogs/\n');
  }

  confirmWork({ idea, cards = [] }, on) {
    if (typeof on !== 'boolean' || !Array.isArray(cards) || (idea === undefined && !cards.length))
      throw Error('請指定要確認的完成項目與布林值');
    const byId = new Map(this.cards.all().map(c => [c.id, c]));
    const item = idea === undefined ? null : this.tree.root.ideas?.find(i => i.id === idea);
    if (idea !== undefined && item?.status !== '完成') throw Error('只能確認已完成的靈感');
    const linked = item ? linkedCards(item, byId) : [];
    const targets = new Set([...cards.map(id => byId.get(id)), ...linked]);
    for (const c of targets) if (c?.status !== '完成') throw Error('只能確認已完成的卡');

    // 全部驗過才寫，確認不走驗收或派工事件。
    for (const c of targets) if (confirmed(c) !== on) this.cards.update(c.id, { confirmed: on });
    if (item && !linked.length && (item.confirmed === true) !== on) {
      const previous = item.confirmed;
      item.confirmed = on;
      try { this.tree.save(); }
      catch (e) {
        if (previous === undefined) delete item.confirmed;
        else item.confirmed = previous;
        throw e;
      }
    }
    return this.snapshot();
  }

  snapshot() {
    const cards = this.cards.all().map(c => ({ ...c, isConfirmed: confirmed(c) }));
    const byId = new Map(cards.map(c => [c.id, c]));
    const confirmedIdeas = (this.tree.root.ideas || []).filter(i => {
      if (i.status !== '完成') return false;
      const linked = linkedCards(i, byId);
      return linked.length ? linked.every(c => c.isConfirmed) : i.confirmed === true;
    }).map(i => i.id);
    return {
      dir: this.tree.dir,
      root: this.tree.root,
      aiUsage: ledger.summary(this.tree.dir),
      private: priv.list(this.tree.dir),
      cards, confirmedIdeas, lessons: this.flow.lessons(cards), featureIndex: this.featureIndex,
      specRequests: this.runner.plan.snapshot(cards),
      running: [...this.runner.running.keys()],
      queued: [...this.runner.queue],
      waiting: Object.fromEntries(this.runner.waiting),
      integration: this.runner.integration.snapshot(),
      flow: this.flow.snapshot(),
    };
  }
}

module.exports = { autoStatus: require('./auto').autoStatus, Registry, Project, DEFAULT_SETTINGS };
