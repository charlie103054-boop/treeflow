'use strict';
const fs=require('fs');
const {decide,isWithin}=require('./guard');
const priv=require('./private');
const allowed=(scope,file)=>isWithin(scope.projectDir,file) && fs.lstatSync(file,{throwIfNoEntry:false})?.isFile() &&
  fs.realpathSync(file).toLowerCase()===file.toLowerCase() && !priv.isPrivate(scope.projectDir,file) &&
  ['Read','Edit'].every(tool_name=>decide({tool_name,tool_input:{file_path:file}},scope).ok);

// Select only source lines surrounding named symbols. Never treat external text as a path.
function excerpt(text,query){
  const lines=text.split(/\r?\n/),keep=new Set();
  const words=lines.map(s=>s.match(/[A-Za-z_]\w{4,}/g)||[]);
  const terms=new Set((query.match(/[A-Za-z_]\w{4,}/g)||[]).filter(t=>words.filter(w=>w.includes(t)).length<=6));
  function take(i,n){for(let k=Math.max(0,i);k<Math.min(lines.length,i+n);k++)keep.add(k)}
  lines.forEach((s,i)=>{
    const def=s.match(/^\s*(?:local\s+)?function\s+([\w.:]+)/)?.[1]?.split(/[.:]/).pop();
    if(def && terms.has(def))take(i,20);
    else if(words[i].some(w=>terms.has(w)))take(i-1,6);
  });
  if(!keep.size && /^\s*local\s+\w+\s*=\s*\{\s*\}/m.test(lines.slice(0,8).join('\n')))take(0,10);
  return [...keep].sort((a,b)=>a-b).slice(0,55).map(i=>(i+1)+' '+lines[i]).join('\n');
}
function prepare(scope,card){
  if(scope.writeDirs?.length||scope.write.length<2||scope.write.length>6||scope.read?.length||scope.readDirs?.length)return;
  const files=[];
  for(const file of scope.write){
    if(!/\.luau?$/i.test(file)||!allowed(scope,file)||fs.statSync(file).size>300000)return;
    const text=fs.readFileSync(file,'utf8'),part=excerpt(text,card.goal+'\n'+card.details);
    if(!part)return;
    files.push({file,text,part});
  }
  const source=files.map(({file,part},i)=>'#'+i+' '+require('path').basename(file)+'\n'+part).join('\n');
  if(source.length>16000)return;
  return {files,prompt:'\n【局部原始碼】\n'+source+'\n【結束原始碼】\n用一個 \x60\x60\x60patch 區塊回傳 JSON 陣列 [{"file":0,"after":12,"code":"要插入的完整行"}]。file 為 # 編號，after 為上面顯示的原始行號，全部同時插入，不要呼叫工具。需刪改現有行或資訊不足時只回 NEED_CONTEXT。'};
}
function apply(batch,reply,scope){
  if(typeof reply!=='string'||/完成度[：:]\s*未完成/.test(reply)||(reply.match(/\x60\x60\x60patch/g)||[]).length!==1)return;
  const match=reply.match(/\x60\x60\x60patch\s*([\s\S]*?)\x60\x60\x60/);
  if(!match||reply.includes('NEED_CONTEXT'))return;
  let edits;
  try{edits=JSON.parse(match[1])}catch{return}
  if(!Array.isArray(edits)||!edits.length||edits.length>40)return;
  const grouped=new Map();
  for(const e of edits){
    if(!e||!Number.isInteger(e.file)||!Number.isInteger(e.after)||typeof e.code!=='string'||e.code.includes('\0')||!e.code.trim()||e.code.length>12000)return;
    const f=batch.files[e.file];
    if(!f||!f.part.split('\n').some(l=>l.startsWith(e.after+' ')))return;
    if(!grouped.has(f))grouped.set(f,[]);
    grouped.get(f).push(e);
  }
  if(grouped.size!==batch.files.length)return;
  const changes=[];
  for(const [f,list] of grouped){
    if(!allowed(scope,f.file)||fs.readFileSync(f.file,'utf8')!==f.text)throw Error('檔案或授權已變動，停止套用');
    const lines=f.text.split(/\r?\n/);
    for(const e of [...list].reverse().sort((a,b)=>b.after-a.after))lines.splice(e.after,0,...e.code.replace(/\r\n/g,'\n').split('\n'));
    changes.push({...f,next:lines.join(f.text.includes('\r\n')?'\r\n':'\n')});
  }
  const done=[];
  try{
    for(const f of changes){
      if(!allowed(scope,f.file)||fs.readFileSync(f.file,'utf8')!==f.text)throw Error('檔案已更新');
      fs.writeFileSync(f.file,f.next);done.push(f);
    }
  }catch(e){
    for(const f of done)if(fs.readFileSync(f.file,'utf8')===f.next)fs.writeFileSync(f.file,f.text);
    throw e;
  }
  return {changes,reply:reply.replace(match[0],'').trim()};
}
module.exports={prepare,apply,excerpt};

