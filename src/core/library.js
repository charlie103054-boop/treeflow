// 函式庫：每個方案一個。程式掃描代碼檔，每個函式自動登記成一筆，不靠 AI 記得。
// 登記內容：名字、參數、一句說明、別的說法（同義詞）、回傳什麼、在哪個檔、被哪些檔用到。
// 搜尋先比字面，再比意思（中英對照的概念表），只回最符合的 3 個；都不像就老實說沒有。
// 資料存在 .tree/library.json，AI 補充的說明存在同一份的 notes，檔案改了會自動重算。
'use strict';
const fs = require('fs');
const path = require('path');
const priv = require('./private');
const { isSecret, inScopeDir } = require('./guard');

const CODE = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.py', '.lua', '.luau', '.go', '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.java', '.kt', '.swift', '.rs']);
const JS = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx']);
const LUA = new Set(['.lua', '.luau']);
const MAX_FILE = 512 * 1024;
const isCode = file => CODE.has(path.extname(file).toLowerCase());

// ---------- 從代碼抽出函式 ----------

// 從左括號開始找到對應的右括號，參數跨行也能讀完整
function parens(text, open) {
  let depth = 0;
  for (let i = open; i < text.length && i < open + 2000; i++) {
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i]) && --depth === 0) return { inner: text.slice(open + 1, i), end: i + 1 };
  }
  return { inner: '', end: open + 1 };
}
const tidy = s => String(s || '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'function', 'constructor', 'elseif', 'until', 'sizeof', 'using', 'lock', 'new', 'throw']);

function patterns(ext) {
  if (JS.has(ext)) return [
    { re: /^([ \t]*)(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([\w$]+)\s*(?:<[^>(]*>)?\s*(\()/gm },
    { re: /^([ \t]*)(export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*)?(\()/gm, arrow: true },
    { re: /^([ \t]*)(export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?([\w$]+)\s*=>/gm, one: true },
    { re: /^([ \t]*)((?:module\.)?exports\.)([\w$]+)\s*=\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*)?(\()/gm, arrow: true },
    { re: /^([ \t]+)(?:static\s+)?(?:async\s+)?()\*?([\w$]+)\s*(\()/gm, method: true },
  ];
  if (ext === '.py') return [{ re: /^([ \t]*)(?:async\s+)?()def\s+(\w+)\s*(\()/gm, py: true }];
  if (LUA.has(ext)) return [
    { re: /^([ \t]*)(local\s+)?function\s+([\w.:]+)\s*(?:<[^>(]*>)?\s*(\()/gm },
    { re: /^([ \t]*)(local\s+)?([\w.]+)\s*=\s*function\s*(?:<[^>(]*>)?\s*(\()/gm },
  ];
  if (ext === '.go') return [{ re: /^()()func\s+(?:\([^)]*\)\s*)?(\w+)\s*(?:\[[^\]]*\])?\s*(\()/gm }];
  if (ext === '.rs') return [{ re: /^([ \t]*)(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*(?:<[^>(]*>)?\s*(\()/gm }];
  if (ext === '.kt' || ext === '.swift') return [{ re: /^([ \t]*)((?:\w+\s+)*)(?:fun|func)\s+(\w+)\s*(?:<[^>(]*>)?\s*(\()/gm }];
  return [{ re: /^([ \t]*)((?:[\w:<>,*&\[\]?]+\s+)+\**)(\w+)\s*(\()/gm, c: true }];
}

function commentAbove(lines, at) {
  const out = [];
  for (let i = at - 1; i >= 0 && out.length < 20; i--) {
    const t = lines[i].trim();
    if (/^(?:@\w|\[\w)/.test(t) && !out.length) continue; // 裝飾器、屬性
    const m = /^(?:\/\/+|#+(?!include|define|if|end|pragma|region)|--+(?:\[=*\[)?|\/\*+|\*+(?!\/)|\*?\*\/)\s?(.*?)(?:\*\/|\]=*\])?$/.exec(t);
    if (!m) break;
    out.unshift(m[1].trim());
  }
  return out.filter(s => s && !/^[-=*_~#]{3,}$/.test(s) && !/^(?:eslint|ts-|@ts|prettier|luacheck|type:|!)/i.test(s));
}

const RETURNS = /^(?:@returns?|回傳|傳回|拿到|返回|returns?\s*[:：]?)\s*[:：]?\s*(?:\{[^}]*\}\s*)?(.+)$/i;
function describe(comment) {
  let ret = '';
  const text = [];
  for (const line of comment) {
    const r = RETURNS.exec(line);
    if (r && (/^[@回傳拿返]/.test(line) || text.length)) { ret ||= r[1].trim(); if (!/^[@拿]/.test(line)) text.push(line); continue; }
    if (/^@(?:desc(?:ription)?|brief)\s+/.test(line)) text.push(line.replace(/^@\w+\s+/, ''));
    else if (!line.startsWith('@')) text.push(line);
  }
  return { desc: text.join(' ').slice(0, 160), ret: ret.slice(0, 80) };
}

// 略過字串裡的註解符號。註解留空白和換行，才對得回原本的行號與縮排。
function withoutComments(text, ext) {
  const re = LUA.has(ext) ? /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*/g
    : ext === '.py' ? /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#[^\n]*/g
    : /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
  return text.replace(re, s => /^(?:\/|--|#|"""|''')/.test(s) ? s.replace(/[^\n]/g, ' ') : s);
}

// 回傳 [{ name, params, desc, ret, open, line, body }]；open 表示別的檔案可以直接用
function extract(text, file) {
  const ext = path.extname(file).toLowerCase();
  if (!CODE.has(ext)) return [];
  text = String(text).replace(/\r\n/g, '\n');
  const original = text.split('\n');
  text = withoutComments(text, ext);
  const lines = text.split('\n');
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineAt = pos => { let a = 0, b = starts.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (starts[m] <= pos) a = m; else b = m - 1; } return a; };
  const exported = new Set();
  if (JS.has(ext)) {
    for (const m of text.matchAll(/module\.exports\s*=\s*(?:Object\.assign\([^{]*)?{([^}]*)}|^export\s*{([^}]*)}/gm))
      for (const part of (m[1] || m[2] || '').split(',')) {
        const [k, v] = part.split(/:|\bas\b/).map(s => s.replace(/\/\/.*$/gm, '').trim());
        exported.add(v || k); exported.add(k);
      }
    const one = /module\.exports\s*=\s*([\w$]+)\s*;?\s*$/m.exec(text); if (one) exported.add(one[1]);
  }
  let modTable = '';
  if (LUA.has(ext)) modTable = /^return\s+(\w+)\s*;?\s*$/m.exec(text)?.[1] || '';
  // 類別範圍（只分辨方法屬於誰）
  const classes = [];
  if (JS.has(ext) || ext === '.py') for (const m of text.matchAll(/^([ \t]*)(?:export\s+(?:default\s+)?)?class\s+([\w$]+)/gm)) {
    if (m[0].trimStart().startsWith('export')) exported.add(m[2]);
    const at = lineAt(m.index + m[1].length), ind = m[1].length;
    let end = at + 1;
    while (end < lines.length && (!lines[end].trim() || /^[ \t]*/.exec(lines[end])[0].length > ind)) end++;
    classes.push({ name: m[2], from: at, to: end, ind });
  }
  const seen = new Set(), out = [];
  for (const p of patterns(ext)) {
    for (const m of text.matchAll(p.re)) {
      const [, ind, pre, raw] = m, indent = ind.replace(/\t/g, '    ').length;
      let name = raw;
      if (KEYWORDS.has(name)) continue;
      const pos = m.index + m[0].length - 1, at = lineAt(m.index + ind.length);
      const cls = classes.find(c => at > c.from && at < c.to);
      let params, end;
      if (p.one) { params = m[4]; end = m.index + m[0].length; }
      else ({ inner: params, end } = parens(text, pos));
      const after = text.slice(end, end + 200);
      if (p.arrow && !/function/.test(m[0]) && !/^\s*(?::[^={\n]+)?=>/.test(after)) continue;
      if (p.method) {
        if (!cls || indent > cls.ind + 4 || !/^\s*(?::[^={\n]+)?{/.test(after) || at <= cls.from) continue;
        const min = Math.min(...lines.slice(cls.from + 1, cls.to).filter(l => l.trim()).map(l => /^\s*/.exec(l)[0].length));
        if (ind.length !== min) continue;
      } else if (p.c) {
        if (/\b(?:return|else|new|throw|typedef|await|case)\b/.test(pre) || !/^\s*(?:const\b|override\b|noexcept\b|throws\s+[\w, .]+|->\s*[\w:<>]+|:\s*[\w(].*|where\b.*)*\s*(?:{|$)/m.test(after.split(';')[0].slice(0, 120)) || /^\s*;/.test(after)) continue;
      } else if (indent > (cls ? cls.ind + 8 : 0) && !['.kt', '.swift', '.rs'].includes(ext)) continue;
      if (cls && (p.method || p.py)) {
        if (indent <= cls.ind) name = raw;
        else { if (raw.startsWith('_') || raw.startsWith('#')) continue; name = cls.name + '.' + raw; }
      }
      if (seen.has(name + '@' + at)) continue;
      seen.add(name + '@' + at);
      if (out.some(f => f.line === at + 1)) continue;
      // 函式本文：到縮排回到同一層為止
      let stop = lineAt(end - 1) + 1;
      while (stop < lines.length && (!lines[stop].trim() || /^\s*/.exec(lines[stop])[0].length > ind.length)) stop++;
      const body = lines.slice(at, stop).join('\n');
      let comment = commentAbove(original, at);
      if (!comment.length && ext === '.py') {
        const doc = /^\s*[rRuU]?("""|''')([\s\S]*?)\1/.exec(original.slice(lineAt(end - 1) + 1, stop).join('\n'));
        if (doc) comment = doc[2].split('\n').map(s => s.trim()).filter(Boolean).slice(0, 4);
      }
      const { desc, ret } = describe(comment);
      const last = name.split(/[.:]/).at(-1);
      const open = JS.has(ext) ? exported.has(name.split('.')[0]) || /export/.test(pre || '')
        : LUA.has(ext) ? !(pre || '').trim() && (!modTable || !name.includes('.') && !name.includes(':') || name.split(/[.:]/)[0] === modTable)
        : ext === '.py' ? !name.split('.').some(x => x.startsWith('_')) : ext === '.go' ? /^[A-Z]/.test(name)
        : ext === '.rs' ? !!pre : !/\bprivate\b/.test(pre || '');
      out.push({ name, last, params: tidy(params.replace(/\bself\s*,?\s*/, ext === '.py' ? '' : '$&')), desc, ret, open, line: at + 1, body });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

// ---------- 意思：中英對照的概念表 ----------
// 每行一個概念，詞可以是中文片段或英文單字（英文比整個字）。
const CONCEPTS = `
加 增加 給 發放 賺 獲得 得到 領 補充 入帳 add give grant award earn gain increase increment credit reward
扣 減 花 花掉 付 付錢 付款 購買 買 消耗 用掉 扣除 spend pay buy purchase deduct subtract decrease decrement cost consume charge debit
錢 多少錢 金幣 硬幣 貨幣 餘額 錢包 money coin coins gold cash currency balance wallet credits
賣 出售 換錢 賣掉 sell sale
價格 價錢 多少錢 定價 price cost pricing
存 存檔 儲存 保存 記錄 記住 存起來 寫入 save store persist write record dump
讀 讀取 載入 讀檔 拿出 打開 取回 load read fetch open restore import
刪 刪除 移除 拿掉 清掉 丟掉 去掉 delete remove drop erase discard unset
清空 重設 重置 歸零 還原成 從頭 reset clear flush wipe reinit
建立 新增 生成 產生 做出 生出 造 create make new build generate spawn construct instantiate
更新 修改 改 改變 調整 變更 update modify change edit set patch adjust
取得 拿到 查 查出 找出 知道 看 多少 get fetch query lookup obtain retrieve current
找 搜尋 搜索 尋找 搜 查詢 find search lookup seek locate query
最近 最靠近 離我最近 附近 旁邊 周圍 near nearest closest nearby around proximity
距離 兩點 多遠 多近 間隔 遠近 distance far gap
高度 多高 高低 海拔 height altitude elevation tall
水 水面 海 海面 海洋 海上 浪 波浪 河 湖 water sea ocean wave waves surface river lake
浮 漂 漂浮 浮起 浮力 float buoyancy hover buoyant
船 小船 船隻 艇 boat ship vessel
飛 飛行 滑翔 fly flight glide
玩家 角色 使用者 人物 player user character avatar account member
敵人 怪物 怪 對手 敵 enemy monster mob foe creature boss npc
攻擊 打 傷害 扣血 受傷 打人 attack hit damage hurt strike harm
血量 生命 血 血條 生命值 health hp life lives
治療 補血 回血 恢復 heal cure recover regen regenerate
死 殺 殺掉 殺死 擊殺 擊敗 打倒 死亡 陣亡 掛掉 倒下 die death dead kill killed defeat
復活 重生 再來一次 respawn revive rebirth
移動 走 走路 前進 位移 跑到 move walk go travel translate locomotion step
跑 衝刺 奔跑 加速跑 run sprint dash rush
跳 跳躍 彈跳 起跳 jump hop leap bounce
傳送 瞬移 送到 傳到 teleport warp transport
速度 多快 快慢 速率 speed velocity pace rate
加速 變快 快一點 跑快 提速 accelerate boost speedup faster
停 停止 暫停 中斷 停下 stop pause halt cancel abort suspend
繼續 恢復執行 接著 resume continue unpause
開始 啟動 開 打開 執行 start begin launch open enable activate run init
結束 關 關閉 關掉 完成 收尾 end finish close complete disable deactivate shutdown quit exit
方向 朝向 面向 轉向 direction facing heading orient
旋轉 轉 轉動 轉圈 rotate spin turn rotation angle
角度 度數 仰角 angle degree radians
縮放 拉近 拉遠 放大 縮小 變大 變小 大小 尺寸 scale resize zoom size grow shrink
位置 座標 地點 在哪 地方 position location coordinate place where pos point spot
地圖 小地圖 關卡 場景 區域 map level scene zone area region stage world
時間 秒數 時鐘 幾點 日期 time date clock timestamp hour now
倒數 計時 倒計時 計時器 timer countdown stopwatch
等 等待 延遲 過一會 慢點 冷卻 wait delay sleep cooldown debounce throttle later
每隔 重複執行 重複做 循環 定時 反覆 repeat loop interval every periodic schedule recurring
再試 再試一次 重試 失敗再來 重來 retry again reattempt backoff
抽 抽出 抽獎 機率 中獎 權重 照比例 pick draw weighted weight lottery gacha chance probability
隨機 亂數 機率 碰運氣 骰子 random rand roll chance dice
打亂 洗牌 弄亂 順序打亂 shuffle scramble mix
排序 由大到小 由小到大 順序 排列 整理 sort order compare arrange tidy
分數 得分 積分 score points point
排行 排行榜 名次 排名 leaderboard ranking rank top
數字 數值 整數 亂數 number int integer value range digit
信箱 電子郵件 郵件 寄信 信 email mail smtp inbox
等級 升級 升等 經驗 經驗值 變強 level upgrade xp exp experience levelup rankup
任務 目標 關卡目標 quest mission objective task goal achievement
背包 包包 物品欄 庫存 倉庫 inventory backpack bag stock warehouse slots
物品 道具 東西 裝備 商品 item items gear equipment product goods tool
裝備 穿上 穿 換裝 配戴 換 equip wear dress outfit
放進 放入 裝進 塞進 收進 insert put push place enqueue deposit append
拿出 取出 彈出 take pop withdraw extract dequeue pull
滿 上限 滿了 容量 裝滿 full capacity limit max maximum cap
最小 最少 最低 下限 min minimum lowest least
最大 最多 最高 max maximum highest most biggest largest
範圍內 限制在 不要超過 夾在 不超出 clamp limit bound constrain cap restrict
截短 剪短 太長 縮短 省略 truncate shorten ellipsis clip abbreviate
空 沒有 空的 是不是空 empty blank none null nil void
數量 幾個 幾隻 幾次 算 總數 計數 個數 count number amount total quantity length size
加總 總和 總共 合計 加起來 sum total add accumulate aggregate
平均 平均值 average mean avg
四捨五入 取整 整數 小數 round floor ceil integer decimal
百分比 比例 佔比 幾趴 percent percentage ratio proportion fraction
平滑 漸變 補間 慢慢 慢慢變 慢慢移 插值 順順 lerp tween smooth interpolate ease easing transition fade gradual
動畫 動作 animate animation motion play
特效 粒子 爆炸 火花 煙 effect vfx particle explosion spark smoke
聲音 音效 音樂 播放 播 聲 sound audio sfx music play tone volume
鏡頭 相機 視角 camera view cam lens fov
震動 晃 晃動 搖 抖 搖晃 shake vibrate wobble rumble jitter tremble
顏色 色 換色 上色 變色 color colour hue tint rgb hex paint
亮 發光 亮度 光 light glow brightness bright shine lamp illuminate
透明 隱形 看不見 半透明 transparent opacity alpha invisible fade
顯示 秀出 出現 呈現 show display reveal render present draw visible
隱藏 藏 藏起來 收起 消失 hide conceal invisible dismiss collapse
畫 繪製 描 draw paint render plot sketch canvas
文字 字 字串 句子 text string str word sentence letter
按鈕 按 點 點擊 點一下 button click press tap
視窗 彈窗 對話框 面板 彈出 選單 dialog modal popup window panel menu
提示 通知 提醒 訊息 告訴 跳出 notify notification alert toast message hint remind tip
輸入 打字 鍵盤 按鍵 input type key keyboard keypress typing
滑鼠 游標 拖曳 拖 mouse cursor drag pointer drop
圖片 圖 照片 圖示 縮圖 截圖 image picture photo icon thumbnail screenshot texture sprite
檔案 文件 檔 file document
資料夾 目錄 folder directory dir
資料 資訊 內容 data info information content record
設定 選項 偏好 參數 setting settings config configuration option options preference
複製 拷貝 備份 副本 一份一樣的 copy clone duplicate backup replicate deep
比較 一樣 相同 差別 不同 是否相等 compare equal same diff difference equals match
檢查 確認 驗證 判斷 是不是 有沒有 合不合法 check verify validate is has test ensure assert valid
權限 能不能 可以嗎 允許 准不准 permission allow can access authorize authorized privilege role
登入 登錄 身分 login signin auth authenticate session
登出 logout signout
密碼 加密 雜湊 password encrypt hash secret cipher
解密 decrypt decipher
網路 連線 連接 伺服器 上網 network connect connection server socket online
下載 抓 抓取 抓資料 download fetch request http get
上傳 傳上去 upload post publish
傳送 送出 寄 發送 寄信 send emit dispatch deliver post transmit mail email
接收 收到 收 receive accept listen
事件 發生時 監聽 訂閱 event listener subscribe on handler callback hook trigger
轉換 換成 變成 轉成 convert transform to parse cast translate format
解析 拆解 讀懂 parse decode interpret tokenize analyze
格式 格式化 好看的格式 排版 format pretty stringify beautify prettify
切 切開 分割 拆 拆成 分成 分段 split divide slice chunk partition segment break
合併 合起來 接起來 併 串起來 merge join combine concat union
過濾 篩選 挑 挑出 只留下 只要 filter select pick exclude include where
去重 不重複 重複 重複的 unique dedupe distinct duplicate
分組 分類 歸類 group category classify bucket cluster
列表 清單 陣列 一串 全部 所有 list array all collection table items
碰撞 撞 撞到 碰到 接觸 重疊 collide collision hit touch overlap intersect bump contact
物理 重力 掉落 推力 力 physics gravity force fall impulse
生怪 刷怪 出怪 冒出 spawn spawner wave
天氣 下雨 雨 雪 風 weather rain snow wind storm
天黑 白天 晚上 日夜 day night sunset sunrise daylight cycle
開門 門 鎖 解鎖 door gate lock unlock
存在 還在嗎 有嗎 exists exist present contains include has
錯誤 失敗 出錯 例外 壞掉 error fail failure exception throw crash
日誌 紀錄檔 印出 log print trace debug console
編號 識別碼 代號 唯一碼 id identifier uuid guid key serial
網址 連結 url link href uri
語言 翻譯 language translate locale i18n
稅 折扣 打折 優惠 discount tax coupon promo offer
商店 店 店家 結帳 購物車 shop store cart checkout vendor merchant
交易 交換 換 trade exchange swap barter
好友 朋友 隊伍 組隊 公會 friend party team guild group squad
聊天 說話 對話 chat talk speak conversation dialogue
路徑 尋路 路線 繞路 怎麼走 path route pathfind navigate navigation waypoint
瞄準 鎖定 對準 aim target lockon crosshair
射 射擊 發射 開槍 丟 投擲 拋 shoot fire launch throw cast projectile bullet toss
獎勵 獎品 寶箱 掉寶 戰利品 reward prize loot chest drop bonus
每日 簽到 每天 daily checkin streak everyday
武器 刀 劍 槍 弓 weapon sword gun blade bow arms
寶箱 箱子 盒子 櫃子 chest box crate case container
子彈 箭 飛彈 砲彈 bullet arrow missile projectile ammo
車 車子 汽車 開車 載具 car vehicle drive truck wheel
動物 寵物 狗 貓 馬 pet animal dog cat horse companion
樹 植物 花草 種植 種 作物 收成 採收 plant tree crop farm harvest grow flower seed
礦 挖 挖礦 挖掘 石頭 mine dig ore rock stone excavate
食物 吃 餓 飢餓 煮 料理 口渴 喝 food eat hunger hungry cook thirst drink meal
合成 打造 製作 配方 craft crafting recipe forge combine
回合 局 一局 這一局 比賽 對戰 場次 新局 round match game session battle
贏 勝利 獲勝 贏家 輸 落敗 win winner victory lose loser defeat result
加入 進入 參加 join enter participate register
離開 退出 退 leave exit quit
踢 踢出 封鎖 禁止 停權 kick ban block mute expel
排程 預約 定在 到時候 schedule cron plan queue job booking reserve
工作 作業 背景執行 job task worker process background
稅金 營業稅 稅 tax vat
縮到最小 最小化 minimize minimise collapse
放到最大 最大化 全螢幕 maximize maximise fullscreen
裁切 裁剪 剪裁 修剪 剪 crop trim cut clip
拼 拼成 拼接 拼圖 合成一張 merge stitch collage montage compose
壓縮 變小檔 打包 compress zip pack archive bundle
解壓縮 解壓 解開 decompress unzip unpack extract
轉檔 匯出 輸出 export output convert render
匯入 import load ingest
列出 有哪些 列舉 list enumerate ls all index
表格 欄 列 試算表 table grid csv column row spreadsheet excel
圖表 長條圖 折線圖 統計圖 chart graph plot histogram
統計 報表 摘要 分析 stats statistics report summary analyze metrics
帳號 帳戶 會員 account member profile user
註冊 申請帳號 註冊帳號 register signup enroll
驗證碼 簡訊 captcha otp code sms verification
評論 留言 回覆 comment reply feedback review
按讚 喜歡 收藏 最愛 like favorite favourite bookmark star
分享 轉發 share repost forward
付款方式 刷卡 信用卡 帳單 發票 payment card bill invoice receipt checkout
訂單 下單 訂購 order purchase booking
使用次數 剩幾次 額度 次數 quota usage limit remaining times count
快取 暫存 先存著 不用再算 cache memoize buffer temp
資料庫 查詢資料 database db sql query table
排隊 佇列 隊列 queue enqueue fifo pending
同步 對齊資料 sync synchronize align mirror
對齊 靠左 置中 排好 align center justify layout position
主題 深色 淺色 外觀 theme dark skin style appearance
樣式 風格 css style class
標籤 標記 記號 tag label mark badge
頭像 大頭貼 大頭照 avatar profile picture
影片 錄影 錄下 video record movie clip capture
截圖 拍照 照相 screenshot capture snapshot photo
錄音 麥克風 microphone record audio voice
語音 說出來 唸出來 voice speech speak tts narrate
手機 震一下 裝置 device mobile phone haptic
捲動 回到頂端 滾動 滑到 捲到 scroll swipe wheel
拖放 拖拉 拖曳 drag drop draggable
選取 選擇 選中 勾選 select choose pick check toggle
切換 開關 輪流 toggle switch swap flip alternate
數位 幾位數 補零 千分位 逗號 pad digits comma thousands
大寫 小寫 首字大寫 uppercase lowercase capitalize case
替換 取代 換掉 replace substitute swap
反轉 倒過來 顛倒 reverse invert flip mirror
第一個 最前面 最上面 開頭 top first head start begin
最後一個 最後面 結尾 last tail end
唯一 不會重複 unique uuid distinct
陰影 影子 shadow shade
邊界 邊緣 出界 掉出 跑出去 bounds border edge boundary outside
地面 地上 地板 踩在地上 落地 著地 ground floor land grounded landing
視線 看得到 看得見 擋住 遮住 sight visible line vision raycast occlude
射線 raycast ray cast
躲避 閃 閃避 躲開 dodge evade avoid
防禦 格擋 護甲 盾 擋 defense armor shield block guard
技能 招式 大絕 魔法 skill ability spell magic cast ultimate
中毒 暈眩 異常狀態 增益 減益 buff debuff poison stun status effect
無敵 保護 invincible immune protect godmode
連擊 連續 combo chain streak consecutive
成就 解鎖成就 achievement badge unlock milestone
新手教學 新手 教學 教 怎麼玩 引導 tutorial guide onboarding intro
難度 困難 簡單 difficulty hard easy mode
追 追蹤 跟著 跟隨 追逐 follow chase track pursue
巡邏 走來走去 patrol wander roam
`.trim().split('\n').map(line => line.trim().split(/\s+/));
// 中文字詞與英文單字分開索引；同一個詞可以屬於好幾個概念
const ZHI = new Map(), EN = new Map();
CONCEPTS.forEach((words, i) => words.forEach(w => {
  if (/^[\x00-\x7f]+$/.test(w)) (EN.get(w) || EN.set(w, []).get(w)).push(i);
  else (ZHI.get(w) || ZHI.set(w, []).get(w)).push(i);
}));
const LONG = Math.max(...[...ZHI.keys()].map(w => w.length));
// 把一段中文切成概念詞：選總分最高的切法（長詞優先），所以「登入帳號」是登入＋帳號，不是入帳
function cut(run) {
  const best = [{ v: 0 }];
  for (let i = 1; i <= run.length; i++) {
    best[i] = { v: best[i - 1].v };
    for (let n = 1; n <= Math.min(LONG, i); n++) {
      if (!ZHI.has(run.slice(i - n, i))) continue;
      const v = best[i - n].v + n * n;
      if (v > best[i].v) best[i] = { v, n };
    }
  }
  const out = [];
  for (let i = run.length; i > 0; i -= best[i].n || 1) if (best[i].n) out.unshift([i - best[i].n, run.slice(i - best[i].n, i)]);
  return out;
}

const FILLER = /我想要|我需要|我要|我想|想要|需要|怎麼樣|怎麼|如何|幫我|可以|能不能|有沒有|請|一個|一下|這個|那個|某個|某一?|什麼|的時候|時候|之後|然後|起來|出來|讓|把|將|被|給我|會|了|的|嗎|呢|吧|在|是|跟|和|與|或|到|從|就|再|很|都|並|而|且|來|去|用|裡面|裡|上面|功能|函式|函數|程式|方法/g;
const STOP = new Set('the a an of to for in on with and or by is it i want need how function method that this my me from as at be do does when if then not no return returns param value values'.split(' '));
// 英文字尾有好幾種還原法，只要有一種是概念表認得的就用它
const forms = w => [w, w.replace(/ies$/, 'y'), w.replace(/s$/, ''), w.replace(/es$/, ''), w.replace(/ed$/, ''), w.replace(/d$/, ''), w.replace(/ing$/, ''), w.replace(/ing$/, 'e'), w.replace(/(.)\1(?:ing|ed)$/, '$1'), w.replace(/(?:er|or)$/, ''), w.replace(/r$/, '')].filter((x, i) => x.length > 2 || !i);
const stem = w => { const all = forms(w), hit = all.find(x => EN.has(x)); return hit || (w.length > 4 ? w.replace(/ies$/, 'y').replace(/(?:ing|ed|es|s)$/, '') : w.replace(/s$/, '')); };

const words = text => String(text || '')
  .replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase()
  .match(/[a-z]+|\d+/g)?.filter(w => !STOP.has(w) && (w.length > 1)) || [];

// 一段文字變成一個個「詞」：每個詞記著字面和它可能的意思，比對時對上任何一個就算
function features(text) {
  const t = String(text || ''), units = [];
  for (const w of words(t)) units.push({ lit: [stem(w)], con: EN.get(stem(w)) || [], w: 1 });
  for (const run of t.match(/[\u3400-\u9fff]+/g) || []) {
    const used = new Array(run.length).fill(0);
    for (const [at, w] of cut(run)) {
      used.fill(1, at, at + w.length);
      // 單一個字容易誤判，分量較小
      units.push({ lit: [w], con: ZHI.get(w), w: w.length > 1 ? 1 : 0.6 });
    }
    // 概念表沒有的字，兩字一組和單字都比字面
    const rest = [...run].map((c, i) => used[i] ? ' ' : c).join('').replace(FILLER, ' ').split(' ').filter(Boolean);
    for (const part of rest) {
      const share = Math.sqrt(part.length);
      for (let k = 0; k + 1 < part.length; k++) units.push({ lit: [part.slice(k, k + 2)], con: [], w: 0.4 / share });
      for (const c of part) units.push({ lit: [c], con: [], w: 0.4 / share });
    }
  }
  return units;
}

// ---------- 函式庫本體 ----------

const fileOf = dir => path.join(dir, '.tree', 'library.json');
function read(dir) {
  try {
    const d = JSON.parse(fs.readFileSync(fileOf(dir), 'utf8'));
    if (d && typeof d === 'object' && d.files) return { files: d.files, notes: d.notes || {}, groups: d.groups };
  } catch {}
  return { files: {}, notes: {} };
}
function write(dir, data) {
  const f = fileOf(dir), text = JSON.stringify({ v: 1, ...data });
  try { if (fs.readFileSync(f, 'utf8') === text) return; } catch {}
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.tmp', text);
  fs.renameSync(f + '.tmp', f);
}

const print = body => body.replace(/--\[\[[\s\S]*?\]\]|\/\*[\s\S]*?\*\/|(?:\/\/|--|#).*$/gm, ' ').match(/[A-Za-z_]\w*|\d+|[^\s\w]/g) || [];

// 重新掃描：只讀有變動的檔案。回傳這次新增、消失的函式。
function sync(tree) {
  const dir = tree.dir, old = read(dir), files = {}, added = [], removed = [];
  const listed = priv.load(dir);
  for (const node of tree.allFiles()) {
    const abs = tree.absPath(node), rel = String(tree.relOf(abs)).replace(/\\/g, '/');
    if (!isCode(abs)) continue;
    if (!inScopeDir(dir, abs) || isSecret(abs) || priv.isPrivate(dir, abs, listed)) continue;
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isFile() || st.size > MAX_FILE) continue;
    const stamp = '2:' + st.size + ':' + Math.floor(st.mtimeMs), prev = old.files[rel];
    if (prev?.stamp === stamp) { files[rel] = prev; continue; }
    const text = fs.readFileSync(abs, 'utf8');
    if (text.includes('\0')) continue;
    const fns = extract(text, abs).map(f => {
      const tokens = print(f.body);
      return { name: f.name, params: f.params, desc: f.desc, ret: f.ret, open: f.open, line: f.line,
        size: tokens.length, sign: tokens.length <= 1200 ? shingles(tokens) : [] };
    });
    files[rel] = { stamp, fns, uses: [...new Set(text.match(/[A-Za-z_$][\w$]*/g) || [])].filter(w => w.length > 2) };
    if (prev || Object.keys(old.files).length) {
      const was = new Set((prev?.fns || []).map(f => f.name)), now = new Set(fns.map(f => f.name));
      for (const f of fns) if (!was.has(f.name)) added.push(rel + '#' + f.name);
      for (const n of was) if (!now.has(n)) removed.push(rel + '#' + n);
    } else for (const f of fns) added.push(rel + '#' + f.name);
  }
  for (const [rel, f] of Object.entries(old.files)) if (!files[rel]) for (const fn of f.fns) removed.push(rel + '#' + fn.name);
  // 函式刪掉時，說明和分類一起清掉，分類規則留著。
  const keys = new Set();
  for (const [rel, file] of Object.entries(files)) for (const fn of file.fns) keys.add(rel + '#' + fn.name);
  const keep = obj => Object.fromEntries(Object.entries(obj).filter(([key]) => keys.has(key)));
  const groups = old.groups;
  if (groups) groups.of = keep(groups.of || {});
  write(dir, { files, notes: keep(old.notes), groups });
  return { added, removed, total: Object.values(files).reduce((n, f) => n + f.fns.length, 0) };
}

// 相似度用的指紋：連續 5 個符號一組，取雜湊
function shingles(tokens) {
  const out = new Set();
  for (let i = 0; i + 5 <= tokens.length; i++) {
    let h = 5381;
    for (const c of tokens.slice(i, i + 5).join(' ')) h = (h * 33 ^ c.charCodeAt(0)) >>> 0;
    out.add(h);
  }
  return [...out];
}

function entries(dir, data = read(dir)) {
  const out = [];
  const rows = Object.entries(data.files);
  for (const [file, f] of rows) for (const fn of f.fns) {
    const note = data.notes[file + '#' + fn.name] || {};
    const last = fn.name.split(/[.:]/).at(-1);
    out.push({ key: file + '#' + fn.name, file, name: fn.name, params: fn.params, line: fn.line, open: fn.open,
      desc: fn.desc || note.desc || '', words: note.words || '', ret: fn.ret || note.ret || '', size: fn.size, sign: fn.sign,
      // 名字太短或太通用時不算數，避免亂連
      usedBy: last.length > 2 ? rows.filter(([other, o]) => other !== file && o.uses.includes(last)).map(([other]) => other) : [] });
  }
  return out;
}

function setGroups(tree, rules, of) {
  const data = read(tree.dir);
  data.groups = { rules, of };
  write(tree.dir, data);
}

// 新函式跟著同檔案裡函式最多的分類，平手照規則順序。暫放的結果不寫回去。
function byRules(rows, { rules, of = {} }) {
  const groups = new Map(rules.map(({ name, what }) => [name, { name, what, rows: [] }]));
  const counts = new Map(), pending = { name: '還沒分類', what: '', rows: [] };
  for (const e of rows) {
    const name = of[e.key];
    if (!groups.has(name)) continue;
    if (!counts.has(e.file)) counts.set(e.file, new Map());
    const votes = counts.get(e.file);
    votes.set(name, (votes.get(name) || 0) + 1);
  }
  const majority = new Map();
  for (const [file, votes] of counts) {
    let best = 0;
    for (const [name, group] of groups) {
      const n = votes.get(name) || 0;
      if (n > best) { best = n; majority.set(file, group); }
    }
  }
  for (const e of rows) (groups.get(of[e.key]) || majority.get(e.file) || pending).rows.push(e);
  return [...groups.values(), pending].filter(g => g.rows.length);
}

// 沒有分類規則時照舊：先看功能，再看樹上的分支。常用的排前面。
function grouped(tree, features = []) {
  const data = read(tree.dir), rows = entries(tree.dir, data);
  if (data.groups?.rules?.length) return byRules(rows.sort((a, b) => b.usedBy.length - a.usedBy.length), data.groups);
  const owner = new Map(), groups = new Map();
  for (const f of features) for (const file of f.files) if (!owner.has(file)) owner.set(file, f.name);
  for (const n of tree.allFiles()) {
    const rel = String(tree.relOf(tree.absPath(n))).replace(/\\/g, '/');
    if (!owner.has(rel)) owner.set(rel, tree.parentOf(n.id)?.name || '其他');
  }
  for (const e of rows) {
    const name = owner.get(e.file) || '其他';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(e);
  }
  return [...groups].map(([name, rows]) => ({ name, rows: rows.sort((a, b) => b.usedBy.length - a.usedBy.length) })).sort((a, b) => b.rows.length - a.rows.length);
}

// AI 補充：一句說明、別的說法、回傳。只收真的存在的函式。
function annotate(tree, file, list) {
  const data = read(tree.dir), rel = String(file).replace(/\\/g, '/');
  let n = 0;
  for (const x of list) {
    const fn = data.files[rel]?.fns.find(f => f.name === x.name || f.name.split(/[.:]/).at(-1) === x.name);
    if (!fn) continue;
    data.notes[rel + '#' + fn.name] = { desc: String(x.desc || '').slice(0, 160), words: String(x.words || '').slice(0, 160), ret: String(x.ret || '').slice(0, 80) };
    n++;
  }
  if (n) write(tree.dir, data);
  return n;
}

const FIELDS = [['name', 1], ['words', 1], ['desc', 0.85], ['more', 0.45], ['params', 0.35], ['ret', 0.35], ['file', 0.15]];
const PLAIN = /^(?:player|user|data|item|value|object|list|array)s?$/; // 名字裡沒有鑑別力的字
function indexOf(list) {
  const df = new Map(), rows = list.map(e => {
    const has = new Map(), core = new Set();
    // 說明的第一句講它做什麼，後面多半是附帶的
    const [first, ...more] = e.desc.split(/[，。；,;.!]/), text = { ...e, desc: first, more: more.join(' '), file: path.basename(e.file, path.extname(e.file)) };
    for (const [k, w] of FIELDS) for (const u of features(text[k])) {
      const v = w * (u.con.length || u.lit[0].length > 1 ? Math.min(1, u.w + 0.4) : 0.7);
      for (const x of u.lit) has.set(x, Math.max(has.get(x) || 0, v));
      for (const x of u.con) has.set(x, Math.max(has.get(x) || 0, v * 0.92));
      if (k === 'name' && !PLAIN.test(u.lit[0])) core.add(u.con[0] ?? u.lit[0]);
    }
    for (const x of has.keys()) df.set(x, (df.get(x) || 0) + 1);
    return { e, has, core: core.size };
  });
  const N = Math.max(rows.length, 1);
  return { rows, idf: k => Math.log(1 + (N + 1) / ((df.get(k) || 0) + 0.5)) };
}

function score(q, row, idf) {
  let got = 0, all = 0, hits = 0;
  for (const u of q) {
    const keys = [...u.lit, ...u.con];
    let best = 0, next = 0, by = null;
    for (const x of keys) {
      const v = (row.has.get(x) || 0) * idf(x);
      if (v > best) { next = best; best = v; by = x; } else if (v > next) next = v;
    }
    best += next * 0.25; // 一個詞有兩個意思都對上（寄信＝傳送＋信箱），更可能是它
    // 查的字在庫裡完全沒有時分量照算，才會老實說沒有；概念表不認得的字只算一點
    const w = by !== null ? idf(by) : Math.min(...keys.map(idf));
    all += w * u.w * (by === null && !u.con.length ? 0.6 : 1);
    got += best * u.w;
    if (best) hits++;
  }
  // 對上的比例相同時，內容越單純的越可能就是要的那個
  return all ? got / all * (0.8 + 0.2 * Math.min(1, hits / Math.max(row.core, 1))) : 0;
}

const SURE = 0.2;
function rank(list, query, limit = 3, sure = SURE) {
  const text = String(query || '').trim();
  if (!text) return [];
  const q = features(text), { rows, idf } = indexOf(list), plain = text.toLowerCase();
  return rows.map(r => {
    let s = score(q, r, idf);
    const last = r.e.name.split(/[.:]/).at(-1).toLowerCase();
    if (plain === last || plain === r.e.name.toLowerCase()) s = 2;
    else if (last.length > 3 && new RegExp('(^|[^a-z0-9_])' + last.replace(/[^\w]/g, '\\$&') + '($|[^a-z0-9_])').test(plain)) s += 1;
    if (s > 0 && r.e.open) s += 0.02;
    return { ...r.e, score: Math.round(s * 1000) / 1000 };
  }).filter(e => e.score > sure).sort((a, b) => b.score - a.score || b.usedBy.length - a.usedBy.length).slice(0, limit)
    // 比第一名差太多的不回，免得 AI 拿錯
    .filter((e, i, top) => !i || e.score >= top[0].score * 0.5);
}
function search(tree, query, limit = 3) {
  return rank(entries(tree.dir), query, limit);
}

const line = e => `${e.name}(${e.params})｜${e.file}${e.open ? '' : '（內部，別的檔案還不能直接用）'}｜${e.desc || '沒有說明'}${e.ret ? '｜回傳：' + e.ret : ''}`;
function searchText(tree, queries) {
  const list = entries(tree.dir);
  return [].concat(queries).map(q => q.trim()).filter(Boolean).slice(0, 5).map(q => {
    const hit = rank(list, q), near = hit.length ? [] : rank(list, q, 3, 0.08);
    return '查「' + q + '」：' + (hit.length ? '\n' + hit.map(e => '- ' + line(e)).join('\n')
      : near.length ? '沒有很像的。勉強有點關係的（不合用就自己寫）：\n' + near.map(e => '- ' + line(e)).join('\n')
      : '沒有這個函式，可以自己寫；寫好會自動登記。');
  }).join('\n');
}

// 每一個寫代碼的 AI 開工時都會讀到的規則。只有這一份，要改就改這裡。
const rules = looks => [
  '【搜索規則】這個方案所有函式都登記在函式庫。每次要寫新函式，照順序做：',
  '1. 先查：用平常的話說它「做什麼」，例如「把文字存成檔案」，不要用猜的名字去查。',
  '2. 有就直接用，不要重寫，也不要換個名字再包一層。',
  '3. 差一點點：在原本的檔案裡、你可以改的話就擴充它；不能改就在回覆裡說明。',
  '4. 真的沒有才寫新的，一個函式只做一件事。',
  '要多查，就先不要改檔，只回覆這個區塊（一行一個問法，最多 5 行），系統會把結果給你，最多 ' + looks + ' 次：',
  '```查函式庫\n把文字存成檔案\n```',
  '【命名規則】別人要看得懂、查得到：',
  '- 名字用「動詞＋對象」，看名字就知道做什麼：openSettings、saveText。不要用 handle、process、doStuff、temp、data2 這種。',
  '- 同一件事用同一個動詞：打開 open、關上 close、拿 get、改 set、加 add、刪 remove、存 save、讀 load、開始 start、停止 stop。大小寫照這個檔案原本的寫法。',
  '- 函式上面加一行中文註解，動詞開頭、15 字內，說它做什麼，例如「打開設定選單」。不要寫程式名字或檔名。',
  '- 已經有的函式不要改名，除非任務卡要你改。',
  '交件時附上這個區塊（只列這次新增或改過用途的函式）：',
  '```函式\n- 名字: saveText\n  說明: 把文字存成檔案\n  別的說法: 寫入檔案、記錄下來、匯出\n  回傳: 成功或失敗\n```'].join('\n');

// 太常見的名字，同名不算重複
const COMMON = new Set('main init start stop run new create update get set load save open close render draw setup reset destroy tick step handle parse format test add remove toString clone'.split(' '));
// 新函式跟庫裡已有的是不是同一個。sure：幾乎一樣，要退回；否則只是像，提醒而已。
function duplicates(tree, keys, list=entries(tree.dir)) {
  const want = new Set(keys), out = [], sets=new Map();
  for (const a of list) {
    if (!want.has(a.key)) continue;
    let best = null;
    const last = a.name.split(/[.:]/).at(-1);
    for (const b of list) {
      if (b.key === a.key || want.has(b.key) && b.key > a.key) continue;
      if(!sets.has(b))sets.set(b,new Set(b.sign));
      const set=sets.get(b),same=a.sign.filter(x=>set.has(x)).length;
      const body = a.sign.length >= 12 && b.sign.length >= 12 ? same / (a.sign.length + b.sign.length - same) : 0;
      const name = last.toLowerCase() === b.name.split(/[.:]/).at(-1).toLowerCase() && !COMMON.has(last) && last.length > 3;
      const twin = name && b.file !== a.file && (a.params.split(',').length === b.params.split(',').length);
      if (body >= 0.8 || twin && (body >= 0.35 || a.desc && a.desc === b.desc)) {
        if(!best?.sure||body>best.body)best={of:b,sure:true,body};
      }
      else if (!best?.sure && (!best||body>best.body) && (twin || body >= 0.6)) best = { of: b, sure: false, body };
    }
    if (best) out.push({ key: a.key, name: a.name, file: a.file, like: best.of.key, likeName: best.of.name, likeFile: best.of.file, sure: best.sure, similarity: Math.round(best.body*100) });
  }
  return out;
}

module.exports = { rules, extract, sync, grouped, setGroups, entries, annotate, rank, search, searchText, duplicates, features, isCode, line, SURE };
