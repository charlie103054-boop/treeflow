// 方案 AI 對話：每個方案一個唯讀的 Claude 助手，使用者用對話派工。
'use strict';
const { maskAnthropic } = require('./secrets');

const fs = require('fs');
const { randomUUID } = require('crypto');
const path = require('path');
const { EventEmitter } = require('events');
const { runClaude } = require('./claude');
const codex = require('./codex');
const gemini = require('./gemini');
const { isSecret, inScopeDir } = require('./guard');

function isAuthError(text) {
  return /OAuth|authenticate|Not logged in|401|invalid token/i.test(String(text));
}
const anyAi = require('./any-ai');
// 沒有安裝的那家也改用下一家
const isMissing = text => /找不到.*(?:claude|codex)|ENOENT/i.test(String(text));
const cardsMod = require('./cards');
const { planPrompt } = require('./plan');
const context = require('./context');
const priv = require('./private');

let YAML;
try {
  YAML = require('yaml');
} catch {
  YAML = require('js-yaml');
}
const parseYaml = (s) => (YAML.parse ? YAML.parse(s) : YAML.load(s));

const CHAT_AI = ['Claude', 'GPT', 'Antigravity', 'Gemini']; // 程式擋得住改檔的才放進來
const PRODUCT = { gpt: 'GPT', gemini: 'Gemini', agy: '反重力' };
const RETRIES = 3; // 任務卡被擋下時最多重提幾次
const CARD_BLOCK = /```任務卡[^\n]*\n([\s\S]*?)```/g;
const DISPATCH_BLOCK = /```派出[^\n]*\n([\s\S]*?)```/g;

const KEYS = {
  給: 'target',
  前置: 'dependsOn',
  接手: 'replaces',
  參考: 'ref',
  可讀: 'read',
  可寫: 'write',
  可用介面: 'uses',
  要提供的介面: 'provides',
  需要人類驗收: 'humanReview',
  目標: 'goal',
  完成條件: 'criteria',
  驗收條件: 'criteria',
  細節: 'details',
  可並行: 'parallel',
  待決定: 'decision',
  驗收指令: 'checks',
  供應商: 'provider',
  模型: 'model',
};

// 全自動開發：使用者只給靈感，容易復原的決定由 AI 自己做，結束時列出摘要。
const AUTO_RULES = [
  '【全自動開發已開啟】使用者只給靈感，你負責把它做完：',
  '- 先輸出 ```階段 區塊設定這次的階段目標（鍵：名稱、目標、條件（清單））。同名階段會更新並切換過去。',
  '- 需求清楚就不要反問：文字、數值、拆法、模型這些容易復原的選擇自己決定，直接拆卡；卡片會自動派出，不必等卡號或同意。',
  '- 需求真的不清楚、會做錯方向時，才用 ```問題 區塊問一題（鍵：問題、建議），使用者打勾就會照建議做。',
  '- 使用者一次說了好幾個想法時，用 ```加入靈感 區塊（一行一項，每項一句能獨立完成的事）拆開放進靈感清單，回一句「拆成 N 項」，不要自己拆卡；清單會一項一項交給你做。',
  '- 只有會改變遊戲方向、需要改鎖定規格、要發布給玩家、或難以復原的事，才停下來問一題並附建議答案。',
  '- 拆卡前逐條核對：目標最多 30 字、完成條件最多 3 條且每條最多 25 字（指令放「驗收指令」，說明放「細節」），超過會整批被擋下重提。',
  '- 建模拆成部件卡時，每個部件模組要提供 build()，系統才能單獨渲染讓 AI 看圖。',
  '- 每次回覆最後列「我自己決定的事」清單，讓使用者事後檢查。',
  '- 卡片在程式檢查通過後會自動驗收；整合驗收通過後，Roblox 方案會自動上傳測試版（不發布）。',
  '- 靈感清單的項目由程式一項一項交給你；需要使用者決定時用 ```靈感 區塊（狀態: 等你決定、問題、建議），自己的重要決定也可用「決定:」清單記下。',
];

// 方案根目錄的「設計摘要.md」是遊戲方向，方案 AI 每輪都先讀。
const DESIGN_FILE = '設計摘要.md';
function designText(dir) {
  try {
    const text = fs.readFileSync(path.join(dir, DESIGN_FILE), 'utf8').slice(0, 12000);
    return '【設計摘要（' + DESIGN_FILE + '，每次先讀；這是遊戲方向，要改方向先問使用者）】\n' + text + '\n\n';
  } catch { return ''; }
}

function rulesText(name, askMode = true, fullAuto = false) {
  if (fullAuto) askMode = false;
  return [
    ...(fullAuto ? [...AUTO_RULES, ''] : []),
    `你是『${name}』這個方案的 AI 助手。你只能讀檔，不能寫檔、不能執行指令。`,
    '用到才讀檔，優先看每輪提示裡附的樹大綱與說明。',
    '使用者一次說了好幾個想法時，用 ```加入靈感 區塊（一行一項）拆開放進靈感清單，回一句「拆成 N 項」。',
    ...(askMode ? ['需求不清楚時先反問，一次只問一題並附建議答案，用 ```問題 區塊（鍵：問題、建議），問清楚才拆卡。使用者說「直接拆」就不反問，直接拆卡。'] : []),
    '把使用者的需求拆成「一件事一張任務卡」，用一般的話說明並詢問使用者意見。',
    '任務卡也可選填「可並行」（布林值，僅供標示）與「待決定」（文字，寫下派出前需使用者決定的問題）。',
    '跨分支先填「前置」已存在的卡號清單，不可預猜卡號。「參考」給摘要，「可讀」給全文，「可寫」只可縮小到目標下已掛載的檔案。路徑用方案相對路徑。需要或交付介面時填「可用介面」「要提供的介面」。',
    '另開一張卡接手卡住的工作時，填「接手: T-001」（原卡號），不要把原卡列入前置。',
    '提出任務卡時，輸出 ```任務卡 區塊（YAML）。鍵：給（分支名稱或 ID）、目標、完成條件（清單）、驗收指令；選填：細節、供應商、模型、上限。必須符合下面的任務卡規範。',
    '使用者明確同意後，才輸出 ```派出 區塊，每行一個卡號。未經同意不得派出。',
    '只有本人這輪在對話框寫出卡號並要求管理時，才可用管理區塊，每行一個指令，退回必填原因。取消保留原卡，已取消須恢復才能派出。範例：',
    '```管理\n取消 T-019 需求變更\n通過 T-018\n退回 T-020 缺少測試\n恢復 T-019\n```',
    '一律用繁體中文回答。',
    '',
    '【任務卡規範】',
    cardsMod.CARD_RULES || '',
    '',
  ].join('\n');
}

class Chat extends EventEmitter {
  constructor({ tree, cards, runner, settings, flow }) {
    super();
    this.flow = flow || null; // 照圖示跑的流程；沒有就是原本的派卡方式
    this.tree = tree;
    this.cards = cards;
    this.runner = runner;
    this.settings = settings || {};
    this.dir = path.join(tree.dir, '.tree', 'chat');
    this.runDir = path.join(tree.dir, '.tree', 'run');
    this.historyFile = path.join(this.dir, 'history.jsonl');
    this.sessionFile = path.join(this.dir, 'session.json');
    this.modelFile = path.join(this.dir, 'model.json');
    this.warned = {};
    this.outboxFile = path.join(this.dir, 'outbox.jsonl');
    this.inboxFile = path.join(this.dir, 'inbox.jsonl');
    this.offsetFile = path.join(this.dir, 'inbox.offset');
    this.chain = Promise.resolve();
    this.pending = 0;
    this.timer = null;
    this.inboxBusy = false;
    this.onLog = (a, b, c) => {
      try {
        const e = a && typeof a === 'object' ? a : { cardId: a, kind: b, text: c };
        if (e.kind === 'done') this.handleDone(e.cardId || e.card || e.id);
        if (e.kind === 'wait-dead') this.add('system', '系統', e.text, [e.cardId]);
      } catch {}
    };
    if (runner && typeof runner.on === 'function') runner.on('log', this.onLog);
  }

