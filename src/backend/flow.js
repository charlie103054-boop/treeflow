'use strict';

module.exports = function register({ handle, need,  }) {
  const flowCall = fn => (...args) => { const p = need(), r = fn(p.flow, ...args); return { snapshot: p.snapshot(), result: r }; };
  handle('flow:save', flowCall((f, graph) => f.save(graph)));
  handle('flow:reset', flowCall(f => f.reset()));
  handle('flow:enable', flowCall((f, on) => f.enable(on === true)));
  handle('flow:confirm', flowCall((f, id) => { f.confirm(id); }));
  handle('flow:retick', flowCall((f,id)=>{ f.tick(id,true); }));
  handle('flow:reopen', flowCall((f,id)=>{ f.reopenReview(id); }));
  handle('flow:tick', flowCall((f, id) => { f.tick(id); }));
  handle('flow:back', flowCall((f, id, note) => { f.back(id, note); }));
  handle('flow:cancel', async id => {
    const p = need();
    await p.flow.cancel(id);
    return { snapshot: p.snapshot() };
  });
  const library = require('../core/library');
  const plainFn = e => ({ line:e.line, refs:e.usedBy, name: e.name, params: e.params, file: e.file, desc: e.desc, ret: e.ret, words: e.words, usedBy: e.usedBy.length, open: e.open });
  handle('flow:library', query => {
    const p = need();
    library.sync(p.tree);
    const all = library.entries(p.tree.dir), q = String(query || '').trim().slice(0, 200);
    return { total: all.length, rows: (q ? library.rank(all, q) : all.slice(-6).reverse()).map(plainFn) };
  });
  // 函式庫分頁和重新分類都回傳同一份清單。
  function libraryAll(p) {
    library.sync(p.tree);
    return library.grouped(p.tree, p.flow.data.features.map(f => ({ name: f.name, files: p.flow.filesOf(f) }))).map(g => ({ name: g.name, what: g.what || '', rows: g.rows.map(plainFn) }));
  }
  handle('flow:similar', () => {
    const p=need();
    library.sync(p.tree);
    const list=library.entries(p.tree.dir), by=new Map(list.map(x=>[x.key,x]));
    return library.duplicates(p.tree,list.map(x=>x.key),list).filter(x=>x.similarity>=60)
      .sort((a,b)=>b.similarity-a.similarity)
      .map(x=>({score:x.similarity,a:plainFn(by.get(x.key)),b:plainFn(by.get(x.like))}));
  });
  handle('flow:libraryAll', () => libraryAll(need()));
  handle('flow:organize', async () => {
    const p = need();
    await p.flow.organize();
    return libraryAll(p);
  });
};
