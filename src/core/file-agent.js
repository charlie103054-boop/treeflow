// 每個檔案專屬的 agent 對話：只讀該檔，可提任務卡、轉達需求、存記憶。
'use strict';
const { maskAnthropic } = require('./secrets');

const fs = require('fs');
const path = require('path');
const { runClaude } = require('./claude');
const cardsMod = require('./cards');
const agents = require('./agents');
const { clip } = require('./context');
const priv = require('./private');

const CARD_BLOCK = /```任務卡[^\n]*\n([\s\S]*?)```/g;
const NEED_BLOCK = /```需求[^\n]*\n([\s\S]*?)```/g;
const MEMORY_BLOCK = /```記憶[^\n]*\n([\s\S]*?)```/g;

function rulesText(rel) {
  return [
    `你是檔案『${rel}』專屬的 AI。你只能讀這個檔案，不能寫檔、不能執行指令。`,
    '只負責這個檔案；要修改它就提任務卡，不要直接改。',
    '提任務卡時輸出 ```任務卡 區塊（YAML）。鍵：目標、完成條件（清單）、驗收指令；選填：細節、上限。「給」會自動固定為這個檔案，不可寫可寫、可讀等範圍欄位。必須符合下面的任務卡規範。',
    '要改別的檔案時，只能用 ```需求 區塊寫出需求文字，由方案 AI 處理，不要自己建卡。',
    '需要長期記住的事，用 ```記憶 區塊寫出完整新記憶（會取代舊記憶，最多 4000 字）。',
    '一律用繁體中文回答。',
    '',
    '【任務卡規範】',
    cardsMod.CARD_RULES || '',
    '',
  ].join('\n');
}

class FileAgent {
  constructor({ tree, cards, runner, settings, chat }) {
    this.tree = tree;
    this.cards = cards;
    this.runner = runner;
    this.settings = settings || {};
    this.chat = chat;
    this.runDir = path.join(tree.dir, '.tree', 'run');
    this.chains = new Map();
  }

  send(fileId, text) {
    const prev = this.chains.get(fileId) || Promise.resolve();
    const p = prev.then(() => this.turn(fileId, text));
    const tail = p.catch(() => {});
    this.chains.set(fileId, tail);
    tail.then(() => {
      if (this.chains.get(fileId) === tail) this.chains.delete(fileId);
    });
    return p;
  }

  rel(node) {
    try {
      const r = this.tree.relOf(this.tree.absPath(node));
      if (r) return String(r).replace(/\\/g, '/');
    } catch {}
    return String(node.name || node.path || '');
  }

  siblingSummaries(node) {
    const out = [];
    let parent = null;
    try {
      parent = this.tree.parentOf(node.id);
    } catch {}
    if (!parent) return out;
    let summaryOf = null;
    try {
      summaryOf = require('./summary').summaryOf;
    } catch {}
    for (const f of this.tree.ownFiles(parent.id) || []) {
      if (f.id === node.id) continue;
      let line = `- ${this.rel(f)}`;
      try {
        const abs = this.tree.absPath(f);
        let s = summaryOf ? summaryOf(this.tree.dir, abs, { description: f.description || '' }) : '';
        if (s && typeof s === 'object') s = s.text || s.content || s.summary || '';
        s = String(s || f.description || '').trim().slice(0, 600);
        if (s) line += '\n' + s;
      } catch {}
      out.push(line);
      if (out.length >= 50) break;
    }
    return out;
  }

