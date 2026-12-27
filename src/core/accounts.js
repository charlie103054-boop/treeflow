'use strict';
const path = require('path');
const fs = require('fs');
const keys = { Claude: 'CLAUDE_CONFIG_DIR', GPT: 'CODEX_HOME' };

// Each opted-in folder is an independent CLI home, outside the project.
function homes(provider, root = process.env.TREEFLOW_USERDATA) {
  if (!root || !keys[provider]) return [];
  const base = path.join(root, 'accounts', provider);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, {withFileTypes:true})
    .filter(d => d.isDirectory() && /^[a-z0-9_-]{1,40}$/i.test(d.name) &&
      !/^default$/i.test(d.name) && fs.existsSync(path.join(base, d.name, '.enabled')))
    .map(d => ({ id:d.name, home:path.join(base,d.name) })).sort((a,b)=>a.id.localeCompare(b.id));
}

function environment(provider, profile, env) {
  if (!profile) return env;
  const out = {...env};
  for (const k of Object.keys(out)) {
    if (/^(ANTHROPIC_.*|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CONFIG_DIR|CODEX_HOME|CODEX_API_KEY|OPENAI_.*|CODEX_SQLITE_HOME)$/i.test(k)) delete out[k];
  }
  out[keys[provider]] = profile.home;
  return out;
}

async function select(provider, settings, read, profiles = homes(provider)) {
  const first = await read();
  if (!profiles.length) return first;
  const line = require('./reserve').line;
  if (!first.known || !line(first,settings)) return first;
  for (const profile of profiles) {
    const q = await Promise.resolve().then(()=>read(profile)).catch(()=>null);
    if (q?.known && !line(q,settings)) return {...q, account:profile.id};
  }
  return first;
}

function owner(provider, args, dir) {
  const i = args.indexOf(provider === 'Claude' ? '--resume' : 'resume');
  if (i < 0) return null;
  const last = dir && require('./usage').read(dir).findLast(r =>
    r.provider === provider && r.session === args[i+1] && r.phase === '結束');
  return last?.account || 'default';
}
module.exports = { homes, environment, select, owner };
