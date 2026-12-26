// AI 試玩：一個只能試玩、不能改東西的 Claude，透過 Roblox 官方 Studio MCP 走一遍「能玩」那一輪。
// 程式先做硬檢查（試玩、自我測試、輸出視窗錯誤），再讓 AI 照步驟操作並回報；改程式一律走任務卡。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runClaude } = require('./claude');
const studioSync = require('./studio-sync');

// 只給試玩與唯讀工具：沒有 execute_luau、multi_edit、save_place、generate_*、insert_asset 等會改場景的工具。
const TOOLS = ['list_roblox_studios', 'get_studio_state', 'start_stop_play', 'user_keyboard_input', 'user_mouse_input',
  'character_navigation', 'screen_capture', 'get_console_output', 'script_read', 'script_search', 'script_grep',
  'search_game_tree', 'inspect_instance'];
const ALLOWED = TOOLS.map(t => 'mcp__Roblox_Studio__' + t);
const DENIED = ['execute_luau', 'multi_edit', 'save_place', 'close_place', 'open_place', 'insert_asset', 'upload_image',
  'generate_scene', 'generate_mesh', 'generate_material', 'generate_texture', 'generate_avatar', 'generate_animation',
  'generate_animation_from_video', 'generate_procedural_model', 'auto_setup_avatar', 'segment_mesh', 'open_cloud_invoke',
  'request_permission_change', 'create_skill', 'edit_skill', 'subagent', 'open_plugin', 'http_get', 'store_image',
  'submit_feedback', 'video_capture'].map(t => 'mcp__Roblox_Studio__' + t);

const DEFAULT_STEPS = ['進入遊戲（角色出生、介面出現）', '做一次主要玩法', '拿到獎勵', '再玩一次'];
// 各方案自己的步驟留在本機：<方案>/.tree/playtest-steps.json，內容是文字陣列
function planSteps(dir) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dir, '.tree', 'playtest-steps.json'), 'utf8'));
    if (Array.isArray(list) && list.length && list.every(x => typeof x === 'string' && x.trim())) return list.slice(0, 20);
  } catch {}
  return null;
}

function prompt({ studio, steps, design }) {
  return [
    '你是 Roblox 遊戲的試玩員。只能用提供的 Studio 工具試玩與觀察，不能修改任何腳本或場景。',
    `Studio：${studio.name}（studio_id: ${studio.id}）。目前是編輯模式。`,
    '請：1. start_stop_play 開始試玩；2. 依序嘗試下面每一步，用鍵盤、滑鼠、角色移動操作，用 screen_capture 看畫面，用 get_console_output 看錯誤；3. 結束一定要 start_stop_play 停止試玩。',
    '每一步最多試三次，做不到就記下原因換下一步。不要猜測沒看到的結果。',
    '步驟：', ...steps.map((s, i) => `${i + 1}. ${s}`),
    design ? '\n遊戲設計摘要（用來理解操作方式）：\n' + design.slice(0, 6000) : '',
    '\n最後只輸出一個 JSON（不要其他文字）：{"steps":[{"name":"步驟","ok":true,"note":"看到什麼／錯誤訊息"}],"problems":["要修的問題，一條一句"],"summary":"一句話結論"}',
  ].join('\n');
}

function failedSteps(result) {
  if (result && Array.isArray(result.steps)) return result.steps.filter(x => !x.ok).map(x => x.name + (x.detail ? '（' + x.detail + '）' : '')).join('；').slice(0, 400);
  return JSON.stringify(result).slice(0, 300);
}

function parseReport(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) throw Error('試玩員沒有回傳報告');
  const r = JSON.parse(m[0]);
  if (!Array.isArray(r.steps)) throw Error('試玩報告格式錯誤');
  r.problems = Array.isArray(r.problems) ? r.problems.map(String) : [];
  r.ok = r.steps.every(s => s.ok === true) && !r.problems.length;
  return r;
}