  prepareFiles(fileId, abs, rel) {
    fs.mkdirSync(this.runDir, { recursive: true });
    const settingsFile = path.join(this.runDir, `file-agent-${fileId}.settings.json`);
    const scopeFile = path.join(this.runDir, `file-agent-${fileId}.scope.json`);
    const rulesFile = path.join(this.runDir, `file-agent-${fileId}.rules.md`);
    const guard = path.join(__dirname, 'guard.js');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: '*', hooks: [{ type: 'command', command: process.execPath, args: [guard], onFailure: 'block' }] },
          ],
        },
        permissions: { deny: ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Agent', 'Write', 'Edit'] },
      })
    );
    fs.writeFileSync(
      scopeFile,
      JSON.stringify({ projectDir: this.tree.dir, locked: this.tree.root.locked,
        lockLog: path.join(this.runDir, 'spec-blocked.jsonl'), read: [abs], write: [], readDirs: [], writeDirs: [], deny: true })
    );
    fs.writeFileSync(rulesFile, rulesText(rel));
    return { settingsFile, scopeFile, rulesFile };
  }

  async runOnce(fileId, abs, rel, prompt, question = '') {
    priv.scan(this.tree);
    const item = priv.privateItem(this.tree.dir, abs);
    if (item) throw Error(priv.denyText(this.tree.dir, abs, item));
    const { settingsFile, scopeFile, rulesFile } = this.prepareFiles(fileId, abs, rel);
    const anyAi = require('./any-ai');
    const gpt = anyAi.noClaude();
    let model = gpt ? this.settings.codexModel : this.settings.fileAgentModel || 'haiku';
    if (this.settings.autoModel !== false) {
      const long = question.length > 600 || (fs.existsSync(abs) && require('./preview').toLines(fs.readFileSync(abs, 'utf8')).length > 800);
      model = require('./auto').startModel(gpt ? 'GPT' : 'Claude', long ? '中' : '小', this.settings);
    }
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
    if (gpt) // GPT 只收文字，不能自己讀檔
      return (await anyAi.askGpt({ settings: this.settings, model, track: { dir: this.tree.dir, kind: '檔案對話' },
        input: priv.mask(this.tree.dir, maskAnthropic(fs.readFileSync(rulesFile, 'utf8') + '\n你沒有工具，只根據下面的文字回答；需要看檔案內容才能確定的就直說。\n' + prompt)) })).text;
    const res = await runClaude({
      cmd: this.settings.claudeCmd || 'claude',
      args,
      input: priv.mask(this.tree.dir, maskAnthropic(prompt)),
      cwd: this.tree.dir,
      track: { dir: this.tree.dir, kind: '檔案對話', model },
      env: { ELECTRON_RUN_AS_NODE: '1', TREEFLOW_SCOPE: scopeFile },
    });
    const r = res && res.result;
    if (!r || r.is_error || typeof r.result !== 'string') {
      throw new Error((r && typeof r.result === 'string' && r.result) || (res && res.error) || '檔案 AI 沒有回覆');
    }
    return r.result;
  }

  buildPrompt(node, rel, text) {
    const recent = agents.messages(this.tree, node.id).slice(-10);
    const siblings = this.siblingSummaries(node);
    const lines = [
      this.runner?.flow?.recall?.([rel]) || '',require('./lessons').roleRequest,
      '【檔案】',
      `路徑：${rel}`,
      `說明：${node.description || '（尚未讀過）'}`,
      '',
      '【記憶】',
      agents.readMemory(this.tree, node.id) || '（沒有記憶）',
      '',
      '【同分支其他檔案介面摘要】',
      clip(siblings.join('\n'), 6000) || '（沒有其他檔案）',
      '',
      '【最近對話】',
      ...(recent.length ? recent.map((m) => `${m.role}：${clip(m.text, 600)}`) : ['（沒有）']),
      '',
      `【自動派工】${this.settings.autoDispatch ? '開' : '關'}`,
      '',
      '【使用者的話】',
      text,
    ];
    return lines.join('\n');
  }

  apply(node, reply) {
    const cardIds = [];
    let shown = String(reply);
    shown = shown.replace(CARD_BLOCK, (_a, body) => {
      try {
        const id = this.chat.createCard(body, { target: node.id });
        cardIds.push(id);
        const warning = this.cards.get(id).specWarning;
        return `〔已建立 ${id}${warning ? '，' + warning : ''}〕`;
      } catch (e) {
        const reason = e && e.message ? e.message : String(e);
        agents.addMessage(this.tree, node.id, { role: 'system', text: `任務卡建立失敗：${reason}` });
        return '〔任務卡建立失敗〕';
      }
    });
    shown = shown.replace(NEED_BLOCK, (_a, body) => {
      const t = body.trim();
      if (!t) return '';
      this.chat.add('system', '系統', `【來自檔案 ${this.rel(node)} 的需求】\n${t}`);
      return '〔已轉給方案 AI〕';
    });
    shown = shown.replace(MEMORY_BLOCK, (_a, body) => {
      try {
        agents.saveMemory(this.tree, node.id, body.trim());
        return '〔已記住〕';
      } catch (e) {
        agents.addMessage(this.tree, node.id, {
          role: 'system',
          text: `記憶儲存失敗：${e && e.message ? e.message : e}`,
        });
        return '〔記憶儲存失敗〕';
      }
    });
    return { shown: shown.trim(), cardIds };
  }

  async turn(fileId, text) {
    text = maskAnthropic(text);
    const node = this.tree.get(fileId);
    if (!node || node.type !== 'file') throw new Error('不是檔案節點');
    const abs = this.tree.absPath(node);
    const rel = this.rel(node);
    const prompt = this.buildPrompt(node, rel, text);
    agents.addMessage(this.tree, fileId, { role: 'user', text });
    let reply;
    try {
      reply = await this.runOnce(fileId, abs, rel, prompt, text);
    } catch (e) {
      agents.addMessage(this.tree, fileId, {
        role: 'system',
        text: `檔案 AI 這一輪執行失敗：${e && e.message ? e.message : e}`,
      });
      return null;
    }
    const { shown, cardIds } = this.apply(node, require('./lessons').collect(this.runner,'檔案 AI',node.id,reply));
    return agents.addMessage(this.tree, fileId, { role: 'agent', text: shown, cards: cardIds });
  }
}

module.exports = { FileAgent };
