'use strict';
// 只探測本機標準安裝位置。登入動作使用同一組固定路徑和參數，畫面不能傳入任意命令。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { findCodex } = require('./codex');

function fixedPaths() {
  const home = process.env.USERPROFILE || os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const first = (...files) => files.find(file => {
    if (!file || !path.isAbsolute(file)) return false;
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }) || '';
  return {
    claudeCmd: first(path.join(home, '.local', 'bin', 'claude.exe')),
    codexCmd: first(findCodex('codex')),
    geminiCmd: first(path.join(roaming, 'npm', 'gemini.cmd')),
    agyCmd: first(path.resolve(__dirname, '../../工具/Antigravity/agy.exe'),
      path.resolve(__dirname, '../../../../../工具/Antigravity/agy.exe'),
      path.join(local, 'agy', 'bin', 'agy.exe'), path.join(home, '.local', 'bin', 'agy.exe')),
  };
}
function findAgy(cmd) {
  if (cmd && !/^agy(?:\.exe)?$/i.test(cmd)) return cmd;
  return fixedPaths().agyCmd || 'agy';
}
function agyArgs(model) {
  const permissions = { deny: ['command(*)','mcp(*)','read_url(*)','execute_url(*)','download_url(*)'] };
  return ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--no-server', '--disable-slash-commands', '--mode', 'accept-edits',
    '--settings', JSON.stringify({permissions}), ...(model ? ['--model', model] : [])];
}
function offline() {
  return process.env.NODE_TEST_CONTEXT || process.env.TREEFLOW_TEST === '1' || process.env.TREEFLOW_SMOKE;
}
function localCommand(file, args, login = false, timeout = 12000) {
  if (offline()) throw Error('測試與截圖模式不啟動登入程式');
  const env = { ...process.env, NO_COLOR:'1', DISABLE_AUTOUPDATER:'1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1' };
  for (const key of Object.keys(env)) {
    if (/^(?:CLAUDE_CODE_OAUTH_TOKEN|ELECTRON_RUN_AS_NODE)$/i.test(key)) delete env[key];
  }
  return new Promise(resolve => {
    const child = execFile(file, args, { windowsHide:true, cwd:path.dirname(file), timeout: login ? 180000 : timeout,
      maxBuffer: 128*1024, env }, (err, out, diagnostic) =>
      resolve({code:err ? err.code ?? -1 : 0, out, diagnostic}));
    child.stdin?.end();
  });
}
async function inspect(paths = fixedPaths(), run = localCommand) {
  const rows = await Promise.all(Object.entries(paths).map(async ([key,file]) => {
    if (!file) return [key,{path:'', status:'未在標準位置找到'}];
    let status = '已找到指令';
    if (key !== 'geminiCmd') {
      const args = key === 'claudeCmd' ? ['auth','status','--json'] :
        key === 'codexCmd' ? ['login','status'] : ['login','--status'];
      try {
        const {code,out,diagnostic} = await run(file,args);
        let signedIn = code === 0;
        const loggedOut = /not (?:signed|logged) in|not authenticated|請先登入/i.test(out+'\n'+diagnostic);
        if (key === 'claudeCmd' && out.trim().startsWith('{')) {
          const result = JSON.parse(out);
          if (result.loggedIn === false) return [key,{path:file,status:'尚未登入'}];
          signedIn = result.loggedIn === true && code === 0;
        }
        status = loggedOut ? '尚未登入' : signedIn ? '已登入' : '無法確認登入';
      } catch { status = '無法確認登入'; }
    }
    return [key,{path:file,status}];
  }));
  return Object.fromEntries(rows);
}
async function status() {
  if (offline()) return {};
  return inspect();
}
// 登入需要在終端機回答問題或開瀏覽器，所以開一個看得到的 PowerShell 視窗讓使用者自己完成，
// 不在背景等待。路徑和參數都是固定的，畫面只能選三種之一。
const LOGINS = new Map([['agyCmd','Antigravity'],['codexCmd','Codex'],['claudeCmd','Claude']]);
function loginCommand(key) {
  if (!LOGINS.has(key)) throw Error('不支援這個登入選項。');
  const name = LOGINS.get(key);
  const file = fixedPaths()[key];
  if (!file) throw Error('找不到 ' + name + '，請先確認安裝位置。');
  const args = key === 'claudeCmd' ? ['auth','login'] : ['login'];
  return { name, file, args, text: '& ' + "'" + file.replace(/'/g, "''") + "' " + args.join(' ') };
}
async function login(key, open = openTerminal) {
  if (!LOGINS.has(key)) throw Error('不支援這個登入選項。');
  if (offline()) throw Error('測試與截圖模式不啟動登入程式');
  const { name, text } = loginCommand(key);
  open(text, name);
  return { opened: true, command: text };
}
function openTerminal(command, name) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(?:CLAUDE_CODE_OAUTH_TOKEN|ELECTRON_RUN_AS_NODE)$/i.test(k)) delete env[k];
  }
  const script = "$Host.UI.RawUI.WindowTitle = 'TreeFlow：登入 " + name + "'; " + command +
    "; Write-Host ''; Write-Host '完成後可以關閉這個視窗，回到 TreeFlow 按「檢查登入」。'";
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // 直接啟動的 PowerShell 沒有主控台會立刻結束，所以用 start 開新視窗。
  // 指令以 UTF-16LE base64 傳入，避免 cmd 解讀路徑裡的 & 或 % 等符號。
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const comspec = process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const line = '/d /c start "TreeFlow" "' + shell + '" -NoExit -NoProfile -EncodedCommand ' + encoded;
  const child = require('node:child_process').spawn(comspec, [line],
    { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, env,
      cwd: process.env.USERPROFILE || os.homedir() });
  child.on('error', () => {});
  child.unref();
}
module.exports = { localCommand, findAgy, agyArgs, inspect, status, login, loginCommand, openTerminal };

