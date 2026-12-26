'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = '備份';
const LIST = '備份清單.md';
const AUTO = '自動更新備份';
const ARCHIVE = '封存';

function isBackupDir(dir) {
  return path.basename(dir) === ROOT &&
    fs.lstatSync(path.join(dir, LIST), { throwIfNoEntry: false })?.isFile() === true;
}

function inBackup(p) {
  let dir = path.resolve(p);
  while (path.dirname(dir) !== dir) {
    if (isBackupDir(dir)) return true;
    dir = path.dirname(dir);
  }
  return false;
}

function writeList(root, text) {
  const file = path.join(root, LIST);
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  try {
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function ensureRoot(root) {
  fs.mkdirSync(root, { recursive: true });
  const stat = fs.lstatSync(path.join(root, LIST), { throwIfNoEntry: false });
  if (stat?.isFile()) return;
  if (stat) throw new Error(LIST + ' 必須是一般檔案');
  writeList(root, `# 備份清單

每次自動更新前會保存舊檔，較早的備份移到封存。

## 方法 C
先在設定關掉自動更新並關閉 TreeFlow，把 files\\ 內容抄回 resources\\app\\。
manifest.json 裡在 changed 但不在 existed 的檔案是那次新增的，請移走。
還原多版時從最新一份依序往回操作。

| 名稱 | 日期 | 位置 | 內容 | 從哪裡來 | 怎麼還原 |
| --- | --- | --- | --- | --- | --- |
`);
}

function localTime(date) {
  if (!Number.isFinite(date.getTime())) throw new Error('備份時間無效');
  const pad = (n) => String(n).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-') +
    ' ' + [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
}

function uniqueName(name, dirs) {
  let result = name;
  for (let i = 2; dirs.some((dir) => fs.lstatSync(path.join(dir, result), { throwIfNoEntry: false })); i++) {
    result = name + '_' + i;
  }
  return result;
}

function newAutoBackupDir(root, date = new Date()) {
  const name = localTime(date).replace(' ', '_').replace(/:/g, '') + '_自動更新前';
  const dir = path.join(root, AUTO);
  return path.join(dir, uniqueName(name, [dir, path.join(root, ARCHIVE)]));
}

function manifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
}

// 只比對表格第三欄，略過已跳脫的分隔符號。
function positionRow(position) {
  const escaped = position.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^(\\|(?:[^|\\r\\n]|\\\\\\|)*\\|(?:[^|\\r\\n]|\\\\\\|)*\\|[ \\t]*)' + escaped + '(?=[ \\t]*\\|)', 'm');
}

function recordAuto(root, backupDir, source = '自動更新') {
  const { time, changed = [], removed = [] } = manifest(backupDir);
  const name = path.basename(backupDir);
  const position = AUTO + '/' + name;
  const describe = (files) => files.length + ' 個檔案' +
    (files.length ? '：' + files.slice(0, 8).join('、') + (files.length > 8 ? '等' : '') : '');
  const content = '更新 ' + describe(changed) + (removed.length ? '；移除 ' + describe(removed) : '');
  const cells = [name, localTime(new Date(time)), position, content, source, '方法 C'];
  const row = cells.map((v) => v.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')).join(' | ');
  ensureRoot(root);
  const text = fs.readFileSync(path.join(root, LIST), 'utf8');
  if (positionRow(position).test(text)) return;
  writeList(root, text + (text.endsWith('\n') ? '' : '\n') + '| ' + row + ' |\n');
}

function entries(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
}

function hasManifest(dir) {
  return fs.lstatSync(path.join(dir, 'manifest.json'), { throwIfNoEntry: false })?.isFile();
}

function archiveOld(root, keep, protectedDir) {
  const dir = path.join(root, AUTO);
  const archive = path.join(root, ARCHIVE);
  const value = typeof keep === 'string' ? Number(keep) : keep;
  const count = Number.isFinite(value) && value >= 1 ? Math.floor(value) : 10;
  const names = entries(dir).filter((n) => hasManifest(path.join(dir, n)))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const old = names.filter((n) => path.join(dir, n) !== protectedDir).slice(0, Math.max(0, names.length - count));
  if (!old.length) return;
  ensureRoot(root);
  fs.mkdirSync(archive, { recursive: true });
  let text = fs.readFileSync(path.join(root, LIST), 'utf8');
  for (const name of old) {
    const dest = uniqueName(name, [archive]);
    const from = path.join(dir, name);
    const to = path.join(archive, dest);
    const next = text.replace(positionRow(AUTO + '/' + name), (_, prefix) => prefix + ARCHIVE + '/' + dest);
    fs.renameSync(from, to);
    try {
      if (next !== text) writeList(root, next);
      text = next;
    } catch (e) {
      fs.renameSync(to, from);
      throw e;
    }
  }
}

function verifyCopy(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name);
    const b = path.join(to, entry.name);
    if (entry.isDirectory()) verifyCopy(a, b);
    else if (!entry.isFile() || !fs.readFileSync(a).equals(fs.readFileSync(b))) {
      throw new Error('備份複製驗證失敗：' + a);
    }
  }
}

function migrateLegacy(root, oldDir) {
  const errors = [];
  for (const name of entries(oldDir)) {
    const from = path.join(oldDir, name);
    try {
      if (!hasManifest(from)) continue;
      const { time, changed = [], removed = [] } = manifest(from);
      if (time == null || !Array.isArray(changed) || !Array.isArray(removed)) throw new Error('備份資訊無效');
      const to = newAutoBackupDir(root, new Date(time));
      ensureRoot(root);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        fs.renameSync(from, to);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        const tmp = fs.mkdtempSync(path.join(path.dirname(to), '.搬移-'));
        try {
          fs.cpSync(from, tmp, { recursive: true });
          verifyCopy(from, tmp);
          fs.renameSync(tmp, to);
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
        fs.rmSync(from, { recursive: true });
      }
      recordAuto(root, to, '自動更新（原 update-backups）');
    } catch (e) {
      errors.push(name + '：' + e.message);
    }
  }
  return errors;
}

module.exports = { ROOT, isBackupDir, inBackup, ensureRoot, newAutoBackupDir, recordAuto, archiveOld, migrateLegacy };
