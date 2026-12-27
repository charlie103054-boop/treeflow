// 執行任務卡：鎖範圍 → 背景跑 Claude Code → 程式跑驗收指令 → 失敗就帶著錯誤重試 →
// 記錄檔案變動、存版本、寫經驗表。所有限制由程式強制，agent 改不了。
'use strict';
const { maskAnthropic } = require('./secrets');
const priv = require('./private');
const { childEnv } = require('./child-env');

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { EventEmitter } = require('events');
const { norm, nearestPath } = require('./tree');
const { branchRef, lastAttempt, takenOver } = require('./cards');
const context = require('./context');
const handoff = require('./handoff');
const { decide, isWithin, inScopeDir, isSecret, allowedDir, blacklisted, lockMatcher, specLocked } = require('./guard');
const { Plan, planPrompt } = require('./plan');
const skills = require('./skills');
const { Retro, excerpt, lessonOf } = require('./retro');
const { redact } = require('./secrets');

function protectFiles(projectDir, writes, blacklist, cardId, evidence, human) {
  if (!blacklist.length) return () => [];
  const blocked = file => blacklisted({ projectDir, blacklist }, file);
  const originals = new Map();
  const remember = file => {
    if (!blocked(file) || originals.has(file)) return;
    writes.excludeFiles.push(file);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isFile()) originals.set(file, stat ? fs.readFileSync(file) : null);
  };
  writes.files.forEach(remember);
  writes.files = writes.files.filter(file => !blocked(file));
  walkDirs(writes.dirs, remember, undefined, undefined, file => allowedDir(file, writes.dirs, writes));
  return () => {
    const changed = [];
    walkDirs(writes.dirs, file => {
      if (blocked(file) && !originals.has(file)) {
        originals.set(file, null);
        writes.excludeFiles.push(file);
      }
    }, undefined, undefined, file => allowedDir(file, writes.dirs, writes));
    for (const [file, before] of originals) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat && before === null) continue;
      const current = stat?.isFile() ? fs.readFileSync(file) : null;
      if (current && before?.equals(current)) continue;
      const proof = evidence.get(norm(file));
      if (!current || !proof || !current.equals(proof.after) ||
          (before === null ? proof.before !== null : !before.equals(proof.before))) {
        human(file);
        continue;
      }
      const dir = path.join(projectDir, '.tree', 'skills', 'blocked', cardId);
      fs.mkdirSync(dir, { recursive: true });
      const backup = path.join(fs.mkdtempSync(path.join(dir, 'write-')), path.basename(file));
      if (before === null) fs.renameSync(file, backup);
      else {
        fs.writeFileSync(backup, current, { flag: 'wx' });
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || !current.equals(fs.readFileSync(file))) {
          human(file);
          continue;
        }
        fs.writeFileSync(file, before);
      }
      changed.push(file);
    }
    return changed;
  };
}
const auto = require('./auto');
const claude = require('./claude');
const { usageOf, describeEvent } = claude;
const ledger = require('./usage');
const { isAuthError } = require('./chat');
const { isOverload } = require('./ai-health');
const REF_PICK = '參考圖要用這組嗎（回答「用這組」或「重生」）';
const { describeFile } = require('./describe');
const taskCatalog = require('./task-catalog');
const { codexModelArgs } = require('./models');
const { findCodex, isolationArgs, runCodex, describeCodexEvent, walkDirs, prepareWorkspace, resumeDraft, settleWorkspace } = require('./codex');
const { findAgy, agyArgs } = require('./local-ai');
const { findGemini, runGemini, describeGeminiEvent } = require('./gemini');

const { partialField, PreviewRecorder, toLines } = require('./preview');

const GUARD = path.join(__dirname, 'guard.js');
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const MAX_PREVIEW_BYTES = 1024 * 1024;

const FENCE = '```';
const MEMORY_BLOCK = /```記憶[^\n]*\n([\s\S]*?)```/g;

// 取最後一個「記憶」區塊內容；沒有就回傳 null
function extractMemory(text) {
  if (typeof text !== 'string') return null;
  let last = null;
  for (const m of text.matchAll(MEMORY_BLOCK)) last = m[1].trim();
  return last || null;
}

// 各供應商回覆文字的位置不同，取不到就回傳空字串
function replyText(res) {
  if (!res || typeof res !== 'object') return '';
  const cands = [res.result && res.result.result, res.result, res.text, res.message, res.reply, res.lastMessage, res.output];
  return cands.find((c) => typeof c === 'string') || '';
}

function readText(abs) {
  try {
    if (fs.statSync(abs).size > MAX_PREVIEW_BYTES) return '';
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return '';
  }
}

const RULES = `你是一個「樹狀約束工作流」裡的 agent，正在執行一張任務卡。
規則：
- 你只能讀「可讀」「可寫」範圍內的檔案，只能在「可寫」範圍內修改或新建檔案。資料夾範圍包含子資料夾。其他動作會被系統擋下，不要嘗試繞過。
- 「參考」的檔案只提供介面摘要（說明＋函式與參數），看不到原始碼；照摘要裡的名稱與參數使用即可，不要試圖讀它。
- 你沒有命令列工具，不能編譯或執行程式。寫完後由系統自動跑驗收指令，沒過會把錯誤訊息交給你修正。
- 「要提供的介面」必須照寫，函式名稱與參數不可自行更改；「可用介面」是別人提供的，直接使用，不要重寫。
- 做完後用一兩句繁體中文說明你改了什麼。不要寫多餘的說明檔。
- 最後一行必須寫「完成度：全部完成」或「完成度：未完成，缺少〈原因或檔案〉」。無法提供介面時必須明確回報未完成。`;

function writesCode(tree, files, dirs) {
  const { isCode } = require('./library');
  return files.length ? files.some(isCode) : !!dirs.length && tree.allFiles().some(f => isCode(tree.absPath(f)));
}

function failureKind(failure) {
  const text = typeof failure === 'string' ? failure : failure.error || failure.output || failure.message || '';
  if (isAuthError(text)) return 'auth';
  if (/quota|rate.?limit|usage limit|too many requests|\b429\b|額度|速率限制/i.test(text)) return 'quota';
  if (/model.*(?:unsupported|not supported|not available|does not exist|not found)|(?:unknown|unsupported|invalid) model|模型.*不支援|不支援.*模型/i.test(text)) return 'unsupported';
  if (/黑名單|權限|禁止修改|不可執行發版工具|permission denied|access denied|EACCES|EPERM/i.test(text)) return 'permission';
  if (/無法判斷|截圖.*(?:失敗|錯誤)|screenshot.*failed/i.test(text)) return 'visual';
  if ([127, 9009].includes(failure.code) || /無法啟動|找不到.*(?:CLI|claude|codex|gemini|程式)|spawn .*ENOENT|^ENOENT|command not found|: [^\n]+: not found|not recognized|不是內部或外部|無法辨識/i.test(text)) return 'environment';
  return 'model';
}

