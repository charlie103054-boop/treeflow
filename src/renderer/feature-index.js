// Read-only cross-reference. Never register catalogue entries as AI jobs.
'use strict';
window.TFIndex = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const norm = p => String(p).replaceAll('\\','/').toLowerCase();
  const unique = xs => [...new Set(xs)];
  function build(p) {
    const nodes = new Map(), cards = new Map(p.cards.map(c => [c.id,c]));
    const locks = (p.private?.items || []).map(i => norm(i.path));
    const hidden = path => p.private?.error || locks.some(k => norm(path) === k || norm(path).startsWith(k+'/'));
    function visit(n) {
      if (n?.type === 'file' && n.path && !hidden(n.path)) nodes.set(n.path,n);
      for (const child of n?.children || []) visit(child);
    }
    visit(p.root);
    const rows = (p.featureIndex || []).map(r => ({...r, files:r.files.filter(f=>!hidden(f)), cards:r.cards.filter(id=>cards.has(id))}));
    for (const f of p.flow?.features || []) {
      const jobs = (p.flow.jobs || []).filter(j=>j.feature===f.id);
      const files = unique([...(f.files||[]),...jobs.flatMap(j=>(j.work||[]).map(w=>w.file))]).filter(x=>x && !hidden(x));
      const ids = unique(jobs.flatMap(j=>[...(j.cards||[]),...(j.work||[]).map(w=>w.card)])).filter(id=>cards.has(id));
      rows.push({group:'流程功能',name:f.name,desc:f.desc,files,cards:ids,tag:'流程登記',job:jobs.at(-1)});
    }
    const links = new Map([...nodes.keys()].map(k=>[k,[]]));
    for (const r of rows) for (const f of r.files) links.get(f)?.push(r);
    const seen = new Set(rows.flatMap(r=>r.cards));
    const others = p.cards.filter(c=>!seen.has(c.id));
    return {nodes,cards,rows,links,others};
  }
  const status = ['待測','通過','需修正'];
  const storageKey = (p,r) => JSON.stringify(['tf.play.v1',p.dir,r.group,r.name,r.check]);
  function result(p,r) {
    try { return JSON.parse(localStorage.getItem(storageKey(p,r))) || {}; } catch { return {}; }
  }
  function record(p,i,value) {
    const r=p.featureIndex?.[i];
    if (!r?.check || !status.includes(value)) return false;
    try { last=null; localStorage.setItem(storageKey(p,r),JSON.stringify({value,time:Date.now()})); return true; }
    catch { return false; }
  }
  let last;
  function render(p, mode, query, page=0, filter='全部') {
    if(last && last.p===p && last.mode===mode && last.query===query && last.page===page && last.filter===filter && mode!=='play') return last.html;
    const html = draw(p,mode,query,page,filter);
    last={p,mode,query,page,filter,html};
    return html;
  }
  const reports=new Map();
  function report(key,value){reports.set(key,value);last=null}
  function actions(j,p,r){
    const key=JSON.stringify({dir:p.dir,...(j?{job:j.id}:{group:r.group,name:r.name})});
    const btn=(a,t,v=j?.id||'')=>'<button type="button" data-a="'+a+'" data-v="'+esc(v)+'">'+t+'</button>';
    const ready=j?.status==='等你打勾',done=j?.status==='完成';
    return '<div class="ix-actions">'+btn('ixManual','開始試玩')+
      (ready?btn('ixTick','✓ 打勾結案')+btn('ixBack','退回修改')+'<textarea hidden placeholder="哪裡要改？" aria-label="退回原因"></textarea>':done?btn('ixRetick','✓ 再次打勾')+btn('ixAgain','重新驗收'):'')+
      (r?.check||j?.criteria?.length?btn('ixRun','AI 流程測試',key):'')+
      '<output aria-live="polite">'+esc(reports.get(key))+'</output></div>';
  }
  function renderProof(v){
    if(!v||!Array.isArray(v.cases))return '';
    return '<div class="ix-proof"><small>Studio 實測 · '+esc(v.date)+'　'+esc(v.scope)+'</small>'+v.cases.map(c=>'<div><b>'+esc(c.label)+'</b><span>'+esc(c.before)+'</span><strong>+'+esc(c.gain)+'</strong><span>→ '+esc(c.after)+'</span></div>').join('')+'<p>'+esc(v.note)+'</p></div>';
  }
  function draw(p, mode, query,page,filter) {
    const {nodes,cards,rows,links,others} = build(p);
    const q = query.trim().toLowerCase();
    const match = (...s) => s.join(' ').toLowerCase().includes(q);
    const button = (a,v,t) => '<button type="button" data-a="'+a+'" data-v="'+esc(v)+'">'+esc(t)+'</button>';
    const file = path => nodes.has(path) ? '<div class="ix-path">'+button('ixFile',nodes.get(path).id,path.split('/').pop())+button('ixImpact',path,'關聯 '+links.get(path).length)+'</div>' : '<small>樹上缺漏 · '+esc(path)+'</small>';
    const card = c => {
      const run=c.attempts?.findLast(a=>a.runsDetail?.length)?.runsDetail.at(-1);
      const owner=c.status==='進行中'?c:run||c.usage||c;
      return button('card',c.id,[c.goal,c.status,[owner.provider,owner.model].filter(Boolean).join(' ')].filter(Boolean).join(' · '));
    };
    const keys=new Map(); const key = r => { if(!keys.has(r)) keys.set(r,[r.group,r.name,r.desc,r.tag,...r.files,...r.cards.map(id=>id+' '+cards.get(id)?.goal)].join(' '));return keys.get(r); };
    const folder = (name,items,open) => '<details'+(open?' open':'')+'><summary>'+esc(name)+' <small>'+items.length+'</small></summary>'+items.join('')+'</details>';
    const groups = new Map();
    let total=0;
    const limit=40;
    function add(g,make){ if(Math.floor(total++/limit)!==page)return;const html=make(); if (!groups.has(g)) groups.set(g,[]); groups.get(g).push(html); }
    const tabs = [['feat','功能樹'],['file','檔案樹'],...((p.featureIndex||[]).some(r=>r.check)?[['play','玩法試玩']]:[]),['live','工作進度'],['review','驗收中心'],['learn','經驗庫']].map(([k,t])=>'<button type="button" data-a="ixMode" data-v="'+k+'" aria-pressed="'+(k===mode)+'">'+t+'</button>').join('');
    const start='<div class="tf-ix"><div class="n-chips">'+tabs+'</div>';
    if(mode==='live')return start+'</div>';
    let info='<small>'+rows.length+' 個項目　·　'+nodes.size+' 份檔案　·　'+cards.size+' 張任務卡　／　任務完成不代表試玩通過</small>';
    if(mode==='learn'){
      const groups=p.lessons||[];
      const names=new Map([...nodes.values()].map(n=>[n.id,n.name]));
      const jobs=new Map((p.flow?.jobs||[]).map(j=>[j.id,j]));
      info='<small>按檔案和問題類型彙整，重複任務只計一次。兩件以上列為優先改善。</small>';
      for(const g of groups){
        const name=names.get(g.node)||(g.node===p.root?.id?'整個方案':'分支紀錄');
        if(!match(name,g.kind,g.action,...g.agents,...g.refs,...(g.notes||[]).map(n=>n.text)))continue;
        add(g.refs.length>1?'優先改善':'案例紀錄',()=>{
          const label=id=>jobs.get(id)?.name||jobs.get(id)?.goal?.slice(0,60)||(/^J-\d+$/.test(id)?'功能任務':id);
          const refs=g.refs.map(id=>cards.has(id)?card(cards.get(id)):esc(label(id))).join(' ');
          const notes=(g.notes||[]).slice(-6).reverse().map(n=>'<details><summary>'+esc(label(n.id))+' · '+esc(n.who)+' · 第 '+esc(n.run)+' 輪提案</summary><p>'+esc(n.text).replaceAll('\n','<br>')+'</p></details>').join('');
          const checks=g.checks?.length?'<p>同項檢查重跑通過 · '+esc(g.checks.join('、'))+'</p>':'';
          const proof=g.refs.some(id=>jobs.get(id)?.verification)?button('ixMode','review','查看驗收紀錄'):'';
          return '<article class="ix-case"><h3>'+esc(g.kind)+' · '+esc(name)+'</h3><small>'+esc(g.agents.join('、'))+'　'+g.refs.length+' 筆紀錄　'+esc(g.status)+'</small><p>'+esc(g.action)+'</p>'+checks+notes+proof+refs+'</article>';
        });
      }
    } else if(mode==='review'){
      info='<small>分開顯示程式檢查與實際試玩。打勾仍由你決定。</small>';
      const assigned=new Set((p.flow?.jobs||[]).flatMap(j=>j.cards||[]));
      for(const c of cards.values())if(!assigned.has(c.id)&&['卡住','驗收中','等待額度'].includes(c.status)&&match(c.id,c.goal,c.status)){
        const reason=c.attempts?.at(-1)?.runsDetail?.at(-1)?.reason;
        add(c.status,()=>'<article class="ix-case">'+card(c)+(reason?'<p>'+esc(reason)+'</p>':'')+'</article>');
      }
      for(const j of p.flow?.jobs||[]){
        const goal=String(j.goal||j.work?.[0]?.what||'').split(/[。\n]/)[0].slice(0,120);
        if(!match(goal,j.name,j.id,j.status,j.ask))continue;
        const done=j.status==='完成';
        const hint=done?'已結案 · 可再次打勾或重新驗收':j.ask||j.why||j.status;
        add(j.status,()=>'<article class="ix-case"><h3>'+esc(j.name||goal||'待驗收功能')+'</h3><p>'+esc(hint)+'</p>'+
          (j.unseen?'<small>AI 未檢查畫面</small>':'')+actions(j,p)+
          '<details><summary>需求與實測紀錄</summary><p>'+esc(goal)+'</p>'+renderProof(j.verification)+(j.cards||[]).filter(id=>cards.has(id)).map(id=>card(cards.get(id))).join('')+'</details></article>');
      }
    } else if(mode==='play'){
      const cases=p.featureIndex.map((r,i)=>({r,i,...result(p,r)})).filter(c=>typeof c.r.check==='string'&&c.r.check);
      const controls=['全部',...status].map(t=>'<button type="button" data-a="ixFilter" data-v="'+t+'" aria-pressed="'+(filter===t)+'">'+t+' '+cases.filter(c=>t==='全部'||(c.value||'待測')===t).length+'</button>').join('');
      info='<div class="n-chips">'+controls+'</div><small>手動試玩紀錄保存在本機，改動後請重新驗證。點功能名稱可查相關檔案。</small>';
      for(const {r,i,value='待測',time} of cases)if((filter==='全部'||filter===value)&&match(r.name,r.group,r.check)){
        add(r.group,()=>'<div class="ix-case">'+button('ixFeature',r.name,r.name)+'<p>'+esc(r.check)+'</p>'+actions(null,p,r)+'<div class="n-chips">'+status.map(t=>'<button type="button" data-a="ixMark" data-v="'+i+'|'+t+'" aria-pressed="'+(t===value)+'">'+t+'</button>').join('')+(time?'<small>'+esc(new Date(time).toLocaleString('zh-TW'))+'</small>':'')+'</div></div>');
      }
    } else if (mode==='feat') {
      for (const r of rows) {
        if (!match(key(r))) continue;
        const missing = r.files.filter(f=>!nodes.has(f)).length;
        add(r.group,()=>'<details'+(q?' open':'')+'><summary>'+esc(r.name)+' <small>'+esc(r.tag)+' · '+r.files.length+' 檔 · '+r.cards.length+' 卡'+(missing?' · 缺 '+missing+' 檔':'')+'</small></summary><p>'+esc(r.desc)+'</p>'+r.files.map(file).join('')+(r.cards.length?folder('任務紀錄',r.cards.map(id=>card(cards.get(id))),q&&r.cards.some(id=>match(id,cards.get(id)?.goal))):'')+'</details>'+(r.job?actions(r.job,p):r.check?actions(null,p,r)+'<div class="n-chips">'+status.map(t=>'<button type="button" data-a="ixMark" data-v="'+p.featureIndex.findIndex(x=>x.name===r.name&&x.group===r.group)+'|'+t+'" aria-pressed="'+(t===(result(p,r).value||'待測'))+'">'+(t==='通過'?'打勾通過':t)+'</button>').join('')+'</div>':'')); 
      }
      for (const c of others) if (match(c.id,c.goal)) add('尚未關聯的任務',()=>card(c));
    } else {
      for (const [path,rs] of [...links].sort(([a],[b])=>a.localeCompare(b))) {
        const n = nodes.get(path);
        if (!match(path,n.description,...rs.map(key))) continue;
        const dir = path.slice(0,Math.max(0,path.lastIndexOf('/'))) || '根目錄';
        add(dir,()=>'<details'+(q?' open':'')+'><summary>'+esc(n.name)+' <small>'+rs.length+' 個功能</small></summary>'+file(path)+'<small>'+esc(path)+'</small><p>'+esc(n.description)+'</p>'+rs.map(r=>button('ixFeature',r.name,r.group+' › '+r.name)).join('')+'</details>');
      }
    }
    const artByName=[[/水面/,'🌊'],[/鏡頭/,'📷'],[/幸運/,'🎲'],[/估價/,'⚖️'],[/連打/,'⚡'],[/力量/,'💪'],[/落水/,'💧'],[/怪物卡/,'🃏'],[/誘餌袋/,'🎒'],[/誘餌機/,'⚙️'],[/金幣/,'🪙'],[/商店/,'🏪'],[/釣竿|拋竿/,'🎣'],[/保存/,'💾'],[/啟動/,'🚀'],[/面板/,'🎛️']];
    function tile(g,html){
      const title=html.match(/<summary>([^<]+)|data-a="ixFeature"[^>]*>([^<]+)/);
      const art=mode==='file'?'📄':artByName.find(([re])=>re.test(title?.[1]||title?.[2]||''))?.[1]||(mode==='learn'?'💡':mode==='review'?'📋':
        /拋竿|釣/.test(g)?'🎣':/層級|怪物/.test(g)?'🐙':/成長|拉扯/.test(g)?'💪':/收穫/.test(g)?'🐟':/裝備/.test(g)?'🎒':/介面/.test(g)?'🎮':/存檔/.test(g)?'💾':/測試/.test(g)?'🧪':'🧩');
      return '<section class="ix-tile"><header><span aria-hidden="true">'+art+'</span><small>'+esc(g)+'</small></header>'+html+'</section>';
    }
    const pager = total>limit ? '<div class="n-chips">'+(page?button('ixPage',page-1,'上一頁'):'')+'<small>第 '+(page+1)+' / '+Math.ceil(total/limit)+' 頁</small>'+((page+1)*limit<total?button('ixPage',page+1,'下一頁'):'')+'</div>' : '';
    return start+info+pager+'<div class="ix-grid ix-'+mode+'">'+([...groups].flatMap(([g,items])=>items.map(html=>tile(g,html))).join('')||'<p>沒有符合的項目。</p>')+'</div></div>';
  }
  return {build,render,record,actions,report};
})();