function mcpConfig() {
  const cmd = studioSync.defaultCommand();
  const file = path.join(os.tmpdir(), 'treeflow-studio-mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { Roblox_Studio: { command: cmd.file, args: cmd.args } } }));
  return file;
}

// mode：'auto' 自動；'ask' 只在使用者按按鈕時；'off' 關閉。force 表示使用者按了按鈕。
async function run(p, { settings = {}, force = false, mcp, runAi = runClaude, steps, sleepMs } = {}) {
  const mode = settings.aiPlaytest || 'auto';
  if (mode === 'off' || (mode === 'ask' && !force)) return { skipped: mode === 'off' ? 'AI 試玩已關閉' : '等你按「開始 AI 試玩」' };
  if (runAi === runClaude && require('./any-ai').missing('Claude')) return { skipped: 'AI 試玩需要 Claude（要操作 Studio），這次跳過，沒有算通過' };
  const c = require('./roblox').config(p);
  if (!c) return { skipped: '沒有連接 Roblox 場景' };
  const own = !mcp;
  mcp ||= await new studioSync.StudioMcp().start();
  let studio, hard;
  try {
    studio = await studioSync.findStudio(mcp, c.placeId);
    if (!studio) return { skipped: 'Studio 沒有開著這個場景' };
    if (studio.mode !== 'Edit') return { skipped: 'Studio 正在試玩中（可能是你在玩），先不打擾' };
    hard = await studioSync.smoke(mcp, studio, sleepMs == null ? {} : { sleep: () => new Promise(r => setTimeout(r, sleepMs)) });
  } finally { if (own) mcp.close(); }
  const scripted = hard.clientTest?.ok === true;
  let design = '';
  try { design = fs.readFileSync(path.join(p.tree.dir, '設計摘要.md'), 'utf8'); } catch {}
  const res = await runAi({
    cmd: settings.claudeCmd || 'claude',
    args: ['-p', '--output-format', 'json', '--model', settings.playtestModel || 'haiku', '--no-session-persistence',
      '--mcp-config', mcpConfig(), '--strict-mcp-config', '--tools', '', '--allowedTools', ALLOWED.join(','), '--disallowedTools', DENIED.join(','),
      '--max-turns', '60'],
    input: prompt({ studio, steps: steps || planSteps(p.tree.dir) || p.tree.root?.playSteps || DEFAULT_STEPS, design }) + (scripted ?
      '\n\n程式已用真的 Remote 自動走完這一輪而且全部通過。你的重點是看畫面與手感：介面是否清楚、有沒有重疊、提示是否看得懂；看不到畫面就照實說。' : ''),
    cwd: p.tree.dir,
    timeoutMs: 15 * 60 * 1000,
    track: { dir: p.tree.dir, kind: 'AI 試玩', model: settings.playtestModel || 'haiku' },
  });
  let ai;
  try {
    if (!res.ok) throw Error(res.error || '試玩員執行失敗');
    ai = parseReport(res.result?.result);
  } catch (e) { ai = { ok: false, steps: [], problems: [e.message], summary: e.message }; }
  const problems = [...hard.errors.map(e => '輸出視窗錯誤：' + e),
    ...(hard.selfTest && hard.selfTest.ok === false ? ['自我測試失敗：' + JSON.stringify(hard.selfTest.result).slice(0, 300)] : []),
    ...(hard.clientTest && hard.clientTest.ok === false ? ['玩家流程測試失敗：' + failedSteps(hard.clientTest.result)] : []),
    ...(scripted ? [] : ai.problems)];
  // 程式已用真的 Remote 走完一輪時，AI 試玩員（畫面常是黑的）的意見只當參考，不開修正卡。
  return { ok: hard.ok && (scripted || ai.ok), notes: scripted ? ai.problems : [], studio: studio.name, hard, ai, problems, costUsd: res.result?.total_cost_usd || 0 };
}

// 紀錄最近 20 次試玩，給驗收總表看。
function record(p, result) {
  const file = path.join(p.tree.dir, '.tree', 'playtest.json');
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  rows = [...rows, { time: new Date().toISOString(), ...result }].slice(-20);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  return rows;
}

// 試玩結果寫成給人看的文字。
function summary(r) {
  if (r.skipped) return 'AI 試玩略過：' + r.skipped;
  const steps = (r.ai?.steps || []).map(x => (x.ok ? '✓ ' : '✗ ') + x.name + (x.note ? '：' + x.note : '')).join('\n');
  const auto = (r.hard?.clientTest?.result?.steps || []).map(x => (x.ok ? '✓ ' : '✗ ') + x.name + (x.detail ? '：' + x.detail : '')).join('\n');
  return (r.ok ? 'AI 試玩通過' : 'AI 試玩發現問題') + '（' + r.studio + '）\n' + (auto ? '【程式自動走一輪】\n' + auto + '\n【AI 試玩員】\n' : '') + (steps || '（試玩員沒有回報步驟）') +
    (r.problems.length ? '\n問題：\n' + r.problems.map(x => '- ' + x).join('\n') : '') +
    (r.notes?.length ? '\n試玩員的建議（參考，不自動修）：\n' + r.notes.map(x => '- ' + x).join('\n') : '');
}

// 試玩員不能改程式：有問題時交給方案 AI 開修正卡（全自動會自己派工）。
// 連續三次試玩失敗就停，避免無限修；等使用者看過再繼續。
function repairRequest(rows) {
  const last = rows[rows.length - 1];
  if (!last || last.skipped || last.ok) return null;
  const fails = [...rows].reverse().findIndex(x => !x.skipped && x.ok);
  const streak = fails === -1 ? rows.filter(x => !x.skipped).length : fails;
  if (streak > 3) return { stop: true };
  return { text: 'AI 試玩發現下面的問題，請開修正任務卡處理（照設計摘要，不要改遊戲方向）：\n' +
    last.problems.map(x => '- ' + x).join('\n') };
}

module.exports = { run, parseReport, prompt, record, summary, repairRequest, TOOLS, ALLOWED, DENIED, DEFAULT_STEPS, planSteps };