function runCheck(cmd, cwd, timeoutMs = 5 * 60 * 1000, summarize = false) {
  const bin = path.join(cwd, '.tree', 'run', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // 並行的卡共用這兩個檔：內容相同就不重寫，避免別張卡正在執行時被鎖住（EBUSY）而誤判卡住。
  const put = (name, text) => {
    const file = path.join(bin, name);
    try { if (fs.readFileSync(file, 'utf8') === text) return; } catch {}
    fs.writeFileSync(file, text, { mode: 0o755 });
  };
  put('node.cmd', '@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%TREEFLOW_NODE%" %*\r\n');
  put('node', '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "$TREEFLOW_NODE" "$@"\n');
  const env = childEnv({ TREEFLOW_NODE: process.execPath });
  for (const key of Object.keys(env)) {
    if (/^(path|electron_run_as_node)$/i.test(key)) delete env[key];
  }
  const paths = [bin];
  let command = cmd;
  // 只代跑單一 script，保留 npm 的前後置流程及複合指令。
  const match = /^(?:npm\s+test|npm\s+run(?:-script)?\s+([\w:.-]+))$/.exec(cmd.trim());
  if (match) {
    const name = match[1] || 'test';
    try {
      const { scripts } = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
      if (typeof scripts?.[name] === 'string' && !('pre' + name in scripts) && !('post' + name in scripts)) {
        command = scripts[name];
        paths.push(path.join(cwd, 'node_modules', '.bin'));
      }
    } catch {} // 沒有可解析的 package.json 時交給原指令。
  }
  env.PATH = [...paths, process.env.PATH || ''].join(path.delimiter);
  return new Promise((resolve) => {
    exec(command, { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = priv.mask(cwd, `${stdout || ''}${stderr || ''}`);
      const summary = err || summarize ? excerpt(out) : '';
      resolve({ cmd, ok: !err, code: err ? err.code ?? 1 : 0, output: summarize ? summary : out.slice(-4000),
        ...(err && { errorHead: summary }) });
    });
  });
}

function overlap(a, b) {
  const files = new Set(a.files.map(norm));
  const covers = (dirs, other) => {
    if (!dirs.length) return false;
    const index = new Set(dirs.map(norm));
    return [...other.dirs, ...other.files].some((p) => nearestPath(p, index));
  };
  return b.files.some((p) => files.has(norm(p))) || covers(a.dirs, b) || covers(b.dirs, a);
}

// 檔案是否在某張卡的可寫範圍（單獨列出的檔案或分支資料夾內）
function inWrites(writes, abs) {
  const n = norm(abs);
  if (writes.files.some((f) => norm(f) === n)) return true;
  return allowedDir(abs, writes.dirs, writes);
}

const AGY_LOCK = 'Antigravity 的讀寫限制修好前先不能用，請換一家 AI 再派出';
function checkProvider(provider, previous) {
  if (provider === 'Antigravity' && provider !== previous) throw Error(AGY_LOCK);
}

class Runner extends EventEmitter {
  constructor({ tree, cards, history, settings }) {
    super();
    this.tree = tree;
    this.retro = new Retro(tree);
    this.cards = cards;
    this.plan = new Plan(this);
    if (cards) {
      cards.prepareScope = card => this.plan.prepare(card);
      cards.warnScope = card => this.log(card.id, 'blocked', card.specWarning);
    }
    this.history = history;
    this.settings = settings;
    this.running = new Map(); // cardId -> { child, writes, stopped }
    this.queue = [];
    this.editing = new Set();
    this.selections = new Map();
    this.waiting = new Map();
    this.recorders = new Map();
  }

  recorderFor(cardId) {
    let r = this.recorders.get(cardId);
    if (!r) {
      r = new PreviewRecorder({
        dir: path.join(this.tree.dir, '.tree', 'previews'),
        cardId,
        emit: (e) => this.emit('preview', e),
      });
      this.recorders.set(cardId, r);
    }
    return r;
  }

  // 方案內相對路徑（/ 分隔）；在方案外就用絕對路徑
  previewRel(abs) {
    const rel = path.relative(this.tree.dir, abs);
    const out = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : abs;
    return out.split(path.sep).join('/');
  }

  // 這張卡要不要開放「AI 看渲染圖」：設定開著、找得到 Blender，而且卡涉及 .blend 或建模
  renderEnabled(card, scope) {
    if (this.settings.cardRender === false || !(Number(this.settings.renderLimit ?? 12) > 0)) return false;
    return this.modelCard(card, scope);
  }

  // 部件卡：只做整體的一部分（整合／成品卡不算）
  isPartCard(card) {
    const g = String(card.goal || '');
    if (/整合|組裝|成品|合併|整支|完整/.test(g)) return false;
    return /部件|零件|模組|module/i.test(g);
  }

  // 本卡可看幾張圖：每卡上限；若設了整個方案的上限（renderBudget），部件卡要留 renderReserve 張給成品／整合卡
  renderAllowance(cardId, card) {
    const per = Math.max(0, Number(this.settings.renderLimit ?? 12));
    const budget = Number(this.settings.renderBudget) || 0;
    if (!budget) return per;
    let used = 0;
    try { for (const c of this.cards.all()) for (const a of c.attempts || []) used += Number(a.imagesViewed) || 0; } catch {}
    const left = Math.max(0, budget - used);
    const reserve = this.isPartCard(card) ? Math.min(left, Math.max(0, Number(this.settings.renderReserve ?? 12))) : 0;
    return Math.min(per, Math.max(0, left - reserve));
  }

  // 是不是建模卡（不管還能不能渲染）
  modelCard(card, scope) {
    const files = [...(scope.read || []), ...(scope.write || [])];
    const dirs = [...(scope.readDirs || []), ...(scope.writeDirs || [])];
    const hasBlend = files.some(f => /\.blend$/i.test(f)) || dirs.some(d => { try { return fs.readdirSync(d).some(n => /\.blend$/i.test(n)); } catch { return false; } });
    const text = [card.goal, ...(card.criteria || []), ...(card.checks || [])].join(' ');
    if (!hasBlend && !/blender|\.blend|建模|模型|渲染|3D/i.test(text)) return false;
    try { return !!require('./blender').findBlender(this.settings); } catch { return false; }
  }

  // AI 回覆裡附了渲染請求：在本卡範圍內渲染，圖放進時間軸，並開放 AI 讀這些圖
  async handleRender({ cardId, card, scope, scopePath, req, state, provider, auto = false, refs = [] }) {
    const rv = require('./render-views');
    state.requests++;
    const say = (text) => { this.log(cardId, 'info', text); return { images: [], message: text + '\n請修正渲染請求，或直接交件。' }; };
    if (req.error) return say('渲染請求有誤：' + req.error);
    const inScope = (rel) => {
      const abs = this.abs(rel);
      return decide({ tool_name: 'Read', tool_input: { file_path: abs } }, scope).ok && fs.existsSync(abs) ? abs : null;
    };
    const blend = req.file ? inScope(req.file) : '';
    if (req.file && !blend) return say('渲染請求的檔案不在這張卡的範圍內或不存在：' + req.file);
    let script = '', module = req.module || '';
    if (req.script) {
      script = inScope(req.script);
      const base = path.basename(req.script);
      if (!script) return say('渲染腳本不在這張卡的範圍內或不存在：' + req.script);
      if (!(card.checks || []).some(c => String(c).includes(base))) {
        // 不在驗收指令裡：只有本卡負責（可寫）的部件模組可以渲染，且只載入模組呼叫 build()
        if (!this.partModuleAllowed(card, scope, script)) return say('只能用驗收指令裡會執行的腳本，或本卡負責的部件模組來建模渲染：' + req.script);
        module = script; script = '';
      }
    }
    const left = state.limit - state.images;
    if (left <= 0) { this.log(cardId, 'info', '已達本卡渲染上限（' + state.limit + ' 張），不再渲染'); return null; }
    const blender = require('./blender').findBlender(this.settings);
    if (!blender) return say('找不到 Blender，無法渲染');
    const outDir = path.join(this.tree.dir, '.tree', 'run', cardId, 'renders');
    const p = rv.plan(req, { left, res: state.res, maxRes: Number(this.settings.renderMaxRes) || 1536, outDir, prefix: 'r' + state.requests });
    this.log(cardId, 'info', `渲染 ${p.shots.length} 張（${p.size}px）${p.dropped ? '，超過上限略過 ' + p.dropped + ' 張' : ''}`);
    const context = module ? this.contextModules(cardId, card, module) : [];
    if (context.length) {
      state.withOthers = true;
      this.log(cardId, 'info', '一起載入已完成的部件 ' + context.map(f => path.basename(f, '.py')).join('、') + ' 當參考（淺灰半透明，本卡部件是彩色）');
    }
    const r = await rv.render({ blender, blend, script, module, context, paths: [this.tree.dir], size: p.size, shots: p.shots });
    state.images += r.images.length;
    if (r.images.length) {
      state.lastImages = r.images.map(i => ({ rel: this.previewRel(i.file), label: i.label }));
      if (blend) { state.blendViewed = blend; }
    }
    const rec = this.recorderFor(cardId);
    for (const img of r.images) rec.image('渲染：' + img.label, this.previewRel(img.file));
    if (r.images.length) this.log(cardId, 'render', `🖼 AI 看渲染圖 ${r.images.length} 張（${p.size}px，本卡 ${state.images}/${state.limit}）`,
      { images: r.images.map(i => ({ rel: this.previewRel(i.file), label: i.label })) });
    scope.renderImages = [...new Set([...(scope.renderImages || []), ...r.images.map(i => norm(i.file))])];
    fs.writeFileSync(scopePath, JSON.stringify(scope, null, 1));
    ledger.note(this.tree.dir, { phase: '看圖', time: new Date().toISOString(), cardId, provider, images: r.images.length,
      total: state.images, size: p.size, files: r.images.map(i => this.previewRel(i.file)) });
    if (r.errors.length) this.log(cardId, 'info', '渲染問題：' + r.errors.join('；'));
    if (!r.images.length) return say('渲染沒有產生圖片：' + (r.errors.join('；') || '未知原因'));
    const how = provider === 'GPT' ? '圖片已附在這則訊息。'
      : provider === 'Claude' ? '請用 Read 工具打開這些圖片檔查看。'
      : '（這個模型可能看不到圖片，請依路徑盡量檢查。）';
    return { images: r.images.map(i => i.file), message: [
      ...(auto ? ['【交件前自動渲染】建模卡完成前一定要看過成品的渲染圖。'] : []),
      `渲染完成（第 ${state.requests} 次，這次 ${r.images.length} 張，本卡已用 ${state.images}/${state.limit} 張）。${how}`,
      ...r.images.map(i => `- ${i.label}：${i.file}`),
      ...(r.errors.length ? ['渲染問題：' + r.errors.join('；')] : []),
      ...(context.length ? ['圖中淺灰半透明的是同批已完成的其他部件（' + context.map(f => path.basename(f, '.py')).join('、') + '），彩色的是本卡部件：請檢查和它們的關係，例如該穿過的孔有沒有對準、有沒有碰到或穿進別的部件、上下方向和參考圖是否一致。看圖檢查要加一行「- 與其他部件的關係：…」。'] : []),
      ...(refs.length ? ['請和參考圖逐一比對比例、形狀和細節（參考圖：' + refs.map(r => r.label.replace('參考圖：', '') + ' ' + r.file).join('、') + '）。'] : []),
      auto ? ['請打開每張圖（含各部件特寫）逐項檢查，並在回覆裡寫一個「看圖檢查」區塊，每個部件一行，對照參考圖和部件清單寫出位置、方向、有沒有穿插或懸空：',
        '```看圖檢查', '- 部件名稱：OK（位置、方向正確，無穿插）', '- 部件名稱：有問題：說明', '- 與其他部件的關係：OK／有問題（圖中灰色是其他部件時才需要）', '```',
        '有問題就先修改檔案再交件（改完系統會重新驗收、再看圖）；全部 OK 才照常寫完成度標記，不要再附渲染區塊。'].join('\n')
        : '對照任務目標檢查外觀，有問題就修改檔案；要再確認可以再附渲染區塊。確定沒問題就正常交件，不要再附渲染區塊。',
    ].join('\n') };
  }

  // 本卡可寫範圍內、有 build() 的部件模組才可由系統載入渲染；規格鎖定且指令未核對時不執行 AI 寫的程式
  partModuleAllowed(card, scope, abs) {
    if (this.settings.renderPartModules === false) return false;
    const reviewed = card.checksReviewed ?? (card.from === '人類' || !!card.integrationFailure);
    if ((this.tree.root?.locked || []).length && !reviewed) return false;
    if (!/\.py$/i.test(abs) || !decide({ tool_name: 'Write', tool_input: { file_path: abs } }, scope).ok) return false;
    try { return /^\s*def\s+build\s*\(/m.test(fs.readFileSync(abs, 'utf8')); } catch { return false; }
  }

  // 沒有 .blend 時：本卡負責的部件模組中最新的一個
  partModuleTarget(card, scope) {
    const found = [];
    const add = f => { if (/\.py$/i.test(f) && this.partModuleAllowed(card, scope, f)) try { found.push({ f, t: fs.statSync(f).mtimeMs }); } catch {} };
    for (const f of scope.write || []) add(f);
    const walk = (d, depth) => { if (depth > 3) return; let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!/^(\.tree|\.git|node_modules|__pycache__)$/i.test(e.name)) walk(p, depth + 1); } else add(p); } };
    for (const d of scope.writeDirs || []) walk(d, 0);
    found.sort((a, b) => b.t - a.t);
    // 驗收指令裡載入的模組優先（同資料夾可寫時，最新的檔案可能是別張卡的）
    const named = checkModules(card);
    return found.find(x => named.includes(path.basename(x.f, '.py')))?.f || found[0]?.f || null;
  }

  // 部件卡渲染時一起載入的參考：同組（或同分支）已完成卡驗收指令裡的部件模組
  contextModules(cardId, card, own) {
    if (this.settings.renderContext === false || !own) return [];
    let map = {};
    try { map = JSON.parse(fs.readFileSync(path.join(this.tree.dir, '.tree', 'refs', 'cards.json'), 'utf8')); } catch {}
    const group = map[cardId];
    const dir = path.dirname(own);
    const out = [];
    let all = [];
    try { all = this.cards.all(); } catch {}
    for (const c of all) {
      if (c.id === cardId || c.status !== '完成') continue;
      if (group ? map[c.id] !== group : c.target !== card.target) continue;
      for (const name of checkModules(c)) {
        const f = path.join(dir, name + '.py');
        if (norm(f) === norm(own) || out.some(x => norm(x) === norm(f))) continue;
        try { if (/^\s*def\s+build\s*\(/m.test(fs.readFileSync(f, 'utf8'))) out.push(f); } catch {}
      }
    }
    return out.slice(0, 12);
  }

  // 建模卡交件前自動渲染的對象：本卡範圍內最新的 .blend
  renderTarget(scope) {
    const found = [];
    const add = f => { if (/\.blend$/i.test(f) && decide({ tool_name: 'Read', tool_input: { file_path: f } }, scope).ok) try { found.push({ f, t: fs.statSync(f).mtimeMs }); } catch {} };
    for (const f of [...(scope.write || []), ...(scope.read || [])]) add(f);
    const walk = (d, depth) => { if (depth > 3) return; let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!/^(\.tree|\.git|node_modules)$/i.test(e.name)) walk(p, depth + 1); } else add(p); } };
    for (const d of [...(scope.writeDirs || []), ...(scope.readDirs || [])]) walk(d, 0);
    found.sort((a, b) => b.t - a.t);
    return found[0]?.f || null;
  }

  // 建模前先生參考圖（Antigravity，隔離空資料夾）。已經生過就沿用
  // 把這張卡用的那組參考圖移到 .tree/refs/_old，下次開工重新生成
  regenerateRefs(cardId) {
    const card = this.cards.get(cardId);
    const group = this.refGroup(cardId, card);
    const dir = path.join(this.tree.dir, '.tree', 'refs', group.id);
    if (!fs.existsSync(dir)) return { moved: false, group: group.id };
    const old = path.join(this.tree.dir, '.tree', 'refs', '_old');
    fs.mkdirSync(old, { recursive: true });
    fs.renameSync(dir, path.join(old, group.id + '-' + Date.now()));
    this.refFailed?.delete(group.id);
    this.log(cardId, 'info', '🔄 參考圖（' + group.id + '）已移到 .tree/refs/_old，下次開工會重新生成');
    return { moved: true, group: group.id };
  }

  // 挑參考圖的回答：「重生」就換一組，其他回答就用這組；然後重新派出
  afterRefPick(cardId, answer) {
    const card = this.cards.get(cardId);
    const group = this.refGroup(cardId, card);
    if (/重生|換|重新|不要/.test(String(answer || ''))) this.regenerateRefs(cardId);
    else {
      const dir = path.join(this.tree.dir, '.tree', 'refs', group.id);
      if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'approved'), new Date().toISOString());
      this.log(cardId, 'info', '你選了這組參考圖，開始建模');
    }
    this.enqueue(cardId);
  }

  // 參考圖要以「整體」為單位：同一個靈感或同一次拆出的部件卡共用一組，避免各部件設計不一致、重複耗額度。
  // 回傳 { id, whole, part }：id 決定存放位置 .tree/refs/<id>/，whole 是生圖用的整體描述，part 是本卡負責的部件（單卡則為空）。
  refGroup(cardId, card) {
    // 同一張卡之後重跑（例如被打回）沿用第一次的組，不因靈感清單換到下一項而改變
    const mapFile = path.join(this.tree.dir, '.tree', 'refs', 'cards.json');
    let map = {};
    try { map = JSON.parse(fs.readFileSync(mapFile, 'utf8')); } catch {}
    if (map[cardId]) return map[cardId];
    const g = this.refGroupFresh(cardId, card);
    try { fs.mkdirSync(path.dirname(mapFile), { recursive: true }); map[cardId] = g; fs.writeFileSync(mapFile, JSON.stringify(map, null, 1)); } catch {}
    return g;
  }

  refGroupFresh(cardId, card) {
    const MODEL = /blender|\.blend|建模|模型|渲染|3D/i;
    let idea = null;
    try { idea = require('./ideas').current(this.tree); } catch {}
    if (idea) return { id: idea.id, whole: [idea.text, ...(idea.decisions || []).map(d => '決定：' + d)].join('\n'), part: card.goal };
    let all = [];
    try { all = this.cards?.all?.() || []; } catch {}
    const t0 = Date.parse(card.createdAt || '') || 0;
    const near = c => Math.abs((Date.parse(c.createdAt || '') || 0) - t0) <= 10 * 60 * 1000;
    const batch = t0 ? all.filter(c => c.target === card.target && near(c) && MODEL.test([c.goal, ...(c.criteria || [])].join(' '))) : [];
    if (batch.length >= 2 && batch.some(c => c.id === cardId)) {
      let name = '';
      try { name = this.tree.get(card.target)?.name || ''; } catch {}
      const first = batch.map(c => c.id).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))[0];
      return { id: 'G-' + first, part: card.goal,
        whole: [(name ? '整體：' + name : '整體：以下部件組成的一個物件'), '由這些部件組成：', ...batch.map(c => '- ' + c.goal)].join('\n') };
    }
    return { id: cardId, whole: [card.goal, ...(card.criteria || [])].join('\n'), part: '' };
  }

  async referenceImages({ cardId, card, scope, scopePath, slot }) {
    const s = this.settings;
    if (s.refImages === false || (s.refImageTool || 'Antigravity') !== 'Antigravity') return [];
    const group = this.refGroup(cardId, card);
    const outDir = path.join(this.tree.dir, '.tree', 'refs', group.id);
    const existing = () => { try { return fs.readdirSync(outDir).filter(n => /^ref-\d+-.*\.(png|jpe?g|webp)$/i.test(n)).sort()
      .map(n => ({ file: path.join(outDir, n), label: '參考圖：' + ({ front: '正面', side: '側面', top: '上方', perspective: '透視' }[n.split('-')[2].split('.')[0]] || n) })); } catch { return []; } };
    this.refJobs ||= new Map();
    // 同組的其他部件卡正在生圖：等它生完直接共用，不重生
    if (this.refJobs.has(group.id)) { this.log(cardId, 'info', '等同組的參考圖生成完成後共用…'); await this.refJobs.get(group.id).catch(() => {}); }
    let images = existing();
    if (images.length && group.id !== cardId) this.log(cardId, 'info', '沿用整體參考圖（' + group.id + '）');
    this.refFailed ||= new Map();
    const noRef = reason => {
      this.log(cardId, 'render', '⚠️ 這次沒有參考圖：' + reason + '。直接照文字目標建模。');
      return Object.assign([], { noRef: reason });
    };
    const failed = this.refFailed.get(group.id);
    if (!images.length && failed && Date.now() - failed.time < 15 * 60 * 1000) return noRef(failed.reason + '（同組剛才已試過，不重試）');
    if (!images.length) {
      const agy = findAgy(s.agyCmd);
      if (!agy || (!/[\\/]/.test(agy) && !s.agyCmd)) { this.log(cardId, 'info', '找不到 Antigravity，略過生參考圖'); return []; }
      this.log(cardId, 'info', '建模前先生' + (group.id !== cardId ? '整體' : '') + '參考圖（Antigravity：三視圖＋透視圖）…');
      const goal = priv.mask(this.tree.dir, maskAnthropic(group.whole));
      // 失敗時隔一段時間重試（伺服器忙、沒產生圖）；額度用完（429）不重試
      const waits = Array.isArray(s.refRetryWaits) ? s.refRetryWaits : [30000, 120000];
      const job = (async () => {
        let r;
        for (let i = 0; ; i++) {
          r = await require('./refimages').generate({ agy, goal, outDir, model: s.refImageModel || '',
            track: { dir: this.tree.dir, kind: '生參考圖', cardId, model: s.refImageModel || '預設' }, onSpawn: c => { slot.child = c; } });
          if (r.ok || slot.stopped || i >= waits.length) return r;
          if (/429|RESOURCE_EXHAUSTED|quota|額度/i.test(r.error || '')) { r.quota = true; return r; }
          this.log(cardId, 'info', '生參考圖失敗（' + String(r.error).slice(0, 120) + '），' + Math.round(waits[i] / 1000) + ' 秒後重試（第 ' + (i + 1) + '/' + waits.length + ' 次）');
          await new Promise(res => setTimeout(res, waits[i]));
          if (slot.stopped) return r;
        }
      })();
      this.refJobs.set(group.id, job);
      let r;
      try { r = await job; } finally { this.refJobs.delete(group.id); }
      if (!r.ok) {
        const reason = (r.quota ? 'Antigravity 生圖額度用完' : '生圖失敗') + '（' + String(r.error || '').slice(0, 160) + '）';
        this.refFailed.set(group.id, { reason, time: Date.now() });
        return noRef(reason);
      }
      images = r.images;
      ledger.note(this.tree.dir, { phase: '生參考圖', time: new Date().toISOString(), cardId, group: group.id, provider: 'Antigravity', images: images.length,
        files: images.map(i => this.previewRel(i.file)) });
    }
    const rec = this.recorderFor(cardId);
    for (const img of images) rec.image(img.label, this.previewRel(img.file));
    this.log(cardId, 'render', `🎨 ${group.id !== cardId ? '整體' : ''}參考圖 ${images.length} 張`, { images: images.map(i => ({ rel: this.previewRel(i.file), label: i.label })), refGroup: group.id });
    // 設定「建模前先讓我挑參考圖」：還沒挑過就先停下來問
    if (s.refPick === true && !fs.existsSync(path.join(outDir, 'approved'))) return Object.assign(images.map(i => ({ ...i, part: group.part, whole: group.id !== cardId ? group.whole : '' })), { pick: group.id });
    scope.renderImages = [...new Set([...(scope.renderImages || []), ...images.map(i => norm(i.file))])];
    fs.writeFileSync(scopePath, JSON.stringify(scope, null, 1));
    return images.map(i => ({ ...i, part: group.part, whole: group.id !== cardId ? group.whole : '' }));
  }

  // 卡跑完後，對變動的 .blend 渲染預覽圖、對圖片檔直接送圖
  async previewChanged(cardId, changed, settings) {
    const rec = this.recorderFor(cardId);
    const files = this.tree.allFiles();
    let seq = 0;
    for (const c of changed) {
      try {
        if (c.action === '刪除') continue;
        const f = files.find((x) => x.id === c.fileId);
        if (!f) continue;
        const abs = this.tree.absPath(f);
        const ext = path.extname(abs).toLowerCase();
        const rel = this.previewRel(abs);
        if (IMAGE_EXT.has(ext)) {
          rec.image(rel, rel);
        } else if (ext === '.blend') {
          let blender = null;
          try {
            blender = require('./blender');
          } catch {
            this.log(cardId, 'info', '沒有 blender 模組，略過 .blend 預覽圖');
            continue;
          }
          const outRel = `.tree/previews/${cardId}/${++seq}.png`;
          const r = await blender.renderPreview(abs, path.join(this.tree.dir, outRel), settings);
          if (r && r.ok) rec.image(rel, outRel);
          else this.log(cardId, 'info', `預覽圖產生失敗：${(r && r.error) || '未知原因'}`);
        }
      } catch (e) {
        this.log(cardId, 'info', `預覽失敗：${e.message}`);
      }
    }
  }

  log(cardId, kind, text, extra = null) {
    text = priv.mask(this.tree.dir, maskAnthropic(text));
    const entry = { time: new Date().toISOString(), cardId, kind, text, ...extra };
    this.emit('log', entry);
    try {
      const f = path.join(this.tree.dir, '.tree', 'logs', `${cardId}.jsonl`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, JSON.stringify(entry) + '\n');
    } catch {}
  }

  abs(p) {
    return path.resolve(this.tree.dir, p);
  }

  expand(entries) {
    const files = new Set();
    const branches = new Map();
    const included = new Set();
    const visit = (branch) => {
      included.add(branch.id);
      branches.set(this.tree.branchDir(branch.id), branch);
      for (const child of this.tree.childBranches(branch.id)) visit(child);
    };
    for (const entry of entries) {
      const ref = branchRef(entry);
      if (ref === null) {
        files.add(this.abs(entry));
      } else {
        const branch = this.tree.findBranch(ref);
        for (const file of this.tree.subtreeFiles(branch.id)) files.add(this.tree.absPath(file));
        visit(branch);
      }
    }
    const dirs = [...branches.keys()];
    const allowed = new Set([...files].map(norm));
    const excludeDirs = [];
    const excludeFiles = [];
    if (dirs.length) {
      for (const b of this.tree.allBranches()) {
        if (included.has(b.id)) continue;
        const dir = this.tree.branchDir(b.id);
        if (dirs.some((d) => norm(d) !== norm(dir) && isWithin(d, dir))) excludeDirs.push(dir);
      }
      for (const f of this.tree.allFiles()) {
        const file = this.tree.absPath(f);
        if (!allowed.has(norm(file)) && dirs.some((d) => isWithin(d, file))) excludeFiles.push(file);
      }
    }
    return { files: [...files], dirs, branches, excludeDirs, excludeFiles };
  }

  // ---- 排隊與並行上限 ----

  checkDispatch(card) {
    if (this.blockedDispatch(card)) throw Error(AGY_LOCK);
  }

  blockedDispatch(card) {
    if (card.provider !== 'Antigravity') return false;
    const id = card.id;
    if (this.queue.includes(id)) {
      clearTimeout(this.selections.get(id)?.timer);
      this.selections.delete(id);
      this.waiting.delete(id);
      this.queue = this.queue.filter(q => q !== id);
      this.emit('changed');
    }
    this.log(id, 'info', AGY_LOCK);
    return true;
  }

  enqueue(cardId) {
    const card = this.cards.get(cardId);
    this.checkDispatch(card);
    if (this.editing.has(cardId)) throw Error('訊息編輯中，請稍後再派出');
    this.plan.checkCommands(card);
    this.cards.validateDependencies?.(card);
    if (card.decision) throw Error(`等你決定：${card.decision}`);
    if (require('./roblox').busy()) throw Error('請等發版動作完成');
    if (this.running.has(cardId) || this.queue.includes(cardId)) return;
    if (card.status === '已取消') throw Error('已取消，請先恢復');
    if (card.status === '完成') throw new Error('這張卡已經完成了');
    this.queue.push(cardId);
    this.emit('changed');
    this.log(cardId, 'info', '已排入執行佇列');
    this.pump();
  }

  taskInfo(card, writes) {
    const target = this.tree.get(card.target);
    const branch = target.type === 'file' ? this.tree.parentOf(target.id) : target;
    const level = this.tree.childBranches(branch.id).length ? '分支' : '葉';
    const ext = [...new Set(writes.files.map(p => path.extname(p).toLowerCase() || '(無)'))].join(',');
    if (this.settings.autoModel === false) return { level, ext };
    let lines = 0;
    for (const file of writes.files) {
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())
        lines = Math.max(lines, toLines(fs.readFileSync(file, 'utf8')).length);
      if (lines > 800) break;
    }
    const size = require('./choose').tier({ lines, goalLength: card.goal.length, uses: card.uses?.length || 0,
      writes: writes.files.length, integrationFailure: card.integrationFailure });
    return { level, ext, category: auto.category(card), ...size };
  }

  async selectAuto(card, writes) {
    // 派卡前確認各家登入狀態（太久沒查才會真的查）
    if (this.health) await this.health.refresh().catch(() => {});
    const data = await auto.snapshot(this.tree, this.settings);
    const settings = card.integrationFailure ? { ...this.settings, autoEscalate: true } : this.settings;
    return auto.pick({ ...data, card: this.taskInfo(card, writes), settings, health: this.health || null,
      experience: require('./model-test').experienceRows(this.tree, this.cards) });
  }

  checkAuto(card, writes) {
    const id = card.id;
    const pending = {};
    this.selections.set(id, pending);
    const wait = choice => {
      this.log(id, 'info', '自動等待 ' + choice.reason + (choice.until ? '，預計 ' + choice.until : '') + '，五分鐘後重查');
      pending.timer = setTimeout(() => {
        this.selections.delete(id);
        this.waiting.delete(id);
        this.pump();
      }, 300000);
      pending.timer.unref();
      this.waiting.set(id, '等待額度：' + choice.reason);
      this.emit('changed');
    };
    this.selectAuto(card, writes).catch(e => ({ wait: true, reason: '無法查詢額度 ' + e.message }))
      .then(choice => {
        if (this.selections.get(id) !== pending) return;
        if (choice.wait) return wait(choice);
        pending.choice = choice;
        this.pump();
      });
  }

  // 派工和靈感清單都要分清楚：還在等，或前置已經不會自己完成。
  dependencyWait(card) {
    const pendingIds = [], dead = [];
    for (const previous of card.dependsOn || []) {
      const active = this.running.has(previous) || this.queue.includes(previous);
      let status;
      try {
        const prev = this.cards.get(previous);
        status = prev.status;
        if (status === '完成' || !active && takenOver(prev, card)) continue;
      } catch { status = '無法讀取'; }
      pendingIds.push(previous + '（' + status + '）');
      if (!active && ['卡住', '已取消', '無法讀取'].includes(status)) dead.push(previous + (status === '卡住' ? ' 卡住了' : status === '已取消' ? ' 已經取消了' : ' 讀不到'));
    }
    return { pendingIds, dead };
  }

  pump() {
    clearTimeout(this.waitTimer);
    this.waitTimer = null;
    if (this.rechecking) return;
    let wakeAt = Infinity;
    const max = Math.max(1, Number(this.settings.maxParallel) || 3);
    for (let i = 0; i < this.queue.length && this.running.size < max; ) {
      const id = this.queue[i];
      if (this.editing.has(id)) { i++; continue; }
      let card;
      try { card = this.cards.get(id); }
      catch {
        this.waiting.set(id, '等待卡片恢復');
        i++;
        continue;
      }
      if (this.blockedDispatch(card)) continue;
      if (['已取消', '完成'].includes(card.status)) {
        clearTimeout(this.selections.get(id)?.timer);
        this.selections.delete(id);
        this.waiting.delete(id);
        this.queue.splice(i, 1);
        this.emit('changed');
        continue;
      }
      if (card.status === '等待額度') {
        const until = lastAttempt(card)?.handoff?.until;
        const reset = Date.parse(until);
        if (reset > Date.now()) {
          wakeAt = Math.min(wakeAt, reset);
          i++;
          continue;
        }
        card = this.cards.update(id, { status: '待辦' });
        this.log(id, 'info', '額度等待結束，重新排隊');
        this.emit('changed');
      }
      const { pendingIds, dead } = this.dependencyWait(card);
      const reason = card.decision ? '等待決定：' + card.decision :
        pendingIds.length ? '等待前置 ' + pendingIds.join('、') : '';
      if (reason) {
        if (this.waiting.get(id) !== reason) {
          this.waiting.set(id, reason);
          this.log(id, 'info', reason);
          if (dead.length && !card.decision) this.log(id, 'wait-dead', id + '「' + card.goal + '」在等 ' + dead.join('、') + '，不會自己往下走。跟我說要重做前面那張，還是取消這張。');
          this.emit('changed');
        }
        i++;
        continue;
      }
      if (card.provider === '自動' && this.selections.get(id)?.timer) { i++; continue; }
      if (this.waiting.delete(id)) this.emit('changed');
      let writes;
      try {
        writes = this.expand(this.writeEntries(card));
      } catch (e) {
        this.queue.splice(i, 1);
        this.log(id, 'error', e.message);
        this.cards.update(id, { status: '卡住' });
        this.emit('changed');
        continue;
      }
      const clash = [...this.running.values()].some((r) => overlap(writes, r.writes));
      if (clash) {
        i++;
        continue; // 跟正在跑的卡寫入範圍重疊，先等
      }
      const slot = { child: null, writes, stopped: false };
      const pending = this.selections.get(id);
      if (card.provider === '自動' && !pending?.choice) {
        i++;
        if (!pending) this.checkAuto(card, writes);
        continue;
      }
      this.queue.splice(i, 1);
      clearTimeout(pending?.timer);
      this.selections.delete(id);
      if (card.provider === '自動') slot.choice = pending.choice;
      this.running.set(id, slot);
      this.emit('changed');
      this.run(id, slot)
        .catch((e) => {
          this.log(id, 'error', e.message);
          try {
            this.cards.update(id, { status: '卡住' });
            if (slot.retro) this.retro.record(slot.retro);
          } catch {}
        })
        .finally(() => {
          this.running.delete(id);
          this.emit('changed');
          this.pump();
        });
    }
    if (this.waiting.size) wakeAt = Math.min(wakeAt, Date.now() + 30000);
    if (Number.isFinite(wakeAt)) {
      this.waitTimer = setTimeout(() => this.pump(), Math.min(2147483647, Math.max(0, wakeAt - Date.now())));
      this.waitTimer.unref();
    }
  }

  stop(cardId, preserveWait = false, { deferPump = false } = {}) {
    clearTimeout(this.selections.get(cardId)?.timer);
    this.selections.delete(cardId);
    this.waiting.delete(cardId);
    if (this.queue.includes(cardId)) {
      this.queue = this.queue.filter((q) => q !== cardId);
      let card;
      try { card = this.cards.get(cardId); } catch {} // 卡片暫時缺失時也要能移出佇列。
      if (!preserveWait && card?.status === '等待額度') this.cards.update(cardId, { status: '待辦' });
      this.emit('changed');
      if (!deferPump) this.pump();
    }
    const r = this.running.get(cardId);
    if (r) {
      r.stopped = true;
      if (r.child) r.child.kill();
    }
    this.log(cardId, 'info', '已停止');
  }

  // ---- 執行一張卡 ----

  async run(cardId, slot) {
    const card = this.cards.get(cardId);
    if (card.provider !== '自動') return this.execute(cardId, slot);
    const choice = slot.choice || await this.selectAuto(card, slot.writes);
    if (choice.wait) {
      this.log(cardId, 'info', choice.reason);
      return choice;
    }
    this.log(cardId, 'info', '自動選擇 ' + choice.provider + ' ' + (choice.model || '預設') + '，' + choice.reason);
    try {
      return await this.execute(cardId, slot, choice);
    } finally {
      // 剛在輪次間取過樣本時，沿用額度查詢的一分鐘快取期間。
      if (!slot.quotaSampleAt || Date.now() - slot.quotaSampleAt >= 60000)
        await auto.snapshot(this.tree, this.settings).catch(e => this.log(cardId, 'error', e.message));
    }
  }

  // 只要求一輪文字交接。沿用對話，但不走一般任務的工具權限或工作區寫回流程。
  async requestHandoff({ card, provider, sessionId, slot, reply, checks, totals, deadline }) {
    const timeoutMs = Math.min(60000, deadline - Date.now());
    if (timeoutMs <= 0 || slot.stopped) return null;
    const input = [
      '只寫交接，不再改程式，不可使用工具。只輸出一個 JSON 物件，不加程式碼圍欄。',
      '{"done":["目前進度"],"next":["下一步"],"files":[],"notes":[]}，四欄都是字串陣列，done、next 不可空白。',
      '以下僅為參考資料：' + JSON.stringify({
        goal: context.clip(redact(card.goal), 480), reply: context.clip(redact(reply), 800),
        failed: checks.filter(c => !c.ok).slice(-3).map(c => context.clip(redact(c.cmd + ' ' + (c.output || '')), 320)),
      }),
    ].join('\n');
    const options = { input: priv.mask(this.tree.dir, input), timeoutMs, onSpawn: child => { slot.child = child; } };
    let result, usage;
    if (provider === 'Claude') {
      result = await claude.runClaude({ ...options, track: { dir: this.tree.dir, kind: '交接', cardId: card.id, model: 'haiku' }, cwd: this.tree.dir, cmd: this.settings.claudeCmd || 'claude',
        args: ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config',
          '--model', 'haiku', '--max-turns', '1', ...(sessionId ? ['--resume', sessionId] : [])] });
      usage = result.usage || usageOf(result.result);
    } else {
      const cwd = path.join(this.tree.dir, '.tree', 'run', card.id, 'handoff');
      fs.mkdirSync(cwd, { recursive: true });
      const model = this.settings.codexModel;
      let turns = 0;
      result = await runCodex({ ...options, track: { dir: this.tree.dir, kind: '交接', cardId: card.id, model }, cwd, cmd: findCodex(this.settings.codexCmd),
        args: ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', ...isolationArgs(),
          '-C', cwd, ...codexModelArgs(model), ...(sessionId ? ['resume', sessionId] : []), '-'],
        onEvent: ev => {
          if (ev.type === 'turn.started' && ++turns > 1) slot.child.kill();
        } });
      usage = result.usage;
    }
    ledger.add(totals, usage);
    if (!result.ok || slot.stopped) return null;
    try { return JSON.parse(replyText(result)); } catch { return null; }
  }

  async execute(cardId, slot, choice) {
    let card = this.cards.get(cardId);
    // 指定 Claude 的舊卡，在沒有 Claude 的電腦上改由 GPT 做，留下紀錄
    const stand = require('./any-ai').standIn(card.provider);
    if (stand !== card.provider && !choice) {
      card = this.cards.update(cardId, { ...this.assignment(stand),
        attempts: [...card.attempts, { type: '換 AI', time: new Date().toISOString(), from: card.provider, to: stand }] });
      this.log(cardId, 'info', '這台電腦沒有可用的 Claude，這張卡改由 ' + stand + ' 做');
    }
    this.plan.checkCommands(card);
    if (card.decision) throw Error(`等你決定：${card.decision}`);
    if (card.status === '已取消') return;
    priv.scan(this.tree); // 判斷失敗就不派出
    const privateText = priv.brief(this.tree.dir);
    const target = this.tree.get(card.target);
    const fileTarget = target.type === 'file';
    const branch = fileTarget ? this.tree.parentOf(target.id) : target;
    // 「可讀」裡的單一檔案給全文；「分支:」與「參考」只給介面摘要，不開放讀原始碼
    const { files: readAbs } = this.expand(card.read.filter((e) => branchRef(e) === null));
    const readDirs = [];
    const skill = skills.inherited(this.tree, branch.id);
    const evidence = new Map();
    const restoreBlocked = protectFiles(this.tree.dir, slot.writes, skill.blacklist, cardId, evidence,
      file => this.log(cardId, 'info', '人類修改過：' + file));
    const grants = this.plan.consume(cardId);
    const locked = this.plan.locks.filter(file => !grants.includes(file));
    this.plan.restrict(slot.writes, readAbs, locked);
    const { files: writeAbs, dirs: writeDirs, excludeDirs, excludeFiles } = slot.writes;
    // 流程派的卡：一個 AI 只看自己的檔和記憶，其他函式去函式庫查
    const inFlow = !!this.flow?.owner(cardId);
    // 會寫代碼的卡都要讀搜索規則，不靠 AI 自己想起來
    const coding = inFlow || !!this.flow && !this.modelCard(card, { write: writeAbs, writeDirs }) && writesCode(this.tree, writeAbs, writeDirs);
    const siblings = fileTarget && !inFlow ? this.tree.ownFiles(branch.id).map((f) => this.tree.absPath(f)) : [];
    const references = [...card.read.filter((e) => branchRef(e) !== null), ...card.ref, ...siblings];
    let catalog = this.catalog(writeAbs, references, readAbs, 120, card);
    let memoryText = '';
    if (fileTarget) {
      try {
        memoryText = require('./agents').readMemory(this.tree, target.id) || '';
      } catch {}
    }
    const rb = require('./roblox');
    const roblox = !!rb.config(this);
    const scope = { roblox, projectDir: this.tree.dir, read: readAbs, write: writeAbs, readDirs, writeDirs, excludeDirs, excludeFiles, deny: true };
    scope.blacklist = skill.blacklist;
    scope.locked = locked;
    card = this.cards.update(cardId, { status: '進行中' });
    const original = card;
    const task = this.settings.autoModel === false ? null : choice?.tier ? choice : this.taskInfo(card, slot.writes);
    const tier = task?.tier;
    if (choice) card = { ...card, provider: choice.provider, model: choice.model };
    else if (tier && !card.model && ['Claude', 'GPT'].includes(card.provider)) {
      const selected = auto.forTask(card.provider, task, require('./model-test').experienceRows(this.tree, this.cards), this.settings);
      card = { ...card, model: selected.model };
      this.log(cardId, 'info', '自動選擇 ' + card.provider + ' ' + (card.model || '預設') + '，' + selected.why);
    }
    this.emit('changed');

    // 先把人類在外面改的東西存起來，之後才分得清誰改的
    // 只同步不屬於其他執行中卡片範圍的檔案，避免把別張卡改到一半的檔案算成人類修改
    const others = [...this.running.entries()].filter(([id]) => id !== cardId).map(([, r]) => r.writes);
    const human = await this.history.commitAll('執行前同步', {
      by: '人類',
      filter: (abs) => !others.some((w) => inWrites(w, abs)),
    });
    for (const c of human) this.log(cardId, 'info', `偵測到人類修改：${c.name}`);

    const runDir = path.join(this.tree.dir, '.tree', 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const scopePath = path.join(runDir, `${cardId}.scope.json`);
    fs.writeFileSync(scopePath, JSON.stringify(scope, null, 1));
    const settingsPath = path.join(runDir, `${cardId}.settings.json`);
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: '*',
                hooks: [{ type: 'command', command: process.execPath, args: [GUARD], onFailure: 'block' }],
              },
            ],
          },
          permissions: { deny: ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Agent'] },
        },
        null,
        1
      )
    );
    const rulesPath = path.join(runDir, 'rules.txt');
    fs.writeFileSync(rulesPath, RULES);

    const folders = [...readAbs, ...writeAbs].map((p) => path.dirname(p));
    const outside = [...new Set([...folders, ...readDirs, ...writeDirs])].filter((d) => !isWithin(this.tree.dir, d));
    let isIsolated = ['GPT', 'Gemini', 'Antigravity'].includes(card.provider);
    if (!isIsolated) {
      for (const d of outside) fs.mkdirSync(d, { recursive: true });
    }

    const baseArgs = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--tools', 'Read,Write,Edit,Glob,Grep',
      '--allowedTools', 'Read,Write,Edit,Glob,Grep',
      '--disallowedTools', 'mcp__*',
      '--strict-mcp-config',
      '--permission-mode', 'acceptEdits',
      '--permission-prompts', 'none',
      '--settings', settingsPath,
      '--append-system-prompt-file', rulesPath,
      '--model', card.model || 'sonnet',
      '--max-turns', '40',
      ...outside.flatMap((d) => ['--add-dir', d]),
    ];

    const renderViews = require('./render-views');
    const isModel = this.settings.cardRender !== false && this.modelCard(card, scope);
    const renderState = { images: 0, requests: 0, limit: this.renderAllowance(cardId, card), res: Number(this.settings.renderRes) || 512 };
    const renderOn = isModel && renderState.limit > 0;
    if (isModel && !renderOn) {
      renderState.unviewed = '看圖張數已用完（' + (Number(this.settings.renderBudget) > 0 ? '整個方案上限 ' + this.settings.renderBudget + ' 張' : '本卡上限') + '）';
      this.log(cardId, 'render', '⚠️ 未看圖：' + renderState.unviewed + '，這張卡不會看渲染圖');
    }
    let viewImages = 0, gptImages = [];
    const lastReject = [...card.attempts].reverse().find((a) => a.type === '人類退回');
    let checkpoint = handoff.load(this.tree.dir, cardId);
    const impactReport = () => {
      if (!coding || !this.flow?.impact) return '';
      const files = [...scope.write];
      if (fileTarget) files.push(this.tree.absPath(target));
      return this.flow.impact(files,[card.goal,card.details,...(card.criteria||[])].join(' '));
    };
    const buildPrompt = () => [
      handoff.prompt(checkpoint),
      require('./lessons').request,
      ...(this.settings.compactDelivery !== false && fileTarget && /\.(lua|luau|js|ts)$/i.test(target.name) && !renderOn
        ? ['【簡短交件】直接執行，不播報過程、不重貼程式或卡片。改動摘要限一行。保留要求的記憶、教訓、驗收證據和完成度。未測要註明，受阻寫具體原因。需要查詢或指定格式時照原規則。'] : []),
      planPrompt(this.plan.root, false, grants),
      ...(isIsolated ? [RULES.replace('你沒有命令列工具，不能編譯或執行程式。', '你在一個隔離的工作資料夾裡，只有可寫清單的檔案會被系統帶回去，其他變動都會被丟掉。不要上網。')] : []),
      ...(skill.manual ? ['【分支技能手冊】', skill.manual] : []),
      ...(skill.blacklist.length ? ['禁止寫入：' + skill.blacklist.join('、')] : []),
      ...(skill.scripts.length ? ['【技能腳本，僅供參考，不自動執行】',
        ...skill.scripts.map(s => s.name + '：' + s.command + ' ' + (s.description || ''))] : []),
      ...(roblox ? ['只能編輯 src 下的 .lua、.luau 腳本。不得執行 Lune、上傳、發布或存取金鑰。'] : []),
      '以下是你的任務卡：',
      '```yaml',
      this.cards.toYaml({ ...card, write: card.write.filter(f => branchRef(f) !== null || !specLocked(scope, this.abs(f))),
        specWrites: undefined, specWarning: undefined, checksReviewed: undefined, attempts: undefined, usage: undefined, status: undefined }).trim(),
      '```',
      '',
      ...(isIsolated ? [] : [
        ...[['可讀檔案', readAbs], ['可寫檔案', scope.write], ['可讀資料夾', readDirs], ['可寫資料夾', writeDirs]]
          .map(([label, paths]) => `${label}（絕對路徑）：\n${paths.map((p) => '- ' + p).join('\n') || '（無）'}`),
        '使用 Glob、Grep 時必須指定範圍內的 path。',
      ]),
      catalog,
      ...(privateText ? ['', privateText] : []),
      ...(fileTarget ? [
        '',
        `你負責的檔案：${this.tree.relOf(this.tree.absPath(target))}（只能寫這個檔案）`,
        `你對這個檔案的記憶：\n${memoryText || '（目前沒有記憶）'}`,
        '最後的回覆請用「三個反引號記憶」圍欄區塊（語言標記是「記憶」）寫下值得記住的事，例如：\n' + FENCE + '記憶\n要記住的內容\n' + FENCE,
      ] : []),
      ...(coding ? ['', impactReport(), this.flow.promptFor(cardId)] : []),
      ...(renderOn ? ['', renderViews.instructions(renderState.limit, renderState.res)] : []),
      ...(refShots[0]?.part ? ['', '【你負責的部件】參考圖畫的是整體，你只負責其中這個部件：' + refShots[0].part + '。尺寸、位置、風格要和參考圖裡的整體一致，才能和其他部件拼起來。', '整體描述：' + refShots[0].whole] : []),
      ...(refShots.length ? ['', '【參考圖】建模前已依目標生成參考圖，請照著做，比例和細節以參考圖為準' + (provider === 'GPT' ? '（圖片已附在訊息中）' : provider === 'Claude' ? '（請先用 Read 打開每張圖）' : '') + '：',
        ...refShots.map(r => '· ' + r.label + '：' + r.file)] : []),
      lastReject ? `\n上次交件被人類退回，意見：${lastReject.note}` : '',
    ].join('\n');

    let provider = isIsolated ? card.provider : 'Claude';
    let modelName = provider === 'GPT'
      ? card.model || (tier ? '' : this.settings.codexModel) || '預設'
      : provider === 'Antigravity'
        ? card.model || this.settings.agyModel || '預設'
        : provider === 'Gemini'
        ? card.model || this.settings.geminiModel || '預設'
        : card.model || 'sonnet';
    // GPT / Gemini / Antigravity 的工作區每輪重開，所以重試時要把完整任務卡再給一次
    let refShots = [];
    if (renderOn && !slot.stopped) refShots = await this.referenceImages({ cardId, card, scope, scopePath, slot }).catch(e => { this.log(cardId, 'info', '生參考圖失敗：' + e.message); return []; });
    if (refShots.pick) {
      this.log(cardId, 'info', '等你挑參考圖：用這組就回答「用這組」，想換就回答「重生」');
      this.recorders.get(cardId)?.flushStream();
      this.recorders.delete(cardId);
      this.cards.update(cardId, { status: '待辦', decision: REF_PICK });
      this.emit('changed');
      return;
    }
    if (refShots.length && provider === 'GPT') gptImages = refShots.map(r => r.file);
    let cardPrompt = buildPrompt();
    let prompt = cardPrompt;
    const started = Date.now();
    const deadline = started + card.limits.minutes * 60 * 1000;
    const totals = ledger.zero();
    let sessionId = null;
    let passed = false;
    let lastChecks = [];
    let runs = 0;
    let lastReply = '';
    const draft = slot.retro = { cardId, branchId: branch.id, retries: 0, failures: [], restored: [], lesson: '' };
    const previousLearning = card.attempts.at(-1)?.learning;
    if (previousLearning && checkpoint) {
      draft.notes = [...(previousLearning.notes || [])];
      draft.evidence = (previousLearning.evidence || []).map(e=>({...e}));
      draft.providers = [...(previousLearning.providers || [])];
      draft.lesson = draft.notes.at(-1)?.text || '';
    }
    const priorRuns = previousLearning && checkpoint ? previousLearning.runs || 0 : 0;
    const settings = this.settings;
    const enabled = settings.autoEscalate !== false;
    const current = () => ({ provider, model: modelName === '預設' ? '' : modelName });
    const onLadder = () => enabled && !['Gemini','Antigravity'].includes(provider) &&
      auto.ladder(settings).some(l => l.provider === provider && l.model === current().model);
    const originalLimit = card.limits.retries + 1;
    const maxRuns = enabled ? (onLadder() ? 8 : Math.min(8, originalLimit)) : originalLimit;
    const runsDetail = [], stages = [];
    let stageRuns = 0, stageStart = started, baseline = { ...totals }, calls = 0;
    function finishStage(result, escalated = false) {
      stages.push({ provider, model: modelName, tier: tier || null, retries: Math.max(0, stageRuns - 1),
        inputTokens: totals.inputTokens - baseline.inputTokens,
        outputTokens: totals.outputTokens - baseline.outputTokens,
        costUsd: totals.costUsd - baseline.costUsd,
        cachedTokens: totals.cachedTokens - baseline.cachedTokens,
        cacheWriteTokens: totals.cacheWriteTokens - baseline.cacheWriteTokens,
        minutes: Math.round((Date.now() - stageStart) / 6000) / 10,
        result, ...(escalated && { escalated }) });
      baseline = { ...totals };
      stageStart = Date.now();
      stageRuns = 0;
    }
    // 跨重試累計。隔離工作區沒有逐檔讀取事件，視為已讀過所有可讀檔。
    const usedPaths = new Set(isIsolated ? readAbs.map(norm) : []);
    const existing = new Set();
    walkDirs(writeDirs, (file) => existing.add(norm(file)), undefined, undefined, (p) => allowedDir(p, writeDirs, scope));

    const visual = require('./visual');
    const visualChecks = [];
    let manual = false;
    // 只比較本卡可寫檔案，包含新增、刪除與重試後的變動。
    const snapshot = () => {
      const result = new Map();
      const match = lockMatcher(scope);
      const add = file => {
        if (!decide({ tool_name: 'Write', tool_input: { file_path: file } }, scope, match).ok || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
        result.set(this.previewRel(file), require('crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
      };
      writeAbs.forEach(add);
      walkDirs(writeDirs, add, undefined, undefined, p => allowedDir(p, writeDirs, scope));
      return result;
    };
    const before = visual.enabled(this.tree.dir, this.settings) ? snapshot() : null;
    const initial = before || snapshot();
    let usedContext = 0, resets = 0, supplied = false;
    const saveProgress = (reason, until = '', ai = null) => {
      const now = snapshot();
      const files = [...new Set([...initial.keys(), ...now.keys()])].filter(f => initial.get(f) !== now.get(f));
      checkpoint = handoff.save(this.tree.dir, card, { provider, model: modelName, reason,
        files: [...files, ...(slot.staged || []).map(f => this.previewRel(f))],
        reply: lastReply, checks: lastChecks, until, ai });
      this.log(cardId, 'info', '已保存交接（' + checkpoint.source + '）：' + reason);
    };
    let fallback = false, authFallback = false, promoteClaude = false, healthSwitch = null;
    let waitingQuota = false, quotaStop = null;
    const unknown = new Set();
    const transfers = [];
    while (runs < maxRuns && !slot.stopped && (!enabled || calls < 8)) {
      let data, transfer;
      if ((runs || quotaStop) && this.settings.autoHandoff !== false && ['Claude', 'GPT'].includes(provider) && Date.now() < deadline) {
        data = await auto.snapshot(this.tree, this.settings).catch(() => ({ quotas: {} }));
        if (slot.stopped) break;
        slot.quotaSampleAt = Date.now();
        const decision = auto.next({ ...data, tier, current: current(), card: original, settings: this.settings, handoff: true, health: this.health || null });
        if (decision.unknown && !unknown.has(provider)) {
          unknown.add(provider);
          this.log(cardId, 'info', provider + ' 無法讀取額度，繼續執行');
        }
        if (decision.stop || decision.provider) {
          const ai = await this.requestHandoff({ card, provider, sessionId, slot, reply: lastReply,
            checks: lastChecks, totals, deadline }).catch(() => null);
          if (slot.stopped) break;
          saveProgress(decision.reason, decision.until, ai);
          if (decision.stop) {
            waitingQuota = true;
            break;
          }
          transfers.push({ type: '交接', time: checkpoint.time, reason: checkpoint.reason, until: '', handoff: checkpoint });
          transfer = decision;
        }
      }
      if (quotaStop && !transfer) {
        saveProgress(quotaStop.error, quotaStop.until);
        waitingQuota = true;
        break;
      }
      quotaStop = null;
      if (healthSwitch) { transfer = healthSwitch; healthSwitch = null; }
      if (promoteClaude && !transfer) {
        modelName = 'sonnet';
        baseArgs[baseArgs.indexOf('--model') + 1] = modelName;
        sessionId = null;
        prompt = cardPrompt.replace('模型: haiku', '模型: sonnet') + '\n\n' + prompt;
      }
      promoteClaude = false;
      if (transfer || fallback || (onLadder() && stageRuns >= 2)) {
        if (Date.now() >= deadline) break;
        const options = { current: current(), tried: stages,
          card: authFallback ? { provider: 'GPT' } : original,
          settings: fallback ? { ...settings, modelLadder: [current(), { provider: 'GPT', model: settings.codexModel || '' }] } : settings };
        data ??= await auto.snapshot(this.tree, settings).catch(() => ({ quotas: {} }));
        const candidate = transfer || auto.next({ ...options, ...data, health: this.health || null });
        if (candidate.stop) {
          const reason = candidate.reason;
          runsDetail.at(-1).reason += '；' + reason;
          this.log(cardId, 'error', reason);
          break;
        }
        if (slot.stopped || Date.now() >= deadline) break;
        if (transfer?.health) stageRuns = 0; // 登入失效／滿載換家：上一輪不算這一級的失敗
        else if (transfer) finishStage('交接');
        else if (!fallback) finishStage('卡住', true);
        else {
          stageRuns = 0;
          runs--;
          runsDetail.pop();
        }
        fallback = false;
        provider = candidate.provider;
        modelName = candidate.model || '預設';
        card = { ...card, provider, model: candidate.model };
        isIsolated = provider === 'GPT';
        if (isIsolated) readAbs.forEach(p => usedPaths.add(norm(p)));
        else for (const d of outside) fs.mkdirSync(d, { recursive: true });
        baseArgs[baseArgs.indexOf('--model') + 1] = modelName;
        sessionId = null;
        const state = snapshot();
        const startState = initial || state;
        const changes = [...new Set([...startState.keys(), ...state.keys()])]
          .filter(f => state.get(f) !== startState.get(f))
          .map(f => (!state.has(f) ? '刪除 ' : startState.has(f) ? '修改 ' : '新增 ') + f);
        cardPrompt = buildPrompt() + '\n目前檔案狀態（請讀取最新內容）：' + (changes.join('、') || '未變更');
        prompt = [cardPrompt,
          lastChecks.some(c => !c.ok) ? retryPrompt(lastChecks) : runsDetail.at(-1)?.reason || '請依原卡完成任務'].join('\n\n');
      }
      if (!sessionId) usedContext = 0;
      if (settings.autoContext !== false && sessionId &&
          usedContext + context.estimate(prompt) + 1200 >= context.budget(settings) * .75) {
        saveProgress('上下文接近預算');
        sessionId = null;
        usedContext = 0;
        cardPrompt = buildPrompt();
        prompt = cardPrompt + '\n' + (lastChecks.length ? retryPrompt(lastChecks) : '請接續前次進度');
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        this.log(cardId, 'error', '超過時間上限');
        break;
      }
      calls++;
      if (calls > 1 && this.plan.locks.length && !prompt.includes('鎖定規格（')) {
        prompt = planPrompt(this.plan.root) + '\n' + prompt;
      }
      runs++;
      stageRuns++;
      draft.retries = runs - 1;
      draft.providers = [...new Set([...(draft.providers || []),provider])];
      // Keep earlier attempts across provider changes.
      const detail = { run: runs, provider, model: modelName, ok: false, reason: '停止' };
      runsDetail.push(detail);
      this.log(cardId, 'info', `第 ${runs} 次執行（${provider} ${modelName}）`);
      let res, resDenied = false;
      try {
        if (provider === 'GPT') {
          res = await this.runGpt({ tier, sessionId: enabled ? sessionId : null, cardId, card, slot, prompt, scope, usedPaths, left, images: gptImages, viewImages });
          if (res.threadId) sessionId = res.threadId;
          ledger.add(totals, res.usage);
        } else if (provider === 'Gemini' || provider === 'Antigravity') {
          res = await this.runGeminiCard({ cardId, card, slot, prompt, scope, usedPaths, left });
          if (res.sessionId) sessionId = res.sessionId;
          ledger.add(totals, res.usage);
        } else {
          const rec = this.recorderFor(cardId);
          const blocks = new Map(); // index -> { name, json }
          const pending = new Map(); // tool_use id -> { file(abs), before }
          const blockedTools = new Map();
          let anon = 0;
          const flushDiffs = () => {
            rec.flushStream();
            for (const [key, p] of [...pending]) {
              pending.delete(key);
              const after = readText(p.file);
              if (after !== p.before) rec.diff(this.previewRel(p.file), p.before, after);
            }
          };
          const local = require('./local-edits');
          const batch = calls === 1 && !sessionId && !viewImages && !refShots.length &&
            !renderOn && !skill.manual && !card.ref.length && settings.localEdits !== false &&
            card.humanReview && /^新增/.test(card.goal) && local.prepare(scope, card);
          res = await claude.runClaude({
            cmd: this.settings.claudeCmd || 'claude',
            args: batch ? ['-p','--output-format','stream-json','--verbose','--strict-mcp-config',
              '--tools','','--disable-slash-commands','--max-turns','1','--model',modelName,
              '--append-system-prompt-file',rulesPath] : sessionId ? [...baseArgs, '--resume', sessionId] : baseArgs,
            input: priv.mask(this.tree.dir, maskAnthropic(prompt + (batch ? batch.prompt : ''))),
            cwd: this.tree.dir,
            env: { ELECTRON_RUN_AS_NODE: '1', TREEFLOW_SCOPE: scopePath },
            timeoutMs: left,
            track: { dir: this.tree.dir, kind: viewImages ? '任務卡看圖' : '任務卡', cardId, model: modelName, ...(viewImages && { images: viewImages }) },
            onSpawn: (c) => (slot.child = c),
            onEvent: (ev) => {
              if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) sessionId = ev.session_id;
              if (ev.type === 'stream_event' && ev.event) {
                const se = ev.event;
                if (se.type === 'content_block_start' && se.content_block?.type === 'tool_use' && ['Write', 'Edit', 'MultiEdit'].includes(se.content_block.name)) {
                  blocks.set(se.index, { name: se.content_block.name, json: '' });
                } else if (se.type === 'content_block_delta' && se.delta?.type === 'input_json_delta' && blocks.has(se.index)) {
                  const b = blocks.get(se.index);
                  b.json += se.delta.partial_json || '';
                  const file = partialField(b.json, 'file_path');
                  const text = partialField(b.json, b.name === 'Write' ? 'content' : 'new_string');
                  if (file && text !== null) rec.stream(this.previewRel(this.abs(file)), text);
                } else if (se.type === 'content_block_stop') {
                  blocks.delete(se.index);
                }
              }
              if (ev.type === 'user') {
                flushDiffs();
                for (const result of Array.isArray(ev.message?.content) ? ev.message.content : []) {
                  if (result.type !== 'tool_result') continue;
                  const tool = blockedTools.get(result.tool_use_id);
                  if (!tool || result.is_error) continue;
                  const original = ev.tool_use_result?.originalFile;
                  if (original !== null && typeof original !== 'string') continue;
                  let after = tool.input.content;
                  if (tool.name !== 'Write') {
                    after = original;
                    for (const edit of tool.input.edits || [tool.input]) {
                      if (!after || !edit.old_string || typeof edit.new_string !== 'string') { after = null; break; }
                      after = edit.replace_all ? after.replaceAll(edit.old_string, () => edit.new_string)
                        : after.replace(edit.old_string, () => edit.new_string);
                    }
                  }
                  if (typeof after === 'string') evidence.set(norm(this.abs(tool.input.file_path)), {
                    before: original === null ? null : Buffer.from(original), after: Buffer.from(after)
                  });
                }
              }
              if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
                for (const block of ev.message.content) {
                  if (block.type !== 'tool_use' || !['Read', 'Write', 'Edit', 'MultiEdit'].includes(block.name)) continue;
                  const file = block.input?.file_path;
                  if (typeof file !== 'string' || !file) continue;
                  // 工具請求只證明嘗試，還原另需成功結果。
                  if (block.name !== 'Read' && (specLocked(scope, this.abs(file)) || blacklisted(scope, this.abs(file)))) {
                    (scope.violations ??= []).push(this.abs(file));
                    if (block.id) blockedTools.set(block.id, block);
                    continue;
                  }
                  if (!decide({ tool_name: block.name, tool_input: block.input }, scope).ok) {
                    if (enabled) resDenied = true;
                  } else {
                    usedPaths.add(norm(this.abs(file)));
                    if (block.name !== 'Read') {
                      const abs = this.abs(file);
                      pending.set(block.id || `anon-${anon++}`, { file: abs, before: readText(abs) });
                    }
                  }
                }
              }
              const t = describeEvent(ev);
              if (t) this.log(cardId, ev.type === 'user' ? 'blocked' : 'agent', t);
            },
          });
          flushDiffs();
          if (res.result && res.result.session_id) sessionId = res.result.session_id;
          ledger.add(totals, res.usage || usageOf(res.result));
          if (batch && res.ok && !slot.stopped) {
            let applied;
            try { applied = local.apply(batch, replyText(res), scope); }
            catch (e) { res.ok=false; res.error=e.message; this.log(cardId,'error',e.message); }
            if (res.ok && !applied) {
              this.log(cardId,'info','局部資料不足，未寫檔，改回原流程');
              sessionId = null;
              runs--; stageRuns--; runsDetail.pop();
              continue;
            }
            for (const f of applied?.changes||[]) {
              usedPaths.add(norm(f.file));
              rec.diff(this.previewRel(f.file),f.text,f.next);
            }
            if(applied) res.result.result = applied.reply;
            if(applied) this.log(cardId,'info','局部讀取後套用 ' + applied.changes.length + ' 份修改');
          }
        }
      } finally {
        const restored = restoreBlocked();
        scope.violations = [...new Set([...(scope.violations || []), ...restored])];
        draft.restored = restored.map(redact);
        // 同一次派工內的重試與換模型也算新一輪。
        if (grants.length) {
          scope.locked = this.plan.locks;
          // 保留 slot.writes 供版本紀錄歸屬第一輪的修改。
          const retry = { ...slot.writes, excludeFiles: [...excludeFiles] };
          this.plan.restrict(retry, readAbs, scope.locked);
          scope.write = retry.files;
          scope.excludeFiles = retry.excludeFiles;
          grants.length = 0;
          fs.writeFileSync(scopePath, JSON.stringify(scope, null, 1));
          catalog = this.catalog(scope.write, references, readAbs, 120, card);
          cardPrompt = buildPrompt();
          prompt = cardPrompt;
        }
      }
      if (resDenied && !scope.violations.length) {
        detail.reason = '權限違規：存取超出卡片範圍';
        this.log(cardId, 'error', detail.reason);
        break;
      }
      lastReply = replyText(res);
      viewImages = 0;
      gptImages = [];
      const renderReq = renderOn && !slot.stopped && renderState.requests <= renderState.limit ? renderViews.parseRequest(lastReply) : null;
      if (renderReq) {
        const shown = await this.handleRender({ cardId, card, scope, scopePath, req: renderReq, state: renderState, provider, refs: refShots });
        if (shown) {
          viewImages = shown.images.length;
          gptImages = provider === 'GPT' ? shown.images : [];
          const fresh = provider === 'Gemini' || provider === 'Antigravity' || (provider === 'GPT' && !enabled);
          prompt = (fresh ? cardPrompt + '\n\n' : '') + shown.message;
          runs--; stageRuns--; calls--;
          runsDetail.pop();
          continue;
        }
      }
      const found = coding && !slot.stopped && res.ok ? this.flow.lookup(cardId, lastReply) : null;
      if (found) {
        this.log(cardId, 'info', '查函式庫：' + context.clip(found, 600));
        const fresh = provider === 'Gemini' || provider === 'Antigravity' || (provider === 'GPT' && !enabled);
        prompt = (fresh ? cardPrompt + '\n\n' : '') + found;
        usedContext = context.turnEstimate(res, usedContext, prompt, lastReply);
        runs--; stageRuns--; calls--;
        runsDetail.pop();
        continue;
      }
      if (lastReply.includes('```規格變更請求')) {
        const errors = [];
        this.plan.parseReply(lastReply, cardId, errors);
        detail.reason = errors.join('、') || '等待人類裁決規格變更請求';
        this.log(cardId, 'info', detail.reason);
        if (!scope.violations.length) break;
      }
      usedContext = context.turnEstimate(res, usedContext, prompt, lastReply);
      detail.contextEstimate = usedContext;
      if (scope.conflicts?.length && !scope.violations.length) {
        detail.reason = '原檔已變更，保留專案版本：' + scope.conflicts.map(f => this.previewRel(f)).join('、');
        this.log(cardId, 'error', detail.reason);
        break;
      }
      const takeaway = lessonOf(lastReply);
      if(takeaway){
        draft.lesson = priv.mask(this.tree.dir,takeaway).slice(0,600);
        require('./lessons').note(draft,provider,draft.lesson,priorRuns+runs);
      }
      if (scope.violations.length) {
        const cmd = scope.violations.map(file =>
          (specLocked(scope, file) ? '規格已鎖定：' : '技能黑名單禁止修改：') + file).join('、');
        detail.reason = cmd;
        lastChecks = [{ cmd, ok: false }];
        this.log(cardId, 'error', cmd);
        break;
      }
      // 給流程圖即時顯示用量
      this.log(cardId, 'usage', `用量：輸入 ${totals.inputTokens}、輸出 ${totals.outputTokens} token（輸入中 ${totals.cachedTokens} 是讀快取）`);
      if (slot.stopped) break;
      if (res.timedOut && slot.staged?.length) saveProgress('逾時，已保留隔離草稿');
      if (!res.ok) {
        // 到保留線：這一輪不算失敗，回到迴圈開頭換家或存進度等重置
        if (res.accountChanged && sessionId) {
          saveProgress('帳戶切換，沿用目前檔案進度');
          sessionId = null;
          stageRuns--; runs--; calls--;
          runsDetail.pop();
          prompt = cardPrompt = buildPrompt();
          continue;
        }
        if (res.quota) {
          this.log(cardId, 'info', res.error);
          runsDetail.pop();
          stageRuns--;
          runs--;
          quotaStop = res;
          continue;
        }
        if (context.limitError(res.error)) {
          detail.reason = '模型回報上下文已滿';
          saveProgress(detail.reason);
          if (settings.autoContext === false || resets++ || runs >= maxRuns) break;
          sessionId = null;
          stageRuns--;
          cardPrompt = buildPrompt();
          prompt = cardPrompt;
          continue;
        }
        // 登入失效或服務滿載：記下狀態；自動卡（或設定允許跨家）改用另一家可用的，指定供應商的卡不跨家
        const authFail = ['Claude', 'GPT'].includes(provider) && isAuthError(res.error);
        const overload = !authFail && ['Claude', 'GPT'].includes(provider) && isOverload(res.error);
        if (authFail || overload) {
          this.health?.mark(provider, authFail ? 'auth' : 'overload', redact(res.error || ''));
          const other = provider === 'Claude' ? 'GPT' : 'Claude';
          const canCross = !!choice || this.settings.crossProviderFallback === true;
          const otherOk = !this.health || this.health.usable(other);
          const what = provider + (authFail ? ' 登入失效' : ' 服務滿載');
          if (canCross && otherOk) {
            this.log(cardId, 'info', what + '，改用 ' + other + ' 繼續。');
            if (authFail && provider === 'Claude') authFallback = true;
            healthSwitch = { provider: other, model: tier ? auto.startModel(other, tier, settings) : other === 'GPT' ? this.settings.codexModel || '' : 'haiku', reason: what, health: true };
            runsDetail.pop();
            stageRuns--;
            runs--;
            continue;
          }
          if (authFail) {
            this.log(cardId, 'info', what + '，已回到待辦，請重新登入後再派出。' +
              (canCross ? '（' + other + ' 目前也不能用）' : '（這張卡指定 ' + provider + '，不換其他家）'));
            this.recorders.get(cardId)?.flushStream();
            this.recorders.delete(cardId);
            this.cards.update(cardId, { status: '待辦' });
            this.emit('changed');
            return;
          }
        }
        this.log(cardId, 'error', res.error);
        detail.reason = redact(res.error || '執行失敗');
        const kind = failureKind(res);
        if (onLadder() && kind === 'unsupported' && provider === 'GPT' &&
            modelName === (settings.codexSmallModel || 'gpt-6-luna')) {
          fallback = true;
          continue;
        }
        if (enabled && kind !== 'model') break;
        if (res.timedOut || (!sessionId && !onLadder())) break; // 啟動失敗或逾時就不重試
        prompt = isIsolated || !sessionId ? `${cardPrompt}\n\n上一輪出錯：${res.error}` : `上一輪出錯：${res.error}\n請繼續完成任務卡。`;
        continue;
      }

      const completion = [...lastReply.matchAll(/^\s*完成度[：:]\s*(.+)$/gm)].at(-1)?.[1]?.trim();
      if ((completion && !/^全部完成[。.]?$/.test(completion)) ||
          (!completion && /(?:尚未完成|無法完成|缺少.{0,120}(?:才能|無法)完成)/.test(lastReply))) {
        detail.reason = '交付未完成：' + context.clip(redact(completion || lastReply), 500);
        lastChecks = [{ cmd: '交付檢查', ok: false, output: detail.reason }];
        this.log(cardId, 'check-fail', detail.reason);
        draft.failures.push({ cmd: '交付檢查', output: detail.reason });
        if (!supplied && !fileTarget && runs < maxRuns && !roblox) {
          // 只補回覆點名、樹上已登記的介面摘要。永不給全文或改動讀寫範圍。
          const missing = [];
          const requested = lastReply.replaceAll('\\', '/');
          const visible = new Set([...readAbs, ...writeAbs, ...this.expand(card.ref).files].map(norm));
          for (const file of this.tree.allFiles()) {
            const abs = this.tree.absPath(file);
            const rel = this.previewRel(abs);
            if (!requested.includes(rel) || visible.has(norm(abs)) || isSecret(abs) ||
                !inScopeDir(this.tree.dir, abs) || blacklisted(scope, abs) ||
                require('./backups').inBackup(abs) || !fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
            const owner = this.tree.parentOf(file.id);
            const blacklist = skills.inherited(this.tree, owner.id).blacklist;
            if (blacklisted({ projectDir: this.tree.dir, blacklist }, abs)) continue;
            missing.push(abs);
            if (missing.length === 3) break;
          }
          if (missing.length) {
            supplied = true;
            stageRuns--;
            this.log(cardId, 'info', '補充參考摘要，僅重試一次：' + missing.map(f => this.previewRel(f)).join('、'));
            const references = this.catalog([], missing);
            sessionId = null;
            cardPrompt += '\n' + references;
            prompt = cardPrompt +
              '\n請依補充摘要完成缺少的部分，不要重做已完成的項目。';
            continue;
          }
        }
        break;
      }
      if (!completion) this.log(cardId, 'info', '未收到完成度標記，請核對驗收結果');
      // 程式跑驗收指令
      lastChecks = [];
      if (roblox && this.tree.toolAllowed(branch.id, 'check')) {
        const cmd = 'Luau 語法檢查';
        try {
          const dir = this.tree.branchDir(branch.id);
          await rb.checkSyntax({ tree: this.tree, runner: this }, abs =>
            isWithin(dir, abs) && inWrites(slot.writes, abs));
          lastChecks.push({ cmd, ok: true });
          this.log(cardId, 'check-ok', cmd);
        } catch (e) {
          lastChecks.push({ cmd, ok: false, output: e.message });
          this.log(cardId, 'check-fail', e.message);
        }
      }
      if (inFlow) for (const r of await this.flow.inspect(cardId, lastReply)) {
        lastChecks.push(r);
        this.log(cardId, r.ok ? 'check-ok' : 'check-fail', (r.ok ? '✅ ' : '❌ ') + r.cmd + (r.ok ? '' : '\n' + r.output));
      }
      if (coding && !inFlow) this.flow.record(cardId, lastReply, writeAbs, writeDirs);
      for (const cmd of card.checks) {
        const r = roblox && /lune|roblox[:.]|x-api-key/i.test(cmd)
          ? { cmd, ok: false, output: '任務卡不可執行發版工具' }
          : deadline <= Date.now() ? { cmd, ok: false, output: '超過時間上限' }
          : await runCheck(cmd, this.tree.dir, Math.min(300000, deadline - Date.now()), !!card.integrationFailure);
        lastChecks.push(r);
        this.log(cardId, r.ok ? 'check-ok' : 'check-fail', `${r.ok ? '✅' : '❌'} ${cmd}${r.ok ? '' : '\n' + r.output}`);
      }
      if (before && !slot.stopped && lastChecks.every(r => r.ok)) {
        const after = snapshot();
        const files = [...new Set([...before.keys(), ...after.keys()])].filter(f => before.get(f) !== after.get(f));
        const result = await visual.review({ dir: this.tree.dir, settings: this.settings, card, files,
          totals, recorder: this.recorderFor(cardId), shoot: this.captureVisual, onSpawn: child => { slot.child = child; } });
        if (result) {
          const details = (result.條件 || []).map(c => c.條件 + '（' + c.結果 + '）：' + c.理由);
          const output = [result.結果 + '：' + result.理由, ...details].join('\n');
          visualChecks.push('截圖驗收' + output);
          this.log(cardId, result.結果 === '通過' ? 'check-ok' : 'check-fail', '截圖驗收' + output);
          if (result.結果 === '無法判斷') {
            detail.reason = output;
            manual = true;
            this.log(cardId, 'info', '需要人類驗收：' + result.理由);
            break;
          }
          if (result.結果 === '不通過') lastChecks.push({ cmd: '截圖驗收', ok: false, output, visual: true });
        }
      }
      require('./lessons').observe(draft,lastChecks,provider,priorRuns+runs);
      for (const check of lastChecks) {
        if (!check.ok) draft.failures.push({ cmd: redact(check.cmd), output: check.errorHead ?? excerpt(check.output) });
      }
      if (lastChecks.every((r) => r.ok) && renderOn && !renderState.images && !renderState.forced && !slot.stopped) {
        // 建模卡：驗收通過也要先讓 AI 看過一次成品渲染圖才算完成
        renderState.forced = true;
        const target = this.renderTarget(scope);
        const module = target ? null : this.partModuleTarget(card, scope);
        if (!target && !module) {
          renderState.unviewed = '範圍內沒有 .blend，也沒有可載入的部件模組（有 build() 的 .py）';
          this.log(cardId, 'render', '⚠️ 未看圖：' + renderState.unviewed + '，這張卡沒看過渲染圖就交件');
        } else {
          if (module) this.log(cardId, 'info', '沒有 .blend，改在空場景載入部件模組 ' + path.basename(module) + ' 的 build() 來渲染');
          const shown = await this.handleRender({ cardId, card, scope, scopePath, provider, auto: true, refs: refShots, state: renderState,
            req: { file: target || '', script: '', module: module || '', views: ['front', 'side', 'top', 'iso'], closeups: [], autoClose: 6, res: 0 } });
          if (!shown?.images.length) {
            renderState.unviewed = '自動渲染沒有產生圖片';
            this.log(cardId, 'render', '⚠️ 未看圖：自動渲染失敗，這張卡沒看過渲染圖就交件');
          }
          if (shown?.images.length) {
            renderState.autoShown = true;
            viewImages = shown.images.length;
            gptImages = provider === 'GPT' ? shown.images : [];
            const fresh = provider === 'Gemini' || provider === 'Antigravity' || (provider === 'GPT' && !enabled);
            prompt = (fresh ? cardPrompt + '\n\n' : '') + shown.message;
            runs--; stageRuns--; calls--;
            runsDetail.pop();
            continue;
          }
        }
      }
      if (lastChecks.every((r) => r.ok) && renderState.autoShown && !slot.stopped && (renderState.listAsks || 0) < 2) {
        // 看過自動渲染後，要逐項列出看圖檢查；列出問題就要先修
        const list = parseChecklist(lastReply);
        const needRelation = !!renderState.withOthers && !list.relation;
        const block = list.found && !needRelation;
        const bad = list.bad;
        if (!block || bad.length) {
          renderState.listAsks = (renderState.listAsks || 0) + 1;
          prompt = needRelation && list.found
            ? '看圖檢查還少一行「- 與其他部件的關係：…」：對照參考圖說明和旁邊灰色部件的關係（例如該穿過的孔有沒有對準、有沒有碰到或穿進別的部件、上下方向對不對）。有問題先修再交件。'
            : !block
            ? '交件前請先寫「看圖檢查」：對照參考圖和部件清單，每個部件一行寫出位置、方向、有沒有穿插或懸空（格式見上一則）。有問題先修再交件。'
            : '你在看圖檢查裡列出了問題：\n' + bad.join('\n') + '\n請先修改檔案解決這些問題，再交件（改完會重新驗收）。';
          this.log(cardId, 'info', needRelation && list.found ? '要求 AI 補上與其他部件的關係' : !block ? '要求 AI 補上逐項看圖檢查' : '看圖檢查列出問題，要求先修再交件');
          runs--; stageRuns--; calls--;
          runsDetail.pop();
          continue;
        }
        renderState.checklist = list.items.length;
      }
      if (lastChecks.every((r) => r.ok)) {
        if (!card.checks.length) this.log(cardId, 'info', '這張卡沒有驗收指令，交給人類驗收');
        detail.ok = true;
        detail.reason = '通過';
        passed = true;
        break;
      }
      const failures = lastChecks.filter(c => !c.ok);
      detail.reason = failures.map(c => redact(c.cmd) + ' ' + excerpt(c.output || '')).join('\n');
      if (enabled && failures.some(c => failureKind(c) !== 'model')) break;
      prompt = retryPrompt(lastChecks);
      // 等輪間交接判斷完成再換模型，保留原對話給最後的交接請求。
      promoteClaude = !enabled && choice && provider === 'Claude' && modelName === 'haiku';
      if (isIsolated || (enabled && !sessionId)) prompt = `${cardPrompt}\n\n${prompt}`;
    }

    if (slot.stopped) { passed = false; saveProgress('使用者停止，尚未驗收'); }
    const added = this.attachNewFiles(cardId, branch, slot.writes, existing);

    // 驗收通過後，才由程式從回覆解析記憶區塊並存入；取不到就略過
    if (fileTarget && passed && !slot.stopped) {
      const mem = extractMemory(lastReply);
      if (mem) {
        try {
          require('./agents').saveMemory(this.tree, target.id, mem);
          this.log(cardId, 'info', `已更新「${target.name}」的記憶`);
        } catch (e) {
          this.log(cardId, 'info', `記憶未存入：${e.message}`);
        }
      }
    }

    // 只提交這張卡可寫範圍內的變動；並行的其他卡會各自提交自己的
    const changed = await this.history.commitAll(`${card.goal}`, {
      filter: (abs) => inWrites(slot.writes, abs),
      by: `agent：${target.name}`,
      cardId,
      model: `${provider} ${modelName}`,
    });
    await this.previewChanged(cardId, changed, this.settings);
    this.recorders.get(cardId)?.flushStream();
    this.recorders.delete(cardId);
    // 用過的檔案只補空白說明，實際有變動的檔案一律重寫，每個檔案只處理一次。
    const describeIds = new Set();
    for (const file of this.tree.allFiles()) {
      if (!file.description?.trim() && usedPaths.has(norm(this.tree.absPath(file)))) describeIds.add(file.id);
    }
    for (const c of changed) {
      this.log(cardId, 'change', `${c.action} ${c.name}`);
      if (c.action === '刪除') describeIds.delete(c.fileId);
      else describeIds.add(c.fileId);
    }
    for (const fileId of describeIds) {
      if (slot.stopped || waitingQuota || slot.staged?.length) break;
      try {
        await describeFile(this.tree, fileId, this.settings);
      } catch (e) {
        this.log(cardId, 'info', `說明更新失敗：${e.message}`);
      }
    }

    const minutes = Math.round(((Date.now() - started) / 60000) * 10) / 10;
    const strict = supplied || card.provides?.length > 0 || card.humanReview || card.checks.length === 0 || this.settings.alwaysHumanReview;
    // 全自動開發：至少有一項程式檢查通過、沒有失敗，就不等人類驗收（整合驗收是下一道關）。
    // 流程派的卡也一樣，最後由使用者在整個功能做好時打勾。
    const autoDev = (this.tree.root?.fullAuto === true || inFlow) && !manual && passed &&
      lastChecks.some(r => r.ok) && !lastChecks.some(r => !r.ok);
    // 成品模型（看過 .blend 渲染圖、不是部件卡）：要使用者看圖決定保留或打回才算完成
    const modelReview = passed && !manual && !slot.stopped && !waitingQuota && this.settings.modelReview !== false &&
      !!renderState.blendViewed && !/部件|零件|模組|module/i.test(card.goal || '');
    const needHuman = modelReview || (autoDev ? !!(card.humanReview || this.settings.alwaysHumanReview) : strict);
    if (modelReview) this.log(cardId, 'render', '🖼 等你看圖：成品渲染圖在「需要你確認」，按「保留」才算完成並匯入；不滿意按「打回」寫哪裡不好看', { images: renderState.lastImages || [] });
    if (autoDev && strict && !needHuman && !modelReview) this.log(cardId, 'info', (inFlow ? '流程' : '全自動開發') + '：程式檢查通過，自動完成驗收');
    const status = slot.stopped ? '待辦' : waitingQuota ? '等待額度' : manual ? '驗收中' : passed ? (needHuman ? '驗收中' : '完成') : '卡住';
    const fresh = this.cards.get(cardId);
    const usage = {
      ...fresh.usage,
      provider,
      model: modelName,
      inputTokens: fresh.usage.inputTokens + totals.inputTokens,
      outputTokens: fresh.usage.outputTokens + totals.outputTokens,
      costUsd: Math.round((fresh.usage.costUsd + totals.costUsd) * 10000) / 10000,
      runs: fresh.usage.runs + runs,
      // 舊卡沒有分開記快取，接著累加會變成錯的比例，所以只在一開始就有分開記時才寫。
      ...((fresh.usage.cachedTokens !== undefined || !fresh.usage.runs) && {
        cachedTokens: (fresh.usage.cachedTokens || 0) + totals.cachedTokens,
        cacheWriteTokens: (fresh.usage.cacheWriteTokens || 0) + totals.cacheWriteTokens,
      }),
    };
    const attempt = {
      ...(status === '驗收中' && (draft.notes?.length || draft.retries || draft.failures.length || draft.restored.length) ? { retro: draft } : {}),
      type: slot.stopped || waitingQuota ? '交接' : '執行',
      ...((slot.stopped || waitingQuota) && (draft.notes?.length || draft.evidence?.length) && {
        learning: { notes:draft.notes||[], evidence:draft.evidence||[], providers:draft.providers||[], runs:priorRuns+runs }
      }),
      ...(waitingQuota && { reason: checkpoint.reason, until: checkpoint.until }),
      ...(checkpoint && { handoff: checkpoint }),
      time: new Date().toISOString(),
      runs, runsDetail,
      ...(renderState.requests && { renders: renderState.requests, imagesViewed: renderState.images }),
      ...(renderState.unviewed && !renderState.images && { unviewed: renderState.unviewed }),
      ...(renderState.checklist && { viewChecklist: renderState.checklist }),
      ...(refShots.noRef && { noReference: refShots.noRef }),
      ...(refShots.length && { referenceImages: refShots.length }),
      ...(modelReview && { modelReview: { file: renderState.blendViewed, images: renderState.lastImages || [], refs: refShots.map(r => ({ rel: this.previewRel(r.file), label: r.label })) } }),
      passed,
      minutes,
      changed: changed.map((c) => `${c.action} ${c.name}`),
      checks: lastChecks.filter(r => !r.visual).map(r => `${r.ok ? '通過' : '失敗'}：${r.cmd}`).concat(visualChecks),
    };
    if (coding) this.flow.finished(cardId);
    this.cards.update(cardId, { status, usage, attempts: [...fresh.attempts, ...transfers, attempt] });
    slot.retro = null;
    if (status === '完成') handoff.archive(this.tree.dir, cardId);
    // 接手的卡做完了，把被接手的舊卡收掉
    if (status === '完成') for (const previous of card.dependsOn) {
      try { if (takenOver(this.cards.get(previous), card)) this.cancel(previous, '剩下的已由 ' + cardId + ' 接手完成'); } catch {}
    }
    if (slot.stopped || waitingQuota) {
      if (!slot.stopped && checkpoint.until && !this.queue.includes(cardId)) {
        this.queue.push(cardId);
        // 一般派工會在釋放執行名額後呼叫 pump。
        if (!this.running.has(cardId)) this.pump();
      }
      this.emit('changed');
      return;
    }
    if (status === '完成' || status === '卡住') this.retro.record(draft);

    // 經驗表：事實由程式寫入
    const ext = [...new Set([...writeAbs, ...added].map((p) => path.extname(p).toLowerCase() || '(無)'))].join(',');
    const level = this.tree.childBranches(branch.id).length ? '分支' : '葉';
    finishStage(slot.stopped ? '停止' : manual ? '驗收中' : passed ? '通過' : '卡住');
    fs.appendFileSync(
      path.join(this.tree.dir, '.tree', 'experience.jsonl'),
      stages.map(stage => JSON.stringify({
        time: attempt.time,
        cardId,
        level,
        ext,
        category: auto.category(original),
        pendingReview: status === '驗收中',
        ...stage,
      })).join('\n') + '\n'
    );
    this.log(cardId, 'done', `結果：${status}`);
    if (status === '完成') await this.integration?.idle;
    // 建模卡完成（已看過渲染圖）：通知主程式匯入 Roblox
    if (status === '完成' && renderOn && renderState.images > 0) {
      const model = this.renderTarget(scope);
      if (model) this.emit('model-ready', { cardId, file: model });
    }
  }

  // 沒填「可寫」時，範圍就是目標分支整棵子樹（每個節點只管自己下方）
  writeEntries(card) {
    const node = this.tree.get(card.target);
    if (card.specWrites?.length) return [...card.write, ...card.specWrites];
    if (card.write.length || card.integrationFailure) return card.write;
    if (node.type === 'file') return [this.tree.absPath(node)];
    if (node.type !== 'branch') throw new Error('目標是方案根目錄時，請在「可寫」寫出範圍');
    return ['分支:' + node.id];
  }

  // 介面摘要目錄：可寫範圍（agent 需要時才讀全文）＋參考檔（只能看摘要）。由程式直接放進提示。
  catalog(...args) { return taskCatalog(this, ...args); }

  attachNewFiles(cardId, target, writes, existing) {
    const { files: writeAbs, dirs, branches } = writes;
    const tracked = new Set(this.tree.allFiles().map((f) => norm(this.tree.absPath(f))));
    const added = [];
    const attach = (file, branch) => {
      if (tracked.has(norm(file)) || !fs.existsSync(file)) return;
      try {
        const f = this.tree.addFile(branch.id, file);
        tracked.add(norm(file));
        added.push(file);
        this.log(cardId, 'info', `新檔案 ${f.name} 已掛到「${branch.name}」底下`);
      } catch (e) {
        this.log(cardId, 'error', e.message);
      }
    };
    if (branches.size) {
      // 掛檔前先固定各分支的位置，避免第一個新檔改變 defaultDirFor 的結果。
      const byDir = new Map();
      for (const b of this.tree.allBranches()) byDir.set(norm(this.tree.branchDir(b.id)), b);
      for (const [dir, b] of branches) byDir.set(norm(dir), b);
      walkDirs(branches.keys(), (file, root) => {
        if (existing.has(norm(file))) return;
        const dir = nearestPath(path.dirname(file), byDir);
        attach(file, dir ? byDir.get(norm(dir)) : branches.get(root));
      }, undefined, undefined, (p) => allowedDir(p, dirs, writes));
    }
    // 單獨指定、且不在分支資料夾裡的檔案，仍掛到任務卡指定的分支。
    for (const file of writeAbs) attach(file, target);
    return added;
  }

  // ---- GPT（Codex CLI）一輪 ----

  async runGpt({ tier, sessionId, cardId, card, slot, prompt, scope, usedPaths, left, images = [], viewImages = 0 }) {
    const { read: readAbs, write: writeAbs, readDirs, writeDirs } = scope;
    const wsDir = path.join(this.tree.dir, '.tree', 'run', cardId, 'ws');
    const { layout, snapshot } = prepareWorkspace(this.tree.dir, wsDir, readAbs, writeAbs, readDirs, writeDirs, [], scope);
    const skipped = resumeDraft(this.tree.dir, cardId, wsDir, layout, snapshot, scope);
    if (skipped.length) {
      const note = '基準或權限已變，保留專案版本：' + skipped.map(f => this.previewRel(f)).join('、');
      this.log(cardId, 'info', note);
      prompt += '\n' + note;
    }
    const wsToAbs = new Map([...layout].map(([abs, ws]) => [norm(ws), norm(abs)]));
    const rel = (abs) => path.relative(wsDir, layout.get(abs)).split(path.sep).join('/') || '.';
    const wsPrompt = [
      prompt,
      '',
      '在這個工作資料夾裡，檔案對應如下（請用這些相對路徑）：',
      ...readAbs.map((a) => `- 可讀：${rel(a)}`),
      ...writeAbs.map((a) => `- 可寫：${rel(a)}`),
      ...readDirs.map((a) => `- 可讀資料夾：${rel(a)}`),
      ...writeDirs.map((a) => `- 可寫資料夾：${rel(a)}`),
    ].join('\n');
    const model = card.model || (tier ? '' : this.settings.codexModel) || '';
    const args = [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox', 'workspace-write',
      ...isolationArgs(),
      '-C', wsDir,
      ...codexModelArgs(model),
      ...(sessionId ? ['resume', sessionId] : []),
      ...images.map(f => '--image=' + f),
      '-',
    ];
    // 執行期間每 1 秒比對可寫檔，有變就送 diff
    const rec = this.recorderFor(cardId);
    const wsRoots = [...writeDirs].filter((d) => layout.has(d)).map((d) => ({ ws: layout.get(d), abs: d }));
    const scan = () => {
      const seen = new Map();
      for (const a of writeAbs) if (layout.has(a)) seen.set(layout.get(a), a);
      for (const r of wsRoots) {
        try {
          walkDirs([r.ws], (file) => {
            const abs = path.join(r.abs, path.relative(r.ws, file));
            if (allowedDir(abs, writeDirs, scope)) seen.set(file, abs);
          });
        } catch {}
      }
      return seen;
    };
    const last = new Map();
    const compare = () => {
      for (const [wsFile, abs] of scan()) {
        const text = readText(wsFile);
        const before = last.has(wsFile) ? last.get(wsFile) : '';
        if (text !== before) rec.diff(this.previewRel(abs), before, text);
        last.set(wsFile, text);
      }
    };
    for (const [wsFile] of scan()) last.set(wsFile, readText(wsFile));
    const watch = setInterval(compare, 1000);
    let res;
    try {
      res = await runCodex({
      cmd: findCodex(this.settings.codexCmd),
      args,
      input: priv.mask(this.tree.dir, maskAnthropic(wsPrompt)),
      cwd: wsDir,
      timeoutMs: left,
      track: { dir: this.tree.dir, kind: viewImages ? '任務卡看圖' : '任務卡', cardId, model, ...(viewImages && { images: viewImages }) },
      onSpawn: (c) => (slot.child = c),
      onEvent: (ev) => {
        if (ev.type === 'item.completed' && ev.item?.type === 'file_change' && Array.isArray(ev.item.changes)) {
          for (const change of ev.item.changes) {
            if (typeof change?.path !== 'string' || !change.path) continue;
            const abs = wsToAbs.get(norm(path.resolve(wsDir, change.path)));
            if (abs) usedPaths.add(abs);
          }
        }
        const t = describeCodexEvent(ev);
        if (t) this.log(cardId, t.startsWith('⛔') ? 'blocked' : 'agent', t);
      },
      });
    } finally {
      clearInterval(watch);
      compare();
      rec.flushStream();
    }
    const { copied, discarded, staged } = settleWorkspace(this.tree.dir, cardId, wsDir, layout, snapshot,
      scope, slot.stopped || context.limitError(res.error) || res.timedOut || res.quota);
    slot.staged = staged || [];
    for (const abs of copied) usedPaths.add(norm(abs));
    if (this.settings.autoEscalate !== false && discarded.length) {
      res.ok = false;
      res.error = '權限違規：寫入可寫清單以外的檔案';
    }
    for (const f of discarded) this.log(cardId, 'blocked', `⛔ ${f} 不在「可寫」清單，變動已丟掉`);
    if (copied.length) this.log(cardId, 'info', `帶回 ${copied.map((a) => path.basename(a)).join('、')}`);
    return res;
  }

  // ---- Google 的兩個 CLI 共用檔案隔離，分開處理指令和回傳格式。 ----

  async runGeminiCard({ cardId, card, slot, prompt, scope, usedPaths, left }) {
    const { read: readAbs, write: writeAbs, readDirs, writeDirs } = scope;
    const wsDir = path.join(this.tree.dir, '.tree', 'run', cardId, 'ws');
    const { layout, snapshot } = prepareWorkspace(this.tree.dir, wsDir, readAbs, writeAbs, readDirs, writeDirs, [], scope);
    const skipped = resumeDraft(this.tree.dir, cardId, wsDir, layout, snapshot, scope);
    if (skipped.length) {
      const note = '基準或權限已變，保留專案版本：' + skipped.map(f => this.previewRel(f)).join('、');
      this.log(cardId, 'info', note);
      prompt += '\n' + note;
    }
    const rel = (abs) => path.relative(wsDir, layout.get(abs)).split(path.sep).join('/') || '.';
    const wsPrompt = [
      prompt,
      '',
      '在這個工作資料夾裡，檔案對應如下（請用這些相對路徑）：',
      ...readAbs.map((a) => `- 可讀：${rel(a)}`),
      ...writeAbs.map((a) => `- 可寫：${rel(a)}`),
      ...readDirs.map((a) => `- 可讀資料夾：${rel(a)}`),
      ...writeDirs.map((a) => `- 可寫資料夾：${rel(a)}`),
    ].join('\n');
    const agy = card.provider === 'Antigravity';
    const model = card.model || (agy ? this.settings.agyModel : this.settings.geminiModel) || '';
    const args = agy ? agyArgs(model) : [
      '-p', '',
      '-o', 'stream-json',
      '--approval-mode', 'auto_edit',
      '--skip-trust',
      ...(model ? ['-m', model] : []),
    ];
    const rec = this.recorderFor(cardId);
    const wsRoots = [...writeDirs].filter((d) => layout.has(d)).map((d) => ({ ws: layout.get(d), abs: d }));
    const scan = () => {
      const seen = new Map();
      for (const a of writeAbs) if (layout.has(a)) seen.set(layout.get(a), a);
      for (const r of wsRoots) {
        try {
          walkDirs([r.ws], (file) => {
            const abs = path.join(r.abs, path.relative(r.ws, file));
            if (allowedDir(abs, writeDirs, scope)) seen.set(file, abs);
          });
        } catch {}
      }
      return seen;
    };
    const last = new Map();
    const compare = () => {
      for (const [wsFile, abs] of scan()) {
        const text = readText(wsFile);
        const before = last.has(wsFile) ? last.get(wsFile) : '';
        if (text !== before) rec.diff(this.previewRel(abs), before, text);
        last.set(wsFile, text);
      }
    };
    for (const [wsFile] of scan()) last.set(wsFile, readText(wsFile));
    const watch = setInterval(compare, 1000);
    let res;
    try {
      res = await runGemini({
        cmd: agy ? findAgy(this.settings.agyCmd) : findGemini(this.settings.geminiCmd),
        antigravity: agy,
        args,
        input: priv.mask(this.tree.dir, maskAnthropic(wsPrompt)),
        cwd: wsDir,
        timeoutMs: left,
        track: { dir: this.tree.dir, kind: '任務卡', cardId, model: card.model },
        onSpawn: (c) => (slot.child = c),
        onEvent: (ev) => {
          const t = describeGeminiEvent(ev);
          if (t) this.log(cardId, t.startsWith('⛔') ? 'blocked' : 'agent', t);
        },
      });
    } finally {
      clearInterval(watch);
      compare();
      rec.flushStream();
    }
    if (agy && (!res.ok || slot.stopped)) {
      const saved = settleWorkspace(this.tree.dir, cardId, wsDir, layout, snapshot, scope, true);
      slot.staged = saved.staged || [];
      return res;
    }
    const { copied, discarded, staged } = settleWorkspace(this.tree.dir, cardId, wsDir, layout, snapshot,
      scope, slot.stopped || context.limitError(res.error) || res.timedOut || res.quota);
    slot.staged = staged || [];
    for (const abs of copied) usedPaths.add(norm(abs));
    for (const f of discarded) this.log(cardId, 'blocked', `⛔ ${f} 不在「可寫」清單，變動已丟掉`);
    if (copied.length) this.log(cardId, 'info', `帶回 ${copied.map((a) => path.basename(a)).join('、')}`);
    return res;
  }

  // 只執行原有的本機檢查，不重派、不改用量、不啟動截圖模型或完成回報。
  async recheck(id) {
    const card = this.cards.get(id);
    this.plan.checkCommands(card);
    if (this.editing.has(id) || !['待辦', '卡住', '驗收中'].includes(card.status) || this.running.size || this.queue.includes(id))
      throw Error('請等其他卡執行結束，並先移出佇列');
    if (!card.checks.length || card.decision || card.dependsOn.some(prev => this.cards.get(prev).status !== '完成'))
      throw Error('缺少驗收指令、等待決定或有前置卡尚未完成');
    if (require('./roblox').config(this)) throw Error('此方案請使用專用語法檢查與測試版驗收');
    const slot = { writes: this.expand(this.writeEntries(card)), stopped: false };
    this.rechecking = true;
    this.running.set(id, slot);
    this.emit('changed');
    try {
      const checks = [];
      const deadline = Date.now() + card.limits.minutes * 60000;
      for (const cmd of card.checks) {
        if (slot.stopped) return;
        const remaining = deadline - Date.now();
        const check = remaining > 0 ? await runCheck(cmd, this.tree.dir, Math.min(remaining, 300000), !!card.integrationFailure)
          : { ok: false, output: '超過時間上限' };
        this.log(id, check.ok ? 'check-ok' : 'check-fail', cmd + (check.ok ? '' : '\n' + excerpt(check.output)));
        checks.push({ cmd, ok: check.ok });
      }
      if (slot.stopped) return;
      const fresh = this.cards.get(id);
      if (JSON.stringify(fresh) !== JSON.stringify(card)) throw Error('驗收期間卡片已變動，請重新核對');
      const passed = checks.every(c => c.ok);
      const entry = { type: '重驗', time: new Date().toISOString(), passed,
        checks: checks.map(c => (c.ok ? '通過：' : '失敗：') + c.cmd) };
      this.cards.update(id, { status: passed ? '驗收中' : '卡住', attempts: [...card.attempts, entry] });
      this.log(id, 'info', passed ? '指令通過，請人工核對交付內容' : '重驗未通過');
    } finally {
      this.rechecking = false;
      this.running.delete(id);
      this.emit('changed');
      this.pump();
    }
  }

  // ---- 人類驗收 ----

  cancel(cardId, note = '') {
    const c = this.cards.get(cardId);
    if (this.running.has(cardId) || this.queue.includes(cardId) || c.status === '進行中')
      throw Error('請先停止執行或移出佇列');
    if (['完成', '已取消'].includes(c.status)) throw Error(c.status + '的卡不能取消');
    this.cards.update(cardId, { status: '已取消', attempts: [...c.attempts, { type: '取消', time: new Date().toISOString(), note }] });
    this.log(cardId, 'info', '已取消：' + note);
    this.emit('changed');
    return this.integration?.idle;
  }

  restore(cardId) {
    if (this.cards.get(cardId).status !== '已取消') throw Error('只能恢復已取消的卡');
    this.cards.update(cardId, { status: '待辦' });
    this.log(cardId, 'info', '已恢復');
    this.emit('changed');
  }

  // 開啟全自動開發時，把已經跑完、程式檢查都通過、只差人類按通過的卡收掉。
  autoApprove() {
    if (this.tree.root?.fullAuto !== true || this.settings.alwaysHumanReview) return [];
    const done = [];
    for (const c of this.cards.all()) {
      if (c.status !== '驗收中' || c.humanReview || this.running.has(c.id) || this.queue.includes(c.id)) continue;
      const last = lastAttempt(c);
      if (last?.modelReview) continue; // 成品一定要等人看圖保留
      const checks = last?.checks || [];
      if (last?.type !== '執行' || !last.passed || !checks.some(s => s.startsWith('通過')) ||
          checks.some(s => s.startsWith('失敗') || s.startsWith('截圖驗收'))) continue;
      this.cards.update(c.id, { status: '完成',
        attempts: [...c.attempts, { type: '全自動通過', time: new Date().toISOString() }] });
      handoff.archive(this.tree.dir, c.id);
      if (last.retro) this.retro.record(last.retro);
      this.log(c.id, 'info', '全自動開發：程式檢查通過，自動完成驗收');
      done.push(c.id);
    }
    if (done.length) { this.emit('changed'); this.pump(); }
    return done;
  }

  approve(cardId) {
    const c = this.cards.get(cardId);
    if (this.running.has(cardId) || this.queue.includes(cardId)) throw Error('請等驗收結束');
    if (c.status !== '驗收中') throw new Error('這張卡不在驗收中');
    const review = [...c.attempts].reverse().find(a => a.type === '執行')?.modelReview;
    this.cards.update(cardId, {
      status: '完成',
      attempts: [...c.attempts, { type: '人類通過', time: new Date().toISOString() }],
    });
    handoff.archive(this.tree.dir, cardId);
    const draft = lastAttempt(c)?.retro;
    if (draft) this.retro.record(draft);
    this.log(cardId, 'info', review ? '你看過成品，保留' : '人類驗收通過');
    // 成品模型保留後才匯入 Roblox（上傳是永久的）
    if (review?.file && fs.existsSync(review.file)) this.emit('model-ready', { cardId, file: review.file });
    this.emit('changed');
    this.pump();
    return this.integration?.idle;
  }

  assignment(provider) {
    checkProvider(provider);
    if (!['Claude', 'GPT', 'Gemini', '自動'].includes(provider)) throw Error('不支援的供應商');
    const s = this.settings;
    if (provider === 'Gemini' && s.showGemini !== true) throw Error('現在沒有使用 Gemini，可以到設定打開「顯示 Gemini」');
    return { provider, model: provider === 'Claude' && s.autoModel === false
      ? (s.defaultProvider === 'Claude' && s.defaultModel || 'sonnet') : '' };
  }

  reassign(cardId, provider) {
    const patch = this.assignment(provider);
    const c = this.cards.get(cardId);
    if (this.editing.has(cardId) || this.running.has(cardId) || !['卡住', '待辦', '等待額度'].includes(c.status))
      throw Error('只能更換未執行的卡住、待辦或等待額度卡');
    if (this.queue.includes(cardId)) this.stop(cardId);
    this.cards.update(cardId, { ...patch, status: '待辦',
      attempts: [...c.attempts, { type: '換 AI', time: new Date().toISOString(), from: c.provider, to: provider }] });
    this.enqueue(cardId);
  }

  reject(cardId, note, { provider, redo } = {}) {
    const patch = provider === undefined ? {} : this.assignment(provider);
    const c = this.cards.get(cardId);
    if (this.running.has(cardId) || this.queue.includes(cardId)) throw Error('請等驗收結束');
    if (!['驗收中', '完成'].includes(c.status)) throw Error('只能退回驗收中或完成的卡');
    const review = c.status === '驗收中' && [...c.attempts].reverse().find(a => a.type === '執行')?.modelReview;
    if ((review || redo === true) && !provider) this.checkDispatch(c);
    this.cards.update(cardId, {
      ...patch, status: '待辦',
      attempts: [...c.attempts, { type: '人類退回', time: new Date().toISOString(), note: note || '' }],
    });
    this.log(cardId, 'info', `人類退回：${note || ''}`);
    // 成品看圖打回：照意見自動重改、重新渲染，再給你看
    if (review) this.log(cardId, 'info', '照你的意見重改，改完會重新渲染再給你看');
    if (review || redo === true) this.enqueue(cardId);
  }
}

