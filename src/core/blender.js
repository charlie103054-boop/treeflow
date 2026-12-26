'use strict';
const { childEnv } = require('./child-env');
const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

let cached; // undefined = 尚未搜尋

function isFile(p) {
  try { return !!p && fs.statSync(p).isFile(); } catch { return false; }
}

function listDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function fixLauncher(p) {
  if (p && /blender-launcher\.exe$/i.test(p)) {
    const exe = path.join(path.dirname(p), 'blender.exe');
    if (isFile(exe)) return exe;
  }
  return p;
}

function resolveLnk(lnk) {
  try {
    const r = spawnSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(New-Object -ComObject WScript.Shell).CreateShortcut('" + lnk.replace(/'/g, "''") + "').TargetPath",
    ], { env: childEnv(), encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const t = String(r.stdout || '').trim();
    return t || null;
  } catch { return null; }
}

function collectLnks(dir, out) {
  for (const name of listDir(dir)) {
    const full = path.join(dir, name);
    if (/\.lnk$/i.test(name)) out.push(full);
    else {
      try {
        if (fs.statSync(full).isDirectory()) {
          for (const n2 of listDir(full)) if (/\.lnk$/i.test(n2)) out.push(path.join(full, n2));
        }
      } catch { /* ignore */ }
    }
  }
}

function search(settings) {
  if (settings && settings.blenderPath && isFile(settings.blenderPath)) {
    return path.resolve(settings.blenderPath);
  }
  if (process.env.BLENDER_PATH && isFile(process.env.BLENDER_PATH)) {
    return path.resolve(process.env.BLENDER_PATH);
  }

  if (process.platform === 'win32') {
    const lnks = [];
    const sm = ['Microsoft', 'Windows', 'Start Menu', 'Programs'];
    if (process.env.APPDATA) {
      const base = path.join(process.env.APPDATA, ...sm);
      for (const n of listDir(base)) {
        if (/^Blender/i.test(n)) {
          const full = path.join(base, n);
          if (/\.lnk$/i.test(n)) lnks.push(full);
          else collectLnks(full, lnks);
        }
      }
    }
    if (process.env.ProgramData) {
      const base = path.join(process.env.ProgramData, ...sm);
      for (const n of listDir(base)) {
        if (/^Blender/i.test(n)) {
          const full = path.join(base, n);
          if (/\.lnk$/i.test(n)) lnks.push(full);
          else collectLnks(full, lnks);
        }
      }
    }
    for (const l of lnks) {
      const t = fixLauncher(resolveLnk(l));
      if (t && /blender\.exe$/i.test(t) && isFile(t)) return path.resolve(t);
    }

    for (const d of ['C', 'D', 'E', 'F']) {
      const root = d + ':\\';
      const pf = path.join(root, 'Program Files', 'Blender Foundation');
      for (const v of listDir(pf).sort().reverse()) {
        const p = path.join(pf, v, 'blender.exe');
        if (isFile(p)) return p;
      }
      const p2 = path.join(root, 'Blender', 'blender.exe');
      if (isFile(p2)) return p2;
    }
    for (const d of ['C', 'D', 'E', 'F']) {
      for (const sub of [
        ['Program Files (x86)', 'Steam'],
        ['Program Files', 'Steam'],
        ['Steam'],
        ['SteamLibrary'],
      ]) {
        const p = path.join(d + ':\\', ...sub, 'steamapps', 'common', 'Blender', 'blender.exe');
        if (isFile(p)) return p;
      }
    }
  }
  return null;
}

function findBlender(settings) {
  if (cached !== undefined) return cached;
  const r = search(settings);
  cached = r || null;
  return cached;
}
findBlender.reset = function reset() { cached = undefined; };

const PY_SCRIPT = [
  'import bpy, sys, math',
  'from mathutils import Vector',
  'argv = sys.argv',
  'extra = argv[argv.index("--") + 1:] if "--" in argv else []',
  'out_path = extra[0] if len(extra) > 0 else "preview.png"',
  'size = int(extra[1]) if len(extra) > 1 else 512',
  'scene = bpy.context.scene',
  'for eng in ("BLENDER_WORKBENCH", "BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):',
  '    try:',
  '        scene.render.engine = eng',
  '        break',
  '    except Exception:',
  '        pass',
  'mn = Vector((1e18, 1e18, 1e18))',
  'mx = Vector((-1e18, -1e18, -1e18))',
  'found = False',
  'for ob in scene.objects:',
  '    if ob.type != "MESH":',
  '        continue',
  '    for c in ob.bound_box:',
  '        w = ob.matrix_world @ Vector(c)',
  '        for i in range(3):',
  '            mn[i] = min(mn[i], w[i])',
  '            mx[i] = max(mx[i], w[i])',
  '        found = True',
  'if found:',
  '    center = (mn + mx) / 2',
  '    radius = max((mx - mn).length / 2, 0.001)',
  'else:',
  '    center = Vector((0, 0, 0))',
  '    radius = 1.0',
  'cam_data = bpy.data.cameras.new("PreviewCam")',
  'cam = bpy.data.objects.new("PreviewCam", cam_data)',
  'scene.collection.objects.link(cam)',
  'az = math.radians(45)',
  'el = math.radians(30)',
  'direction = Vector((math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el)))',
  'half_fov = min(cam_data.angle_x, cam_data.angle_y) / 2',
  'dist = radius / math.sin(half_fov) * 1.15',
  'cam.location = center + direction * dist',
  'cam.rotation_euler = (center - cam.location).to_track_quat("-Z", "Y").to_euler()',
  'cam_data.clip_start = max(dist / 1000.0, 0.001)',
  'cam_data.clip_end = dist * 10 + radius * 10',
  'scene.camera = cam',
  'scene.render.resolution_x = size',
  'scene.render.resolution_y = size',
  'scene.render.resolution_percentage = 100',
  'scene.render.image_settings.file_format = "PNG"',
  'scene.render.filepath = out_path',
  'bpy.ops.render.render(write_still=True)',
].join('\n');

function renderArgs(blendAbs, outPng, { size = 512 } = {}) {
  return ['-b', blendAbs, '--python-expr', PY_SCRIPT, '--', outPng, String(size)];
}

async function renderPreview(blendAbs, outPng, settings, { timeoutMs = 120000 } = {}) {
  const blender = findBlender(settings);
  if (!blender) return { ok: false, error: '找不到 Blender，請在設定填 Blender 路徑', path: null };

  let cmd = blender;
  let args = renderArgs(blendAbs, outPng);
  const env = childEnv();
  if (/\.(c|m)?js$/i.test(blender)) { // 測試用：以 node 腳本代替 blender
    cmd = process.execPath;
    args = [blender, ...args];
    env.ELECTRON_RUN_AS_NODE = '1';
  }

  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, env, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const timedOut = err.killed || err.signal;
          const msg = timedOut ? 'Blender 渲染逾時' : String(stderr || '').trim().split('\n').slice(-3).join(' ') || err.message;
          return resolve({ ok: false, error: msg, path: null });
        }
        if (!isFile(outPng)) return resolve({ ok: false, error: 'Blender 執行完成但沒有產生預覽圖', path: null });
        resolve({ ok: true, error: null, path: outPng });
      });
  });
}

module.exports = { findBlender, renderArgs, renderPreview };
