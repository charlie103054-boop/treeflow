'use strict';
const path=require('path'), fs=require('fs'),{spawnSync}=require('child_process');
const provider=process.argv[2], id=process.argv[3];
if(!['Claude','GPT'].includes(provider) || !/^[a-z0-9_-]{1,40}$/i.test(id||'') || /^default$|^(con|prn|aux|nul|lpt\d|com\d)$/i.test(id)) throw Error('請指定 Claude 或 GPT 和英數帳戶代號');
const root=process.env.TREEFLOW_USERDATA || path.join(process.env.APPDATA,'樹狀工作流');
const home=path.join(root,'accounts',provider,id), flag=path.join(home,'.enabled');
if(process.argv[4]==='off'){fs.rmSync(flag,{force:true});console.log('已停用 '+provider+' '+id);process.exit(0)}
if(fs.existsSync(flag))throw Error('帳戶已啟用，請使用另一個代號');
fs.mkdirSync(home,{recursive:true});
const env=require('./accounts').environment(provider,{home},process.env)
const cli=provider==='GPT'?'codex.exe':'claude.exe'
const result=spawnSync(cli,provider==='GPT'?['login']:['auth','login'],{env,stdio:'inherit'})
if(result.status!==0)throw Error('登入未完成，帳戶尚未啟用');
const check=spawnSync(cli,provider==='GPT'?['login','status']:['auth','status'],{env,stdio:'ignore'})
if(check.status!==0)throw Error('無法驗證登入，帳戶尚未啟用');
fs.writeFileSync(flag,'',{flag:'wx'})
console.log('已啟用 '+provider+' '+id+'。只有額度可確認時才會用於新派工。')
