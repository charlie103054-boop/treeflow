// 任務卡 AI 在卡裡要求渲染：多角度＋局部特寫，用 Blender 背景渲染成小張 PNG，讓 AI 看圖再修改。
// 請求格式（AI 回覆裡的「渲染」圍欄區塊，內容是 JSON）：
//   {"file":"models/rod.blend","views":["front","side","top","iso"],
//    "closeups":[{"object":"Reel"},{"at":[0,0,1.2],"size":0.15,"view":"side"}],"res":512}
// 也可以用 "script":"build_rod.py"（只限任務卡驗收指令裡本來就會執行的腳本）先建模再渲染。
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { childEnv } = require('./child-env');

const VIEWS = ['front', 'back', 'left', 'right', 'side', 'top', 'bottom', 'iso', 'iso2'];
const VIEW_NAME = { front: '正面', back: '背面', left: '左側', right: '右側', side: '側面', top: '上方', bottom: '下方', iso: '45 度', iso2: '45 度（另一側）' };
const FENCE = '```';

// 取出回覆裡最後一個渲染請求；沒有就回 null，格式錯回 { error }
function parseRequest(text) {
  const blocks = [...String(text || '').matchAll(/```渲染[^\S\r\n]*\r?\n([\s\S]*?)```/g)];
  if (!blocks.length) return null;
  let r;
  try { r = JSON.parse(blocks.at(-1)[1]); } catch { return { error: '渲染請求不是正確的 JSON' }; }
  if (!r || typeof r !== 'object') return { error: '渲染請求格式不對' };
  const file = typeof r.file === 'string' ? r.file.trim() : '';
  const script = typeof r.script === 'string' ? r.script.trim() : '';
  if (!file && !script) return { error: '渲染請求要有 file（.blend）或 script' };
  if (file && !/\.blend$/i.test(file)) return { error: 'file 只能是 .blend' };
  if (script && !/\.py$/i.test(script)) return { error: 'script 只能是 .py' };
  const views = (Array.isArray(r.views) ? r.views : r.views ? [r.views] : ['iso']).map(String).filter(v => VIEWS.includes(v));
  const closeups = (Array.isArray(r.closeups) ? r.closeups : []).filter(c => c && typeof c === 'object').map(c => ({
    ...(typeof c.object === 'string' && c.object.trim() && { object: c.object.trim().slice(0, 80) }),
    ...(Array.isArray(c.at) && c.at.length === 3 && c.at.every(n => Number.isFinite(Number(n))) && { at: c.at.map(Number) }),
    ...(Number(c.size) > 0 && { size: Number(c.size) }),
    view: VIEWS.includes(c.view) ? c.view : 'iso',
  })).filter(c => c.object || c.at);
  return { file, script, views, closeups, res: Number(r.res) || 0 };
}

// 把請求展開成每張圖；上限 left 張
function plan(req, { left, res, maxRes, outDir, prefix }) {
  const size = Math.max(128, Math.min(maxRes, Math.round(req.res || res)));
  const shots = [
    ...req.views.map(v => ({ view: v, label: VIEW_NAME[v] })),
    ...req.closeups.map(c => ({ ...c, label: '特寫 ' + (c.object || c.at.join(',')) + '（' + VIEW_NAME[c.view] + '）' })),
    // 自動特寫：由 Blender 依場景裡的各部件（頂層物件）決定對象，名稱渲染後回填
    ...Array.from({ length: Math.max(0, Math.min(12, Number(req.autoClose) || 0)) }, (_, i) => ({ auto: i, view: 'iso', label: '特寫 部件 ' + (i + 1) })),
  ];
  const kept = shots.slice(0, Math.max(0, left));
  kept.forEach((s, i) => { s.out = path.join(outDir, `${prefix}-${i + 1}-${s.object || s.at || s.auto != null ? 'close' : s.view}.png`); });
  return { size, shots: kept, dropped: shots.length - kept.length };
}

