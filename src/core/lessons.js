'use strict';
// Only these reviewed, fixed actions can enter a prompt. Never replay raw logs or model suggestions.
const rules={
  '跨端欄位':'比對傳送、轉交和顯示欄位。用非零起始值驗證前值、增量與後值。',
  '語法':'先執行專案編譯檢查，依第一個錯誤定位。',
  '介面':'檢查文字可讀性、遮擋與不同視窗尺寸，缺實際畫面時交由人工確認。',
  '範圍':'先核對可寫檔案和依賴方向，超出範圍時重新分工。',
  '驗收':'重現上次失敗的驗收條件，再改最小範圍並重跑。',
  '重試':'先對照上次嘗試和現有測試，再決定下一步。'
};
function classify(s){
 if(/越界|禁止寫|範圍外|寫入權限|無權寫入|可寫範圍/.test(s))return '範圍';
 if(/\bStrengthGain\b|\bCastSettled\b|欄位疑點|跨端欄位/.test(s))return '跨端欄位';
 if(/語法|syntax|compile/i.test(s))return '語法';
 if(/遮擋|文字太小|重疊|品味/.test(s))return '介面';
 return '驗收';
}
function summaries(tree,retro,cards,jobs=[]){
 const groups=new Map(),byId=new Map(cards.map(c=>[c.id,c]));
 function add(id,kind,who,ids,status,record){
   if(!Object.hasOwn(rules,kind)||!/^(?:[TJ]-\d+|L-[a-f0-9]{12})$/.test(id))return;
   for(const node of new Set(ids.filter(x=>x&&tree.has(x)))){
     const key=node+':'+kind;
     if(!groups.has(key))groups.set(key,{node,kind,action:rules[kind],refs:[],agents:[],status,notes:[],proven:[],checks:[]});
     const row=groups.get(key);
     if(!row.refs.includes(id))row.refs.push(id);
     const provider=['Claude','GPT','Gemini','Antigravity','Codex','主管 AI','檔案 AI','流程 AI','功能 AI','品味 AI','自動測試'].includes(who)?who:'任務 AI';
     if(!row.agents.includes(provider))row.agents.push(provider);
     if(record){
       for(const n of record.notes||[]){
         if(n.provider!==provider||!n.text)continue;
         row.notes.push({id,who:provider,text:n.text.slice(0,600),run:n.run});
       }
       for(const e of record.evidence||[]){
         if(e.kind!==kind||!e.passed||e.by!==provider)continue;
         if(!row.checks.includes(id))row.checks.push(id);
         if(status==='完成'&&Object.hasOwn(remedies,e.remedy)&&!row.proven.includes(e.remedy))row.proven.push(e.remedy);
       }
     }
     row.status=status;
   }
 }
 for(const r of retro){
   if(r.status==='已退回')continue;
   const c=byId.get(r.cardId),facts=r.facts||{};
   const failures=facts.failures||[];
   const kinds=new Set(failures.map(f=>classify(f.cmd+' '+f.error)));
   if(facts.restored?.length)kinds.add('範圍');
   for(const e of r.evidence||[])if(Object.hasOwn(rules,e.kind))kinds.add(e.kind);
   if(!kinds.size)kinds.add(r.notes?.length?classify(r.notes[0].text):'重試');
   for(const kind of kinds)for(const provider of r.providers?.length?r.providers:[c?.usage?.provider||c?.provider])
     add(r.cardId,kind,provider,[c?.target||r.branchId],c?.status||r.status,r);
 }
 for(const j of jobs)for(const e of j.incidents||[])add(j.id,e.kind,e.by,e.nodes,j.status);
 return [...groups.values()].sort((a,b)=>b.refs.length-a.refs.length);
}
function hint(tree,groups,files){
 const scope=new Set();
 for(const file of files){
   let n=tree.findFileByAbs(require('path').resolve(tree.dir,file));
   while(n&&n.id!=='root'){scope.add(n.id);n=tree.parentOf(n.id)}
 }
 const seen=new Set(),lines=[];
 for(const g of groups){
   if(!scope.has(g.node)||seen.has(g.kind))continue;
   seen.add(g.kind);
   const fixes=(g.proven||[]).filter(k=>Object.hasOwn(remedies,k)).map(k=>remedies[k]);
   lines.push(g.refs.slice(-3).join('、')+' '+rules[g.kind]+(fixes.length?' 同項檢查曾重跑通過，參考做法：'+fixes[0]:' '));
   if(lines.length===3)break;
 }
 return lines.length?'\n【同範圍復盤，僅供回測】\n'+lines.join('\n'):'';
}