  // 方案名稱每次現取，方案改名後立即生效
  projectName() {
    return (this.tree.root && this.tree.root.name) || '方案';
  }

  // ---------- 資料 ----------
  messages() {
    try {
      const rows = new Map();
      let n = 0;
      for (const line of fs.readFileSync(this.historyFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        n++;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m?.type === 'edit') {
          const old = rows.get(m.id);
          if (old) Object.assign(old, { original: old.original ?? old.text, text: m.text, edited: true });
        } else if (m?.role) {
          m.id ||= 'old-' + n;
          rows.set(m.id, m);
        }
      }
      return [...rows.values()];
    } catch {
      return [];
    }
  }

  archive() {
    fs.mkdirSync(path.join(this.dir, 'archive'), { recursive: true });
    if (fs.existsSync(this.historyFile)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(this.historyFile, path.join(this.dir, 'archive', `${stamp}.jsonl`));
    }
    fs.rmSync(this.sessionFile, { force: true });
  }

  sessionId() {
    return context.readState(this.sessionFile).sessionId || null;
  }

  saveSession(id, used = 0) {
    if (id) context.atomic(this.sessionFile, { sessionId: id, used, dir: this.tree.dir });
  }

  contextStatus() {
    const state = context.readState(this.sessionFile);
    return { used: state.used ?? (state.sessionId ? null : 0), pending: !!state.checkpoint,
      budget: context.budget(this.settings), auto: this.settings.autoContext !== false };
  }

  rotate(reason, omitCurrent = false, quiet = false) {
    const state = context.readState(this.sessionFile);
    if (state.checkpoint) return state.checkpoint;
    const rows = this.messages();
    if (omitCurrent && rows.at(-1)?.role === 'user') rows.pop();
    const data = context.checkpoint(rows, this.cards.all(), reason);
    const name = data.time.replace(/[:.]/g, '-') + '.json';
    context.atomic(path.join(this.dir, 'checkpoints', name), data);
    context.atomic(this.sessionFile, { used: 0, checkpoint: data });
    if (!quiet) this.add('system', '系統', reason + '，已保存交接摘要。下一輪會開新對話，保留歷史紀錄。');
    return data;
  }

  requestRotation() {
    return this.enqueue(() => {
      this.rotate('手動交接');
      return this.contextStatus();
    });
  }

  appendHistory(line) {
    // 舊紀錄末行可能沒有換行。
    const fd = fs.openSync(this.historyFile, 'a+');
    try {
      const size = fs.fstatSync(fd).size;
      const last = Buffer.alloc(1);
      if (size) fs.readSync(fd, last, 0, 1, size - 1);
      fs.writeSync(fd, size && last[0] !== 10 ? '\n' + line : line);
    } finally { fs.closeSync(fd); }
  }

  add(role, from, text, cards = [], extra = {}) {
    const msg = { id: randomUUID(), time: new Date().toISOString(), role, from, text, cards, ...extra };
    fs.mkdirSync(this.dir, { recursive: true });
    const line = JSON.stringify(msg) + '\n';
    this.appendHistory(line);
    if (role !== 'user') fs.appendFileSync(this.outboxFile, line);
    this.emit('message', msg);
    return msg;
  }

  // ---------- 送訊息 ----------
  get busy() { return this.pending > 0; }

  // 排隊時就算忙碌，避免切換方案或更新時漏掉還沒開始的對話。
  enqueue(fn) {
    this.pending++;
    const p = this.chain.then(fn).finally(() => { this.pending--; });
    this.chain = p.catch(() => {});
    return p;
  }

  send(text, { from = '電腦', dialog = false, quote, ideaId } = {}) {
    return this.enqueue(() => this.turn(text, from, dialog === true, quote, ideaId));
  }

  edit(id, text, { dialog = false } = {}) {
    return this.enqueue(() => this.editTurn(id, text, dialog === true));
  }

