'use strict';
const fs = require('fs');
const path = require('path');

const KEY_WARNING = '這看起來是金鑰或登入權杖，沒有儲存。請依類型貼到「設定 → Roblox API 金鑰」、「設定 → Claude 登入權杖」或「設定 → GitHub 更新」。';
const githubKey = /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{30,})/g;
const anthropicKey = /sk-ant-[A-Za-z0-9_+./=-]{10,}/g;
// Roblox 金鑰是長串 base64，內含 JWT（eyJ，再編碼一次是 ZXlK）。檔案路徑與雜湊不會誤中。
function looksLikeKey(text) {
  const mixed = (s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s);
  const s = String(text).trim();
  if (s.match(anthropicKey) || s.match(githubKey)) return true;
  if (/^[A-Za-z0-9+/=_-]{40,}$/.test(s) && mixed(s)) return true;
  return (s.match(/[A-Za-z0-9+/=_.-]{100,}/g) || []).some((t) => /eyJ|ZXlK/.test(t) && mixed(t));
}
// 檢查任意輸入（含物件與清單）；錯誤訊息不帶內容。
function rejectKeys(value) {
  if (typeof value === 'string') { if (looksLikeKey(value)) throw Error(KEY_WARNING); }
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { rejectKeys(k); rejectKeys(v); }
}

function secrets(dir, storage) {
  const named = name => {
    if (!['ROBLOX_API_KEY', 'CLAUDE_OAUTH_TOKEN', 'GITHUB_TOKEN'].includes(name)) throw Error('不支援的金鑰');
    return secretStore(dir, storage, name);
  };
  return { ...named('ROBLOX_API_KEY'), named };
}

function secretStore(dir, storage, name) {
  const file = path.join(dir, 'secrets.json');
  const claude = name === 'CLAUDE_OAUTH_TOKEN', github = name === 'GITHUB_TOKEN';
  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error();
      return data;
    } catch (e) {
      if (e.code === 'ENOENT') return {};
      throw Error('無法讀取金鑰檔案');
    }
  }
  function save(value) {
    try {
      const data = read();
      if (value) {
        if (!storage.isEncryptionAvailable()) throw Error();
        data[name] = storage.encryptString(value).toString('base64');
      } else delete data[name];
      const tmp = file + '.' + require('crypto').randomUUID() + '.tmp';
      try {
        fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, file);
      } finally { fs.rmSync(tmp, { force: true }); }
    } catch { throw Error('無法安全儲存金鑰'); }
  }
  function encrypted() {
    return read()[name];
  }
  return {
    // 只給畫面最後 4 碼，供辨認是哪一把；太短的不顯示。
    status() {
      if (!encrypted()) return false;
      try {
        const v = storage.decryptString(Buffer.from(encrypted(), 'base64'));
        return { last4: v.length >= 20 ? v.slice(-4) : '' };
      } catch { return { last4: '', broken: true }; }
    },
    clear: () => save(null),
    set(value) {
      if (typeof value !== 'string' || !value.trim()) throw Error('請輸入金鑰');
      if (github && !/^github_pat_[A-Za-z0-9_]{20,250}$/.test(value.trim())) throw Error('格式不對，請用只限這個專案的權杖（github_pat_ 開頭）');
      if (claude ? (!value.startsWith('sk-ant-oat') || /\s|\0/.test(value)) : value.trim().startsWith('sk-ant-')) {
        throw Error('金鑰格式錯誤');
      }
      save(value.trim());
    },
    get() {
      try { return storage.decryptString(Buffer.from(encrypted(), 'base64')); }
      catch { throw Error(github ? '請重新連接 GitHub' : claude ? '請重新設定 Claude 登入權杖' : '請重新設定 Roblox API 金鑰'); }
    },
  };
}
function maskAnthropic(text) {
  return typeof text === 'string' ? text.replace(anthropicKey, '[已遮蔽]') : text;
}
function redact(text) {
  return String(text ?? '')
    .replace(anthropicKey, '[已遮蔽]')
    .replace(githubKey, '[已遮蔽]')
    .replace(/((?:authorization|api[_-]?key|token|password|secret)["']?\s*[:=]\s*|bearer\s+)(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[已遮蔽]')
    .replace(/[A-Za-z0-9+/=_.-]{40,}/g, s => looksLikeKey(s) || looksLikeKey(s.replace(/^.*?=/, '')) ? '[已遮蔽]' : s);
}
module.exports = { secrets, looksLikeKey, rejectKeys, redact, maskAnthropic };
