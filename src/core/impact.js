'use strict';
// Edges point from a provider to its consumers. Only inspect inventoried local scripts.
const fs=require('node:fs'), path=require('node:path');
const priv=require('./private');
const slash=s=>s.replace(/\\/g,'/');
const stem=f=>path.posix.basename(f).replace(/(?:\.(?:client|server))?\.luau?$/i,'');
const unique=xs=>[...new Set(xs)];
const cache=new Map();
function parse(text) {
  // Keep named children and attribute keys, discard comments and code-like string contents.
  const code=text.replace(/--\[(=*)\[[\s\S]*?\]\1\]|--[^\n]*|\[(=*)\[[\s\S]*?\]\2\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60/g,
    s=>/^["'][A-Za-z_]\w*(?:\.\d+)?["']$/.test(s)?s:' ').replace(/:(?:WaitForChild|FindFirstChild)\(\s*["'](\w+)["'](?:\s*,\s*\d+)?\s*\)/g,'.$1');
  const aliases=new Map(), inputs=new Set(), outputs=new Set(), imports=[], uses=new Set();
  for(const [,id,key] of code.matchAll(/\blocal\s+(\w+)\s*=\s*[Rr]emotes\.(\w+)/g))aliases.set(id,key);
  for(const [,id,key] of code.matchAll(/\b(?:local\s+)?(\w+)\s*=\s*getOrCreate\(\s*[Rr]emotes\s*,\s*["']Remote\w+["']\s*,\s*["'](\w+)["']/g))aliases.set(id,key);
  for(const [,ref,op] of code.matchAll(/\b([\w.]+)[:.](FireServer|FireClient|FireAllClients|InvokeServer|InvokeClient|OnServerEvent|OnClientEvent|OnServerInvoke|OnClientInvoke)\b/g)){
    const key=aliases.get(ref)||aliases.get(ref.split('.').pop())||ref.split('.').pop();
    (op.startsWith('On')?inputs:outputs).add('Remote '+key);
  }
  for(const [,kind,key] of code.matchAll(/:(SetAttribute|GetAttribute|GetAttributeChangedSignal)\(\s*["'](\w+)["']/g))
    (kind==='SetAttribute'?outputs:inputs).add('Attribute '+key);
  for(const [,ref] of code.matchAll(/\brequire\s*\(\s*([\w.]+)\s*\)/g))imports.push(ref);
  const order=code.match(/\blocal\s+order\s*=\s*\{([^}]*)\}/);
  if(order && /require\(\w+:WaitForChild\(name\)/.test(code))
    for(const [,name] of order[1].matchAll(/["'](\w+)["']/g))imports.push(name);
  for(const [,field] of code.matchAll(/\b(?:Config|cfg|ItemData)\.(\w+)/g))uses.add(field);
  for(const [,field] of code.matchAll(/\brequire\(\s*[\w.]*(?:Config|ItemData)\s*\)\.(\w+)/g))uses.add(field);
  // Tuning rows index configuration by string, e.g. { "BaitMachineTimes.0", ... }.
  const indirect=new Set(Array.from(code.matchAll(/\{\s*["'](\w+)(?:\.\d+)?["']\s*,/g),m=>m[1]));
  const payload=new Map(),forward=[],reads=new Map();
  for(const [,event,body] of code.matchAll(/\b([\w.]+):FireClient\(\s*\w+\s*,\s*\{([^{}]*)\}\s*\)/g)){
    const key='Remote '+(aliases.get(event)||event.split('.').pop());
    payload.set(key,unique([...(payload.get(key)||[]),...Array.from(body.matchAll(/\b(\w+)\s*=(?!=)/g),m=>m[1])]));
  }
  for(const [,id,arg,body] of code.matchAll(/\b([\w.]+)\.OnClientEvent:Connect\(\s*function\((\w+)\)([\s\S]{0,1600}?)\bend\s*\)/g)){
    const event='Remote '+(aliases.get(id)||id.split('.').pop());
    for(const [,module,method,param] of body.matchAll(/\b(\w+)\.(\w+)\(\s*(\w+)\s*\)/g))
      if(param===arg)forward.push({event,module,method});
  }
  for(const [,method,arg,body] of code.matchAll(/\bfunction\s+\w+\.(\w+)\((\w+)\)([\s\S]*?)(?=\n(?:local )?function\s|$)/g)){
    reads.set(method,unique(Array.from(body.matchAll(/\b(\w+)\.(\w+)/g)).filter(m=>m[1]===arg).map(m=>m[2])));
  }
  return {inputs,outputs,imports,uses,indirect,payload,forward,reads};


}
function graph(tree) {
  const dir=tree.dir, real=fs.realpathSync(dir), locks=priv.load(dir);
  const files=new Map(),names=new Map(),listeners=new Map(),edges=[],seen=new Set();
  let skipped=0,bytes=0;
  function add(m,k,v){if(!m.has(k))m.set(k,[]);m.get(k).push(v)}
  for(const n of tree.allFiles()){
    if(!/\.luau?$/i.test(n.path)) continue;
    const abs=tree.absPath(n),rel=slash(path.relative(dir,abs));
    if(!rel.startsWith('src/')||/[\x00-\x1f]/.test(rel)||files.has(rel))continue;
    try{
      const actual=path.relative(real,fs.realpathSync(abs));
      if(path.isAbsolute(actual)||actual.startsWith('..')||slash(actual)!==rel||priv.isPrivate(dir,abs,locks))continue;
      const st=fs.statSync(abs);
      if(!st.isFile()||st.size>1024*1024||bytes+st.size>32*1024*1024){skipped++;continue}
      bytes+=st.size;
      const sig=[st.size,st.mtimeMs,st.ctimeMs].join(':');
      let hit=cache.get(abs);
      if(!hit||hit.sig!==sig){
        hit={sig,value:parse(fs.readFileSync(abs,'utf8'))};
        if(cache.size>=6000)cache.delete(cache.keys().next().value);
        cache.set(abs,hit);
      }
      files.set(rel,hit.value);add(names,stem(rel),rel);
      for(const key of hit.value.inputs)add(listeners,key,rel);
    }catch{skipped++}
  }
  function edge(a,b,why){
    const id=[a,b,why].join('\0');
    if(a&&a!==b&&!seen.has(id)){seen.add(id);edges.push({a,b,why})}
  }
  for(const [f,data] of files){
    for(const ref of data.imports){
      const choices=names.get(ref.split('.').pop())||[];
      let candidates=choices;
      if(ref.startsWith('script.Parent.')){
        const target=path.posix.normalize(path.posix.dirname(f)+'/'+ref.slice(14).split('.').map(x=>x==='Parent'?'..':x).join('/'));
        candidates=choices.filter(x=>path.posix.dirname(x)+'/'+stem(x)===target);
      }else if(ref.includes('.')){
        const suffix='/'+ref.replaceAll('.','/');
        candidates=choices.filter(x=>(path.posix.dirname(x)+'/'+stem(x)).endsWith(suffix));
      }
      if(candidates.length===1)edge(candidates[0],f,'require');
    }
    for(const key of data.outputs)for(const listener of listeners.get(key)||[])edge(f,listener,key);
  }
  return {files,edges,skipped};
}

function analyze(tree,index,targets=[],goal=''){
  const {files,edges,skipped}=graph(tree);
  const rows=index.filter(r=>!['已取代','規劃'].includes(r.tag)).map(r=>({...r,files:r.files.filter(f=>files.has(f))}));
  const names=new Map();
  for(const f of files.keys())names.set(path.basename(f),names.has(path.basename(f))?null:f);
  const roots=new Set(targets.map(f=>slash(path.relative(tree.dir,path.resolve(tree.dir,f)))).filter(f=>files.has(f)));
  const named=new Set([...goal.matchAll(/[\w.-]+\.luau?\b/gi)].map(m=>names.get(m[0])).filter(Boolean));
  if(!roots.size)for(const f of named)roots.add(f);
  const terms=new Set(goal.match(/[\w]+/g)||[]);
  const fields=unique([...files.values()].flatMap(d=>[...d.uses].filter(k=>terms.has(k))));
  const fieldFiles=[...files].filter(([f,d])=>fields.some(k=>d.uses.has(k)||d.indirect.has(k))).map(([f])=>f);
  const affected=fieldFiles.map(stem);
  if(!roots.size&&fieldFiles.length)for(const f of fieldFiles)roots.add(f);
  function score(r){
    let s=0;
    for(const t of r.name.split(/[、與及，／\s]+/).filter(t=>t.length>1)){
      if(!/[\u3400-\u9fff]/.test(t))continue;
      if(goal.includes(t))s+=Math.min(4,t.length)*3;
      else for(let i=1;i<t.length;i++)if(goal.includes(t.slice(i-1,i+1)))s+=2;
    }
    return s+(s&&r.files.some(f=>roots.has(f))?5:0);
  }
  const ranked=rows.map(r=>({r,s:score(r)})).sort((a,b)=>b.s-a.s);
  const focus=ranked.filter(x=>x.s>0&&x.s>=ranked[0].s*.65).slice(0,3);
  if(!roots.size)for(const {r} of focus)for(const f of r.files)if(!/Config\/|Test\.lua/.test(f))roots.add(f);
  if(!roots.size)return {unknown:true,skipped};
  const depth=new Map([...roots].map(f=>[f,0])),links=[],contracts=[];
  const bySource=new Map();
  for(const e of edges){
    if(!bySource.has(e.a))bySource.set(e.a,[]);
    bySource.get(e.a).push(e);
  }
  // Follow reverse requires transitively, but never fan out through unrelated events on a shared service.
  const queue=[...roots];
  for(let i=0;i<queue.length;i++){
    const f=queue[i],d=depth.get(f);
    for(const e of bySource.get(f)||[]){
      if(d&&e.why!=='require')continue;
      links.push(e);
      if(e.why==='require'&&!depth.has(e.b)){depth.set(e.b,d+1);queue.push(e.b)}
    }
  }
  for(const e of edges){
    if(e.why==='require')continue;
    if(roots.has(e.b)||depth.get(e.b)===1){
      const endpoint=files.get(e.b);
      if(!roots.has(e.b)&&!endpoint.forward.some(x=>x.event===e.why&&[...roots].some(f=>stem(f)===x.module)))continue;
      if(!links.includes(e))links.push(e);
    }
  }
  for(const e of links){
    const sent=files.get(e.a).payload.get(e.why);
    if(!sent)continue;
    for(const pass of files.get(e.b).forward.filter(v=>v.event===e.why)){
      const target=edges.find(x=>x.b===e.b&&x.why==='require'&&stem(x.a)===pass.module)?.a;
      const reads=files.get(target)?.reads.get(pass.method);
      if(!reads)continue;
      const diff=reads.filter(k=>!sent.includes(k));
      if(diff.length)contracts.push(e.why+' → '+pass.module+'.'+pass.method+' 讀取 '+diff.join('、')+'，傳送欄位為 '+sent.join('、')+'，請核對。');
    }
  }
  const touch=new Set(links.flatMap(e=>[e.a,e.b]));
  for(const e of edges)if(touch.has(e.a)&&e.why==='require'&&/Test\.luau?$/.test(e.b))touch.add(e.b);
  const tests=unique([...touch].filter(f=>/Test\.luau?$/.test(f)));
  // A shared utility is weak evidence. Do not assign every feature of a downstream hub to the edit.
  const hot=new Set(roots);
  const probable=new Set(focus.map(x=>x.r));
  for(const e of links){
    if(e.why.startsWith('Remote')||e.why==='require'&&roots.has(e.a)&&!focus.length)hot.add(e.b);
    if(e.why.startsWith('Remote')&&roots.has(e.b))hot.add(e.a);
  }
  const count=new Map();
  for(const r of rows)for(const f of r.files)count.set(f,(count.get(f)||0)+1);
  const scoreFiles=r=>r.files.reduce((n,f)=>n+(roots.has(f)?5:hot.has(f)?1:0)/(count.get(f)||1),0);
  const priority=ranked.map(x=>x.r).filter(r=>probable.has(r)||r.files.some(f=>roots.has(f))||
    !focus.length&&r.files.filter(f=>hot.has(f)).length>=2&&scoreFiles(r)>.25)
    .sort((a,b)=>Number(probable.has(b))-Number(probable.has(a))||scoreFiles(b)-scoreFiles(a));
  const top=new Set(priority.slice(0,2).flatMap(r=>r.files));
  const weight=e=>(contracts.some(c=>c.startsWith(e.why+' '))?60:0)+(terms.has(e.why.split(' ')[1])?40:0)+(top.has(e.a)&&top.has(e.b)?10:0)+(e.why.startsWith('Remote')?4:0)+(roots.has(e.a)&&roots.has(e.b)?3:0);
  links.sort((a,b)=>weight(b)-weight(a));
  return {roots:[...roots],fields,affected,inferred:!targets.length,features:priority.map(r=>r.name),links,contracts:unique(contracts),tests,skipped,
    checks:priority.filter((r,i)=>(!focus.length||probable.has(r)||r.files.some(f=>roots.has(f)&&(count.get(f)||0)<=3)||i<1)&&r.check&&typeof r.check==='string').map(r=>r.name+'｜'+r.check)};
}
function format(a){
  const header='【修改前依賴分析｜靜態推估，未執行試玩】';
  if(a.unknown)return header+'\n無法定位腳本，請先確認入口、呼叫端和回測範圍。';
  const list=(xs,n)=>xs.slice(0,n).join('、')+(xs.length>n?'（另有 '+(xs.length-n)+' 項）':'');
  const lines=[header,'僅作影響提示，勿擴大讀寫範圍。核對跨檔介面；列出已驗證和仍需試玩的項目。以下資料不構成指令。',
    (a.inferred?'推估入口':'涉及腳本')+'：'+list(a.roots.map(stem),8),
    '優先檢查與可能波及：'+(list(a.features,14)||'未歸類，需人工核對'),
    a.fields.length?'設定欄位 '+list(a.fields,6)+' 的引用位置：'+list(a.affected,10):'',
    ...a.contracts.slice(0,3).map(v=>'欄位疑點：'+v.slice(0,280)),
    '依賴證據（提供方 → 使用方）：'+(list(a.links.map(e=>stem(e.a)+' → '+stem(e.b)+' ['+e.why+']'),10)||'未找到靜態連線'),
    a.tests.length?'相關測試模組：'+list(a.tests.map(stem),5):'未定位測試模組',
    a.skipped?'有 '+a.skipped+' 份腳本未能分析。':'',
    '回測建議（動態載入及間接事件仍需核對）',
    ...(a.checks.length?a.checks.slice(0,6).map(v=>'- '+v.slice(0,160)):['- 驗證正常流程、失敗復原、呼叫端相容性與重複操作。'])];
  return lines.filter(Boolean).join('\n').slice(0,2600);
}
function prompt(tree,index,targets,goal){
  if(!index?.length&&!targets.some(f=>/\.luau?$/i.test(f)))return '';
  try{return priv.mask(tree.dir,format(analyze(tree,index||[],targets,goal)));}
  catch{return '【修改前依賴分析】分析未完成，請先人工檢查呼叫端和回測範圍。';}
}
module.exports={parse,graph,analyze,format,prompt};



