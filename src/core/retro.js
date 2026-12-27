'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const skills = require('./skills');
const { redact } = require('./secrets');

function excerpt(output) {
  const clean = redact(output);
  const start = clean.search(/failing tests|✖|not ok|Error|失敗/i);
  if (start < 0) return [...clean.slice(-600)].slice(-300).join('');
  return [...clean.slice(start, start + 600)].slice(0, 300).join('');
}

function lessonOf(reply) {
  const blocks = [...reply.matchAll(/```教訓[ \t]*\r?\n([\s\S]*?)```/g)];
  return redact(blocks.at(-1)?.[1].trim() || '');
}

class Retro {
  constructor(tree) {
    this.tree = tree;
    this.file = path.join(tree.dir, '.tree', 'retro.jsonl');
  }

  list() {
    if (!fs.existsSync(this.file)) return [];
    return fs.readFileSync(this.file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  }

  record({ cardId, branchId, retries, failures, restored, lesson, providers = [], notes = [], evidence = [] }) {
    if (!notes.length && !retries && !failures.length && !restored.length) return;
    const facts = { retries, restored: restored.map(redact),
      failures: failures.map(({ cmd, output }) => ({ cmd: redact(cmd), error: excerpt(output) })) };
    const item = { id: randomUUID(), cardId, branchId, facts, providers, evidence, notes: notes.map(n=>({...n,text:redact(n.text)})), lesson: redact(lesson), status: '待審' };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(item) + '\n');
    return item;
  }

  review(id, status, edited) {
    const rows = this.list();
    const item = rows.find(row => row.id === id);
    if (item?.status !== '待審') throw Error('找不到待審提案');
    if (status === '已核准') {
      const lesson = (edited ?? item.lesson).trim();
      if (!lesson) throw Error('教訓不可空白');
      const { manual } = skills.read(this.tree, item.branchId);
      skills.save(this.tree, item.branchId, { manual: [manual, lesson].filter(Boolean).join('\n\n') });
      item.lesson = lesson;
    }
    item.status = status;
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    fs.renameSync(tmp, this.file);
    return item;
  }

  approve(id, edited) { return this.review(id, '已核准', edited); }
  reject(id) { return this.review(id, '已退回'); }
}

module.exports = { Retro, excerpt, lessonOf };
