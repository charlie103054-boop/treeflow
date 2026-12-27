'use strict';

const fs = require('node:fs');
const HOUR = 3600000;
const DAY = 24 * HOUR;

function samples(file) {
  let data;
  try {
    data = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (typeof row?.provider === 'string' &&
        [row.h5, row.week].every(n => Number.isFinite(n) && n >= 0 && n <= 100) &&
        [row.time, row.h5ResetsAt, row.weekResetsAt].every(t => Number.isFinite(Date.parse(t)))) {
      rows.push(row);
    }
  }
  return rows;
}

function addSample(file, sample) {
  const rows = samples(file);
  const last = rows.findLast(row => row.provider === sample.provider && (row.account || 'default') === (sample.account || 'default'));
  if (last && last.h5 === sample.h5 && last.week === sample.week) return;
  rows.push(sample);
  fs.writeFileSync(file, rows.slice(-500).map(row => JSON.stringify(row)).join('\n') + '\n');
}

function sameReset(a, b) {
  return Math.abs(Date.parse(a) - Date.parse(b)) <= 120000;
}

function ratio(rows, provider) {
  const now = Date.now();
  let previous;
  let h5 = 0;
  let week = 0;
  for (const row of rows) {
    if (row.provider !== provider) continue;
    const time = Date.parse(row.time);
    if (!(time >= now - 7 * DAY && time <= now)) {
      previous = undefined;
      continue;
    }
    if (previous && sameReset(row.h5ResetsAt, previous.h5ResetsAt) &&
        sameReset(row.weekResetsAt, previous.weekResetsAt) &&
        row.h5 >= previous.h5 && row.week >= previous.week) {
      h5 += row.h5 - previous.h5;
      week += row.week - previous.week;
    }
    previous = row;
  }
  return { weekPerWindow: h5 ? week / h5 * 100 : null, estimating: h5 < 20 };
}

function dailyBudget({ dayStartWeek, week, reserve = 0, weekResetsAt, now }) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const days = Math.max(1, (new Date(weekResetsAt) - midnight) / DAY);
  const total = Math.max(0, 100 - dayStartWeek - reserve) / days;
  const used = week - dayStartWeek;
  return { total, used, left: Math.max(0, total - used), days };
}

function plan({ left, weekPerWindow, h5, h5Reserve = 0, h5ResetsAt, now }) {
  const h5Left = Math.max(0, 100 - h5 - h5Reserve);
  const waitUntil = h5Left === 0 ? h5ResetsAt : null;
  if (!(weekPerWindow > 0)) return { windows: null, h5Left, perWindow: null, waitUntil };

  const tomorrow = new Date(now).setHours(24, 0, 0, 0);
  const future = Math.max(0, Math.ceil((tomorrow - new Date(h5ResetsAt)) / (5 * HOUR)));
  const available = future + (h5Left > 0 ? 1 : 0);
  const windows = left / weekPerWindow;
  const perWindow = available ? windows * 100 / available : 0;
  return { windows, h5Left, perWindow, waitUntil };
}

module.exports = { addSample, samples, ratio, dailyBudget, plan };
