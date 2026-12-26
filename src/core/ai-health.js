// 各家 AI 工具的可用狀態：有沒有裝、有沒有登入、登入是否失效、服務是否滿載。
// 只用各工具自己的「登入狀態」指令（local-ai.inspect）和實際執行時的錯誤判斷，不讀取任何帳密或權杖檔內容。
// 自動派工只會在 Claude、GPT 之間切換；Gemini、Antigravity 只顯示狀態，不因自動切換被派真卡。
'use strict';
const { EventEmitter } = require('events');

const KEYS = { Claude: 'claudeCmd', GPT: 'codexCmd', Gemini: 'geminiCmd', Antigravity: 'agyCmd' };
const AUTO = ['Claude', 'GPT'];
const BAD = new Set(['未安裝', '未登入', '登入失效']);
const OVERLOAD = /\b(?:503|529)\b|overloaded|No capacity|UNAVAILABLE|server (?:is )?busy|temporarily unavailable|服務滿載|暫時無法使用/i;
const QUOTA = /quota|rate.?limit|usage limit|too many requests|\b429\b|RESOURCE_EXHAUSTED|額度/i;
const isOverload = text => OVERLOAD.test(String(text || '')) && !QUOTA.test(String(text || ''));

function fromInspect(text) {
  if (text === '已登入') return 'ok';
  if (text === '尚未登入') return '未登入';
  if (text === '未在標準位置找到') return '未安裝';
  return '未確認';
}

class Health extends EventEmitter {
  constructor({ inspect, now = () => Date.now(), staleMs = 10 * 60 * 1000, overloadMs = 5 * 60 * 1000 } = {}) {
    super();
    this.inspect = inspect || (() => require('./local-ai').status());
    this.now = now;
    this.staleMs = staleMs;
    this.overloadMs = overloadMs;
    this.state = new Map(Object.keys(KEYS).map(p => [p, { status: '未確認', detail: '', at: 0 }]));
    this.checkedAt = -Infinity;
    this.pending = null;
    this.worked = new Set(); // 這次開啟後曾經可用的，壞掉才需要提醒
  }
  get(p) { return this.state.get(p) || { status: '未確認', detail: '', at: 0 }; }
  usable(p) {
    const s = this.get(p);
    if (BAD.has(s.status)) return false;
    if (s.status === '滿載' && s.until > this.now()) return false;
    return true;
  }
  label(p) {
    const s = this.get(p);
    if (s.status === '滿載' && !(s.until > this.now())) return '可用';
    return s.status === 'ok' ? '可用' : s.status;
  }
  set(p, next) {
    const before = this.usable(p);
    const was = this.get(p).status;
    this.state.set(p, { ...this.get(p), ...next, at: this.now() });
    if (next.status === 'ok') this.worked.add(p);
    const after = this.usable(p);
    if (before !== after || (was !== next.status && BAD.has(next.status))) this.emit('change', { provider: p, usable: after, status: next.status, detail: next.detail || '', from: was });
  }
  // 執行時遇到的錯誤：auth＝登入失效（直到重新檢查顯示已登入）；overload＝暫時滿載
  mark(p, kind, detail = '') {
    if (!KEYS[p]) return;
    const text = String(detail || '').slice(0, 200);
    if (kind === 'auth') this.set(p, { status: '登入失效', detail: text });
    else if (kind === 'overload') this.set(p, { status: '滿載', detail: text, until: this.now() + this.overloadMs });
  }
  // 重新檢查登入狀態；太久沒查或 force 才真的執行
  refresh({ force = false } = {}) {
    if (!force && this.now() - this.checkedAt < this.staleMs) return Promise.resolve(this.summary());
    if (this.pending) return this.pending;
    this.pending = (async () => {
      let rows = {};
      try { rows = await this.inspect() || {}; } catch { rows = {}; }
      for (const [p, key] of Object.entries(KEYS)) {
        const row = rows[key];
        if (!row) continue;
        const status = fromInspect(row.status);
        const cur = this.get(p);
        // 執行時判定的登入失效，要等狀態指令明確顯示「已登入」才解除；滿載依時間自動解除
        if (cur.status === '登入失效' && status === '未確認') continue;
        if (cur.status === '滿載' && cur.until > this.now() && status !== '未登入' && status !== '未安裝') continue;
        this.set(p, { status, detail: row.status, until: 0 });
      }
      this.checkedAt = this.now();
      return this.summary();
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  summary() {
    return Object.keys(KEYS).map(p => ({ provider: p, key: KEYS[p], status: this.label(p), usable: this.usable(p),
      auto: AUTO.includes(p), detail: this.get(p).detail || '', needsLogin: ['未登入', '登入失效'].includes(this.get(p).status),
      ready: this.get(p).status === 'ok', lost: this.get(p).status === '登入失效' || this.worked.has(p) && BAD.has(this.get(p).status) }));
  }
}

module.exports = { Health, isOverload, KEYS, AUTO };
