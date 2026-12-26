// 方案層的階段、規格與逐卡授權。只有人類介面能改設定與裁決。
'use strict';
const { randomUUID } = require('crypto');
const { norm } = require('./tree');
const { allowedDir, lockMatcher, blacklisted, isSecret } = require('./guard');
const { parse } = require('yaml');

function planPrompt(root, chat = false, granted = []) {
  const stage = root.stages?.[root.currentStage];
  const lines = [];
  if (stage) lines.push('目前階段：' + stage.name + '｜目標：' + stage.goal.slice(0, 240));
  if (root.locked?.length) {
    const locked = root.locked.filter(f => !granted.includes(f));
    lines.push('鎖定規格（範圍內可讀、不可寫，優先於資料夾授權）：' + (locked.join('、') || '無'));
    if (granted.length) lines.push('僅本輪同意修改：' + granted.join('、'));
    lines.push('需要改規格時請停止修改，回覆以下 YAML，等待人類同意。不得自行設定階段或解鎖。',
      '```規格變更請求', ...(chat ? ['卡號: T-001'] : []), '檔案: 相對路徑', '理由: 說明必要性', '```');
  }
  return lines.join('\n');
}

function covers(scope, abs) {
  return scope.files.some(file => norm(file) === norm(abs)) || allowedDir(abs, scope.dirs, scope);
}

class Plan {
  constructor(runner) {
    this.runner = runner;
    this.tree = runner.tree;
    this.root = runner.tree.root || {};
  }

  setStages(stages, current) {
    if (!Array.isArray(stages) || !Number.isInteger(current) || current < 0 || current >= Math.max(1, stages.length))
      throw Error('請選擇有效階段');
    const clean = value => {
      if (typeof value !== 'string' || !value.trim()) throw Error('請填寫階段名稱、目標及非空白條件');
      return value.trim();
    };
    const list = stages.map(s => {
      if (!Array.isArray(s?.criteria)) throw Error('驗收條件必須是清單');
      return { name: clean(s.name), goal: clean(s.goal), criteria: s.criteria.map(clean) };
    });
    require('./secrets').rejectKeys(list);
    this.root.stages = list;
    this.root.currentStage = current;
    this.tree.save();
  }

  // 全自動開發是方案設定，只能由人類在介面切換。
  setFullAuto(on) {
    if (on === true) this.root.fullAuto = true;
    else delete this.root.fullAuto;
    this.tree.save();
    return on === true ? this.runner.autoApprove() : [];
  }

  get locks() { return this.root.locked || []; }
  get requests() { return this.root.specRequests || []; }

  // AI 填入的指令會經由主機 shell 執行，不受工具鉤子保護。
  checkCommands(card) {
    const reviewed = card.checksReviewed ?? (card.from === '人類' || !!card.integrationFailure);
    if (this.locks.length && card.checks.length && !reviewed) {
      const message = '規格已鎖定，請由人類編輯卡片，核對驗收指令後儲存';
      this.runner.log(card.id, 'blocked', message);
      throw Error(message);
    }
  }

  // 加鎖用節點 ID，解除用已存路徑，移除樹上引用並不會解除鎖定。
  setLock(ref, on) {
    if (this.runner.running.size) throw Error('請等執行中的任務結束，避免變更當輪權限');
    if (on === true) {
      const node = this.tree.get(ref);
      if (node.type !== 'file' || isSecret(node.path) || blacklisted({ projectDir: this.tree.dir }, this.tree.absPath(node)))
        throw Error('請選擇一般檔案');
      this.root.locked = [...new Set([...this.locks, node.path])];
    } else if (on === false && this.locks.includes(ref)) {
      this.root.locked = this.locks.filter(f => f !== ref);
      this.root.specRequests = this.requests.filter(r => r.file !== ref);
    } else throw Error('找不到鎖定規格');
    this.tree.save();
  }

  // 記住被排除的明列路徑，避免只列一個檔案時退回整棵分支的預設寫權。
  prepare(card) {
    if (!this.locks.length) return;
    const writes = this.runner.expand(this.runner.writeEntries(card));
    const hits = this.locks.filter(f => covers(writes, this.runner.abs(f)));
    const locked = lockMatcher({ projectDir: this.tree.dir, locked: this.locks });
    const removed = card.write.filter(f => !f.startsWith('分支:') && locked(this.runner.abs(f)));
    if (removed.length) {
      card.specWrites = removed;
      card.write = card.write.filter(f => !removed.includes(f));
    }
    const blocked = [...new Set([...hits, ...removed])];
    if (blocked.length) card.specWarning = '規格已鎖定，已排除寫入：' + blocked.join('、');
  }

