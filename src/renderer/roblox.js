'use strict';

window.TFRoblox = (() => {
  const labels = { check:'語法檢查', build:'建置', upload:'上傳測試版', publish:'發布' };
  function tools(node) {
    const box = h('div', { class:'rb-tools' });
    api('roblox:status').then(({ config }) => {
      if (!config) return;
      box.append('Roblox 工具（上層開啟時也會繼承）');
      for (const [key, label] of Object.entries(labels)) {
        const input = h('input', { type:'checkbox', value:key, checked:node.tools?.includes(key),
          onchange: () => api('tree:setTools', node.id, [...box.querySelectorAll(':checked')].map(el => el.value)) });
        box.append(h('label', { class:'check' }, input, label));
      }
    });
    return box;
  }

  const draft = { place:'' };
  const attempts = new Map();
  const redraw = () => { const old = document.querySelector('.rb-panel'); if (old) old.replaceWith(panel()); };
  async function connect(dir) {
    if (attempts.has(dir)) return;
    attempts.set(dir,'');
    try { await api('roblox:connect',dir); }
    catch (e) { attempts.set(dir,e.message); }
    if (state.project?.dir === dir) redraw();
  }
  async function keySaved(dir) {
    const status = await api('roblox:status');
    if (status.dir !== dir) return;
    if (!status.config && status.target) {
      if (attempts.get(dir)) attempts.delete(dir);
      await connect(dir);
    } else redraw();
  }
  let draftDir;
  function panel() {
    const box = h('div', { class:'rb-panel' }, '讀取中…');
    const dir = state.project.dir;
    if (draftDir !== dir) { draftDir = dir; draft.place = ''; }
    const call = (method, ...args) => api('roblox:' + method, ...args);
    const button = (text, fn) => h('button', { onclick:async e => {
      const el = e.currentTarget;
      el.disabled = true;
      try { await fn(); } catch { /* api 已提示錯誤 */ } finally {
        el.disabled = false;
        redraw();
      }
    } }, text);
    async function send(method, version) {
      if (method === 'publish' && !await confirmBox('發布 v' + version, '發布後所有玩家都會玩到這個版本。確定發布？')) return;
      let confirm;
      while (true) {
        const result = await call(method, version, confirm, dir);
        if (!result.needsConfirm) return toast(result.type + '成功，Roblox 版本 ' + result.revisionId);
        confirm = result.currentRevision;
        if (!await confirmBox('確認覆蓋', 'Roblox 上有較新的版本 ' + confirm + '（可能是在 Studio 存過），' + (method === 'publish' ? '發布' : '重傳') + '會蓋掉它。確定繼續？')) return;
      }
    }
    async function test(choice,revision) {
      const r = await call('test',dir,choice,revision);
      if (!r.needsChoice) return toast((r.mapUpdated ? '已帶入 Studio 的新地圖。' : '') + '測試版上傳成功，Roblox 版本 ' + r.revisionId);
      const choose = (label,value) => button(label,() => {
        closeModal();
        if (value) return test(value,r.revision);
      });
      modal('Studio 腳本有變動 v' + r.revision,
        h('div',{},r.changes.map(c => h('p',{},c.kind + '　' + c.file))),
        [choose('用 Studio 的','studio'),choose('用 TreeFlow 的','local'),choose('取消')]);
    }
    Promise.all([call('status'),api('secret:status')]).then(([{ progress, config:c, releases, target, revision, syncedAt, lossHash, dir:projectDir },key]) => {
      if (projectDir !== dir || state.project?.dir !== dir) return;
      box.replaceChildren(h('h3', {}, 'Roblox 發版'));
      if (!key || key.broken) return box.append('請先設定 Roblox API 金鑰。',button('去填金鑰',() => openSettings(true)));
      if (!target) {
        const place = h('input', { 'data-keep':'rb-place', placeholder:'貼上遊戲網址', value:draft.place, autocomplete:'off' });
        // 貼到金鑰時立刻清掉，不留在畫面上
        place.addEventListener('input', () => {
          if (/[A-Za-z0-9+/=_-]{40,}/.test(place.value)) {
            place.value = '';
            toast('這看起來是 API 金鑰，已清除。請到 設定 → Roblox API 金鑰 貼上', true);
          }
          draft.place = place.value;
        });
        return box.append(place,button('連接',async () => {
          await call('target',dir,place.value);
          draft.place = '';
          attempts.delete(dir);
        }));
      }
      if (!c) {
        const error = attempts.get(dir);
        if (error) return box.append(h('div',{ class:'rb-warning' },error),button('重試',() => { attempts.delete(dir); }));
        box.append('連接中…');
        connect(dir);
        return;
      }
      box.append(h('div',{},'已連接：' + (target.name || target.placeId)),
        h('div',{},'場景：自動取得，' + (revision ? '最新版本 v' + revision + '（' + time(syncedAt) + '）' : '下次上傳時同步')));
      if (c.loss.length) box.append(h('div',{ class:'rb-warning' },
        h('details',{},h('summary',{},'有些進階設定，自動上傳時可能無法完整保留'),c.loss.join('\n')),
        c.acceptLoss === lossHash ? '已確認' : button('接受可能的遺失',() => call('acceptLoss',lossHash))));
      const note = h('div',{});
      const show = text => { note.textContent = text || ''; note.className = text ? 'rb-warning' : ''; };
      show(progress);
      const timer = setInterval(async () => {
        if (!box.isConnected) return clearInterval(timer);
        try { show((await call('status')).progress); } catch { clearInterval(timer); }
      }, 2000);
      async function hot(choice) {
        const r = await api('studio:sync',dir,choice);
        if (r.offline) return toast('Studio 沒有開著這個場景，請改用「上傳測試版」');
        if (r.needsChoice) {
          const choose = (label,value) => button(label,() => { closeModal(); if (value) return hot(value); });
          return modal('Studio 裡也改過這些腳本', h('div',{},h('p',{},'沒有覆蓋。要保留哪一邊？'),r.conflicts.map(f => h('p',{},f))),
            [choose('用 Studio 的（拉回本地）','studio'),choose('用 TreeFlow 的（覆蓋 Studio）','local'),choose('取消')]);
        }
        toast(r.updated.length ? '已同步 ' + r.updated.length + ' 個腳本到 Studio' + (r.mode === 'Play' ? '，停止試玩後重新開始就會生效' : '') : 'Studio 已經是最新的腳本');
      }
      async function importModels() {
        const files = await api('roblox:pickModels');
        if (!files.length) return;
        toast('正在匯入 ' + files.length + ' 個模型到 Roblox…');
        const rows = await api('roblox:importModel', dir, files);
        const bad = rows.filter(r => r.error);
        if (bad.length) return toast(bad.map(r => r.error).join('\n'), true);
        toast(rows.map(r => '資產 ' + r.assetId + (r.placed ? '（已放進 Studio）' : '（Studio 沒開，稍後放入）')).join('\n'));
      }
      box.append(h('div',{ class:'rb-hot' },h('b',{},'匯入 3D 模型'),
        h('p',{},'把 .glb／.fbx／.blend 上傳成你的 Roblox 模型資產；Studio 開著這個場景時，直接放進 Workspace 的「TreeFlow匯入」資料夾。只放進測試，不發布。同一個檔案不會重複上傳。建模卡完成後也會自動做（設定可關）。'),
        button('選擇模型檔並匯入',() => importModels())));
      box.append(h('div',{ class:'rb-hot' },h('b',{},'Studio 熱同步'),
        h('p',{},'Studio 開著這個場景時，直接把 TreeFlow 的腳本寫進 Studio，不用關 Studio、不用上傳。只動腳本，不動地圖；Studio 裡改過的腳本會先問你。'),
        button('同步腳本到 Studio',() => hot())));
      const plays = h('div',{ class:'rb-plays' });
      const showPlays = async () => {
        const rows = (await api('studio:playtests').catch(() => [])).slice(-5).reverse();
        plays.replaceChildren(...(rows.length ? rows.map(r => h('details',{},
          h('summary',{},(r.skipped ? '⏸ 略過' : r.ok ? '✅ 通過' : '❌ 有問題') + '　' + time(r.time)),
          r.skipped ? h('p',{},r.skipped) : h('div',{},
            ...(r.ai?.steps || []).map(x => h('p',{},(x.ok ? '✓ ' : '✗ ') + x.name + (x.note ? '：' + x.note : ''))),
            ...(r.problems || []).map(x => h('p',{ class:'rb-bad' },'問題：' + x))))) : [h('p',{ class:'muted' },'還沒有試玩紀錄')]));
      };
      showPlays();
      box.append(h('div',{ class:'rb-hot' },h('b',{},'AI 試玩'),
        h('p',{},'Claude 在 Studio 試玩一輪（進遊戲→主要玩法→拿獎勵→再玩一次，或照這個方案自己的步驟），只能操作與觀察，不能改腳本；發現問題會交給方案 AI 開修正卡。Studio 必須是編輯模式（沒有在試玩）。'),
        button('開始 AI 試玩',async () => { toast('AI 試玩開始，約幾分鐘…'); await api('studio:playtest'); showPlays(); }), plays));
      box.append(h('p',{},'上傳前請先關掉 Studio 裡的這個場景，開著時 Roblox 會擋下上傳。'),button('上傳測試版',() => test()),note,
        h('p',{},'上傳完成後，再打開 Studio 就會看到新版。可在 Studio 改地圖並存檔，下次上傳會自動帶入；腳本請在 TreeFlow 改。'));
      const table = h('table', {}, h('tr', {}, ['版本','建置時間','狀態','Roblox 版本','操作'].map(t => h('th', {}, t))));
      for (const r of releases.reverse()) {
        const a = r.actions.at(-1);
        table.append(h('tr', {}, h('td', {}, 'v' + r.version), h('td', {}, time(r.time)),
          h('td', {}, a ? a.type + ' ' + a.status + ' ' + (a.error || '') : '已建置'),
          h('td', {}, a?.revisionId || '—'), h('td', {},
            button('重新上傳測試版', () => send('uploadTest', r.version)),
            r.actions.some(x => x.type === '測試版' && x.status === '成功') && button('發布', () => send('publish', r.version)))));
      }
      box.append(table);
    });
    return box;
  }
  return { tools, panel, keySaved };
})();