  async editTurn(id, text, dialog) {
    const rows = this.messages();
    const index = rows.findIndex(m => m.id === id);
    const old = rows[index];
    if (old?.role !== 'user' || ['系統', '靈感清單', 'AI 試玩'].includes(old.from)) throw Error('這則訊息不能編輯');
    text = typeof text === 'string' ? maskAnthropic(text.trim()) : '';
    if (!text) throw Error('訊息不能空白');
    if (old.text.trim() === text) throw Error('訊息沒有變更');

    const ids = new Set();
    let legacy = true;
    for (const m of rows.slice(index + 1)) {
      if (m.role === 'user') legacy = false;
      if (m.role === 'agent' && (m.replyTo === id || (!m.replyTo && legacy)))
        for (const key of m.createdCards || m.cards || []) ids.add(key);
    }
    const keep = [], redo = [];
    for (const c of this.cards.all()) {
      if (!ids.has(c.id) || !(Date.parse(c.createdAt) >= Date.parse(old.time)) || c.status === '已取消') continue;
      (['完成', '驗收中'].includes(c.status) ? keep : redo).push(c);
    }
    const runner = this.runner;
    const active = redo.filter(c => runner.running.has(c.id) || runner.queue.includes(c.id));
    const list = cards => cards.map(c => [c.id, c.goal, c.status].join('｜')).join('\n') || '（無）';
    let reply, resume = true;
    // stop 會立即派下一張，先擋住整批。
    for (const c of redo) runner.editing.add(c.id);
    try {
      for (const c of active) runner.stop(c.id, true);
      const until = Date.now() + 60000;
      while (active.some(c => runner.running.has(c.id))) {
        if (Date.now() >= until) throw Error('等待任務停止逾時，未編輯訊息');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const prompt = [
        '使用者把先前的訊息從「' + old.text + '」改成「' + text + '」。',
        '已保留的卡：', list(keep), '會被取代的未完成卡：', list(redo),
        '已完成且不受影響的不要重做，也不要重新開卡。已完成或驗收中但受新說法影響的，只授權對保留的卡使用 ```管理 區塊，每行「退回 T-xxx 原因」。其餘照新的說法重新開卡。',
        this.quoteText(old.quote?.id) + text,
      ].join('\n');
      try {
        reply = await this.runWithFallback(this.header(prompt) + '\n【本輪訊息】\n' + prompt, dialog);
      } catch (e) {
        this.add('system', '系統', '編輯失敗，保留原訊息與任務卡：' + e.message);
        return null;
      }
      // 等待回覆期間，使用者可能已手動取消或驗收。
      const pending = redo.map(c => this.cards.get(c.id)).filter(c => c.status !== '已取消');
      if (pending.some(c => ['進行中', '完成', '驗收中'].includes(c.status)))
        throw Error('任務卡狀態已變更，請重新編輯');
      for (const c of pending) runner.cancel(c.id, '訊息已編輯，照新的說法重做');
      resume = false;
    } finally {
      for (const c of redo) runner.editing.delete(c.id);
      if (resume) for (const c of active) if (!runner.running.has(c.id)) this.dispatch(c.id);
    }
    this.appendHistory(JSON.stringify({ type: 'edit', id, text, time: new Date().toISOString() }) + '\n');
    this.emit('edited', { id, text, edited: true });
    return this.respond(reply, id, '', new Set(dialog ? keep.map(c => c.id) : []), dialog);
  }

  quoteText(id) {
    if (!id || !this.tree.has(id)) return '';
    const n = this.tree.get(id);
    const title = '【使用者引用的節點】' + n.name + '\n';
    const file = n.type === 'file';
    const abs = file ? this.tree.absPath(n) : n.type === 'root' ? this.tree.dir : this.tree.branchDir(id);
    if (file && priv.isPrivate(this.tree.dir, abs)) return title;
    const rel = path.relative(this.tree.dir, abs).replace(/\\/g, '/') || '.';
    return title + '類型：' + (file ? '檔案' : n.type === 'root' ? '方案' : '分支') + '，相對路徑：' + rel + '，描述：' + (n.description || '（無）') + '\n';
  }

  relPath(f) {
    try {
      const r = this.tree.relOf(this.tree.absPath(f));
      if (r) return String(r).replace(/\\/g, '/');
    } catch {}
    return String(f.name || f.path || '');
  }

  outlineText(compact) {
    const out = [];
    const privacy = priv.load(this.tree.dir);
    const walk = (id, depth) => {
      const node = this.tree.get(id);
      const pad = '  '.repeat(depth);
      const files = this.tree.ownFiles(id) || [];
      const desc = node && node.description ? `：${node.description}` : '';
      if (compact) {
        out.push(`${pad}${(node && node.name) || id}（${this.tree.subtreeFiles(id).length} 檔）`);
      } else {
        out.push(`${pad}▸ ${(node && node.name) || id}${desc}`);
        for (const f of files) {
          if (priv.isPrivate(this.tree.dir, this.tree.absPath(f), privacy)) { out.push(pad + '  - ' + f.name); continue; }
          out.push(`${pad}  - ${this.relPath(f)}：${f.description || '（尚未讀過）'}`);
        }
      }
      for (const b of this.tree.childBranches(id) || []) walk(b.id, depth + 1);
    };
    walk(this.tree.root.id, 0);
    const names = require('./skills').search(this.tree, '').map(s => s.name);
    if (names.length) out.push('有技能的分支：' + names.join('、'));
    return out.join('\n');
  }

  summaryIndex(limit) {
    const { summaryOf } = require('./summary');
    const privacy = priv.load(this.tree.dir);
    const lines = [];
    let files = [];
    try {
      files = this.tree.allFiles() || [];
    } catch {}
    for (const f of files) {
      if (lines.length >= limit) break;
      try {
        const abs = this.tree.absPath(f);
        if (priv.isPrivate(this.tree.dir, abs, privacy)) continue;
        if (!/\.(js|cjs|mjs|jsx|ts|tsx|py|java|c|cpp|cs|go|rs|rb|php|lua|luau|sh)$/i.test(abs)) continue;
        let s = summaryOf(this.tree.dir, abs, { description: f.description || '' });
        if (s && typeof s === 'object') s = s.text || s.content || s.summary || '';
        const names = [];
        let on = false;
        for (const line of String(s || '').split('\n')) {
          if (/^對外提供/.test(line)) {
            on = true;
            continue;
          }
          if (!on) continue;
          if (/^內部函式|^行數|^說明|^##/.test(line)) break;
          const m = /^- (?:class\s+)?([\w$.]+)/.exec(line);
          if (m) names.push(m[1]);
        }
        if (!names.length) continue;
        lines.push(`${this.relPath(f)}：${names.join('、')}`.slice(0, 120));
      } catch {}
    }
    return lines;
  }

  cardLine(c) {
    let name = c.target;
    try {
      const n = this.tree.get(c.target);
      if (n && n.name) name = n.name;
    } catch {}
    let last = '尚無嘗試';
    const a = cardsMod.lastAttempt(c);
    if (a && typeof a === 'object') {
      const note = a.feedback || a.note || a.reason || a.message || a.summary || '';
      const res = a.type === '取消' ? '取消' : a.passed === true || a.result === 'pass' || a.result === '通過' ? '通過' : a.stuck ? '卡住' : a.result || (a.passed === false ? (c.status === '驗收中' ? '需要人類驗收' : '退回') : '');
      const tok = a.tokens || a.usage || (a.usage && a.usage.tokens);
      const tokText = tok != null ? `（${typeof tok === 'object' ? tok.total || tok.tokens || JSON.stringify(tok) : tok} token）` : '';
      last = `${res}${note ? '：' + String(note).replace(/\s+/g, ' ').slice(0, 80) : ''}${tokText}`;
    } else if (typeof a === 'string') {
      last = a.slice(0, 80);
    }
    return `${c.id}｜${name}｜${String(c.goal || '').slice(0, 30)}｜${c.status}｜${last}`;
  }

  recentLogs(all) {
    const done = all.filter((c) => c.status === '完成' || c.status === '卡住').slice(-5);
    const out = [];
    for (const c of done) {
      let rows = [];
      try {
        rows = fs
          .readFileSync(path.join(this.tree.dir, '.tree', 'logs', `${c.id}.jsonl`), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter((e) => e && ['check-fail', 'error', 'done', 'change'].includes(e.kind))
          .slice(-8);
      } catch {}
      if (!rows.length) continue;
      out.push(`${c.id}：`);
      for (const e of rows) out.push(`  [${e.kind}] ${String(e.text || '').replace(/\s+/g, ' ').slice(0, 150)}`);
    }
    return out;
  }

  header(text = '') {
    const all = this.cards.all();
    const build = () => {
      const lines = ['【樹大綱】', this.outlineText(false), '', '【介面摘要索引】'];
      const idx = this.summaryIndex(120);
      lines.push(...(idx.length ? idx : ['（沒有程式檔）']));
      lines.push('', '【任務卡狀態】');
      if (!all.length) lines.push('（目前沒有任務卡）');
      for (const c of all) lines.push(this.cardLine(c));
      const logs = this.recentLogs(all);
      if (logs.length) lines.push('', '【最近完成或卡住的卡】', ...logs);
      lines.push('', ...(this.flow?.enabled ? [] : [`【自動派工】${this.settings.autoDispatch ? '開' : '關'}`]), '');
      return lines.join('\n');
    };
    const cap = Math.min(20000, Math.floor(context.budget(this.settings) * 0.38));
    const full = this.tree.allFiles().length < 150 && all.length <= 80 ? build() : '';
    if (full && full.length <= cap) return full;
    const ids = new Set((text.toUpperCase().match(/T-\d+/g) || []));
    const priority = c => ids.has(c.id) ? 0 : c.decision || c.status === '進行中' ? 1 :
      ['完成','已取消'].includes(c.status) ? 3 : 2;
    const cards = [...all].reverse().sort((a,b) => priority(a) - priority(b));
    return [
      '【任務卡狀態】共 ' + all.length + ' 張，優先列出本輪提及與未結案卡片',
      context.clip(cards.slice(0, 100).map(c => this.cardLine(c)).join('\n'), Math.floor(cap * .40)),
      '【樹大綱】', context.clip(this.outlineText(true), Math.floor(cap * .22)),
      '【介面摘要索引】', context.clip(this.summaryIndex(40).join('\n'), Math.floor(cap * .16)),
      '【最近結果】', context.clip(this.recentLogs(all).join('\n'), Math.floor(cap * .12)),
      '（已精簡，可用 Read 核對 project.tree.json 與 .tree/cards/<卡號>.yaml）',
      ...(this.flow?.enabled ? [] : ['【自動派工】' + (this.settings.autoDispatch ? '開' : '關')]),
    ].join('\n');
  }

  prepareFiles() {
    fs.mkdirSync(this.runDir, { recursive: true });
    const settingsFile = path.join(this.runDir, 'chat.settings.json');
    const scopeFile = path.join(this.runDir, 'chat.scope.json');
    const rulesFile = path.join(this.runDir, 'chat.rules.md');
    const guard = path.join(__dirname, 'guard.js');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [{ type: 'command', command: process.execPath, args: [guard], onFailure: 'block' }],
            },
          ],
        },
        permissions: { deny: ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Agent', 'Write', 'Edit'] },
      })
    );
    fs.writeFileSync(
      scopeFile,
      JSON.stringify({
        projectDir: this.tree.dir,
        locked: this.tree.root.locked,
        lockLog: path.join(this.runDir, 'spec-blocked.jsonl'),
        read: [],
        write: [],
        readDirs: [this.tree.dir],
        writeDirs: [],
        deny: true,
        chatRead: true,
      })
    );
    fs.writeFileSync(rulesFile, this.rules() + '\n' + priv.mask(this.tree.dir, designText(this.tree.dir)) + planPrompt(this.tree.root, true) + '\n' + priv.brief(this.tree.dir));
    return { settingsFile, scopeFile, rulesFile };
  }

  rules() {
    if (this.flow?.enabled) return require('./flow').RULES(this.projectName(), this.flow.data.features, this.settings.askMode !== false && this.tree.root?.fullAuto !== true);
    return rulesText(this.projectName(), this.settings.askMode, this.tree.root?.fullAuto === true);
  }

  invoke(options) { return runClaude(options); }

  async runOnce(prompt, fresh = false, ignoreReserve = false) {
    const model = this.modelFor('Claude');
    priv.scan(this.tree);
    const { settingsFile, scopeFile, rulesFile } = this.prepareFiles();
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--tools',
      'Read,Glob,Grep',
      '--allowedTools',
      'Read,Glob,Grep',
      '--disallowedTools',
      'mcp__*',
      '--strict-mcp-config',
      '--permission-prompts',
      'none',
      '--settings',
      settingsFile,
      '--append-system-prompt-file',
      rulesFile,
      '--model',
      model,
    ];
    let state = context.readState(this.sessionFile);
    // 方案是從別處複製來的：不接原本那份對話，免得兩份混在一起
    if (state.sessionId && state.dir && path.resolve(state.dir).toLowerCase() !== path.resolve(this.tree.dir).toLowerCase()) {
      this.rotate('這是複製來的方案', true);
      state = context.readState(this.sessionFile);
    }
    const auto = this.settings.autoContext !== false;
    const ceiling = context.budget(this.settings);
    if (auto && state.sessionId && (state.used == null || state.used + context.estimate(prompt) + 1200 >= ceiling * .75)) {
      this.rotate(state.used == null ? '舊對話缺少用量紀錄' : '上下文接近預算', true);
      state = context.readState(this.sessionFile);
    }
    const sid = state.sessionId;
    if (sid) args.push('--resume', sid);
    let input = context.reminder(state.checkpoint) + prompt;
    if (auto && context.estimate(input) + 1200 > ceiling) {
      if (state.checkpoint) input = context.reminder({ ...state.checkpoint,
        recent: state.checkpoint.recent.slice(-2), tasks: state.checkpoint.tasks.slice(-3) }) + prompt;
      if (context.estimate(input) + 1200 > ceiling) throw Error('單輪內容超出上下文預算，請縮短訊息或調高設定中的預算。');
    }
    let seen = null;
    const res = await this.invoke({
      ignoreReserve,
      cmd: this.settings.claudeCmd || 'claude',
      args,
      input: priv.mask(this.tree.dir, maskAnthropic(input)),
      cwd: this.tree.dir,
      track: { dir: this.tree.dir, kind: '方案對話', model: model },
      env: { ELECTRON_RUN_AS_NODE: '1', TREEFLOW_SCOPE: scopeFile },
      onEvent: (ev) => {
        if (ev && ev.session_id) seen = ev.session_id;
      },
    });
    if (res?.quota) throw Object.assign(Error(res.error), { quota: true });
    const r = res && res.result;
    const id = (r && r.session_id) || seen;
    if (res?.ok === false || !r || r.is_error || typeof r.result !== 'string') {
      const message = res?.error || r?.result || this.projectName() + '沒有回覆';
      if (auto && sid && !fresh && context.limitError(message)) {
        this.rotate('模型回報上下文已滿', true);
        return this.runOnce(prompt, true, ignoreReserve);
      }
      throw new Error(message);
    }
    this.saveSession(id, context.turnEstimate(res, state.used || 0, input, r.result));
    return r.result;
  }

  // ---------- 主對話用哪一家 AI ----------
  // 每個方案各記一份；沒選過就是原本的 Claude 與設定裡的對話模型。只影響主對話，不影響任務卡派給誰。
  // 獨立的 Gemini 預設收起來，設定勾「顯示 Gemini」才會回來；登入和舊紀錄都不動
  offers(provider) {
    return CHAT_AI.includes(provider) && (provider !== 'Gemini' || this.settings.showGemini === true);
  }

  retireGemini() {
    if (this.settings.showGemini === true) return;
    try {
      if (JSON.parse(fs.readFileSync(this.modelFile, 'utf8')).provider !== 'Gemini') return;
      fs.renameSync(this.modelFile, path.join(this.dir, 'model-gemini.json'));
    } catch { return; }
    const now = this.picked().provider;
    this.add('system', '系統', '這裡不再使用 Gemini，之後由 ' + now + (this.modelFor(now) ? '（' + this.modelFor(now) + '）' : ' ') + '回覆');
  }

  picked() {
    try {
      const p = JSON.parse(fs.readFileSync(this.modelFile, 'utf8'));
      if (this.offers(p.provider)) return { provider: p.provider, model: String(p.model || ''), chosen: true };
    } catch {}
    // 沒選過就照「新方案預設」
    const s = this.settings;
    return this.offers(s.chatProvider) && s.chatProvider !== 'Claude'
      ? { provider: s.chatProvider, model: String(s.chatModel || ''), chosen: false } : { provider: anyAi.standIn('Claude'), model: '', chosen: false };
  }

  modelFor(provider) {
    const p = this.picked(), s = this.settings;
    if (p.provider === provider && p.model) return p.model;
    return { Claude: (s.chatProvider || 'Claude') === 'Claude' && s.chatModel || 'sonnet', GPT: s.codexModel, Gemini: s.geminiModel, Antigravity: s.agyModel }[provider] || '';
  }

  modelStatus() {
    this.retireGemini();
    const p = this.picked();
    return { ...p, using: this.modelFor(p.provider) };
  }

  // 排在目前這一輪後面，不會中途換掉正在回答的 AI
  setModel(provider, model = '') {
    if (!this.offers(provider)) throw Error('主對話不支援這個 AI');
    model = String(model || '').trim();
    if (!/^[\w.:@/\[\]-]{0,80}$/.test(model)) throw Error('模型名稱格式不對');
    return this.enqueue(() => {
      const old = this.picked(), before = this.modelFor(old.provider);
      if (old.chosen && old.provider === provider && old.model === model) return this.modelStatus();
      context.atomic(this.modelFile, { provider, model });
      this.warned = {};
      const now = this.modelFor(provider);
      if (old.provider !== provider || before !== now) {
        // 換回 Claude 時，舊的 Claude 對話少了中間這段，改用交接摘要接著講
        if (provider === 'Claude' && old.provider !== 'Claude' && this.sessionId()) this.rotate('換回 Claude', false, true);
        this.add('system', '系統', '之後由 ' + provider + (now ? '（' + now + '）' : ' ') + '回覆');
      }
      return this.modelStatus();
    });
  }

  // GPT 和 Gemini 每輪都給完整前情，讀的是臨時複本；私人檔案與金鑰不會複製進去。
  isolatedInput(prompt, sealed = false) {
    const history = this.messages().filter(m => m.role !== 'system').slice(-10);
    const ideas = (this.tree.root?.ideas || []).slice(-20);
    return [this.rules(),
      designText(this.tree.dir) + planPrompt(this.tree.root, true),
      priv.brief(this.tree.dir),
      ...(ideas.length ? ['【靈感清單】', ...ideas.map(i => i.id + '｜' + i.status + '｜' + context.clip(i.text.split('\n')[0], 80))] : []),
      sealed ? '你沒有任何工具，不要呼叫工具，也看不到專案檔案。只根據這裡的文字回答；需要看檔案內容才能確定的，就直說看不到，或開任務卡處理。最近對話如下：'
        : '只可讀取工作區內的檔案，不可執行任何改檔操作。最近對話如下：',
      ...history.map(m => m.role + '：' + context.clip(m.text, 500)), prompt].join('\n');
  }

  async inCopy(name, run) {
    const root = this.tree.dir, files = [];
    codex.walkDirs([root], f => files.push(f), undefined, undefined,
      f => inScopeDir(root, f) && !isSecret(f, true) && !priv.isPrivate(root, f));
    const base = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chat-' + name + '-'));
    const cwd = path.join(base, 'ws');
    try {
      fs.mkdirSync(cwd);
      codex.prepareWorkspace(root, cwd, files, []);
      const res = await run(cwd, base);
      if (res.quota) throw Object.assign(Error(res.error), { quota: true });
      if (!res.ok || !res.lastMessage) throw Error(res.error || PRODUCT[name] + ' 沒有回覆');
      return res.lastMessage;
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }

  askGpt(prompt, ignoreReserve) {
    const root = this.tree.dir, model = this.modelFor('GPT');
    const input = priv.mask(root, maskAnthropic(this.isolatedInput(prompt)));
    return this.inCopy('gpt', cwd => codex.runCodex({ ignoreReserve, track: { dir: root, kind: '方案對話', model }, cmd: codex.findCodex(this.settings.codexCmd),
      args: ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only',
        ...codex.isolationArgs(), '-C', cwd, ...require('./models').codexModelArgs(model), '-'], cwd, input }));
  }

  askGemini(prompt) {
    const root = this.tree.dir, model = this.modelFor('Gemini');
    const input = priv.mask(root, maskAnthropic(this.isolatedInput(prompt)));
    return this.inCopy('gemini', (cwd, base) => {
      const policy = path.join(base, 'readonly.toml');
      fs.writeFileSync(policy, gemini.READ_ONLY_POLICY);
      return gemini.runGemini({ track: { dir: root, kind: '方案對話', model }, cmd: gemini.findGemini(this.settings.geminiCmd),
        args: gemini.readOnlyArgs(policy, model), cwd, input });
    });
  }

  // 反重力看不到任何檔案，只收文字
  async askAgy(prompt) {
    const root = this.tree.dir, model = this.modelFor('Antigravity');
    const input = priv.mask(root, maskAnthropic(this.isolatedInput(prompt, true)));
    const base = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chat-agy-'));
    try {
      const res = await gemini.runGemini({ antigravity: true, sealed: true, track: { dir: root, kind: '方案對話', model },
        cmd: require('./local-ai').findAgy(this.settings.agyCmd), args: gemini.sealedArgs(model), cwd: gemini.sealAgy(base), input });
      if (!res.ok || !res.lastMessage) throw Error(res.error || '反重力沒有回覆');
      return res.lastMessage;
    } finally {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  askAI(provider, prompt, ignoreReserve = false) {
    if (provider === 'Antigravity') return this.askAgy(prompt);
    if (provider === 'GPT') return this.askGpt(prompt, ignoreReserve);
    if (provider === 'Gemini') return this.askGemini(prompt);
    return ignoreReserve ? this.runOnce(prompt, false, true) : this.runOnce(prompt);
  }

  // 先用選定的 AI；額度不夠或登入失效才換另一家，並告訴使用者。
  // user：使用者自己送出的訊息。都到保留線時仍照送，保留的額度就是留給使用者用的。
  async runWithFallback(prompt, user = false) {
    this.retireGemini();
    const { provider: first, chosen } = this.picked();
    // 使用者自己選的 AI、自己送的訊息：保留線不擋，真的用完就照實顯示，不自動換家
    if (user && (chosen || this.settings.chatProvider)) {
      try { return await this.askAI(first, prompt, true); }
      catch (e) { if (!isAuthError(String(e.message || e)) && !isMissing(e.message)) throw e; }
    }
    // 確定沒有的那家不列入，不叫使用者去裝第二家
    const order = [first, ...['Claude', 'GPT'].filter(p => p !== first && !anyAi.missing(p))];
    let held = null, last;
    for (const [i, provider] of order.entries()) {
      try {
        const reply = await this.askAI(provider, prompt);
        delete this.warned[provider];
        return reply;
      } catch (e) {
        last = e;
        const text = String(e.message || e);
        const gone = !e.quota && isMissing(text);
        const auth = gone || !e.quota && (isAuthError(text) || provider === 'Antigravity' && /登入 Antigravity/.test(text) || provider === 'Gemini' && /auth method|sign.?in|log.?in/i.test(text));
        const spent = e.quota || !context.limitError(text) && /usage limit|rate.?limit|RESOURCE_EXHAUSTED|\b429\b|quota exceeded/i.test(text);
        if (!auth && !spent) throw e;
        if (e.quota) held ||= provider;
        const next = order[i + 1];
        if (!next) break;
        const why = auth ? 'auth' : text;
        if (this.warned[provider] === why) continue;
        this.warned[provider] = why;
        this.add('system', '系統', gone ? '這台電腦沒有安裝 ' + provider + '，改用 ' + next + '。' : auth
          ? provider + ' 登入失效，這一輪改用 ' + next + '。' + (provider === 'Claude'
            ? '請到 設定 → Claude 長效登入 重新產生權杖，或在 PowerShell 執行 claude auth login。' : '請到 設定 → AI 登入 重新登入。')
          : context.clip(text, 200) + '，這一輪改用 ' + next + '。');
      }
    }
    if (!held && anyAi.missing('Claude') && anyAi.missing('GPT')) throw Error('還沒有可用的 AI。裝好並登入 Claude Code 或 Codex 其中一個就能繼續，到「設定 → AI 登入」可以登入和重新檢查。');
    if (!held || !user) throw last;
    this.add('system', '系統', '可用的 AI 都到保留線了，這是你自己送的訊息，所以照送。自動工作會等額度重置。');
    return this.askAI(held, prompt, true);
  }

  async turn(text, from, dialog = false, quote, ideaId) {
    text = maskAnthropic(text);
    const ref = typeof quote === 'string' && this.tree.has(quote) ? this.tree.get(quote) : null;
    const user = this.add('user', from, text, [], ref ? { quote: { id: quote, name: ref.name } } : {});
    let reply;
    try {
      reply = await this.runWithFallback(this.header(text) + '\n【本輪訊息】\n' + this.quoteText(ref?.id) + text, dialog);
    } catch (e) {
      this.add('system', '系統', `${this.projectName()}這一輪執行失敗：${e && e.message ? e.message : e}`);
      return null;
    }
    const original = dialog && typeof text === 'string' ? text : '';
    return this.respond(reply, user.id, original, undefined, !!original, from === '靈感清單' ? ideaId : undefined);
  }

  async respond(reply, replyTo, original, keep, own = !!original, ideaId) {
    const { shown, cardIds, errors, createdCards } = this.apply(reply, original, keep, ideaId);
    const msg = this.add('agent', '電腦', shown, cardIds, { replyTo, createdCards });
    if (errors.length) await this.turnRetry(errors, cardIds.length, replyTo, keep, own, ideaId);
    return msg;
  }

  // 被擋下的區塊把全部原因交回 AI 改寫，最多 RETRIES 次；還是不行就馬上說出來，不讓流程無聲停住。
  async turnRetry(reasons, created = 0, replyTo, keep, own = false, ideaId) {
    let errors = [].concat(reasons);
    for (let n = 0; errors.length && n < RETRIES; n++) {
      const text = `上一則有 ${errors.length} 個地方被擋下：\n${errors.map(e => '- ' + e).join('\n')}\n` +
        (this.flow?.enabled ? '請用 ```功能 區塊改寫，每筆的鍵是「名稱、做什麼、完成條件、種類」，只重提被擋下的部分。' : '請照任務卡規範改寫，只重提被擋下的部分。送出前逐條核對：目標最多 30 字、完成條件最多 3 條且每條最多 25 字（指令放「驗收指令」，說明放「細節」）。');
      let reply;
      try {
        reply = await this.runWithFallback(this.header(text) + '\n【本輪訊息】\n' + text, own && this.picked().chosen);
      } catch (e) {
        errors = [`重提失敗：${e && e.message ? e.message : e}`];
        break;
      }
      const r = this.apply(reply, '', keep, ideaId);
      this.add('agent', '電腦', r.shown, r.cardIds, { replyTo, createdCards: r.createdCards });
      created += r.cardIds.length;
      errors = r.errors;
    }
    if (!errors.length) return;
    this.add('system', '系統', `${this.projectName()}重提後仍被擋下，已停止重試：${errors.join('；')}`);
    // 靈感清單的這一項一張卡都沒開成，直接標成等你決定，不用等逾時。
    const ideas = require('./ideas');
    const current = !created && this.tree.root?.fullAuto === true && ideas.current(this.tree);
    if (current && (!this.flow?.enabled || current.id === ideaId)) {
      ideas.applyBlock(this.tree, { 狀態: '等你決定', 問題: '任務卡一直被擋下：' + errors[0], 建議: '照任務卡規範重新拆卡' });
    }
  }

  // 解析回覆中的區塊，建立卡、派工，回傳顯示用文字
  apply(reply, original = '', keep, ideaId) {
    const cardIds = [];
    const errors = [];
    let shown = String(reply);

    // 全自動開發時，AI 可以自己設定階段目標；平常只能由人類在介面設定。
    shown = shown.replace(/```階段[^\n]*\n([\s\S]*?)```/g, (_all, body) => {
      try {
        if (this.tree.root?.fullAuto !== true || !this.runner?.plan) throw Error('階段只能由人類設定（或開啟全自動開發）');
        const y = parseYaml(body) || {};
        const criteria = Array.isArray(y.條件) ? y.條件.map(String) : y.條件 ? [String(y.條件)] : [];
        const stage = { name: String(y.名稱 || '').trim(), goal: String(y.目標 || '').trim(), criteria };
        const stages = (this.tree.root.stages || []).filter(s => s.name !== stage.name);
        this.runner.plan.setStages([...stages, stage], stages.length);
        return '〔已設定階段：' + stage.name + '〕';
      } catch (e) {
        errors.push(e.message);
        this.add('system', '系統', '階段設定失敗：' + e.message);
        return '〔階段設定失敗〕';
      }
    });

    // 反問：一次一題附建議答案。顯示成固定格式，介面會把它變成打勾卡。
    shown = shown.replace(/```問題[^\n]*\n([\s\S]*?)```/g, (_all, body) => {
      let y;
      try { y = parseYaml(body) || {}; }
      catch { errors.push('問題區塊格式錯誤'); return '〔問題格式錯誤〕'; }
      const q = String(y.問題 || '').trim() || String(body).trim().split('\n')[0];
      const s = String(y.建議 || '').trim();
      return '〔問題〕' + q + (s ? '\n〔建議〕' + s : '');
    });

    // 一大段想法拆成多項，加進靈感清單
    shown = shown.replace(/```加入靈感[^\n]*\n([\s\S]*?)```/g, (_all, body) => {
      try {
        const ideas = require('./ideas');
        const before = (this.tree.root.ideas || []).length;
        const all = ideas.add(this.tree, body);
        const added = all.slice(before);
        return '〔拆成 ' + added.length + ' 項加入靈感清單〕\n' + added.map(i => '・' + i.id + ' ' + i.text).join('\n');
      } catch (e) {
        errors.push(e.message);
        return '〔靈感清單：' + e.message + '〕';
      }
    });

    // 靈感清單：AI 記下自己的決定，或把目前這項標成等你決定。
    shown = shown.replace(/```靈感[^\n]*\n([\s\S]*?)```/g, (_all, body) => {
      try {
        if (this.tree.root?.fullAuto !== true) throw Error('靈感清單只在全自動開發時使用');
        const idea = require('./ideas').applyBlock(this.tree, parseYaml(body) || {});
        return idea.status === '等你決定' ? '〔' + idea.id + ' 等你決定：' + idea.question + '〕' : '〔已記下 ' + idea.id + ' 的決定〕';
      } catch (e) {
        errors.push(e.message);
        return '〔靈感清單：' + e.message + '〕';
      }
    });

    // 流程開著：主管只提功能，由使用者確認後照圖示往下跑。靈感清單是使用者按了「依序做」，不再逐項確認。
    if (this.flow?.enabled) shown = shown.replace(/```功能[^\n]*\n([\s\S]*?)```/g, (_all, body) => {
      try {
        const running = !!ideaId && this.tree.root.ideasRunning === true && require('./ideas').current(this.tree)?.id === ideaId;
        const jobs = this.flow.propose(body, { auto: running, ideaId: running ? ideaId : null });
        return jobs.map(j => '〔' + (running ? '開始做' : '等你確認') + '：' + this.flow.feature(j.feature).name + '〕').join('\n');
      } catch (e) {
        errors.push(e.message);
        return '〔功能沒有建立〕';
      }
    });

    // 同一回覆可能同時自動派工又明寫「派出」，失敗只記一次。
    const failedDispatch = new Set();
    shown = shown.replace(CARD_BLOCK, (_all, body) => {
      try {
        if (this.flow?.enabled && !keep) throw Error('流程開著時不要自己開任務卡，請改用「功能」區塊，由功能 AI 拆');
        const id = this.createCard(body, { failedDispatch });
        cardIds.push(id);
        const c = this.cards.get(id);
        return `〔已建立 ${id}：${String((c && c.goal) || '').slice(0, 20)}〕`;
      } catch (e) {
        const reason = e && e.message ? e.message : String(e);
        errors.push(reason);
        this.add('system', '系統', `任務卡建立失敗：${reason}`);
        return '〔任務卡建立失敗〕';
      }
    });

    if (this.runner?.plan) shown = this.runner.plan.parseReply(shown, null, errors);
    const authorized = new Set((original.match(/t-\s*\d+|(?<!\d)\d{3,}/gi) || []).map(n => n.replace(/^\D*0*/, '')));
    shown = shown.replace(/```管理([^\n]*)\n([\s\S]*?)```/g, (_, extra, body) =>
      body.trim().split(/\r?\n/).map(line => {
        try {
          const m = /^(取消|通過|退回|恢復)\s+(T-\d{3,})(?:\s+(.+))?$/.exec(line.trim());
          if (extra.trim() || !m || (m[1] === '退回' && !m[3]) || (m[3] && /通過|恢復/.test(m[1])))
            throw Error('管理指令格式錯誤：' + line);
          const [, action, id, note] = m;
          if (keep) {
            if (action !== '退回' || !keep.has(id)) throw Error('編輯訊息只能退回保留的卡');
            this.runner.reject(id, note, { redo: true });
            keep.delete(id);
          } else {
            if (!authorized.has(id.slice(2).replace(/^0+/, ''))) throw Error('需要你在對話裡寫出卡號才會執行');
            const method = { 取消: 'cancel', 通過: 'approve', 退回: 'reject', 恢復: 'restore' }[action];
            this.runner[method](id, note);
          }
          return '〔已' + action + ' ' + id + '〕';
        } catch (e) {
          this.add('system', '系統', e.message);
          return '〔管理未執行〕';
        }
      }).join('\n'));

    // 派出也會列入 cards，另記這次真正建立的卡。
    const createdCards = cardIds.slice();
    shown = shown.replace(DISPATCH_BLOCK, (_all, body) => {
      const ids = body.split(/[\s,，、]+/).filter((s) => /^T-\d+$/i.test(s)).map((s) => s.toUpperCase());
      const out = [];
      for (const id of ids) {
        if (keep && !cardIds.includes(id)) {
          this.add('system', '系統', '編輯訊息不能另外派出舊卡 ' + id);
          continue;
        }
        let c;
        try { c = this.cards.get(id); } catch {} // 卡號格式錯誤或找不到卡，仍要處理下一張
        if (c && c.status === '待辦') {
          if (failedDispatch.has(id) || !this.dispatch(id, failedDispatch)) continue;
          cardIds.push(id);
          out.push(`〔已派出 ${id}〕`);
        } else {
          this.add('system', '系統', `${id} 不是待辦狀態或不存在，沒有派出`);
        }
      }
      return out.join('\n');
    });

    return { shown: shown.trim(), cardIds, errors, createdCards };
  }

  dispatch(id, failedDispatch) {
    try {
      const r = this.runner.enqueue(id);
      if (r && typeof r.catch === 'function') r.catch(() => {});
      return true;
    } catch (e) {
      failedDispatch?.add(id);
      this.add('system', '系統', `${id} 派出失敗：${e && e.message ? e.message : e}`);
    }
  }

  // 用節點 ID、完整相對路徑、檔名（唯一時）找檔案節點；找不到回傳 null，檔名重複丟錯
  findFileNode(ref) {
    const key = ref.trim();
    if (this.tree.has(key) && this.tree.get(key).type === 'file') return this.tree.get(key);
    const files = this.tree.allFiles();
    const slash = (s) => String(s).replace(/\\/g, '/');
    const byPath = files.filter((f) => slash(this.tree.relOf(this.tree.absPath(f))) === slash(key));
    if (byPath.length === 1) return byPath[0];
    const byName = files.filter((f) => f.name === key);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      throw new Error(`檔名「${key}」重複，請改用完整路徑：\n` +
        byName.map((f) => '- ' + slash(this.tree.relOf(this.tree.absPath(f)))).join('\n'));
    }
    return null;
  }

  // 新檔案（還不存在）落在哪個分支資料夾：找目標分支子樹裡最深、資料夾包含它的分支。
  newFileBranch(entry, rootBranchId) {
    const abs = path.resolve(this.tree.dir, String(entry));
    if (!inScopeDir(this.tree.dir, abs) || isSecret(abs) || fs.existsSync(abs)) return null;
    let best = null, bestLen = -1;
    for (const b of this.tree.allBranches()) {
      if (b.id !== rootBranchId && !this.tree.isInSubtree(rootBranchId, b.id)) continue;
      let dir;
      try { dir = this.tree.branchDir(b.id); } catch { continue; }
      const rel = path.relative(dir, path.dirname(abs));
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (dir.length > bestLen) { best = b.id; bestLen = dir.length; }
    }
    return best;
  }

  // 建卡時就擋下做不完的卡：等一張不會自己好的卡，或要改範圍外的檔案
  checkDoable(f, node) {
    const card = cardsMod.normalize(f);
    for (const id of card.dependsOn) {
      let status;
      try { status = this.cards.get(id).status; } catch { continue; } // 卡號不存在另外會擋
      if (status === '卡住' || status === '已取消') throw Error('前置 ' + id + ' ' + (status === '卡住' ? '已經卡住' : '已取消') + '，不會自己完成，填它當前置會一直等。請從前置拿掉，接手卡住的工作改填「接手: 原卡號」');
    }
    const slash = s => String(s).replace(/\\/g, '/'), rel = n => slash(this.tree.relOf(this.tree.absPath(n)));
    const mine = new Set((node.type === 'file' ? [node] : this.tree.subtreeFiles(node.id)).map(rel));
    const given = [...card.read, ...card.ref].map(slash), all = this.tree.allFiles().map(rel);
    for (const part of (card.goal + '\n' + card.details).split(/[。；;，,\n]/)) {
      if (!/改|刪|移除|拿掉|加上|加入|新增|補上/.test(part) || /不[要用]?[改動刪]|不能|不可|不得|別[改動刪]|已[經改刪加]|參考/.test(part)) continue;
      for (const m of part.matchAll(/[\w\u4e00-\u9fff.\-/\\]*[\w\-]\.[A-Za-z]\w{0,5}(?!\w)/g)) {
        const name = slash(m[0]).replace(/^[\u4e00-\u9fff]+(?=[A-Za-z])/, ''), hit = all.filter(r => r === name || r.endsWith('/' + name));
        if (hit.length !== 1 || mine.has(hit[0]) || given.some(g => hit[0] === g || hit[0].endsWith('/' + g))) continue;
        throw Error('細節要改 ' + name + '，但它不在這張卡的範圍裡，派出去一定做不完。請另開一張給它的卡；只是要看，就放進「參考」');
      }
    }
  }

  createCard(body, { target, failedDispatch } = {}) {
    const y = parseYaml(body);
    if (!y || typeof y !== 'object') throw new Error('任務卡內容不是有效的 YAML');
    const f = { from: this.projectName() };
    for (const [k, v] of Object.entries(y)) {
      if (/^(stage|currentStage|locked|spec|fullAuto|ideas|階段|目前階段|鎖定|規格|全自動|靈感)/i.test(k)) throw Error('階段與規格只能由人類在介面設定');
      if (/^(integration|整合驗收)/i.test(k)) throw Error('整合驗收指令只能由人類在介面設定');
      if (Object.hasOwn(KEYS, k)) f[KEYS[k]] = v;
      else if (k !== '上限') throw Error('不支援的任務卡欄位：' + k);
    }
    if (target) {
      f.target = target;
      // 檔案 agent 不得藉由提卡取得其他檔案的內容與寫權。
      delete f.read;
      delete f.write;
      delete f.ref;
    }
    if (y.上限 && typeof y.上限 === 'object') {
      f.limits = {};
      if (y.上限.重試 != null) f.limits.retries = y.上限.重試;
      if (y.上限.分鐘 != null) f.limits.minutes = y.上限.分鐘;
    }
    if (!f.target) throw new Error('缺少「給」');
    let node;
    try {
      node = this.tree.findBranch(String(f.target));
    } catch (e) {
      if (!/找不到分支/.test(e.message)) throw e;
      node = this.findFileNode(String(f.target));
      // AI 常把「給」寫成方案名稱，意思是整個方案。檔案 agent 的範圍不可因此放大。
      if (!node && !target && String(f.target).trim() === this.projectName()) node = this.tree.root;
      if (!node) throw e;
    }
    const bid = node && typeof node === 'object' ? node.id : node;
    if (!bid) throw new Error(`找不到分支：${f.target}`);
    f.target = bid;
    // 整個方案沒有預設的可寫範圍，沒寫「可寫」的卡一派出就會失敗，建卡時就退回去補。
    if (!target && bid === this.tree.root.id && !cardsMod.normalize(f).write.length)
      throw Error('「給」是整個方案時，要在「可寫」列出會改或新建的檔案（相對路徑，例如 parts/rod.py）；不改檔的檢查交給整合驗收，不用開卡');
    if (!target) {
      const scope = cardsMod.normalize(f);
      const branch = node.type === 'file' ? this.tree.parentOf(bid) : node;
      const allowed = new Set((node.type === 'file' ? [node] : this.tree.subtreeFiles(bid)).map(n => n.id));
      const blacklist = require('./skills').inherited(this.tree, branch.id).blacklist;
      const { blacklisted } = require('./guard');
      for (const key of ['read','write','ref']) {
        const paths = new Set();
        for (const entry of scope[key]) {
          const ref = cardsMod.branchRef(entry);
          if (ref === null && key !== 'ref') {
            const abs = this.findFileNode(entry) ? this.tree.absPath(this.findFileNode(entry)) : path.resolve(this.tree.dir, String(entry));
            const item = priv.privateItem(this.tree.dir, abs);
            if (item) throw Error(priv.denyText(this.tree.dir, abs, item));
          }
          if (key === 'read' && ref !== null) throw Error('分支只可列入參考，請用單一檔案指定可讀');
          // 要新建的檔案還沒掛在樹上：改授權它所在的分支資料夾（只限目標分支底下），讓 agent 可以建立它。
          if (key === 'write' && ref == null && !this.findFileNode(entry)) {
            const home = this.newFileBranch(entry, branch.id);
            if (home) { paths.add('分支:' + home); continue; }
          }
          const nodes = ref == null ? [this.findFileNode(entry)] : this.tree.subtreeFiles(this.tree.findBranch(ref).id);
          if (!nodes.length) throw Error('分支沒有可用檔案：' + entry);
          for (const file of nodes) {
            if (!file) throw Error('找不到已掛載的檔案：' + entry);
            const abs = this.tree.absPath(file);
            if (!inScopeDir(this.tree.dir, abs) || isSecret(abs) ||
                !fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile() ||
                blacklisted({ projectDir: this.tree.dir, blacklist }, abs))
              throw Error('無法授權這個檔案：' + entry);
            if (key === 'write' && !allowed.has(file.id)) throw Error('可寫不可超出目標分支：' + entry);
            paths.add(this.relPath(file));
          }
        }
        f[key] = [...paths];
      }
    }
    if (typeof f.criteria === 'string') f.criteria = [f.criteria];
    if (typeof f.checks === 'string') f.checks = [f.checks];
    // AI 常把「驗收指令」留成空字串，空白的指令視同沒有，不該擋下 Roblox 方案的卡。
    if (Array.isArray(f.checks)) f.checks = f.checks.filter(c => typeof c !== 'string' || c.trim());
    // Roblox 方案的驗收指令只能由人類設定：AI 寫的指令不執行，改記在細節裡當參考。
    if (f.checks?.length && require('./roblox').config(this)) {
      f.details = [f.details, 'AI 建議的檢查（未執行，驗收指令須由人類設定）：', ...f.checks.map(c => '- ' + (typeof c === 'string' ? c : JSON.stringify(c)))].filter(Boolean).join('\n');
      delete f.checks;
    }
    if (f.checks?.length) f.checksReviewed = false;
    this.checkDoable(f, node);
    if (this.settings.autoModel !== false) {
      if (!f.provider && !f.model?.trim()) {
        f.provider = anyAi.noClaude() ? 'GPT' : '自動';
        f.model = '';
      } else if (f.model == null) f.model = '';
    }
    const card = this.cards.create(f);
    if (card.specWarning) this.add('system', '系統', card.id + ' ' + card.specWarning);
    if ((this.settings.autoDispatch || this.tree.root?.fullAuto === true) && !card.decision) this.dispatch(card.id, failedDispatch);
    return card.id;
  }

  // ---------- 執行器通知 ----------
  handleDone(cardId) {
    if (!cardId) return;
    const c = this.cards.get(cardId);
    const status = (c && c.status) || '未知';
    const name = this.projectName();
    const text = `${name}：${cardId} ${status === '卡住' ? '卡住了' : status}`;
    this.add('system', '系統', text, [cardId]);
    // 流程派的卡由流程自己接下去，不用每張都叫主管說明
    if (this.settings.chatAutoReport !== false && !this.flow?.owner(cardId)) {
      this.send(`（系統通知）${cardId} 結果：${status}，請用兩三句向使用者說明並提議下一步`, { from: '系統' }).catch(
        () => {}
      );
    }
  }

  // ---------- 收件匣 ----------
  watchInbox() {
    if (this.timer) return;
    this.timer = setInterval(() => this.pollInbox(), 1000);
    if (this.timer.unref) this.timer.unref();
  }

  stopInbox() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  pollInbox() {
    if (this.inboxBusy) return;
    this.inboxBusy = true;
    try {
      let buf;
      try {
        buf = fs.readFileSync(this.inboxFile);
      } catch {
        return;
      }
      let offset = 0;
      try {
        offset = parseInt(fs.readFileSync(this.offsetFile, 'utf8'), 10) || 0;
      } catch {}
      if (offset > buf.length) offset = 0;
      const rest = buf.subarray(offset);
      const end = rest.lastIndexOf(0x0a);
      if (end < 0) return;
      const chunk = rest.subarray(0, end + 1).toString('utf8');
      fs.writeFileSync(this.offsetFile, String(offset + end + 1));
      for (const line of chunk.split('\n').filter((l) => l.trim())) {
        try {
          const m = JSON.parse(line);
          if (m && m.text) this.send(String(m.text), { from: m.from || '手機' }).catch(() => {});
        } catch {}
      }
    } finally {
      this.inboxBusy = false;
    }
  }

  close() {
    this.stopInbox();
    if (this.runner && typeof this.runner.off === 'function') this.runner.off('log', this.onLog);
  }
}

module.exports = { Chat, isAuthError };
