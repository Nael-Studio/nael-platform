/**
 * Inspector tabs (requests, ORM, errors, logs, models, routes, cache,
 * scheduler, boot, config). Each renders into its "tab-<id>" container inside
 * the shared page frame. Plain ES5 so it runs as an inline script.
 */
export const DASHBOARD_INSPECTORS = String.raw`
/* ---------------- Models ---------------- */
function renderModels(cat){
  var root=document.getElementById('tab-models'); root.replaceChildren();
  var stats=el('div','stats');
  Object.keys(cat.stats).forEach(function(k){ var s=el('div','stat'); s.append(el('b',null,String(cat.stats[k])), el('span',null,k)); stats.append(s); });
  root.append(stats);
  var panel=el('div','panel');
  if(!cat.models.length){ panel.append(el('div','empty','No @Document models registered.')); root.append(panel); return; }
  var table=el('table');
  var thr=el('tr'); ['Model','Collection','Timestamps','Soft delete','Indexes','Relations (inferred)','Inspect'].forEach(function(hd){ thr.append(el('th',null,hd)); }); table.append(thr);
  cat.models.forEach(function(m){
    var tr=el('tr');
    tr.append(el('td',null,m.name));
    var c=el('td'); c.append(el('code',null,m.collection)); tr.append(c);
    tr.append(el('td',m.timestamps?'yes':'no',m.timestamps?'yes':'no'));
    tr.append(el('td',m.softDelete?'yes':'no',m.softDelete?'yes':'no'));
    var idx=el('td');
    if(!m.indexes.length){ idx.append(el('span','muted','—')); }
    else m.indexes.forEach(function(i){ var code=el('code',null,JSON.stringify(i.keys)+((i.options&&Object.keys(i.options).length)?' '+JSON.stringify(i.options):'')); code.style.display='block'; code.style.marginBottom='3px'; idx.append(code); });
    tr.append(idx);
    var rel=el('td');
    if(!m.relations.length){ rel.append(el('span','muted','—')); }
    else m.relations.forEach(function(r){ var line=el('div','row relbadge'); line.append(el('code',null,r.field), el('span','arrow',r.cardinality==='many'?'→ many':'→'), chip(r.target,'provider')); rel.append(line); });
    tr.append(rel);
    var act=el('td'); var btnS=modelBtn('Sample'); var btnT=modelBtn('Stats');
    var detail=el('tr'); var dc=el('td'); dc.colSpan=7; dc.style.background='var(--inset)'; detail.append(dc); detail.hidden=true;
    btnS.addEventListener('click',function(){ inspectModel(m.name,'sample',dc,detail); });
    btnT.addEventListener('click',function(){ inspectModel(m.name,'stats',dc,detail); });
    act.append(btnS,btnT); tr.append(act);
    table.append(tr); table.append(detail);
  });
  panel.append(table); root.append(panel);
}
function modelBtn(label){ var b=el('button','mini',label); b.type='button'; return b; }
function inspectModel(name,kind,dc,detailRow){
  detailRow.hidden=false; dc.replaceChildren(el('span','muted','loading '+kind+'…'));
  load('/api/models/'+encodeURIComponent(name)+'/'+kind).then(function(d){
    dc.replaceChildren();
    if(d.enabled===false){ dc.append(el('div','empty','Document sampling is off. Enable sampleDocuments in the devtools options to read a sample document / live stats.')); return; }
    if(kind==='sample'){
      var head=el('div','row'); head.append(el('b',null,'Sampled schema'), chip('sampled','resolver')); if(!d.sampled) head.append(el('span','muted','(collection empty — no fields)')); dc.append(head);
      if(d.fields&&d.fields.length){ var fl=el('div','row'); fl.style.marginTop='6px'; d.fields.forEach(function(f){ var s=el('span','chip'); s.append(document.createTextNode(f.name+' ')); s.append(el('span','muted',f.type)); fl.append(s); }); dc.append(fl); }
    } else {
      var lh=el('div','row'); lh.append(el('b',null,'Live stats')); dc.append(lh);
      var st=el('div','row'); st.append(el('span','muted','estimated count:'), el('b',null,String(d.estimatedCount))); dc.append(st);
      if(d.indexes&&d.indexes.length){ var it=el('table'); it.style.marginTop='6px'; var ih=el('tr'); ['Index','Size'].forEach(function(hd,i){ ih.append(el('th',i===1?'num':null,hd)); }); it.append(ih);
        d.indexes.forEach(function(ix){ var tr=el('tr'); var kc=el('td'); kc.append(el('code',null,ix.name)); tr.append(kc); tr.append(el('td','num',ix.sizeBytes!=null?(Math.round(ix.sizeBytes/1024*10)/10)+' KB':'—')); it.append(tr); }); dc.append(it); }
    }
  }).catch(function(e){ dc.replaceChildren(el('div','empty',String(e))); });
}

/* ---------------- Route & handler explorer ---------------- */
function pipeline(items){ var row=el('div','row'); if(!items||!items.length){ row.append(el('span','muted','—')); return row; } items.forEach(function(t){ row.append(el('code',null,t)); }); return row; }
function tryRoute(method,path,out){
  out.replaceChildren(el('span','muted','…'));
  var started=Date.now();
  fetch(path,{method:method,headers:{accept:'application/json'}}).then(function(r){
    var cls=r.ok?'sev-ok':(r.status>=500?'sev-bad':'sev-warn');
    out.replaceChildren(el('span',cls,String(r.status)+' '+r.statusText),el('span','muted',(Date.now()-started)+' ms'));
  }).catch(function(e){ out.replaceChildren(el('span','sev-bad',String(e))); });
}
function renderRoutes(cat){
  var root=document.getElementById('tab-routes'); root.replaceChildren();
  var stats=el('div','stats');
  Object.keys(cat.stats).forEach(function(k){ var s=el('div','stat'); s.append(el('b',null,String(cat.stats[k])), el('span',null,k)); stats.append(s); });
  root.append(stats);
  var panel=el('div','panel'); panel.append(el('h2',null,'Endpoints & their guard / interceptor / pipe / filter chain'));
  var eps=(cat&&cat.endpoints)||[];
  if(!eps.length){ panel.append(el('div','empty','No routes or GraphQL operations registered.')); root.append(panel); return; }
  var table=el('table');
  var thr=el('tr'); ['Endpoint','Handler','Guards','Interceptors','Pipes','Filters','Try'].forEach(function(hd){ thr.append(el('th',null,hd)); }); table.append(thr);
  eps.forEach(function(e){
    var tr=el('tr');
    var epc=el('td');
    if(e.kind==='http'){ epc.append(chip(e.method,'http')); epc.append(el('code',null,e.path)); }
    else { epc.append(chip(e.operation,'graphql')); epc.append(el('code',null,e.field)); }
    tr.append(epc);
    tr.append(el('td','muted',e.controller+'.'+e.handler));
    tr.append((function(){ var td=el('td'); td.append(pipeline(e.guards)); return td; })());
    tr.append((function(){ var td=el('td'); td.append(pipeline(e.interceptors)); return td; })());
    tr.append((function(){ var td=el('td'); td.append(pipeline(e.pipes)); return td; })());
    tr.append((function(){ var td=el('td'); td.append(pipeline(e.filters)); return td; })());
    var tc=el('td');
    if(e.kind==='http'&&e.method==='GET'&&e.path.indexOf(':')===-1){
      var out=el('span','row'); var btn=el('button','mini','GET'); btn.type='button';
      btn.addEventListener('click',function(){ tryRoute('GET',e.path,out); });
      tc.append(btn,out);
    } else { tc.append(el('span','muted','—')); }
    tr.append(tc);
    table.append(tr);
  });
  panel.append(table); root.append(panel);
}

/* ---------------- Cache inspector ---------------- */
function pct(v){ return (v==null?'-':Math.round(v*1000)/10+'%'); }
function rateCls(r){ return r>=0.8?'sev-ok':(r>=0.5?'sev-warn':'sev-bad'); }
function renderCache(data){
  var root=document.getElementById('tab-cache'); root.replaceChildren();
  var stats=el('div','stats');
  function stat(v,label){ var s=el('div','stat'); s.append(el('b',null,String(v)), el('span',null,label)); return s; }
  stats.append(stat(data.total||0,'events'), stat(data.gets||0,'gets'), stat(data.hits||0,'hits'), stat(pct(data.hitRate),'hit rate'));
  root.append(stats);
  var storeP=el('div','panel'); storeP.append(el('h2',null,'Per store'));
  if(!data.byStore||!data.byStore.length){ storeP.append(el('div','empty','No cache activity captured. Wire a cache store and read some keys.')); }
  else { var st=el('table'); var sh=el('tr'); ['Store','Gets','Hits','Hit rate'].forEach(function(hd,i){ sh.append(el('th',i>=1?'num':null,hd)); }); st.append(sh);
    data.byStore.forEach(function(s){ var tr=el('tr'); tr.append(el('td',null,s.store)); tr.append(el('td','num',String(s.gets))); tr.append(el('td','num',String(s.hits))); tr.append(el('td','num '+rateCls(s.hitRate),pct(s.hitRate))); st.append(tr); }); storeP.append(st); }
  root.append(storeP);
  var preP=el('div','panel'); preP.append(el('h2',null,'By key prefix'));
  if(!data.byPrefix||!data.byPrefix.length){ preP.append(el('div','empty','—')); }
  else { var pt=el('table'); var ph=el('tr'); ['Store','Prefix','Gets','Hits','Misses','Hit rate','Sets','Dels'].forEach(function(hd,i){ ph.append(el('th',i>=2?'num':null,hd)); }); pt.append(ph);
    data.byPrefix.forEach(function(p){ var tr=el('tr'); tr.append(el('td','muted',p.store)); var kc=el('td'); kc.append(el('code',null,p.prefix)); tr.append(kc); tr.append(el('td','num',String(p.gets))); tr.append(el('td','num',String(p.hits))); tr.append(el('td','num',String(p.misses))); tr.append(el('td','num '+rateCls(p.hitRate),pct(p.hitRate))); tr.append(el('td','num',String(p.sets))); tr.append(el('td','num',String(p.deletes))); pt.append(tr); }); preP.append(pt); }
  root.append(preP);
  var recP=el('div','panel'); recP.append(el('h2',null,READ_ONLY?'Recent accesses':'Recent accesses (click a key to invalidate)'));
  var recent=(data.recent)||[];
  if(!recent.length){ recP.append(el('div','empty','—')); root.append(recP); return; }
  var dl=el('div','deplist');
  recent.forEach(function(e){ var line=el('div','row'); line.append(el('span','muted',e.store)); line.append(chip(e.op,e.op==='get'?(e.hit?'controller':'resolver'):'module'));
    if(e.key!=null){ var k=el('code',null,e.key); if(!READ_ONLY){ k.style.cursor='pointer'; k.title='Invalidate this key'; k.addEventListener('click',function(){ invalidateCache(e.key,e.store,line); }); } line.append(k); }
    if(e.op==='get') line.append(el('span',e.hit?'yes':'no',e.hit?'hit':'miss'));
    line.append(el('span','muted',ago(e.at))); dl.append(line); });
  recP.append(dl); root.append(recP);
}
function invalidateCache(key,store,line){
  fetch(BASE+'/api/cache/'+encodeURIComponent(key)+(store?'?store='+encodeURIComponent(store):''),{method:'DELETE',headers:{accept:'application/json','x-nael-devtools':'1'}})
    .then(function(r){ return r.json(); }).then(function(){ if(line) line.append(el('span','sev-ok','invalidated')); })
    .catch(function(e){ if(line) line.append(el('span','sev-bad',String(e))); });
}

/* ---------------- Scheduler ---------------- */
function when(ts){ if(ts==null) return '—'; var d=ts-Date.now(); if(d>0){ var s=Math.round(d/1000); return 'in '+(s<60?s+'s':Math.round(s/60)+'m'); } return ago(ts); }
function renderScheduler(rep){
  var root=document.getElementById('tab-scheduler'); root.replaceChildren();
  var stats=el('div','stats');
  Object.keys(rep.stats).forEach(function(k){ var s=el('div','stat'); s.append(el('b',null,String(rep.stats[k])), el('span',null,k)); stats.append(s); });
  root.append(stats);
  var panel=el('div','panel'); panel.append(el('h2',null,'Scheduled jobs'));
  if(!rep.available){ panel.append(el('div','empty','SchedulerModule not registered. Add @nl-framework/scheduler to inspect jobs.')); root.append(panel); return; }
  var jobs=rep.jobs||[];
  if(!jobs.length){ panel.append(el('div','empty','No scheduled jobs registered.')); root.append(panel); return; }
  var t=el('table');
  var thr=el('tr'); ['Job','Type','Schedule','Runs','Last run','Last dur','Next','Status','Run'].forEach(function(hd,i){ thr.append(el('th',(i===3||i===5)?'num':null,hd)); }); t.append(thr);
  jobs.forEach(function(j){
    var tr=el('tr');
    tr.append(el('td',null,j.id));
    var kc=el('td'); kc.append(chip(j.type,j.type==='cron'?'controller':(j.type==='interval'?'provider':'resolver'))); tr.append(kc);
    var sc=el('td'); sc.append(el('code',null,j.schedule)); tr.append(sc);
    tr.append(el('td','num',String(j.runCount||0)));
    tr.append(el('td','muted',j.lastRunAt?ago(j.lastRunAt):'—'));
    tr.append(el('td','num',j.lastDurationMs!=null?fmtMs(j.lastDurationMs):'—'));
    tr.append(el('td','muted',when(j.nextRunAt)));
    var st=el('td'); if(j.running) st.append(el('span','sev-warn','running')); else if(j.lastError) st.append(el('span','sev-bad',j.lastError)); else st.append(el('span','sev-ok', j.runCount?'ok':'idle')); tr.append(st);
    var rc=el('td'); if(READ_ONLY){ rc.append(el('span','muted','read-only')); tr.append(rc); return; } var out=el('span','row'); var btn=el('button','mini','Run now'); btn.type='button';
    btn.addEventListener('click',function(){ runJob(j.id,out); }); rc.append(btn,out); tr.append(rc);
    t.append(tr);
  });
  panel.append(t); root.append(panel);
}
function runJob(id,out){
  out.replaceChildren(el('span','muted','…'));
  fetch(BASE+'/api/scheduler/'+encodeURIComponent(id)+'/run',{method:'POST',headers:{accept:'application/json','x-nael-devtools':'1'}})
    .then(function(r){ return r.json().then(function(b){ return {ok:r.ok,b:b}; }); })
    .then(function(res){ out.replaceChildren(el('span',res.ok?'sev-ok':'sev-bad',res.ok?'triggered':(res.b&&res.b.message||'failed'))); setTimeout(refreshScheduler,400); })
    .catch(function(e){ out.replaceChildren(el('span','sev-bad',String(e))); });
}

/* ---------------- Boot report ---------------- */
function renderBoot(rep){
  var root=document.getElementById('tab-boot'); root.replaceChildren();
  var stats=el('div','stats');
  function stat(v,label){ var s=el('div','stat'); s.append(el('b',null,String(v)), el('span',null,label)); return s; }
  stats.append(stat(fmtMs(rep.totalMs),'total'), stat(rep.stats.modules,'modules'), stat(rep.stats.providers,'providers'), stat(fmtMs(rep.stats.slowestProviderMs),'slowest'));
  root.append(stats);
  if(!rep.enabled){ var p=el('div','panel'); p.append(el('div','empty','Boot recording was not enabled before bootstrap. Register NaelDevtoolsModule.forRoot before app.bootstrap().')); root.append(p); return; }
  var modP=el('div','panel'); modP.append(el('h2',null,'Module init order'));
  if(!rep.modules.length){ modP.append(el('div','empty','—')); }
  else { var mt=el('table'); var mh=el('tr'); ['#','Module','Controllers','Resolvers','Duration'].forEach(function(hd,i){ mh.append(el('th',(i===0||i>=2)?'num':null,hd)); }); mt.append(mh);
    rep.modules.forEach(function(m){ var tr=el('tr'); tr.append(el('td','num muted',String(m.order))); tr.append(el('td',null,m.module)); tr.append(el('td','num',String(m.controllers))); tr.append(el('td','num',String(m.resolvers))); tr.append(el('td','num '+sev(m.durationMs),fmtMs(m.durationMs))); mt.append(tr); }); modP.append(mt); }
  root.append(modP);
  var provP=el('div','panel'); provP.append(el('h2',null,'Provider construction (slowest first)'));
  if(!rep.providers.length){ provP.append(el('div','empty','—')); }
  else { var pt=el('table'); var ph=el('tr'); ['Provider','Module','Type','Duration'].forEach(function(hd,i){ ph.append(el('th',i===3?'num':null,hd)); }); pt.append(ph);
    rep.providers.slice(0,100).forEach(function(p){ var tr=el('tr'); tr.append(el('td',null,p.token)); tr.append(el('td','muted',p.module||'—')); var tc=el('td'); tc.append(chip(p.type,p.type==='factory'?'resolver':'provider')); tr.append(tc); tr.append(el('td','num '+sev(p.durationMs),fmtMs(p.durationMs))); pt.append(tr); }); provP.append(pt); }
  root.append(provP);
}

/* ---------------- Config explorer ---------------- */
function configNode(n){
  var wrap=el('div','node');
  if(n.kind==='branch'){
    var head=el('div','row'); head.append(el('span','k',n.key), el('span','t','{'+n.children.length+'}')); wrap.append(head);
    var kids=el('div','children'); n.children.forEach(function(c){ kids.append(configNode(c)); }); wrap.append(kids);
  } else {
    var line=el('div','row'); line.append(el('span','k',n.key+':'));
    line.append(el('span',n.redacted?'redacted':null,n.value));
    line.append(el('span','t',n.type)); wrap.append(line);
  }
  return wrap;
}
function renderConfig(tree){
  var root=document.getElementById('tab-config'); root.replaceChildren();
  var stats=el('div','stats');
  Object.keys(tree.stats).forEach(function(k){ var s=el('div','stat'); s.append(el('b',null,String(tree.stats[k])), el('span',null,k)); stats.append(s); });
  root.append(stats);
  var panel=el('div','panel'); panel.append(el('h2',null,'Resolved configuration (secrets redacted)'));
  if(!tree.available){ panel.append(el('div','empty','No ConfigService registered. Install ConfigModule to inspect resolved configuration.')); root.append(panel); return; }
  if(!tree.nodes.length){ panel.append(el('div','empty','Configuration is empty.')); root.append(panel); return; }
  var t=el('div','tree'); tree.nodes.forEach(function(n){ t.append(configNode(n)); }); panel.append(t); root.append(panel);
}

/* ---------------- Request inspector ---------------- */
function reqSev(s){ return s==='error'?'sev-bad':(s==='pending'?'sev-warn':'sev-ok'); }
function renderRequests(data){
  var root=document.getElementById('tab-requests'); root.replaceChildren();
  var panel=el('div','panel'); panel.append(el('h2',null,'Recent requests (click to inspect the timeline)'));
  var reqs=(data&&data.requests)||[];
  if(!reqs.length){ panel.append(el('div','empty','No requests captured yet. Hit a route.')); root.append(panel); return; }
  var table=el('table');
  var thr=el('tr'); ['Request','Kind','Status','Duration','When'].forEach(function(hd,i){ thr.append(el('th',i===3?'num':null,hd)); }); table.append(thr);
  reqs.forEach(function(r){
    var tr=el('tr'); tr.style.cursor='pointer';
    tr.append(el('td',null,r.name));
    var kc=el('td'); kc.append(chip(r.kind,r.kind)); tr.append(kc);
    tr.append(el('td',reqSev(r.status),(r.httpStatus!=null?String(r.httpStatus)+' ':'')+r.status));
    tr.append(el('td','num',fmtMs(r.durationMs)));
    tr.append(el('td','muted',ago(r.at)));
    tr.addEventListener('click',function(){ openRequest(r.requestId); });
    table.append(tr);
  });
  panel.append(table); root.append(panel);
  var detail=el('div','panel'); detail.id='req-detail'; detail.append(el('div','muted','Select a request above to see its timeline.')); root.append(detail);
}
function openRequest(id){
  load('/api/requests/'+encodeURIComponent(id)).then(function(d){
    var box=document.getElementById('req-detail'); if(!box) return; box.replaceChildren();
    box.append(el('h2',null,'Timeline · '+d.name+' ('+fmtMs(d.durationMs)+')'));
    if(d.nPlusOne&&d.nPlusOne.length){ var warn=el('div','row'); warn.append(el('span','sev-bad','N+1 smell:')); d.nPlusOne.forEach(function(f){ warn.append(el('code',null,f.collection+' ×'+f.occurrences)); }); box.append(warn); }
    var events=[];
    (d.steps||[]).forEach(function(s){ events.push({at:s.at,label:'step:'+s.step+' '+s.token+' ('+s.outcome+')',ms:s.durationMs,cls:s.outcome==='throw'?'sev-bad':'muted'}); });
    (d.queries||[]).forEach(function(q){ events.push({at:q.at,label:'orm '+q.op+' '+q.collection+' '+JSON.stringify(q.filterShape),ms:q.durationMs,cls:'chip graphql'}); });
    (d.logs||[]).forEach(function(l){ events.push({at:l.at,label:'log ['+l.level+'] '+(l.context?l.context+': ':'')+l.message,cls:'muted'}); });
    (d.exceptions||[]).forEach(function(e){ events.push({at:e.at,label:'throw '+e.name+': '+e.message,cls:'sev-bad'}); });
    events.sort(function(a,b){ return a.at-b.at; });
    if(!events.length){ box.append(el('div','empty','No sub-events recorded for this request.')); return; }
    var dl=el('div','deplist');
    events.forEach(function(ev){ var line=el('div','row'); line.append(el('span',ev.cls,ev.label)); if(ev.ms!=null) line.append(el('span','muted',fmtMs(ev.ms))); dl.append(line); });
    box.append(dl);
  }).catch(function(e){ var box=document.getElementById('req-detail'); if(box){ box.replaceChildren(el('div','empty',String(e))); } });
}

/* ---------------- ORM query inspector ---------------- */
function renderOrm(data){
  var root=document.getElementById('tab-orm'); root.replaceChildren();
  var stats=el('div','stats'); var s=el('div','stat'); s.append(el('b',null,String(data.total||0)),el('span',null,'queries')); stats.append(s); root.append(stats);
  var byCol=el('div','panel'); byCol.append(el('h2',null,'Per-collection'));
  if(!data.byCollection||!data.byCollection.length){ byCol.append(el('div','empty','No ORM reads captured. Enable a QueryObserver-backed connection and run a query.')); }
  else { var t=el('table'); var h=el('tr'); ['Collection','Count','Total','Avg','Max'].forEach(function(hd,i){ h.append(el('th',i>=1?'num':null,hd)); }); t.append(h);
    data.byCollection.forEach(function(c){ var tr=el('tr'); tr.append(el('td',null,c.collection)); tr.append(el('td','num',String(c.count))); tr.append(el('td','num',fmtMs(c.totalMs))); tr.append(el('td','num',fmtMs(c.avgMs))); tr.append(el('td','num',fmtMs(c.maxMs))); t.append(tr); }); byCol.append(t); }
  root.append(byCol);
  var slow=el('div','panel'); slow.append(el('h2',null,'Slowest queries'));
  if(!data.slowest||!data.slowest.length){ slow.append(el('div','empty','—')); }
  else { var t2=el('table'); var h2=el('tr'); ['Collection','Op','Filter shape','Rows','Duration'].forEach(function(hd,i){ h2.append(el('th',i>=3?'num':null,hd)); }); t2.append(h2);
    data.slowest.forEach(function(q){ var tr=el('tr'); tr.append(el('td',null,q.collection)); tr.append(el('td',null,q.op)); var fc=el('td'); fc.append(el('code',null,JSON.stringify(q.filterShape))); tr.append(fc); tr.append(el('td','num',q.count!=null?String(q.count):'-')); tr.append(el('td','num '+sev(q.durationMs),fmtMs(q.durationMs))); t2.append(tr); }); slow.append(t2); }
  root.append(slow);
}

/* ---------------- Error explorer ---------------- */
function renderErrors(data){
  var root=document.getElementById('tab-errors'); root.replaceChildren();
  var panel=el('div','panel'); panel.append(el('h2',null,'Exceptions (grouped)'));
  var groups=(data&&data.groups)||[];
  if(!groups.length){ panel.append(el('div','empty','No exceptions recorded.')); root.append(panel); return; }
  var t=el('table'); var h=el('tr'); ['Type','Count','Sample message','Last seen'].forEach(function(hd,i){ h.append(el('th',i===1?'num':null,hd)); }); t.append(h);
  groups.forEach(function(g){ var tr=el('tr'); tr.append(el('td','sev-bad',g.name)); tr.append(el('td','num',String(g.count))); tr.append(el('td',null,g.sample)); tr.append(el('td','muted',ago(g.lastSeen))); t.append(tr); });
  panel.append(t); root.append(panel);
}

/* ---------------- Log tail ---------------- */
function levelCls(l){ l=(l||'').toUpperCase(); return (l==='ERROR'||l==='FATAL')?'sev-bad':(l==='WARN'?'sev-warn':'muted'); }
function renderLogs(data){
  var root=document.getElementById('tab-logs'); root.replaceChildren();
  var panel=el('div','panel'); panel.append(el('h2',null,'Log tail'));
  var logs=(data&&data.logs)||[];
  if(!logs.length){ panel.append(el('div','empty','No logs captured yet.')); root.append(panel); return; }
  var dl=el('div','deplist');
  logs.forEach(function(l){ var line=el('div','row'); line.append(el('span',levelCls(l.level),l.level)); if(l.context) line.append(el('span','muted',l.context)); line.append(el('span',null,l.message)); if(l.requestId) line.append(el('code',null,String(l.requestId).slice(0,8))); line.append(el('span','muted',ago(l.at))); dl.append(line); });
  panel.append(dl); root.append(panel);
}
`;
