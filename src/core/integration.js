// 每個方案依序執行整合驗收。並行完成的卡共用待驗清單，先驗深層，再驗共同祖先。
'use strict';
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { redact } = require('./secrets');
const { excerpt } = require('./retro');
const rb = require('./roblox');

function fingerprint(data) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

class Integration {
  constructor(runner, check) {
    this.runner = runner;
    this.tree = runner.tree;
    this.cards = runner.cards;
    this.check = check;
    this.file = path.join(this.tree.dir, '.tree', 'integration.json');
    this.pending = new Map();
    this.running = null;
    this.history = Object.create(null);
    try {
      if (fs.existsSync(this.file)) {
        const history = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        for (const [id, rows] of Object.entries(history)) {
          if (!Array.isArray(rows) || rows.some(row => !Array.isArray(row?.checks))) throw Error('紀錄格式錯誤');
          this.history[id] = rows.slice(-20);
        }
      }
    } catch {
      this.error = '無法讀取整合驗收紀錄，請檢查 .tree/integration.json';
    }
  }

  latest(node) {
    const last = this.history[node.id]?.at(-1);
    if (last && node.integration && last.config === fingerprint(node.integration.checks)) return last;
  }

  snapshot() {
    const latest = {};
    for (const id of Object.keys(this.history)) {
      if (!this.tree.has(id)) continue;
      const last = this.latest(this.tree.get(id));
      if (last) latest[id] = last;
    }
    return { running: this.running, latest, error: this.error };
  }

  afterCard(card) {
    if (process.env.TREEFLOW_SMOKE || !['完成', '已取消'].includes(card.status) || !this.tree.has(card.target)) return;
    for (let node = this.tree.get(card.target); node; node = this.tree.parentOf(node.id)) {
      if (node.type !== 'file' && node.integration?.checks?.length) this.pending.set(node.id, card.id);
    }
    if (this.pending.size && !this.idle) this.start();
  }

  manual(id) {
    const node = this.tree.get(id);
    if (!node.integration?.checks?.length || node.type === 'file') throw Error('請先設定整合驗收指令');
    if (this.idle) throw Error('整合驗收執行中');
    return this.start(id).then(error => {
      if (error) throw error;
    });
  }

  start(manualId) {
    this.idle = Promise.resolve().then(async () => {
      let manualError;
      try {
        if (manualId) {
          try { await this.runNode(this.tree.get(manualId)); }
          catch (e) { manualError = e; }
        }
        // 沒有執行指令時沿用同一批卡，避免逐層重讀整套 YAML。
        let cards;
        while (this.pending.size) {
          // 每輪重新選擇，執行期間其他分支也可能剛好完成。
          let next;
          for (const id of this.pending.keys()) {
            if (!this.tree.has(id)) this.pending.delete(id);
            else if (!next || this.tree.isInSubtree(next, id)) next = id;
          }
          if (!next) break;
          const cardId = this.pending.get(next);
          this.pending.delete(next);
          const node = this.tree.get(next);
          try {
            if (!node.integration?.checks?.length || !this.ready(next, cards ??= this.cards.all())) continue;
            cards = null;
            await this.runNode(node);
          } catch (e) {
            this.runner.log(cardId, 'error', '整合驗收失敗：' + redact(e.message));
            for (let n = node; n && this.tree.has(n.id); n = this.tree.parentOf(n.id)) this.pending.delete(n.id);
          }
        }
        return manualError;
      } finally {
        this.running = null;
        this.idle = null;
        this.runner.emit('changed');
      }
    });
    return this.idle;
  }

  ready(id, cards) {
    let found = false;
    const checked = new Set();
    for (const card of cards) {
      if (card.status === '已取消' || !this.tree.isInSubtree(id, card.target)) continue;
      if (card.status !== '完成') return false;
      found = true;
      // 達開卡上限後可能沒有待辦卡，仍不可略過未通過的子關卡。
      for (let n = this.tree.get(card.target); n.id !== id; n = this.tree.parentOf(n.id)) {
        if (checked.has(n.id)) break;
        checked.add(n.id);
        if (n.integration && this.latest(n)?.ok === false) return false;
      }
    }
    return found;
  }

  async runNode(node) {
    if (this.error) throw Error(this.error);
    if (rb.busy()) throw Error('請等發版結束');
    const { id, integration } = node;
    const commands = integration.checks;
    if (rb.config(this) && commands.some(cmd => /lune|roblox[:.]|x-api-key/i.test(cmd)))
      throw Error('整合驗收不可執行發版工具');
    this.running = id;
    this.runner.emit('changed');
    const checks = [];
    for (const cmd of commands) {
      let result;
      try { result = await this.check(cmd, this.tree.dir, undefined, true); }
      catch (e) { result = { ok: false, output: e.message }; }
      checks.push({ cmd: redact(cmd), ok: result.ok, output: excerpt(result.output) });
      if (!this.tree.has(id) || node.integration !== integration) throw Error('驗收期間節點或指令已變更');
    }
    const failed = checks.filter(c => !c.ok);
    const rows = this.history[id] ||= [];
    const row = { time: new Date().toISOString(), config: fingerprint(commands), ok: !failed.length, checks,
      opened: failed.length ? rows.at(-1)?.opened || 0 : 0 };
    let repair;
    if (failed.length) {
      try { repair = this.repair(node, row, failed); }
      catch (e) { row.note = '無法建立修正卡，請人工處理。' + redact(e.message); }
    }
    const next = [...rows.slice(-19), row];
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify({ ...this.history, [id]: next }, null, 2));
    fs.renameSync(this.file + '.tmp', this.file);
    this.history[id] = next;
    // 全自動開發：新開的修正卡直接派出，不等人按。連續次數由 repair 限制。
    if (repair && this.tree.root?.fullAuto === true) {
      try { this.runner.enqueue(repair.id); }
      catch (e) { this.runner.log(repair.id, 'error', '修正卡無法自動派出：' + redact(e.message)); }
    }
    if (row.ok && this.tree.root?.fullAuto === true) this.runner.emit('integration-passed', { id, time: row.time });
  }

  repair(node, row, failed) {
    const integrationFailure = fingerprint(failed);
    const existing = this.cards.all().find(c => c.target === node.id && c.integrationFailure === integrationFailure &&
      !['完成', '已取消'].includes(c.status));
    if (existing) {
      row.repairId = existing.id;
      return;
    }
    if (row.opened >= 2) {
      row.note = '已連續開立兩張修正卡，請人工處理後重新驗收。';
      return;
    }
    const name = [...node.name.replace(/[\r\n]+/g, ' ').replace(/和|並且|以及/g, '、')].slice(0, 22).join('');
    const card = this.cards.create({
      from: '整合驗收', branchId: node.id, integrationFailure,
      goal: '修正 ' + name + ' 整合驗收', criteria: ['失敗的整合驗收指令全部通過'],
      provider: '自動', model: '',
      write: this.tree.subtreeFiles(node.id).map(f => f.path),
      checks: node.integration.checks.filter((_, i) => !row.checks[i].ok),
      details: failed.map(c => '$ ' + c.cmd + '\n' + (c.output || '指令失敗，沒有輸出')).join('\n\n'),
    });
    row.opened++;
    row.repairId = card.id;
    return card;
  }
}

module.exports = { Integration };