const PY = String.raw`
import bpy, sys, json, math, runpy
from mathutils import Vector
spec = json.loads(sys.argv[sys.argv.index('--') + 1])
if spec.get('script'):
    runpy.run_path(spec['script'], run_name='__main__')
if spec.get('module'):
    # 部件模組：清空預設場景，只載入這個模組並呼叫 build()
    import os, importlib.util
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    mp = spec['module']
    for d in [os.path.dirname(mp)] + spec.get('paths', []):
        if d not in sys.path:
            sys.path.insert(0, d)
    def tf_load(path, name):
        ms = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(ms)
        ms.loader.exec_module(mod)
        if not hasattr(mod, 'build'):
            print('TFRENDER-ERR 模組沒有 build()，只執行了模組本身'); return
        try:
            mod.build()
        except TypeError:
            mod.build(None)
    # 同批已完成的其他部件：先載入當參考，染成淺灰半透明（本卡部件保持原本材質顏色）
    for i, cp in enumerate(spec.get('context', [])):
        before = set(bpy.data.objects)
        try:
            tf_load(cp, 'tf_ctx_%d' % i)
        except Exception as e:
            print('TFRENDER-ERR 參考部件載入失敗 ' + os.path.basename(cp) + '：' + str(e)); continue
        for ob in set(bpy.data.objects) - before:
            ob['tf_context'] = 1
    tf_load(mp, 'tf_part_module')
scene = bpy.context.scene
CTX = [o for o in scene.objects if o.get('tf_context')]
try:
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.display.shading.light = 'STUDIO'
    scene.display.shading.color_type = 'MATERIAL'
    scene.display.shading.show_cavity = True
except Exception:
    pass
if CTX:
    # 本卡部件高亮（橘色），其他部件淺灰半透明
    try:
        scene.display.shading.color_type = 'OBJECT'
        for o in scene.objects:
            o.color = (0.8, 0.8, 0.82, 0.3) if o.get('tf_context') else (1.0, 0.45, 0.05, 1.0)
    except Exception as e:
        print('TFRENDER-ERR 上色失敗 ' + str(e))
size = int(spec['size'])
scene.render.resolution_x = size
scene.render.resolution_y = size
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
KINDS = ('MESH', 'CURVE', 'SURFACE', 'META', 'FONT')
def bbox(objs):
    mn = Vector((1e18, 1e18, 1e18)); mx = Vector((-1e18, -1e18, -1e18)); found = False
    for ob in objs:
        if ob.type not in KINDS or ob.hide_render:
            continue
        for c in ob.bound_box:
            w = ob.matrix_world @ Vector(c)
            for i in range(3):
                mn[i] = min(mn[i], w[i]); mx[i] = max(mx[i], w[i])
            found = True
    return (mn, mx) if found else None
DIRS = {'front': (0, -1, 0), 'back': (0, 1, 0), 'right': (1, 0, 0), 'side': (1, 0, 0), 'left': (-1, 0, 0),
        'top': (0, -0.0001, 1), 'bottom': (0, -0.0001, -1), 'iso': (1, -1, 0.8), 'iso2': (-1, 1, 0.8)}
cam_data = bpy.data.cameras.new('TFRenderCam')
cam_data.type = 'ORTHO'
cam = bpy.data.objects.new('TFRenderCam', cam_data)
scene.collection.objects.link(cam)
scene.camera = cam
whole = bbox(scene.objects) or (Vector((-1, -1, -1)), Vector((1, 1, 1)))
# 自動特寫的對象：有形狀的頂層物件（含子物件），依名稱排序；只有一個時改用它的子物件
tops = sorted([o for o in scene.objects if o.parent is None and o.name != 'TFRenderCam' and not o.get('tf_context') and bbox([o] + list(o.children_recursive))], key=lambda o: o.name)
if len(tops) == 1 and tops[0].children:
    tops = sorted([o for o in tops[0].children if bbox([o] + list(o.children_recursive))], key=lambda o: o.name)
for shot in spec['shots']:
    if shot.get('auto') is not None:
        i = int(shot['auto'])
        if i < len(tops):
            shot['object'] = tops[i].name
            print('TFRENDER-NAME ' + shot['out'] + '\t' + tops[i].name)
for shot in spec['shots']:
    try:
        if shot.get('auto') is not None and not shot.get('object'):
            continue
        if shot.get('object'):
            ob = bpy.data.objects.get(shot['object'])
            if not ob:
                print('TFRENDER-ERR 找不到物件 ' + shot['object']); continue
            box = bbox([ob] + list(ob.children_recursive)) or bbox([ob])
            if not box:
                print('TFRENDER-ERR 物件沒有形狀 ' + shot['object']); continue
            mn, mx = box
            if shot.get('size'):
                c = (mn + mx) / 2; r = float(shot['size'])
                mn, mx = c - Vector((r, r, r)), c + Vector((r, r, r))
        elif shot.get('at'):
            c = Vector(shot['at']); r = float(shot.get('size') or 0.1)
            mn, mx = c - Vector((r, r, r)), c + Vector((r, r, r))
        else:
            mn, mx = whole
        center = (mn + mx) / 2
        radius = max((mx - mn).length / 2, 0.0005)
        d = Vector(DIRS[shot['view']]).normalized()
        cam.location = center + d * radius * 4
        cam.rotation_euler = (-d).to_track_quat('-Z', 'Y').to_euler()
        bpy.context.view_layer.update()
        rot = cam.matrix_world.to_3x3()
        right, up = rot @ Vector((1, 0, 0)), rot @ Vector((0, 1, 0))
        corners = [Vector((x, y, z)) for x in (mn.x, mx.x) for y in (mn.y, mx.y) for z in (mn.z, mx.z)]
        su = [p.dot(right) for p in corners]; sv = [p.dot(up) for p in corners]
        cam_data.ortho_scale = max(max(su) - min(su), max(sv) - min(sv), 0.001) * 1.1
        cam_data.clip_start = max(radius / 1000.0, 0.00001)
        cam_data.clip_end = radius * 10
        scene.render.filepath = shot['out']
        bpy.ops.render.render(write_still=True)
        print('TFRENDER-OK ' + shot['out'])
    except Exception as e:
        print('TFRENDER-ERR ' + str(e))
`;

