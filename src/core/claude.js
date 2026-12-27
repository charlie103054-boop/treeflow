// 在背景執行 Claude Code 命令列（claude -p），用使用者自己的訂閱登入。
// 提示文字從 stdin 送進去，避免 Windows 命令列的引號問題。
'use strict';

const ledger = require('./usage');
const { aiSpawn: spawn } = require('./child-env');
const { childEnv } = require('./child-env');

let tokenProvider;
function setTokenProvider(fn) { tokenProvider = fn; }

function claudeEnv(base) {
  let token;
  try { token = tokenProvider?.(); }
  catch { console.warn('無法取得 Claude 登入權杖，沿用原本登入。'); }
  if (!token) return base;
  const env = childEnv(base);
  for (const key of Object.keys(env)) {
    if (/^ANTHROPIC_(API_KEY|AUTH_TOKEN)$/i.test(key)) delete env[key];
  }
  env.CLAUDE_CODE_OAUTH_TOKEN = token;
  return env;
}

function runClaude(options = {}) {
  return require('./reserve').guarded('Claude', options, (watch, profile) => startClaude(options, watch, profile));
}

function startClaude({ cmd = 'claude', args = [], input = '', cwd, env, timeoutMs = 30 * 60 * 1000, onEvent = () => {}, onSpawn = () => {}, track }, watch, profile) {
  return new Promise((done) => {
    const entry = ledger.begin(track, 'Claude', profile?.id);
    // 不管成功、失敗或中途停掉，都附上用量並記帳。
    const resolve = (res) => {
      const usage = ledger.claudeRun(res.result, res.events);
      const reported = usage.costUsd;
      usage.costUsd = ledger.claudeCost(res.result?.session_id, reported, track?.dir, profile?.id);
      if (usage.costUsd !== reported) usage.costTotal = reported;
      entry.end(usage, res.ok ? '成功' : res.timedOut ? '逾時' : res.result ? '失敗' : '中斷');
      done({ ...res, usage });
    };
    let child;
    const vars = profile ? require('./accounts').environment('Claude',profile,{...process.env,...env}) : claudeEnv({ ...process.env, ...env });
    const token = vars.CLAUDE_CODE_OAUTH_TOKEN;
    const mask = text => token ? text.replaceAll(token, '[已遮蔽]') : text;
    const parse = line => JSON.parse(mask(line), (_, v) => typeof v === 'string' ? mask(v) : v);
    try {
      child = spawn(cmd, args, { cwd, env: vars, windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: mask(`無法啟動 ${cmd}：${e.message}`), result: null, events: [] });
      return;
    }
    onSpawn(child);
    watch?.spawned(child);
    const events = [];
    let buf = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const ev = parse(line);
          events.push(ev);
          entry.session(ev?.session_id);
          if (!profile && ev?.type === 'rate_limit_event') {
            try { require('./quota').observeClaude(ev.rate_limit_info); } catch {}
          }
          onEvent(ev);
          watch?.event(ev);
        } catch {
          onEvent({ type: 'raw', text: mask(line) });
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      const missing = e.code === 'ENOENT';
      resolve({
        ok: false,
        error: mask(missing ? `找不到 ${cmd}。請確認已安裝 Claude Code，並在設定裡填對指令位置。` : e.message),
        result: null,
        events,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) {
        try {
          events.push(parse(buf.trim()));
        } catch {}
      }
      const result = [...events].reverse().find((e) => e.type === 'result') || null;
      let error = null;
      if (timedOut) error = '超過時間上限，已停止';
      else if (!result) error = (mask(stderr.trim()) || `claude 結束碼 ${code}`).slice(0, 2000);
      else if (result.is_error) error = String(result.result || result.subtype || '執行失敗').slice(0, 2000);
      resolve({ ok: !error, error, result, events, timedOut, code });
    });
    child.stdin.end(typeof input === 'string' ? mask(input) : input);
  });
}

// 從 result 事件抽出用量
function usageOf(result) {
  return ledger.claudeRun(result);
}

// 把串流事件整理成給人看的一行字
function describeEvent(ev) {
  if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    return ev.message.content
      .map((b) => {
        if (b.type === 'text') return b.text;
        if (b.type === 'tool_use') {
          const t = b.input || {};
          return `🔧 ${b.name} ${t.file_path || t.path || t.command || ''}`.trim();
        }
        return null;
      })
      .filter(Boolean)
      .join('\n');
  }
  if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
    const denied = ev.message.content.filter((b) => b.type === 'tool_result' && b.is_error);
    if (denied.length) {
      return denied
        .map((b) => '⛔ ' + (typeof b.content === 'string' ? b.content : JSON.stringify(b.content)).slice(0, 300))
        .join('\n');
    }
  }
  if (ev.type === 'system' && ev.subtype === 'api_retry') return `⏳ 重試連線（第 ${ev.attempt} 次，${ev.error}）`;
  if (ev.type === 'raw') return ev.text;
  return null;
}

module.exports = { runClaude, usageOf, describeEvent, setTokenProvider, claudeEnv };