// A model can propose a fix, but cannot certify its own test result.
const remedies = {
 '對齊欄位':'同步檢查事件的送出、轉交與讀取端，核對欄位及預設值。',
 '縮小修改':'把變動限於原任務允許的檔案，需要其他檔案時重新分工。',
 '修正語法':'從編譯器第一個錯誤開始修正並重新編譯。',
 '調整版面':'調整尺寸和間距，檢查文字截斷與各尺寸遮擋。',
 '補回歸測試':'加入能重現原始錯誤的最小測試，修正後重跑。'
};
const request='若本輪遇到或修正問題，沿用教訓區塊，以三行簡述「問題：」「解法：」「驗證：」。解法可先標示 ['+Object.keys(remedies).join('] [')+'] 中最符合的一項。不要填入私密資料，沒有問題就略過。';
function note(draft,provider,lesson,run){
 if(!lesson)return;
 const value=String(lesson).trim().slice(0,600);
 const remedy=Object.keys(remedies).find(k=>value.includes('['+k+']'));
 const notes=draft.notes ||= [];
 if(notes.at(-1)?.text===value && notes.at(-1).provider===provider)return;
 notes.push({provider,run,text:value,remedy});
 if(notes.length>10)notes.shift();
}
function observe(draft,checks,provider,run){
 const evidence=draft.evidence ||= [];
 for(const c of checks){
   if(!c.cmd||c.skipped||c.manual)continue;
   const key=require('node:crypto').createHash('sha256').update(c.cmd).digest('hex');
   const old=evidence.find(e=>e.key===key);
   if(c.ok===false){
     const row={key,run,provider,kind:classify(c.cmd+' '+(c.errorHead||c.output||'')),passed:false};
     if(old)Object.assign(old,row);else if(evidence.length<30)evidence.push(row);
   }else if(c.ok===true&&old&&run>old.run&&draft.notes?.at(-1)?.run===run){
     Object.assign(old,{passed:true,by:provider,remedy:draft.notes.at(-1).remedy});
   }else if(c.ok===true&&old&&run>old.run)Object.assign(old,{passed:true,by:provider,remedy:undefined});
 }
}
const roleRequest='若有具體踩坑經驗，可在回覆最後另附一個三反引號教訓區塊，分三行寫問題、解法、驗證。無問題則略過，不得含私密資料。';
function capture(runner,role,node,text){
 if(!runner?.retro?.record||!node||!text)return;
 const tree=runner.retro.tree;
 const priv=require('./private');
 try{
   const n=tree.get(node);
   if(n.type==='file'&&priv.isPrivate(tree.dir,tree.absPath(n)))return;
   const clean=priv.mask(tree.dir,require('./secrets').redact(String(text))).trim().slice(0,600);
   if(!clean)return;
   const key=require('node:crypto').createHash('sha256').update(JSON.stringify([role,node,clean])).digest('hex').slice(0,12);
   const cardId='L-'+key;
   if(runner.retro.list().some(r=>r.cardId===cardId))return;
   const d={cardId,branchId:node,providers:[role],failures:[],restored:[],retries:0,lesson:clean};
   note(d,role,clean,1);
   runner.retro.record(d);
 }catch{ /* Never expose unmasked text when private metadata is unavailable. */ }
}
function collect(runner,role,node,reply){
 return String(reply).replace(/```教訓[ \t]*\r?\n([\s\S]*?)```/g,(_,body)=>{capture(runner,role,node,body);return ''});
}
function overview(groups){
 const top=[...new Set(groups.filter(g=>g.refs.length>=2||g.proven?.length).map(g=>g.kind))].slice(0,4);
 return top.length?'\n【專案復盤，分工前比對】\n'+top.map(k=>k+'：'+rules[k]).join('\n'):'';
}


module.exports={capture,collect,roleRequest,summaries,hint,classify,request,note,observe,overview};
