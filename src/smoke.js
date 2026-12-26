// 開發用的自動截圖：依序執行介面腳本並存圖，方便檢查畫面。一般使用不會載入。
'use strict';
const fs = require('fs');
const path = require('path');
const { app } = require('electron');

// 剛重載或被其他視窗蓋住時，畫面可能還沒準備好，稍等再試。
async function shoot(win, wait) {
  for (let left = 8; ; left--) {
    try {
      const img = await win.webContents.capturePage();
      if (!img.isEmpty()) return img;
      if (!left) throw Error('截圖空白');
    } catch (e) {
      if (!left) throw e;
    }
    win.webContents.invalidate();
    await wait(500);
  }
}

module.exports = function smoke(win, outDir) {
  const steps = JSON.parse(process.env.TREEFLOW_SMOKE_STEPS || '[]');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  win.webContents.once('did-finish-load', async () => {
    fs.mkdirSync(outDir, { recursive: true });
    await wait(800);
    const results = [];
    for (const step of steps) {
      try {
        if (step.style && process.env.TREEFLOW_SMOKE_WATCH === '1')
          fs.appendFileSync(path.join(__dirname, 'renderer', 'style.css'), step.style);
        await wait(step.before || 0);
        const value = step.js ? await win.webContents.executeJavaScript(step.js) : null;
        await wait(step.wait || 600);
        const row = { ok: true, value, pid: process.pid };
        if (step.shot) {
          const img = await shoot(win, wait);
          row.file = String(results.filter(r => r.file).length + 1).padStart(2, '0') + '-' + step.shot + '.png';
          fs.writeFileSync(path.join(outDir, row.file), img.toPNG());
        }
        results.push(row);
      } catch (e) {
        results.push({ ok: false, error: e.message });
      }
      fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results));
    }
    app.quit();
  });
};
