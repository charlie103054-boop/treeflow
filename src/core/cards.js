// 任務卡：存成 .tree/cards/T-001.yaml，鍵用中文，人和程式都讀得懂。
'use strict';

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const STATUSES = ['待辦', '等待額度', '進行中', '驗收中', '完成', '卡住', '已取消'];
const PROVIDERS = ['Claude', 'GPT', 'Gemini', 'Antigravity', '自動'];

// 檔案裡的中文鍵 ↔ 程式內部的英文名稱
const KEYS = [
  ['id', '卡號'],
  ['from', '從'],
  ['target', '給'],
  ['integrationFailure', '整合失敗識別碼'],
  ['goal', '目標'],
  ['details', '細節'],
  ['dependsOn', '前置'],
  ['replaces', '接手'],
  ['parallel', '可並行'],
  ['decision', '待決定'],
  ['uses', '可用介面'],
  ['provides', '要提供的介面'],
  ['read', '可讀'],
  ['ref', '參考'],
  ['write', '可寫'],
  ['specWrites', '鎖定前指定寫入'],
  ['specWarning', '規格警告'],
  ['checksReviewed', '已核對指令'],
  ['checks', '驗收指令'],
  ['criteria', '驗收條件'],
  ['humanReview', '需要人類驗收'],
  ['provider', '供應商'],
  ['model', '模型'],
  ['limits', '上限'],
  ['status', '狀態'],
  ['confirmed', '已確認'],
  ['usage', '用量'],
  ['attempts', '執行紀錄'],
  ['createdAt', '建立時間'],
];
const LIMIT_KEYS = [
  ['retries', '重試'],
  ['minutes', '分鐘'],
];
const USAGE_KEYS = [
  ['provider', '供應商'],
  ['model', '模型'],
  ['inputTokens', '輸入token'],
  ['cachedTokens', '其中讀快取token'],
  ['cacheWriteTokens', '其中寫快取token'],
  ['outputTokens', '輸出token'],
  ['costUsd', '估計花費美元'],
  ['runs', '執行次數'],
];

function mapKeys(obj, pairs, toFile) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [en, zh] of pairs) {
    const from = toFile ? en : zh;
    const to = toFile ? zh : en;
    if (en === 'confirmed' && typeof obj[from] !== 'boolean') continue;
    if (obj[from] !== undefined) out[to] = obj[from];
  }
  return out;
}

function toFileObj(card) {
  const o = mapKeys(card, KEYS, true);
  if (card.limits) o['上限'] = mapKeys(card.limits, LIMIT_KEYS, true);
  if (card.usage) o['用量'] = mapKeys(card.usage, USAGE_KEYS, true);
  return o;
}

function fromFileObj(o) {
  const c = mapKeys(o, KEYS, false);
  if (o['上限']) c.limits = mapKeys(o['上限'], LIMIT_KEYS, false);
  if (o['用量']) c.usage = mapKeys(o['用量'], USAGE_KEYS, false);
  return normalize(c);
}

