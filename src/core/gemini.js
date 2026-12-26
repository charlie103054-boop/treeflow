// Gemini CLI 和 Antigravity CLI 的背景程序。各自依照命令列協定解析。
// Gemini CLI 沒有 Claude Code 那種逐檔檢查的 hook，因此沿用與 Codex 相同的「隔離工作區」機制：
// 程式把卡上的檔案複製到 .tree/run/<卡號>/ws，跑完後只把「可寫」清單裡的檔案抄回原位。
'use strict';
const { childEnv } = require('./child-env');

const fs = require('fs');
const path = require('path');
const { aiSpawn: spawn } = require('./child-env');
const ledger = require('./usage');
const { zero } = ledger;

// 反重力當主對話：在只放了關卡設定的空資料夾執行，任何工具都先被關卡拒絕（2026-12-26 用誘餌檔實測）。
// 三層：關卡 hooks.json 全拒、權限 deny、執行中發現任何工具成功就立刻中止並丟掉回覆。
const SEALED_DENY = ['command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'read_file(*)', 'write_file(*)', 'unsandboxed(*)'];
function sealAgy(base) {
  const cwd = path.join(base, 'empty'), dir = path.join(cwd, '.agents'), gate = path.join(dir, 'deny.cmd');
  // 關卡指令的路徑有空白或特殊字元時可能跑不起來，跑不起來等於沒有關卡
  if (!/^[\w:\\/.~-]+$/.test(gate)) throw Error('暫存資料夾的路徑有空白或特殊字元，為了安全先不用反重力');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(gate, '@echo off\r\necho {"decision":"deny","reason":"no tools here, answer with text only"}\r\n');
  fs.writeFileSync(path.join(dir, 'hooks.json'), JSON.stringify({ 'treeflow-gate': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: gate, timeout: 10 }] }] } }));
  return cwd;
}
const sealedArgs = model => ['--input-format', 'stream-json', '--output-format', 'stream-json', '--no-server', '--disable-slash-commands',
  '--mode', 'accept-edits', '--settings', JSON.stringify({ permissions: { deny: SEALED_DENY } }), ...(model ? ['--model', model] : [])];
const toolRan = step => step?.state === 'DONE' && step.tool_name !== 'finish' && !!(step.tool_name || /^(tool|subagent)$/.test(step.step_type));

