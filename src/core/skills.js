'use strict';

const fs = require('fs');
const path = require('path');

function directory(tree, id) {
  const node = tree.get(id);
  if (!node || node.type === 'file' || !/^[\w-]+$/.test(id)) throw Error('無效分支');
  return path.join(tree.dir, '.tree', 'skills', id);
}

function read(tree, id) {
  const dir = directory(tree, id);
  function load(name, fallback = '') {
    try { return fs.readFileSync(path.join(dir, name), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  }
  return {
    manual: [...load('manual.md')].slice(0, 4000).join(''),
    blacklist: load('blacklist.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean),
    scripts: JSON.parse(load('scripts.json', '[]')),
  };
}

function save(tree, id, patch) {
  const dir = directory(tree, id);
  const { manual, blacklist, scripts } = { ...read(tree, id), ...patch };
  if (typeof manual !== 'string' || [...manual].length > 4000) throw Error('手冊上限 4000 字');
  const lines = typeof blacklist === 'string' ? blacklist.split(/\r?\n/) : blacklist;
  if (!Array.isArray(lines) || lines.some(p => typeof p !== 'string' || path.isAbsolute(p.trim()) ||
      /[\r\n]/.test(p) || p.split(/[\\/]/).includes('..'))) throw Error('黑名單請使用相對路徑');
  if (!Array.isArray(scripts) || scripts.some(s => !s || typeof s.name !== 'string' ||
      typeof s.command !== 'string' || typeof (s.description ?? '') !== 'string')) throw Error('腳本格式錯誤');
  const data = {
    'manual.md': manual,
    'blacklist.txt': lines.map(s => s.trim()).filter(Boolean).join('\n'),
    'scripts.json': JSON.stringify(scripts, null, 2),
  };
  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, 'archive', require('crypto').randomUUID());
  for (const [name, text] of Object.entries(data)) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      fs.mkdirSync(archive, { recursive: true });
      fs.renameSync(file, path.join(archive, name));
    }
    fs.writeFileSync(file, text);
  }
  return read(tree, id);
}

function inherited(tree, id) {
  const chain = [];
  for (let n = tree.get(id); n; n = tree.parentOf?.(n.id)) {
    if (n.type !== 'file') chain.unshift(read(tree, n.id));
  }
  return {
    manual: chain.map(s => s.manual).filter(Boolean).join('\n\n'),
    blacklist: [...new Set(chain.flatMap(s => s.blacklist))],
    scripts: chain.flatMap(s => s.scripts),
  };
}

function search(tree, text) {
  const matches = [];
  for (const { id, name } of [tree.root, ...tree.allBranches()]) {
    if (!fs.existsSync(directory(tree, id))) continue;
    const skill = read(tree, id);
    if (!skill.manual && !skill.blacklist.length && !skill.scripts.length) continue;
    const fields = [name, skill.manual, ...skill.blacklist, ...skill.scripts.flatMap(Object.values)];
    if (fields.some(v => String(v).toLowerCase().includes(text.toLowerCase()))) matches.push({ id, name, ...skill });
  }
  return matches;
}

module.exports = { read, save, inherited, search };
