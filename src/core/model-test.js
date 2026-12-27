'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomInt, randomUUID } = require('crypto');
const { isWithin, isSecret } = require('./guard');
const priv = require('./private');
const { Tree, TREE_FILE } = require('./tree');
const { CardStore, branchRef, PROVIDERS } = require('./cards');
const { Runner, checkProvider } = require('./runner');
const { History } = require('./history');

const experience = tree => path.join(tree.dir, '.tree', 'experience.jsonl');

function excluded(rel) {
  return rel.split(path.sep).some(part => isSecret(part) ||
    /^(?:\.ssh|\.aws|\.npmrc|\.netrc|\.pypirc|\.gnupg|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx))$/i.test(part));
}

const SKIPPED_DIRS = new Set(['備份', '截圖', 'dist', 'out', '.git']);
const skippedTop = name => SKIPPED_DIRS.has(name) || name.endsWith('-win32-x64');

// 樹上分支或檔案所在的最上層資料夾名稱，這些資料夾即使名稱在略過清單內也要複製
function treeTops(tree) {
  const tops = new Set();
  const add = abs => {
    const top = path.relative(tree.dir, abs).split(path.sep)[0];
    if (top && top !== '..') tops.add(top);
  };
  for (const file of tree.allFiles()) add(path.resolve(tree.dir, file.path));
  for (const branch of tree.allBranches()) add(tree.branchDir(branch.id));
  return tops;
}

function prepare(project, card, candidate, dir) {
  const source = project.tree;
  const protectedTops = treeTops(source);
  fs.cpSync(source.dir, dir, { recursive: true, filter(file) {
    const stat = fs.lstatSync(file);
    const rel = path.relative(source.dir, file);
    if (stat.isDirectory() && rel && !rel.includes(path.sep) && skippedTop(rel) && !protectedTops.has(rel)) return false;
    if (rel && priv.isPrivate(source.dir, file)) return false;
    return rel !== TREE_FILE && (stat.isFile() || stat.isDirectory()) && !excluded(rel);
  } });
  function relative(file) {
    const abs = path.resolve(source.dir, file);
    const rel = path.relative(source.dir, abs);
    if (!isWithin(source.dir, abs) || excluded(rel)) throw Error('盲測範圍包含方案外或機密路徑');
    return rel;
  }
  const root = structuredClone(source.root);
  delete root.specRequests; // 盲測不能沿用人類給正式卡的單輪授權
  function prune(node) {
    if (!node.children) return;
    node.children = node.children.filter(child => child.type !== 'file' ||
      !excluded(path.relative(source.dir, path.resolve(source.dir, child.path))));
    node.children.forEach(prune);
  }
  prune(root);
  const tree = new Tree(dir, { root });
  for (const file of tree.allFiles()) file.path = relative(file.path);
  for (const branch of tree.allBranches()) branch.dir = relative(source.branchDir(branch.id));
  tree.save();
  const cards = new CardStore(dir);
  const scope = entries => entries.map(e => branchRef(e) === null ? relative(e) : e);
  const copy = cards.insert({ ...card, dependsOn: [], provider: candidate.provider, model: candidate.model,
    read: scope(card.read), write: scope([...card.write, ...(card.specWrites || [])]), specWrites: [], ref: scope(card.ref),
    status: '待辦', attempts: [], usage: {} });
  const settings = project.settings || project.runner?.settings || {};
  const runner = new Runner({ tree, cards, settings, history: new History(tree) });
  const writes = runner.expand(runner.writeEntries(copy));
  return async () => {
    await runner.run(card.id, { writes, stopped: false, child: null });
    const row = JSON.parse(fs.readFileSync(experience(tree), 'utf8').trim().split('\n').pop());
    return { ...row, test: true };
  };
}

class ModelTest {
  #pending = new Map();

  constructor(project) {
    this.project = project;
  }

  async start(cardId, candidates) {
    if (!Array.isArray(candidates) || candidates.length !== 2 ||
        candidates.some(c => !PROVIDERS.includes(c?.provider) || typeof c.model !== 'string')) {
      throw Error('請提供兩組供應商與模型');
    }
    for (const c of candidates) checkProvider(c.provider);
    const card = this.project.cards.get(cardId);
    const order = randomInt(2) ? [...candidates].reverse() : candidates;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'model-test-'));
    try {
      const jobs = order.map((c, i) => prepare(this.project, card, c, path.join(tmp, String(i))));
      const rows = [];
      for (const job of jobs) rows.push(await job());
      const id = randomUUID();
      const results = rows.map(({ result, retries, minutes }, i) =>
        ({ label: '甲乙'[i], result, retries, minutes }));
      this.#pending.set(id, rows);
      return { id, results };
    } catch {
      throw Error('盲測執行失敗，請檢查卡片範圍及 CLI 設定');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  reveal(id) {
    const rows = this.#pending.get(id);
    if (!rows) throw Error('找不到未揭曉的盲測');
    fs.appendFileSync(experience(this.project.tree), rows.map(r => JSON.stringify(r) + '\n').join(''));
    this.#pending.delete(id);
    return rows.map((row, i) => ({ label: '甲乙'[i], ...row }));
  }
}

function experienceRows(tree, cards) {
  const file = experience(tree);
  if (!fs.existsSync(file)) return [];
  const index = cards?.all ? new Map(cards.all().map(c => [c.id,c])) : null;
  const result = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row?.level || !['通過', '卡住'].includes(row.result)) continue;
      if (index && row.cardId) {
        const card = index.get(row.cardId);
        if (row.result === '通過' && (row.pendingReview || card?.status === '驗收中')) {
          const last = card?.attempts?.findLast(a => a.type === '執行');
          if (card?.status !== '完成' || last?.time !== row.time) continue;
        }
        if (!row.category && card?.attempts?.some(a => a.time === row.time))
          row.category = require('./auto').category(card);
      }
    result.push(row);
  }
  return result;
}

function table(tree) {
  const groups = new Map();
  for (const row of experienceRows(tree)) {
    const { level, provider, model } = row;
    for (const ext of new Set((row.ext || '(無)').split(','))) {
      const key = JSON.stringify([level, ext, provider, model]);
      if (!groups.has(key)) groups.set(key, { level, ext, provider, model, rows: [] });
      const rows = groups.get(key).rows;
      rows.push(row);
      rows.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
      if (rows.length > 5) rows.pop();
    }
  }
  return Array.from(groups.values(), ({ rows, ...key }) => {
    const mean = field => rows.reduce((sum, r) => sum + (Number(r[field]) || 0), 0) / rows.length;
    return { ...key, count: rows.length, passRate: rows.filter(r => r.result === '通過').length / rows.length,
      retries: mean('retries'), costUsd: mean('costUsd'), minutes: mean('minutes') };
  });
}

module.exports = { ModelTest, table, experienceRows };
