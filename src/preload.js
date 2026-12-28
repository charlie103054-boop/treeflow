'use strict';
const { contextBridge, ipcRenderer, webUtils, webFrame } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);

const names = [
  'private:set', 'plan:setStages', 'plan:setLock', 'plan:resolve', 'plan:setFullAuto', 'studio:sync', 'studio:manual', 'studio:playtest', 'studio:playtests', 'work:confirm', 'flow:save', 'flow:reset', 'flow:enable', 'flow:confirm', 'flow:tick', 'flow:retick', 'flow:reopen', 'flow:back', 'flow:cancel', 'flow:library', 'flow:similar', 'flow:libraryAll', 'flow:organize', 'ideas:add', 'ideas:remove', 'ideas:move', 'file:read', 'tree:refs', 'models:list', 'roblox:importModel', 'roblox:pickModels', 'ideas:answer', 'ideas:run',
  'tree:setIntegration', 'integration:run',
  'tree:setTools', 'secret:set', 'secret:clear', 'secret:status',
  'claudeToken:set', 'claudeToken:clear', 'claudeToken:status',
  'roblox:status', 'roblox:target', 'roblox:connect', 'roblox:test', 'roblox:acceptLoss',
  'roblox:uploadTest', 'roblox:publish',
  'home', 'project:create', 'project:import', 'project:rescan', 'project:open', 'project:close', 'project:forget', 'project:snapshot',
  'settings:save', 'localAI:status', 'localAI:login', 'aiHealth:get', 'aiHealth:refresh', 'refs:regenerate', 'quota:status', 'quota:antigravity',
  'tree:addBranch', 'tree:rename', 'tree:setDescription', 'tree:remove', 'tree:move', 'tree:addFiles', 'tree:pickFiles', 'tree:describe',
  'file:open', 'file:reveal',
  'card:create', 'card:quick', 'card:update', 'card:yaml', 'card:run', 'card:recheck', 'card:stop', 'card:cancel', 'card:restore', 'card:approve', 'card:reject', 'card:reassign', 'card:logs',
  'history:versions', 'history:changes', 'history:restore',
  'update:status',
  'chat:context', 'chat:model', 'chat:setModel', 'usage:periods', 'github:status', 'github:connect', 'github:disconnect', 'github:enable', 'github:retry', 'github:check', 'github:install', 'github:preview', 'github:showFolder', 'chat:rotate', 'chat:messages', 'chat:send', 'chat:edit', 'chat:archive', 'chat:setAutoDispatch',
  'preview:list', 'preview:image', 'preview:sound',
  'agent:messages', 'agent:send', 'agent:memory', 'agent:status',
  'card:decide', 'skill:read', 'skill:save', 'skill:search', 'stats:summary',
  'retro:list', 'retro:approve', 'retro:reject',
  'modeltest:start', 'modeltest:reveal', 'modeltest:table',
];

const api = {};
for (const n of names) api[n] = call(n);
api.ready = () => ipcRenderer.send('ui:ready');
api.activity = () => ipcRenderer.send('ui:activity');
api.pathOf = (file) => webUtils.getPathForFile(file);
// 整體介面縮放（0.6～2 倍）
api.setZoom = (f) => { const n = Number(f); if (n >= 0.6 && n <= 2) webFrame.setZoomFactor(n); };
api.on = (channel, fn) => {
  if (!['project:changed', 'log', 'toast', 'chat:message', 'chat:edited', 'preview'].includes(channel)) return;
  ipcRenderer.on(channel, (_e, data) => fn(data));
};

contextBridge.exposeInMainWorld('tf', api);