// 執行渲染；回傳 { images:[{file,label}], errors:[] }
function render({ blender, blend, script, module, context = [], paths = [], size, shots, timeoutMs = 240000 }) {
  if (!shots.length) return Promise.resolve({ images: [], errors: ['已達本卡渲染上限'] });
  fs.mkdirSync(path.dirname(shots[0].out), { recursive: true });
  const spec = JSON.stringify({ size, script: script || '', module: module || '', context: module ? context : [], paths, shots: shots.map(({ label, ...s }) => s) });
  let cmd = blender;
  let args = [...(blend ? ['-b', blend] : ['-b', '--factory-startup']), '-Y', '--python-expr', PY, '--', spec];
  const env = childEnv();
  if (/\.(c|m)?js$/i.test(blender)) { // 測試用：以 node 腳本代替 blender
    cmd = process.execPath;
    args = [blender, ...args];
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, env, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = String(stdout || '');
      const errors = [...out.matchAll(/^TFRENDER-ERR (.*)$/gm)].map(m => m[1].trim());
      if (err) errors.push(err.killed || err.signal ? 'Blender 渲染逾時' : String(stderr || '').trim().split('\n').slice(-3).join(' ') || err.message);
      const names = new Map([...out.matchAll(/^TFRENDER-NAME (.*)\t(.*)$/gm)].map(m => [m[1].trim(), m[2].trim()]));
      const images = shots.filter(s => { try { return fs.statSync(s.out).size > 0; } catch { return false; } })
        .map(s => ({ file: s.out, label: names.has(s.out) ? '特寫 ' + names.get(s.out) + '（' + VIEW_NAME[s.view] + '）' : s.label }));
      resolve({ images, errors });
    });
  });
}

// 給 AI 的說明（卡涉及建模時加進提示）
function instructions(limit, res) {
  return [
    '【看渲染圖】這是建模卡：完成前一定要看過成品的渲染圖。修改模型後請主動要求渲染、看圖確認再交件；若你沒有要求，交件時系統也會自動渲染一次給你看，看過才算完成（本卡最多 ' + limit + ' 張，預設 ' + res + 'px）。',
    '在回覆最後寫一個「渲染」圍欄區塊（JSON），系統會渲染並把圖給你，你看完再決定要不要修改：',
    FENCE + '渲染',
    '{"file":"相對路徑.blend","views":["front","side","top","iso"],"closeups":[{"object":"物件名稱"},{"at":[0,0,1.2],"size":0.15,"view":"side"}],"res":512}',
    FENCE,
    '視角可用：front、back、left、right、side、top、bottom、iso、iso2。closeups 是局部特寫：object＝以該物件為中心；at＝以座標為中心、size＝半徑。res 可調高看細節。',
    '若模型由腳本產生，可改用 "script":"腳本.py"：驗收指令裡會執行的腳本會整支執行；本卡負責的部件模組（有 build() 的 .py）會在空場景只載入該模組、呼叫 build() 後渲染。看完確定沒問題就不要再附渲染區塊。',
  ].join('\n');
}

module.exports = { parseRequest, plan, render, instructions, VIEWS, PY };