function runGemini({ antigravity = false, sealed = false, cmd = 'gemini', args = [], input = '', cwd, env, timeoutMs = 30 * 60 * 1000, onEvent = () => {}, onSpawn = () => {}, track }) {
  return new Promise((done) => {
    const entry = ledger.begin(track, antigravity ? 'Antigravity' : 'Gemini');
    const resolve = (res) => {
      entry.end(res.usage, res.ok ? '成功' : res.timedOut ? '逾時' : '失敗');
      done(res);
    };
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: childEnv(env), windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: `無法啟動 ${cmd}：${e.message}`, events: [], usage: zero() });
      return;
    }
    onSpawn(child);
    const events = [];
    const usage = zero();
    let sessionId = null;
    let failure = null;
    let finished = false;
    let lastMessage = '';
    let buf = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    const handle = (ev) => {
      if (antigravity) {
        if (ev?.event === 'init') {
          sessionId = ev.conversation_id || null;
          return;
        }
        if (ev?.event === 'step_update') {
          const step = ev.step_update;
          if (sealed && toolRan(step)) {
            failure = '反重力用了不該用的工具（' + (step.tool_name || step.step_type) + '），已中止，這次的回覆不採用';
            child.kill();
            return;
          }
          if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string')
            onEvent({type:'message',role:'assistant',content:step.text_delta});
          return;
        }
        if (ev?.event === 'error') {
          failure = ev.error?.message || ev.error || 'Antigravity CLI 執行失敗';
          return;
        }
        if (ev?.event !== 'result') return;
        if (finished) { failure = 'Antigravity 回傳多個結案結果'; return; }
        finished = true;
        if (sealed && failure) return;
        const result = ev.result;
        if (result?.status !== 'SUCCESS') {
          failure = result?.error?.message || result?.error || 'Antigravity 未完成任務';
          return;
        }
        sessionId = result.conversation_id || sessionId;
        lastMessage = typeof result.response === 'string' ? result.response : '';
        if (!lastMessage.trim()) failure = 'Antigravity 沒有交付回覆';
        for (const [key,name] of [['inputTokens','input_tokens'],['outputTokens','output_tokens']]) {
          const value = result.usage?.[name];
          if (Number.isSafeInteger(value) && value > 0) usage[key] = value;
        }
        events.push(ev);
        return;
      }
      events.push(ev);
      if (ev.session_id && !sessionId) sessionId = ev.session_id;
      if (ev.type === 'init' && ev.session_id) sessionId = ev.session_id;
      if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
        lastMessage += ev.content;
      }
      if (ev.type === 'result') {
        const st = ev.stats || ev.usage || {};
        usage.inputTokens += st.input_tokens || st.prompt_tokens || 0;
        usage.outputTokens += st.output_tokens || st.candidates_tokens || 0;
        if (ev.status === 'error' || ev.is_error) {
          failure = (ev.error && (ev.error.message || ev.error)) || ev.result || '執行失敗';
        }
      }
      if (ev.type === 'error') {
        failure = (ev.error && ev.error.message) || ev.message || '執行失敗';
      }
      onEvent(ev);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          handle(JSON.parse(line));
        } catch {
          onEvent({ type: 'raw', text: line });
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        error: e.code === 'ENOENT' ? `找不到 ${cmd}。請確認已安裝所選的 Google CLI 並登入，或在設定裡填對指令位置。` : e.message,
        events,
        usage,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) {
        try {
          handle(JSON.parse(buf.trim()));
        } catch {}
      }
      let error = null;
      if (timedOut) error = '超過時間上限，已停止';
      else if (failure) error = String(failure).slice(0, 2000);
      else if (code !== 0) error = (stderr.trim() || `Google CLI 結束碼 ${code}`).slice(-2000);
      else if (antigravity && !finished) error = 'Antigravity 未回傳完整結果，已停止驗收';
      if (antigravity && /not signed in|authentication required|not logged in/i.test(error || stderr))
        error = '請至設定按「登入 Antigravity」，完成 Google 登入後再執行。';
      if (antigravity && !sealed && !error && /tool .*(?:denied|requires approval)|permission denied|not allowed by policy/i.test(stderr))
        error = 'Antigravity 有操作被拒絕，請核對工作範圍。';
      resolve({ ok: !error, error, events, usage, sessionId, lastMessage, timedOut, code });
    });
    child.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') failure = '傳送工作內容失敗';
    });
    child.stdin.end(antigravity ? JSON.stringify({event:'user',message:{content:input}}) + '\n' : input);
  });
}

function describeGeminiEvent(ev) {
  if (ev.type === 'raw') return ev.text;
  if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
    const text = ev.content.trim();
    return text || null;
  }
  if (ev.type === 'tool_use') {
    const t = ev.parameters || ev.input || {};
    const name = ev.tool_name || ev.name || 'tool';
    return `🔧 ${name} ${t.file_path || t.path || t.absolute_path || t.command || ''}`.trim();
  }
  if (ev.type === 'tool_result' && (ev.status === 'error' || ev.is_error)) {
    const msg = typeof ev.output === 'string' ? ev.output : (ev.error && ev.error.message) || '';
    return msg ? `⛔ ${msg.slice(0, 300)}` : '⛔ 工具執行失敗';
  }
  return null;
}

// Windows 上優先使用 gemini.cmd，避免觸發 PowerShell ExecutionPolicy
function findGemini(cmd) {
  if (cmd && cmd !== 'gemini') return cmd;
  if (process.platform === 'win32' && process.env.APPDATA) {
    const candidate = path.join(process.env.APPDATA, 'npm', 'gemini.cmd');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'gemini';
}

// 主對話只准讀檔。管理者層級的政策優先於使用者設定；沒列出的工具（寫檔、指令、網路、MCP）一律禁止。
const READ_ONLY_POLICY = `[[rule]]
toolName = "*"
decision = "deny"
priority = 900
denyMessage = "主對話只能讀檔，不能改檔或執行指令。"

[[rule]]
toolName = "*"
mcpName = "*"
decision = "deny"
priority = 950

[[rule]]
toolName = ["read_file", "read_many_files", "list_directory", "glob", "grep_search", "search_file_content"]
decision = "allow"
priority = 920
`;
const readOnlyArgs = (policyFile, model) => ['-p', '', '-o', 'stream-json', '--approval-mode', 'plan',
  '--admin-policy', policyFile, '--allowed-mcp-server-names', 'none', '-e', 'none', '--skip-trust', ...(model ? ['-m', model] : [])];

module.exports = { sealAgy, sealedArgs, toolRan, READ_ONLY_POLICY, readOnlyArgs, findGemini, runGemini, describeGeminiEvent };