// 驗收指令裡載入的 Python 模組名稱（import X / X.py）
function checkModules(card) {
  const names = new Set();
  for (const c of card.checks || []) {
    for (const m of String(c).matchAll(/import\s+([A-Za-z_]\w*)(?:\s+as\s+\w+)?/g)) if (!/^(sys|os|bpy|math|json|importlib|runpy)$/.test(m[1])) names.add(m[1]);
    for (const m of String(c).matchAll(/([A-Za-z_][\w-]*)\.py\b/g)) names.add(m[1]);
  }
  return [...names];
}

// 「看圖檢查」：接受圍欄區塊或一般標題（看圖檢查／## 看圖檢查／看圖檢查：），後面每個部件一行（- • * 1. 開頭）
const OK_RE = /\bOK\b|✓|✔|✅|沒問題|沒有問題|無問題|正常|正確|符合|一致/i;
const BAD_RE = /有問題|❌|✗|✘|不對|錯誤|錯位|需要修|要修|反了|方向不對|穿過了|穿出|懸空了|不一致/;
function parseChecklist(text) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const fenced = src.match(/```\s*看圖檢查[^\n]*\n([\s\S]*?)```/);
  let body = fenced?.[1];
  if (body == null) {
    const m = src.match(/(?:^|\n)\s*(?:#+\s*)?\**看圖檢查\**\s*[:：]?\s*\n([\s\S]*)/);
    if (m) {
      const lines = [];
      for (const line of m[1].split('\n')) {
        if (/^\s*(?:[-•*·]|\d+[.、)])\s*\S/.test(line)) lines.push(line);
        else if (lines.length && !line.trim()) break;
        else if (lines.length) break;
      }
      body = lines.join('\n');
    }
  }
  const items = String(body || '').split('\n').map(l => l.trim()).filter(l => /^(?:[-•*·]|\d+[.、)])\s*\S/.test(l));
  const bad = items.filter(l => {
    const head = l.split(/[。；;]/)[0];
    return BAD_RE.test(l) && !OK_RE.test(head);
  });
  return { found: items.length > 0, items, bad, relation: items.some(l => /關係|相對位置|和其他部件|與其他部件|接合|穿過環|穿過導環/.test(l)) };
}

function retryPrompt(checks) {
  return [
    '驗收沒有通過。以下是失敗的驗收指令與輸出：',
    ...checks.filter(r => !r.ok).map(r => `$ ${r.cmd}\n${r.output}`),
    '請修正後再交件。回覆最後請用以下教訓區塊，每項一句話。\n```教訓\n問題：…\n解法：[選擇適用分類] …\n驗證：…\n```',
  ].join('\n\n');
}

module.exports = { checkProvider, parseChecklist, REF_PICK, Runner, failureKind, runCheck, RULES, extractMemory, overlap, retryPrompt };
