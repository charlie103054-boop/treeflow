// 啟動入口：先看上次自動更新有沒有成功（連續啟動失敗就退回備份），再載入主程式。
'use strict';
const path = require('path');
const { app } = require('electron');
const upd = require('./core/update');

if (process.env.TREEFLOW_DATA) app.setPath('userData', process.env.TREEFLOW_DATA);
if (process.env.TREEFLOW_SMOKE) {
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
}
const dataDir = app.getPath('userData');
const appRoot = path.join(__dirname, '..');
const boot = upd.checkMarkerOnBoot(dataDir, appRoot);
try {
  require('./main').start({ boot });
} catch (e) {
  if (!boot.marker) throw e;
  // 新版本一載入就出錯：退回備份並重開
  try {
    upd.rollback(appRoot, boot.marker.backupDir, dataDir);
  } catch {}
  upd.clearMarker(dataDir);
  upd.writeNotice(dataDir, `新版本啟動出錯，已自動退回上一版：${e.message}`);
  app.relaunch();
  app.exit(0);
}