function list(v) {
  if (v == null || v === '') return [];
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  return String(v)
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Claude 的模型名稱不能交給其他供應商；沒填時 Claude 用 sonnet，其他用各自設定的預設模型。
function modelFor(provider, model) {
  if (provider === 'Claude') return model == null ? 'sonnet' : String(model);
  if (model == null || /^(haiku|sonnet|opus)$/i.test(String(model).trim())) return '';
  return String(model);
}
function normalize(c) {
  return {
    id: c.id,
    from: c.from || '人類',
    target: c.target || c.branchId || '',
    ...(c.integrationFailure && { integrationFailure: c.integrationFailure, branchId: c.target || c.branchId }),
    goal: c.goal || '',
    details: c.details || '',
    dependsOn: [...new Set(list(c.dependsOn))],
    ...(c.replaces && { replaces: String(c.replaces).trim() }),
    parallel: c.parallel === true,
    decision: String(c.decision ?? '').trim(),
    uses: list(c.uses),
    provides: list(c.provides),
    read: list(c.read),
    ref: list(c.ref),
    write: list(c.write),
    ...(c.specWrites?.length && { specWrites: list(c.specWrites) }),
    ...(c.specWarning && { specWarning: String(c.specWarning) }),
    ...(typeof c.checksReviewed === 'boolean' && { checksReviewed: c.checksReviewed }),
    checks: list(c.checks),
    criteria: list(c.criteria),
    humanReview: !!c.humanReview,
    provider: PROVIDERS.includes(c.provider) ? c.provider : require('./any-ai').standIn('Claude'),
    model: modelFor(PROVIDERS.includes(c.provider) ? c.provider : require('./any-ai').standIn('Claude'), c.model),
    limits: { retries: 3, minutes: 30, ...(c.limits || {}) },
    ...(typeof c.confirmed === 'boolean' && { confirmed: c.confirmed }),
    status: STATUSES.includes(c.status) ? c.status : '待辦',
    usage: { provider: 'Claude', model: '', inputTokens: 0, outputTokens: 0, costUsd: 0, runs: 0, ...(c.usage || {}) },
    attempts: Array.isArray(c.attempts) ? c.attempts : [],
    createdAt: c.createdAt || new Date().toISOString(),
  };
}

function branchRef(entry) {
  return entry.startsWith('分支:') ? entry.slice('分支:'.length).trim() : null;
}

// 任務卡規範：人一眼看得懂。總管的系統提示與 README 都引用這段。
const CARD_RULES = `任務卡規範（程式會強制，不合就擋下）：
1. 一張卡只做一件事。
2. 目標：一句話、動詞開頭、最多 30 字，不寫做法、不列檔案。例：「讓樹節點可以拖曳並記住位置」。
3. 目標裡不可用「和、並且、以及」連接兩件事，要拆成兩張卡。
4. 完成條件最多 3 條，每條最多 25 字，必須可檢查（看得到的結果或可跑的指令）。
5. 分支、AI、上限、來源由程式填；必要的技術細節放「細節」，畫面預設收起。`;

const len = (t) => [...String(t)].length;

// 卡住的卡做了一部分、剩下的交不出來，之後才開的卡就是來接手的：不用再等它
function takenOver(stuck, card) {
  if (stuck.status === '已取消') return /^剩下的已由 .+ 接手完成$/.test(stuck.attempts?.at(-1)?.note || '');
  if (stuck.status !== '卡住') return false;
  const last = [...(stuck.attempts || [])].reverse().find(a => a.type === '執行');
  const reason = last?.runsDetail?.at(-1)?.reason || '';
  return reason.startsWith('交付未完成') && !!last.changed?.length && Date.parse(card.createdAt) >= Date.parse(last.time);
}

// 回傳不合規範的原因（一句繁體中文），合規就回傳 null
function ruleError(card) {
  const goal = card.goal.trim();
  if (/\n/.test(goal)) return '目標只能寫一句話，不要換行';
  if (len(goal) > 30) return `目標最多 30 字，現在 ${len(goal)} 字，請縮短或把做法移到「細節」`;
  if (/和|並且|以及/.test(goal)) return '目標用了「和／並且／以及」連接兩件事，請拆成兩張卡';
  if (card.criteria.length > 3) return `完成條件最多 3 條，現在 ${card.criteria.length} 條`;
  const long = card.criteria.find((c) => len(c) > 25);
  if (long) return `完成條件每條最多 25 字：「${long.slice(0, 12)}…」太長`;
  return null;
}

// 檢查格式；有問題就丟錯，程式不會執行格式錯的卡
function validate(card) {
  const errs = [];
  const rule = card.goal.trim() ? ruleError(card) : null;
  if (rule) throw new Error(rule);
  if (!/^T-\d{3,}$/.test(card.id || '')) errs.push('卡號格式應為 T-001');
  if (!card.goal.trim()) errs.push('缺少「目標」');
  if (!card.target) errs.push('缺少「給」（交給哪個分支）');
  for (const p of [...card.read, ...card.ref, ...card.write]) {
    const ref = branchRef(p);
    if (ref === '') errs.push('「分支:」後面必須指定分支名稱、路徑或 ID');
    if (ref === null && /[*?]/.test(p)) errs.push(`檔案路徑不可用萬用字元：${p}`);
  }
  if (!(card.limits.retries >= 0 && card.limits.retries <= 10)) errs.push('重試次數要在 0 到 10 之間');
  if (!(card.limits.minutes > 0 && card.limits.minutes <= 240)) errs.push('時間上限要在 1 到 240 分鐘之間');
  if (errs.length) throw new Error('任務卡格式錯誤：' + errs.join('；'));
  return card;
}

// Reuse parsed data when switching projects. Validate file identity on every read.
const recentStores = new Map();
class CardStore {
  constructor(projectDir) {
    this.dir = path.join(projectDir, '.tree', 'cards');
    const key = path.resolve(this.dir);
    this.parsed = recentStores.get(key) || new Map();
    recentStores.delete(key);
    recentStores.set(key, this.parsed);
    if (recentStores.size > 4) recentStores.delete(recentStores.keys().next().value);
  }

  file(id) {
    if (!/^T-\d{3,}$/.test(id)) throw new Error('卡號格式錯誤');
    return path.join(this.dir, `${id}.yaml`);
  }

  all() {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .filter((f) => /^T-\d+\.yaml$/.test(f))
      .map((f) => this.get(f.replace('.yaml', '')))
      .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  }

  get(id) {
    const file = this.file(id);
    const st = fs.statSync(file, {bigint:true});
    const stamp = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
    const old = this.parsed.get(id);
    if (old?.stamp === stamp) return structuredClone(old.card);
    const raw = fs.readFileSync(file, 'utf8');
    const card = fromFileObj(YAML.parse(raw) || {});
    if (this.parsed.size >= 512) this.parsed.delete(this.parsed.keys().next().value);
    this.parsed.set(id, { stamp, card: structuredClone(card) });
    return card;
  }

  validateDependencies(card) {
    const checked = new Set();
    const visit = (id, chain) => {
      if (!/^T-\d{3,}$/.test(id)) throw Error('前置卡號格式錯誤：' + id);
      if (chain.includes(id)) throw Error('循環依賴：' + [...chain, id].join(' → '));
      if (checked.has(id)) return;
      if (!fs.existsSync(this.file(id))) throw Error('找不到前置卡 ' + id);
      for (const previous of this.get(id).dependsOn) visit(previous, [...chain, id]);
      checked.add(id);
    };
    for (const id of card.dependsOn) visit(id, [card.id]);
  }

  nextId() {
    const nums = this.all().map((c) => Number(c.id.slice(2)));
    const n = nums.length ? Math.max(...nums) + 1 : 1;
    return 'T-' + String(n).padStart(3, '0');
  }

  // 新卡一定配新卡號：用「不存在才建立」寫檔，別的程式同時建卡也不會互相覆蓋
  create(fields) {
    fs.mkdirSync(this.dir, { recursive: true });
    let id = this.nextId();
    for (let i = 0; i < 1000; i++) {
      const card = validate(normalize({ ...fields, id, status: '待辦', attempts: [] }));
      if (card.replaces && this.get(card.replaces).status !== '卡住') throw Error('只能接手卡住的卡');
      this.validateDependencies(card);
      this.prepareScope?.(card);
      try {
        fs.writeFileSync(this.file(id), YAML.stringify(toFileObj(card), { lineWidth: 0 }), { flag: 'wx' });
        if (card.specWarning) this.warnScope?.(card);
        return card;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        id = 'T-' + String(Number(id.slice(2)) + 1).padStart(3, '0');
      }
    }
    throw new Error('無法配發新卡號');
  }

  // 用指定卡號新增；卡號已存在就拒絕，絕不覆蓋既有卡
  insert(card) {
    fs.mkdirSync(this.dir, { recursive: true });
    const c = validate(normalize(card));
    this.validateDependencies(c);
    this.prepareScope?.(c);
    try {
      fs.writeFileSync(this.file(c.id), YAML.stringify(toFileObj(c), { lineWidth: 0 }), { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') throw new Error(`卡號 ${c.id} 已存在，不能覆蓋`);
      throw e;
    }
    if (c.specWarning) this.warnScope?.(c);
    return c;
  }

  save(card) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.file(card.id) + '.tmp';
    fs.writeFileSync(tmp, YAML.stringify(toFileObj(card), { lineWidth: 0 }));
    fs.renameSync(tmp, this.file(card.id));
    return card;
  }

  decide(id, answer) {
    const card = this.get(id);
    if (!card.decision) throw Error('這張卡沒有待決定事項');
    const reply = String(answer ?? '').trim();
    if (!reply) throw Error('請填寫答案');
    const note = `${card.decision}：${reply}`;
    card.details = [card.details, note].filter(Boolean).join('\n');
    card.decision = '';
    card.attempts.push({ type: '決定', time: new Date().toISOString(), note });
    return this.save(card);
  }

  update(id, patch) {
    const previous = this.get(id);
    const card = normalize({ ...previous, ...patch, id });
    if (patch.status === '進行中' || patch.status === '待辦') delete card.confirmed;
    if ('write' in patch || 'target' in patch) {
      if ('write' in patch) delete card.specWrites;
      delete card.specWarning;
      this.prepareScope?.(card);
      if (card.specWarning) this.warnScope?.(card);
    }
    if ('dependsOn' in patch) this.validateDependencies(card);
    this.save(card);
    if (card.status !== previous.status) this.onStatusChange?.(card);
    return card;
  }

  toYaml(card) {
    return YAML.stringify(toFileObj(card), { lineWidth: 0 });
  }
}

// 換 AI 只記錄指派，不覆蓋交接或驗收結果。
function lastAttempt(card) {
  return card.attempts?.findLast(a => a?.type !== '換 AI');
}

function confirmed(card) {
  if (card.status !== '完成') return false;
  if (typeof card.confirmed === 'boolean') return card.confirmed;
  return card.attempts?.findLast(a => ['人類通過', '執行'].includes(a?.type))?.type === '人類通過';
}

module.exports = { takenOver, confirmed, lastAttempt, CardStore, validate, normalize, branchRef, ruleError, CARD_RULES, STATUSES, PROVIDERS };
