'use strict';
window.TFCanvas = (() => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
  function data(p, ai, asks) {
    const cards = p.cards || [], jobs = (p.flow?.jobs || []).filter(j=>!['完成','已取消'].includes(j.status));
    const tasks = cards.filter(c=>!['已取消','完成'].includes(c.status));
    const busy = tasks.filter(c=>c.status==='進行中'||p.running?.includes(c.id));
    const blocked = tasks.filter(c=>c.status==='卡住');
    const quota = tasks.filter(c=>c.status==='等待額度');
    const last = cards.findLast(c=>c.usage?.model && c.status!=='已取消');
    const names = (kind) => [...new Set(jobs.map(j=>j.by?.[kind]?.filter(Boolean).join(' ')).filter(Boolean))].join(' · ');
    const models = {feat:names('feat'),taste:names('taste'),boss:names('boss'),code:busy.length?[...new Set(busy.map(ai))].join(' · '):last?'上次 '+ai(last):''};
    const groups=new Map();
    for(const r of [...p.featureIndex||[],...(p.flow?.features||[]).map(f=>({...f,group:'流程功能'}))]) {
      const k=r.group||'其他';
      if (!groups.has(k)) groups.set(k,[]);
      groups.get(k).push(r);
    }
    const reviews=jobs.filter(j=>j.status==='等你打勾');
    return {models,groups,blocked,quota,busy,asks,reviews,jobs};
  }
  const icons={
    mail:'M3 5h18v14H3z M3 6l9 7 9-7',review:'M5 3h14v18H5z M8 12l3 3 5-6',
    learn:'M3 5q5-2 9 1 4-3 9-1v14q-5-2-9 1-4-3-9-1z M12 6v14',
    feat:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    live:'M2 12h5l3-8 4 16 3-8h5'
  };
  function render(el,p,d,left,top,width) {
    const {groups,blocked,quota,busy,asks,reviews,jobs}=d;
    const button=(k,title,sub,tone='')=>'<button type="button" data-station="'+k+'" class="'+tone+'"><svg viewBox="0 0 24 24"><path d="'+icons[k]+'"/></svg><span><b>'+esc(title)+'</b><small>'+esc(sub)+'</small></span></button>';
    const active=busy.length||jobs.some(j=>j.status==='進行中');
    const issue=blocked.length+jobs.filter(j=>j.status==='等你決定').length;
    const html=button('mail','驗收信箱 · '+asks.length,asks[0]?.title||'目前沒有待辦',asks.length?'gold':'')+
      button('review','驗收中心',reviews.length+' 個功能待確認')+
      button('learn','經驗庫',(p.lessons||[]).length+' 組經驗')+
      button('live',issue?'待處理 · '+issue:active?'AI 執行中':'工作進度',blocked[0]?.id|| (quota.length?'等額度 '+quota.length+' 張':busy[0]?.goal||'查看分工與狀態'),issue?'danger':active?'pulse':'')+
      button('feat','功能全圖',[...groups.values()].flat().length+' 項 · '+groups.size+' 組')+
      '<div class="tf-branches">'+[...groups].map(([g,list])=>'<div class="tf-column"><button type="button" data-station="expand" aria-expanded="false"><b>'+esc(g)+'</b><small>'+list.length+' 項 ﹀</small></button><div hidden>'+
        list.map(r=>'<button type="button" data-station="group" data-group="'+esc(r.name)+'"><b>'+esc(r.name)+'</b></button>').join('')+'</div></div>').join('')+'</div>';
    if(el.rendered!==html){el.innerHTML=html;el.rendered=html;}
    Object.assign(el.style,{left:left+'px',top:top+'px',width:width+'px'});
  }
  return {data,render};
})();