  // 明列檔改為唯讀，目錄授權另外排除鎖定檔。鉤子與隔離寫回仍會重新檢查。
  restrict(writes, read, locked) {
    if (!locked.length) return;
    const match = lockMatcher({ projectDir: this.tree.dir, locked });
    const protectedFiles = new Set(writes.files.filter(match));
    writes.files = writes.files.filter(file => !protectedFiles.has(file));
    for (const file of locked.map(f => this.runner.abs(f))) {
      if (allowedDir(file, writes.dirs, writes)) protectedFiles.add(file);
    }
    for (const file of protectedFiles) {
      if (!read.includes(file)) read.push(file);
      if (!writes.excludeFiles.includes(file)) writes.excludeFiles.push(file);
    }
  }

  affected(file, cards) {
    const abs = this.runner.abs(file);
    const affected = new Set();
    const children = new Map();
    const matches = new Map();
    for (const card of cards) {
      for (const id of card.dependsOn) {
        if (!children.has(id)) children.set(id, []);
        children.get(id).push(card.id);
      }
      const entries = [...card.read, ...card.write, ...(card.specWrites || [])];
      if (!card.write.length && !card.specWrites && this.tree.has(card.target) && card.target !== this.root.id)
        entries.push(...this.runner.writeEntries(card));
      for (const entry of entries) {
        try {
          if (!matches.has(entry)) matches.set(entry, covers(this.runner.expand([entry]), abs));
          if (matches.get(entry)) { affected.add(card.id); break; }
        } catch { /* 已移除的分支不影響其他明列路徑 */ }
      }
    }
    // 已完成的前置仍可能連到尚未完成的下游，走完整條鏈再篩選。
    for (const id of affected) for (const child of children.get(id) || []) affected.add(child);
    return cards.filter(c => affected.has(c.id) && !['完成', '已取消'].includes(c.status)).map(c => c.id);
  }

  snapshot(cards) {
    const impacts = new Map();
    return this.requests.map(r => {
      if (!impacts.has(r.file)) impacts.set(r.file, this.affected(r.file, cards));
      return { ...r, affected: impacts.get(r.file) };
    });
  }

  checkCard(cardId, file) {
    const card = this.runner.cards.get(cardId);
    if (['完成', '已取消'].includes(card.status)) throw Error('這張卡已結束');
    if (!covers(this.runner.expand(this.runner.writeEntries(card)), this.runner.abs(file)))
      throw Error('規格不在這張卡原有的可寫範圍');
    return card;
  }

  request(cardId, file, reason) {
    if (typeof cardId !== 'string' || !/^T-\d{3,}$/.test(cardId)) throw Error('請指定有效卡號');
    if (typeof file !== 'string' || typeof reason !== 'string' || !reason.trim()) throw Error('請提供檔案及理由');
    const locked = this.locks.find(f => norm(this.runner.abs(f)) === norm(this.runner.abs(file)));
    if (!locked) throw Error('找不到鎖定規格');
    this.checkCard(cardId, locked);
    if (this.requests.some(r => r.cardId === cardId && r.file === locked)) throw Error('這張卡已提出相同規格的請求');
    require('./secrets').rejectKeys([reason]);
    const request = { id: randomUUID(), cardId, file: locked, reason: reason.trim(), approved: false };
    this.root.specRequests = [...this.requests, request];
    this.tree.save();
    this.runner.log(cardId, 'info', '規格變更請求：' + locked + '，' + request.reason);
    this.runner.emit('changed');
    return request;
  }

  // 任務回覆的卡號一律以執行中的卡為準。
  parseReply(reply, activeId, errors = []) {
    return reply.replace(/```規格變更請求\s*\n([\s\S]*?)```/g, (_, body) => {
      try {
        const data = parse(body);
        const r = this.request(activeId || data.卡號, data.檔案, data.理由);
        return '〔已提出規格變更請求 ' + r.cardId + '：' + r.file + '〕';
      } catch (e) {
        errors.push(e.message);
        return '〔規格變更請求失敗：' + e.message + '〕';
      }
    });
  }

  resolve(id, approve) {
    const r = this.requests.find(item => item.id === id);
    if (!r || typeof approve !== 'boolean' || (approve && r.approved)) throw Error('請求已處理');
    if (approve) {
      if (this.runner.running.has(r.cardId)) throw Error('請等這張卡執行結束');
      this.checkCard(r.cardId, r.file);
      r.approved = true;
    } else this.root.specRequests = this.requests.filter(item => item !== r);
    this.tree.save();
    this.runner.log(r.cardId, 'info', (approve ? '同意下一輪修改：' : '拒絕修改：') + r.file);
  }

  // 先落盤再交給供應商，重試、交接、重新開啟都不會重用。
  consume(cardId) {
    const grants = this.requests.filter(r => r.approved && r.cardId === cardId);
    if (!grants.length) return [];
    this.root.specRequests = this.requests.filter(r => !grants.includes(r));
    this.tree.save();
    return grants.map(r => r.file);
  }
}

module.exports = { Plan, planPrompt };
