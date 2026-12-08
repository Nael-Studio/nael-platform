/**
 * Dashboard shell and the four mockup screens: Overview, Dependency graph,
 * Temporal swarm, and Module & environments. Plain ES5 in a raw string, so
 * it runs as one inline script with no build step and no external assets.
 * Expects `BASE`, `TITLE` and `VERSION` to be defined before it.
 */
export const DASHBOARD_CLIENT = String.raw`
var SVGNS='http://www.w3.org/2000/svg';
var READ_ONLY=false;
var INFO=null, ENABLED={};
function el(t,c,txt){ var n=document.createElement(t); if(c) n.className=c; if(txt!=null) n.textContent=txt; return n; }
function svgEl(t,attrs){ var n=document.createElementNS(SVGNS,t); if(attrs) Object.keys(attrs).forEach(function(k){ n.setAttribute(k,attrs[k]); }); return n; }
function chip(label,kind){ return el('span','chip '+kind,label); }
function round(v,d){ var p=Math.pow(10,d==null?1:d); return Math.round(v*p)/p; }
function fmtMs(v){ if(v==null) return '-'; if(v>=1000) return round(v/1000,1)+' s'; return round(v,v<10?2:0)+' ms'; }
function fmtInt(v){ return v==null?'—':Math.round(v).toLocaleString('en-US'); }
function fmtAge(ms){ if(ms<60000) return fmtMs(ms); var m=ms/60000; if(m<60) return round(m,0)+' m'; var h=m/60; if(h<48) return round(h,h<10?1:0)+' h'; return round(h/24,0)+' d'; }
function fmtMB(b){ return b==null?'—':String(Math.round(b/1048576)); }
function fmtUp(sec){ if(sec==null) return '—'; var h=Math.floor(sec/3600), m=Math.floor(sec%3600/60); if(h) return h+'h '+m+'m'; if(m) return m+'m'; return sec+'s'; }
function sev(ms){ return ms>=500?'sev-bad':(ms>=200?'sev-warn':'sev-ok'); }
function ago(ts){ var s=Math.max(0,Math.round((Date.now()-ts)/1000)); if(s<60) return s+' s ago'; var m=Math.round(s/60); if(m<60) return m+' m ago'; return Math.round(m/60)+' h ago'; }
function load(path){ return fetch(BASE+path,{headers:{accept:'application/json'}}).then(function(r){ if(!r.ok) throw new Error(path+' -> '+r.status); return r.json(); }); }
function title(s){ s=String(s||'').toLowerCase().replace(/_/g,' '); return s.charAt(0).toUpperCase()+s.slice(1); }
function seg(options,current,onPick,small){ var g=el('div','seg'+(small?' small':'')); g.setAttribute('role','group'); options.forEach(function(o){ var b=el('button',o.value===current?'on':null,o.label); b.type='button'; b.setAttribute('aria-pressed',o.value===current?'true':'false'); b.addEventListener('click',function(){ onPick(o.value); }); g.append(b); }); return g; }
function card(cls){ return el('section','card'+(cls?' '+cls:'')); }
function cardHead(text,right){ var h=el('div','cardhead'); h.append(el('h2',null,text)); if(right) h.append(right); return h; }
function link(text,href){ var a=el('a',null,text); a.href=href; return a; }
function spark(vals,w,h){ if(!vals.length) vals=[0,0]; if(vals.length===1) vals=[vals[0],vals[0]]; var max=Math.max.apply(null,vals), min=Math.min.apply(null,vals); return vals.map(function(v,i){ return (i*w/(vals.length-1)).toFixed(1)+','+(h-2-(v-min)/((max-min)||1)*(h-4)).toFixed(1); }).join(' '); }
function download(name,text,type){ var a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([text],{type:type})); a.download=name; document.body.append(a); a.click(); setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); },0); }

var C={ teal:'#3DD6B5', tealDim:'#2E5D52', tealText:'#7FC9B5', amber:'#F2A33A', red:'#FF6B6B', redText:'#FF8A8A', blue:'#6CB6FF', purple:'#B392F0', faint:'#8B98A6', text:'#E6EDF3', steel:'#4B6584' };
var ST_COLOR={busy:C.teal,idle:C.tealDim,full:C.amber,stale:C.red,polling:C.steel};
var ST_LABEL={busy:'Busy',idle:'Idle',full:'Slots full',stale:'No heartbeat',polling:'Polling · load unknown'};

/* ================= shell + routing ================= */
var PAGES=[
  {id:'overview',panel:'performance',label:'Overview',primary:true},
  {id:'graph',panel:'graph',label:'Dependency graph',primary:true},
  {id:'swarm',panel:'temporal',label:'Temporal swarm',primary:true},
  {id:'requests',panel:'requests',label:'Requests',primary:true},
  {id:'boot',panel:'boot',label:'Modules',primary:true},
  {id:'settings',panel:null,label:'Module & environments',primary:true},
  {id:'orm',panel:'orm',label:'ORM queries'},
  {id:'errors',panel:'errors',label:'Errors'},
  {id:'logs',panel:'logs',label:'Log tail'},
  {id:'models',panel:'models',label:'Data models'},
  {id:'routes',panel:'routes',label:'Routes'},
  {id:'cache',panel:'cache',label:'Cache'},
  {id:'scheduler',panel:'scheduler',label:'Scheduler'},
  {id:'config',panel:'config',label:'Config'}
];
var PAGE_TEXT={
  requests:'Every captured request, newest first. Click one for its timeline: pipeline steps, ORM queries, logs and exceptions joined by requestId.',
  orm:'Query shapes only; filter values are never captured.',
  errors:'Exceptions grouped by type and first stack frame.',
  logs:'Live logs, tagged with the requestId that produced them.',
  models:'Every @Document model with its indexes and inferred relations.',
  routes:'Endpoints and the guard, interceptor, pipe and filter chain around each.',
  cache:'Cache hit and miss by store and key prefix.',
  scheduler:'Registered jobs, their schedule and last run.',
  boot:'Module init order and provider construction time from bootstrap.',
  config:'The resolved configuration, secrets redacted.'
};
var pageRoot, railEl, statusEl, current=null, cleanup=null;
function available(p){ return p.panel===null || !!ENABLED[p.panel]; }
function pageById(id){ for(var i=0;i<PAGES.length;i++){ if(PAGES[i].id===id) return PAGES[i]; } return null; }

function buildRail(){
  railEl.replaceChildren();
  var brand=el('div','brand');
  brand.innerHTML='<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#3DD6B5" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l9 5v10l-9 5-9-5V7z"></path><path d="M12 22V12"></path><path d="M21 7l-9 5-9-5"></path></svg>';
  var names=el('div'); names.append(el('strong',null,'Nael DevTools'), el('span','mono',BASE+' · v'+VERSION)); brand.append(names); railEl.append(brand);
  var secondary=PAGES.filter(function(p){ return !p.primary && available(p); });
  PAGES.forEach(function(p){
    if(!p.primary || !available(p)) return;
    var a=el('a','nav',p.label); a.href='#'+p.id; a.dataset.page=p.id; railEl.append(a);
  });
  if(secondary.length){ railEl.append(el('div','sep')); secondary.forEach(function(p){ var a=el('a','nav',p.label); a.href='#'+p.id; a.dataset.page=p.id; railEl.append(a); }); }
  statusEl=el('div','status'); railEl.append(statusEl);
}
function setStatus(label,state,detail,color){
  statusEl.replaceChildren(el('span',null,label));
  var s=el('span','state','● '+state); s.style.color=color||C.teal; statusEl.append(s);
  statusEl.append(el('span','mono',detail));
  statusEl.hidden=false;
}
function guardStatus(){
  var prod=INFO.production;
  setStatus('Guard','Armed · '+INFO.profile+(INFO.readOnly?' · read-only':''),INFO.allowRemote?'remote allowed':'loopback only',prod?C.amber:C.teal);
}
function route(){
  var id=(location.hash||'').replace('#','');
  var p=pageById(id);
  if(!p || !available(p)){ p=PAGES.filter(available)[0]; }
  if(cleanup){ try{ cleanup(); }catch(_){} cleanup=null; }
  current=p.id;
  railEl.querySelectorAll('a.nav').forEach(function(a){ var on=a.dataset.page===p.id; a.classList.toggle('on',on); if(on) a.setAttribute('aria-current','page'); else a.removeAttribute('aria-current'); });
  pageRoot.replaceChildren(); pageRoot.className='page'+(p.id==='overview'?' overview':'');
  statusEl.hidden=false; guardStatus();
  var fn=RENDER[p.id]; if(fn) cleanup=fn(pageRoot)||null;
  document.title=p.label+' · '+TITLE;
}

/* ================= shared live feeds ================= */
var metricsES=null, metricsListeners=[], lastMetrics=null, hist=[];
function onMetrics(fn){ metricsListeners.push(fn); if(lastMetrics) fn(lastMetrics); return function(){ metricsListeners=metricsListeners.filter(function(f){ return f!==fn; }); }; }
function startMetrics(){
  if(!ENABLED.performance || metricsES || !window.EventSource) return;
  metricsES=new EventSource(BASE+'/api/metrics/stream');
  metricsES.addEventListener('metrics',function(e){
    var m; try{ m=JSON.parse(e.data); }catch(_){ return; }
    load('/api/runtime').catch(function(){ return null; }).then(function(rt){
      m.runtime=rt; lastMetrics=m;
      hist.push({at:Date.now(),rps:m.throughputPerMin/60,p95:m.http&&m.http.p95||0,err:m.errorRate*100,heap:rt?rt.heapUsedBytes/1048576:0,lag:rt?rt.eventLoopLagMs:0,wf:lastSwarm&&lastSwarm.workflowCounts?lastSwarm.workflowCounts.running:null});
      if(hist.length>5000) hist.shift();
      metricsListeners.forEach(function(f){ try{ f(m); }catch(_){} });
    });
  });
}
var swarmES=null, swarmListeners=[], lastSwarm=null;
function onSwarm(fn){
  swarmListeners.push(fn); if(lastSwarm) fn(lastSwarm);
  if(!swarmES && window.EventSource && ENABLED.temporal){
    load('/api/temporal').then(pushSwarm).catch(function(){});
    swarmES=new EventSource(BASE+'/api/temporal/stream');
    swarmES.addEventListener('temporal',function(e){ try{ pushSwarm(JSON.parse(e.data)); }catch(_){} });
  }
  return function(){ swarmListeners=swarmListeners.filter(function(f){ return f!==fn; }); if(!swarmListeners.length && swarmES){ swarmES.close(); swarmES=null; } };
}
function pushSwarm(s){ lastSwarm=s; swarmListeners.forEach(function(f){ try{ f(s); }catch(_){} }); }
var eventsES=null, eventListeners={};
function onEvent(type,fn){ (eventListeners[type]=eventListeners[type]||[]).push(fn); return function(){ eventListeners[type]=eventListeners[type].filter(function(f){ return f!==fn; }); }; }
function startEvents(){
  if(eventsES || !window.EventSource) return;
  eventsES=new EventSource(BASE+'/api/events/stream');
  ['request:end','orm:query','exception','log','cache'].forEach(function(t){ eventsES.addEventListener(t,function(){ (eventListeners[t]||[]).forEach(function(f){ f(); }); }); });
}
function debounce(fn,ms){ var t=null; return function(){ if(t) return; t=setTimeout(function(){ t=null; fn(); },ms); }; }

/* ================= Overview ================= */
var RANGES=[{value:300000,label:'5m'},{value:3600000,label:'1h'},{value:86400000,label:'24h'},{value:604800000,label:'7d'}];
var ovRange=3600000, ovLive=true;
function renderOverview(root){
  var head=el('header','head center');
  var titles=el('div','titles'); var h1=el('h1',null,TITLE); var sub=el('span','sub mono','—'); titles.append(h1,sub); head.append(titles);
  var envPill=el('span','pill'+(INFO.production?' warn':''),'NODE_ENV='+(INFO.production?'production':INFO.profile)); head.append(envPill);
  var rangeBox=el('div'); head.append(rangeBox);
  function drawRange(){ rangeBox.replaceChildren(seg(RANGES,ovRange,function(v){ ovRange=v; drawRange(); paint(); })); rangeBox.firstChild.setAttribute('aria-label','Time range'); }
  drawRange();
  var live=el('button','btn',ovLive?'Pause stream':'Resume stream'); live.type='button';
  live.addEventListener('click',function(){ ovLive=!ovLive; live.textContent=ovLive?'Pause stream':'Resume stream'; if(ovLive) paint(); });
  head.append(live); root.append(head);

  var kpis=el('section','kpis'); kpis.setAttribute('aria-label','Key metrics'); root.append(kpis);
  var row1=el('div','row2'); root.append(row1);
  var chart=card('grow2'); row1.append(chart);
  var legend=el('span','legend'); legend.innerHTML='<span><span style="color:#3DD6B5">━</span> req/s</span><span><span style="color:#F2A33A">━</span> p95 ms</span>';
  chart.append(cardHead('Throughput & latency',legend)); chart.style.gap='10px';
  var chartBox=el('div'); chart.append(chartBox);
  var swarmCard=null, swarmBody=null;
  if(ENABLED.temporal){ swarmCard=card('grow1'); swarmCard.style.gap='12px'; swarmCard.append(cardHead('Temporal swarm',link('Open →','#swarm'))); swarmBody=el('div'); swarmBody.style.cssText='display:flex;flex-direction:column;gap:12px'; swarmCard.append(swarmBody); row1.append(swarmCard); }
  var row2=el('div','row2'); root.append(row2);
  var mods=card('grow1'); mods.id='modules'; mods.append(cardHead('Module health',ENABLED.graph?link('Graph →','#graph'):null)); var modList=el('div','list'); mods.append(modList); row2.append(mods);
  var reqs=card('grow2'); reqs.id='requests';
  var filter=document.createElement('input'); filter.type='search'; filter.placeholder='path, status, requestId'; filter.style.width='200px';
  var fl=el('label','field','Filter'); fl.append(filter);
  reqs.append(cardHead('Live requests',fl)); var reqBox=el('div','scroll'); reqs.append(reqBox); row2.append(reqs);
  var foot=el('p','foot'); foot.append(document.createTextNode('Every panel streams from '), el('span','mono',BASE+'/api/*'), document.createTextNode(' over SSE.')); root.append(foot);

  function inRange(){ var from=Date.now()-ovRange; return hist.filter(function(h){ return h.at>=from; }); }
  function delta(vals,unit,lowerIsBetter){ if(vals.length<2) return {text:'collecting…',color:C.faint}; var a=vals[0], b=vals[vals.length-1]; var d=b-a; var up=d>0;
    var text=(up?'▲ ':'▼ ')+(unit==='%'?round(Math.abs(d),2)+' pt':(a?Math.round(Math.abs(d)/Math.abs(a)*100)+'% vs start':round(Math.abs(d),1)+' '+unit));
    if(Math.abs(d)<1e-9) text='steady';
    var good=lowerIsBetter?!up:up; return {text:text,color:Math.abs(d)<1e-9?C.faint:(good?C.teal:C.amber)}; }
  function kpi(label,value,unit,note,color,vals){
    var k=el('div','kpi'); k.append(el('span','label',label));
    var v=el('div','value'); v.append(el('strong',null,value)); if(unit) v.append(el('span',null,unit)); k.append(v);
    var s=svgEl('svg',{viewBox:'0 0 120 28',width:'100%',height:'28',preserveAspectRatio:'none','aria-hidden':'true'}); s.append(svgEl('polyline',{points:spark(vals,120,28),fill:'none',stroke:color,'stroke-width':'1.6'})); k.append(s);
    var n=el('span','note',note.text); n.style.color=note.color; k.append(n); return k;
  }
  function paintKpis(m){
    var hs=inRange(); var col=function(f){ return hs.map(function(h){ return h[f]; }).filter(function(v){ return v!=null; }); };
    var rt=m.runtime||{};
    var tiles=[];
    var rps=m.throughputPerMin/60;
    tiles.push(kpi('Throughput',String(round(rps,rps<10?2:0)),'req/s',delta(col('rps'),'req/s',false),C.teal,col('rps')));
    var p95=m.http&&m.http.p95; var dl=delta(col('p95'),'ms',true);
    if(col('p95').length>1){ var pv=col('p95'); var dd=pv[pv.length-1]-pv[0]; dl.text=(dd>=0?'▲ ':'▼ ')+Math.round(Math.abs(dd))+' ms'; }
    tiles.push(kpi('p95 latency',p95==null?'—':String(Math.round(p95)),'ms',dl,C.amber,col('p95')));
    tiles.push(kpi('Error rate',String(round(m.errorRate*100,2)),'%',delta(col('err'),'%',true),m.errorRate>0.05?C.red:C.teal,col('err')));
    tiles.push(kpi('Heap used',fmtMB(rt.heapUsedBytes),'MB',{text:'of '+fmtMB(rt.heapTotalBytes)+' MB',color:C.faint},C.blue,col('heap')));
    tiles.push(kpi('Event-loop lag',rt.eventLoopLagMs==null?'—':String(round(rt.eventLoopLagMs,1)),'ms',{text:'p99 '+(rt.eventLoopLagP99Ms==null?'—':round(rt.eventLoopLagP99Ms,0))+' ms',color:C.faint},C.blue,col('lag')));
    var wc=lastSwarm&&lastSwarm.workflowCounts;
    if(ENABLED.temporal){ tiles.push(kpi('Workflows running',wc?fmtInt(wc.running):'—','',{text:wc?wc.failedLastHour+' failed / 1h':'counts unavailable',color:wc&&wc.failedLastHour?C.redText:C.faint},C.redText,col('wf'))); }
    else { tiles.push(kpi('Operations',fmtInt(m.total),'',{text:m.sampleCount+' / '+m.capacity+' samples',color:C.faint},C.blue,col('rps'))); }
    kpis.replaceChildren.apply(kpis,tiles);
    sub.textContent='pid '+(rt.pid||'—')+' · '+(rt.runtime||'—')+' · @nl-framework '+VERSION+' · up '+fmtUp(rt.uptimeSec);
  }
  function paintChart(){
    var hs=inRange(); chartBox.replaceChildren();
    var s=svgEl('svg',{viewBox:'0 0 600 180',width:'100%',height:'190',preserveAspectRatio:'none',role:'img','aria-label':'Throughput and p95 latency over the selected range'});
    var g=svgEl('g',{stroke:'#222B37','stroke-width':'1'}); [45,90,135].forEach(function(y){ g.append(svgEl('line',{x1:0,y1:y,x2:600,y2:y})); }); s.append(g);
    if(hs.length<2){ chartBox.append(s); chartBox.append(el('div','empty','Collecting samples… the chart fills in as traffic arrives.')); return; }
    function pts(vals){ var max=Math.max.apply(null,vals.concat([1]))*1.15; return vals.map(function(v,i){ return (i*600/(vals.length-1)).toFixed(1)+','+(176-v/max*160).toFixed(1); }).join(' '); }
    s.append(svgEl('polyline',{points:pts(hs.map(function(h){ return h.rps; })),fill:'none',stroke:C.teal,'stroke-width':'2'}));
    s.append(svgEl('polyline',{points:pts(hs.map(function(h){ return h.p95; })),fill:'none',stroke:C.amber,'stroke-width':'2','stroke-dasharray':'4 3'}));
    // Shade error spikes only: buckets well above the range's usual error rate, merged into bands.
    var sorted=hs.map(function(h){ return h.err||0; }).sort(function(a,b){ return a-b; });
    var median=sorted[Math.floor(sorted.length/2)]||0, limit=Math.max(5,median*2), step=600/(hs.length-1), band=null, bands=[];
    hs.forEach(function(h,i){ if((h.err||0)>limit){ if(band&&band.to===i-1){ band.to=i; band.max=Math.max(band.max,h.err); } else { band={from:i,to:i,max:h.err}; bands.push(band); } } });
    bands.forEach(function(b){
      var x=Math.max(0,b.from*step-step/2), w=Math.max(12,(b.to-b.from+1)*step);
      s.append(svgEl('rect',{x:x,y:0,width:w,height:180,fill:C.red,opacity:'0.08'}));
      var t=svgEl('text',{x:Math.min(x+4,520),y:14,fill:C.redText,'font-size':'11','font-family':'Inter, system-ui, sans-serif'}); t.textContent='errors \u00b7 '+round(b.max,1)+'%'; s.append(t);
    });
    chartBox.append(s);
  }
  function paint(){ if(!lastMetrics) return; paintKpis(lastMetrics); paintChart(); }
  function paintSwarm(s){
    if(!swarmBody) return; swarmBody.replaceChildren();
    var workers=[]; s.hosts.forEach(function(h){ h.workers.forEach(function(w){ workers.push(w); }); });
    var cells=el('div','cells'); cells.setAttribute('aria-label','Worker pollers, one cell per worker');
    workers.forEach(function(w){ var c=el('span'); c.style.background=ST_COLOR[w.state]; c.title=w.identity+' · '+ST_LABEL[w.state]; cells.append(c); });
    if(!workers.length) swarmBody.append(el('div','empty',s.connected?'No workers are polling the configured task queues.':'Temporal is not reachable'+(s.error?': '+s.error:'.')));
    else swarmBody.append(cells);
    var t=s.totals; var lg=el('div','legend-line');
    [['busy','busy'],['idle','idle'],['full','slots full'],['stale','stale'],['polling','polling']].forEach(function(p){ if(p[0]==='polling'&&!t.polling) return; var x=el('span'); var q=el('span',null,'■ '); q.style.color=ST_COLOR[p[0]]; x.append(q,document.createTextNode(p[1]+' '+(t[p[0]]||0))); lg.append(x); });
    swarmBody.append(lg);
    var st=el('div','stack'); st.append(el('span',null,s.queues.length+' task queues · '+t.workers+' workers · '+s.hosts.length+' hosts'));
    if(s.workflowCounts) st.append(el('span',null,fmtInt(s.workflowCounts.running)+' running workflows · '+s.workflowCounts.failedLastHour+' failed / 1h'));
    swarmBody.append(st);
  }
  function paintModules(rep){
    modList.replaceChildren();
    if(!rep||!rep.enabled||!rep.modules.length){ modList.append(el('div','empty',ENABLED.boot?'Boot timings were not recorded. Register NaelDevtoolsModule before bootstrap.':'Enable the boot panel to see module health.')); return; }
    var provCount={}; rep.providers.forEach(function(p){ if(p.module) provCount[p.module]=(provCount[p.module]||0)+1; });
    rep.modules.slice().sort(function(a,b){ return a.order-b.order; }).forEach(function(m){
      var r=el('div'); var color=m.durationMs>=500?C.red:(m.durationMs>=100?C.amber:C.teal);
      var d=el('span','dot'); d.style.background=color; r.append(d);
      var n=el('span','mono',m.module); n.style.cssText='flex:1;font-size:13px;min-width:0;overflow:hidden;text-overflow:ellipsis'; r.append(n);
      var parts=[]; if(provCount[m.module]) parts.push(provCount[m.module]+' providers'); if(m.controllers) parts.push(m.controllers+' routes'); if(m.resolvers) parts.push(m.resolvers+' resolvers');
      r.append(el('span','muted',parts.join(' · ')||'—'));
      var b=el('span','mono muted',fmtMs(m.durationMs)); b.style.cssText='width:64px;text-align:right;font-size:12px'; r.append(b);
      r.firstChild.nextSibling.nextSibling.style.fontSize='12px';
      modList.append(r);
    });
  }
  var reqData=[];
  function paintRequests(){
    var q=filter.value.trim().toLowerCase();
    var rows=reqData.filter(function(r){ if(!q) return true; return (r.name+' '+(r.httpStatus||'')+' '+r.status+' '+r.requestId).toLowerCase().indexOf(q)>=0; }).slice(0,12);
    reqBox.replaceChildren();
    if(!rows.length){ reqBox.append(el('div','empty',reqData.length?'No requests match the filter.':'No requests captured yet. Hit a route.')); return; }
    var t=el('table'); t.style.minWidth='560px'; var hr=el('tr'); ['Method','Route','Status','Time','Queries','Flags'].forEach(function(x){ hr.append(el('th',null,x)); }); t.append(hr);
    rows.forEach(function(r){
      var tr=el('tr','click'); var sp=r.name.indexOf(' '); var method=r.kind==='graphql'?'GQL':(sp>0?r.name.slice(0,sp):r.kind.toUpperCase()); var path=sp>0&&r.kind!=='graphql'?r.name.slice(sp+1):r.name;
      var mc=el('td','mono',method); mc.style.color=C.blue; tr.append(mc);
      tr.append(el('td','mono',path));
      var code=r.httpStatus!=null?Number(r.httpStatus):(r.status==='error'?500:200); var sc=el('td','mono',r.httpStatus!=null?String(r.httpStatus):r.status); sc.style.color=r.status==='error'||code>=500?C.red:(code>=400?C.amber:C.teal); tr.append(sc);
      tr.append(el('td','mono',r.durationMs==null?'…':fmtMs(r.durationMs)));
      tr.append(el('td','mono',r.queryCount==null?'—':String(r.queryCount)));
      var flag=r.nPlusOne?'N+1 query':(r.status==='error'&&r.error?r.error:''); var fc=el('td',null,flag); fc.style.cssText='font-size:12px;color:'+C.amber; tr.append(fc);
      tr.addEventListener('click',function(){ location.hash='#requests'; setTimeout(function(){ if(typeof openRequest==='function') openRequest(r.requestId); },150); });
      t.append(tr);
    });
    reqBox.append(t);
  }
  filter.addEventListener('input',paintRequests);
  function refreshReq(){ if(!ENABLED.requests){ reqData=(lastMetrics&&lastMetrics.recent||[]).map(function(o){ return {name:o.name,kind:o.kind,status:o.ok?'ok':'error',durationMs:o.durationMs,requestId:'',at:o.at}; }); paintRequests(); return; }
    load('/api/requests?limit=60').then(function(d){ reqData=d.requests||[]; paintRequests(); }).catch(function(){}); }

  var offs=[];
  if(ENABLED.performance){ offs.push(onMetrics(function(m){ if(ovLive) paint(); if(!ENABLED.requests) refreshReq(); })); }
  else { kpis.append(el('div','empty','The performance panel is off in this profile.')); }
  if(ENABLED.temporal) offs.push(onSwarm(function(s){ if(ovLive) paintSwarm(s); }));
  if(ENABLED.boot) load('/api/boot').then(paintModules).catch(function(){ paintModules(null); }); else paintModules(null);
  refreshReq();
  if(ENABLED.requests){ startEvents(); offs.push(onEvent('request:end',debounce(function(){ if(ovLive) refreshReq(); },800))); }
  return function(){ offs.forEach(function(f){ f(); }); };
}

/* ================= Dependency graph ================= */
var GKIND={controller:C.blue,service:C.teal,repository:C.purple,temporal:C.amber,infra:C.faint,module:'#C9D3DD'};
function isInternal(label){ return label.indexOf('Symbol(@nl-framework/')===0 || label.indexOf('Symbol(nl:')===0 || label.indexOf('Symbol(nl-')===0; }
function gkind(n){
  if(n.kind==='module') return 'module';
  if(n.kind==='controller'||n.kind==='resolver') return 'controller';
  var l=n.label;
  if(/Repository$/i.test(l)) return 'repository';
  if(/temporal|workflow/i.test(l)) return 'temporal';
  if(isInternal(l)||l.indexOf('Symbol(')===0||/(Connection|ConfigService|Config|Options|Store|Logger|LoggerFactory|Registry|Bus|Adapter|Factory|Client|Token)$/.test(l)) return 'infra';
  return 'service';
}
var gState={view:'Providers',hideInternal:true,group:false,selected:null,zoom:1};
function renderGraphPage(root){
  var head=el('header','head'); var titles=el('div','titles'); titles.append(el('h1',null,'Dependency graph')); var sub=el('span','sub','Loading the container graph…'); titles.append(sub); head.append(titles);
  var bMer=el('button','btn','Export Mermaid'); bMer.type='button'; var bJson=el('button','btn','Export JSON'); bJson.type='button'; head.append(bMer,bJson); root.append(head);
  var bar=el('div','toolbar'); bar.setAttribute('role','toolbar'); bar.setAttribute('aria-label','Graph controls');
  var find=document.createElement('input'); find.type='search'; find.placeholder='OrdersService'; find.style.width='180px'; var fl=el('label','field','Find'); fl.style.fontSize='13px'; fl.append(find); bar.append(fl);
  var viewBox=el('div'); bar.append(viewBox);
  var cbInt=document.createElement('input'); cbInt.type='checkbox'; cbInt.checked=gState.hideInternal; var lInt=el('label','check'); lInt.append(cbInt,document.createTextNode(' Hide framework internals')); bar.append(lInt);
  var cbGrp=document.createElement('input'); cbGrp.type='checkbox'; cbGrp.checked=gState.group; var lGrp=el('label','check'); lGrp.append(cbGrp,document.createTextNode(' Group by module')); bar.append(lGrp);
  var lg=el('span','legend'); [['controller','controller'],['service','service'],['repository','repository'],['temporal','temporal'],['infra','infra']].forEach(function(k){ var x=el('span'); var q=el('span',null,'■ '); q.style.color=GKIND[k[0]]; x.append(q,document.createTextNode(k[1])); lg.append(x); }); bar.append(lg);
  root.append(bar);
  var row=el('div','row2'); root.append(row);
  var canvas=el('section','canvas grow3'); canvas.setAttribute('aria-label','Graph'); canvas.style.flex='3 1 640px'; row.append(canvas);
  var side=el('aside','side'); side.setAttribute('aria-label','Selected provider'); row.append(side);
  var selCard=card(); selCard.style.gap='10px'; var checks=card(); checks.style.gap='10px'; side.append(selCard,checks);
  var data=null, boot=null;

  function drawViews(){ viewBox.replaceChildren(seg(['Providers','Modules','Imports'].map(function(v){ return {value:v,label:v}; }),gState.view,function(v){ gState.view=v; gState.selected=null; drawViews(); draw(); },true)); viewBox.firstChild.setAttribute('aria-label','View'); }
  drawViews();
  cbInt.addEventListener('change',function(){ gState.hideInternal=cbInt.checked; draw(); });
  cbGrp.addEventListener('change',function(){ gState.group=cbGrp.checked; draw(); });
  find.addEventListener('keydown',function(ev){ if(ev.key==='Enter'){ var q=find.value.trim().toLowerCase(); if(!q||!vis) return; var hit=vis.nodes.filter(function(n){ return n.label.toLowerCase().indexOf(q)>=0; })[0]; if(hit){ gState.selected=hit.id; draw(); var b=canvas.querySelector('[data-id="'+CSS.escape(hit.id)+'"]'); if(b) b.scrollIntoView({block:'center',inline:'center'}); } } });
  find.addEventListener('input',function(){ var q=find.value.trim().toLowerCase(); canvas.querySelectorAll('.gnode').forEach(function(b){ b.classList.toggle('hit',!!q&&b.dataset.label.toLowerCase().indexOf(q)>=0); }); });

  var vis=null;
  function subset(){
    var nodes=data.nodes.filter(function(n){
      if(gState.hideInternal && (isInternal(n.label)||n.label.indexOf('Symbol(')===0)) return false;
      if(gState.view==='Providers') return n.kind!=='module';
      if(gState.view==='Modules') return n.kind==='module';
      return true;
    });
    var ids={}; nodes.forEach(function(n){ ids[n.id]=1; });
    var kinds=gState.view==='Providers'?{injects:1}:(gState.view==='Modules'?{imports:1}:{imports:1,provides:1});
    var edges=data.edges.filter(function(e){ return kinds[e.kind] && ids[e.from] && ids[e.to] && e.from!==e.to; });
    return {nodes:nodes,edges:edges};
  }
  function layout(v){
    var out={}, layer={}; v.nodes.forEach(function(n){ out[n.id]=[]; });
    v.edges.forEach(function(e){ out[e.from].push(e.to); });
    var state={};
    function depth(id){ if(state[id]===2) return layer[id]; if(state[id]===1) return 0; state[id]=1; var d=0; out[id].forEach(function(t){ d=Math.max(d,depth(t)+1); }); state[id]=2; layer[id]=d; return d; }
    v.nodes.forEach(function(n){ depth(n.id); });
    var maxL=0; v.nodes.forEach(function(n){ maxL=Math.max(maxL,layer[n.id]); });
    var cols=[]; for(var i=0;i<=maxL;i++) cols.push([]);
    v.nodes.forEach(function(n){ cols[maxL-layer[n.id]].push(n); });
    cols.forEach(function(c){ c.sort(function(a,b){ if(gState.group){ var ma=a.module||a.label, mb=b.module||b.label; if(ma!==mb) return ma<mb?-1:1; } return a.label<b.label?-1:(a.label>b.label?1:0); }); });
    var tallest=Math.max.apply(null,cols.map(function(c){ return c.length; }).concat([1]));
    var step=Math.max(60,Math.min(140,540/tallest)); var H=Math.max(620,80+tallest*step); var W=Math.max(1120,200+cols.length*220);
    var pos={};
    cols.forEach(function(c,ci){ var x=100+ci*220; var top=(H-(c.length-1)*step)/2; c.forEach(function(n,ri){ pos[n.id]={x:x,y:top+ri*step}; }); });
    return {pos:pos,W:W,H:H};
  }
  function path(a,b){ var W2=75; if(Math.abs(a.x-b.x)<1){ var x=a.x+W2; return 'M'+x+' '+(a.y+8)+' C'+(x+60)+' '+a.y+' '+(x+60)+' '+b.y+' '+x+' '+(b.y-8); }
    var fwd=b.x>a.x; var x1=fwd?a.x+W2:a.x-W2, x2=fwd?b.x-W2-2:b.x+W2+2, mx=(x1+x2)/2; return 'M'+x1+' '+a.y+' C'+mx+' '+a.y+' '+mx+' '+b.y+' '+x2+' '+b.y; }
  function draw(){
    if(!data) return;
    vis=subset(); var L=layout(vis); var sel=gState.selected;
    var near={}; if(sel){ near[sel]=1; vis.edges.forEach(function(e){ if(e.from===sel||e.to===sel){ near[e.from]=1; near[e.to]=1; } }); }
    canvas.replaceChildren();
    var plane=el('div','plane'); plane.style.width=L.W+'px'; plane.style.height=L.H+'px'; plane.style.transform='scale('+gState.zoom+')';
    var holder=el('div'); holder.style.width=(L.W*gState.zoom)+'px'; holder.style.height=(L.H*gState.zoom)+'px'; holder.append(plane);
    var s=svgEl('svg',{width:L.W,height:L.H,'aria-hidden':'true'});
    var defs=svgEl('defs'); [['ah','#3A4656'],['ahh',C.teal]].forEach(function(m){ var mk=svgEl('marker',{id:m[0],viewBox:'0 0 8 8',refX:'7',refY:'4',markerWidth:'7',markerHeight:'7',orient:'auto'}); mk.append(svgEl('path',{d:'M0 0L8 4L0 8z',fill:m[1]})); defs.append(mk); }); s.append(defs);
    var dim=[], hi=[];
    vis.edges.forEach(function(e){ var d=path(L.pos[e.from],L.pos[e.to]); if(sel&&(e.from===sel||e.to===sel)) hi.push(d); else dim.push(d); });
    s.append(svgEl('path',{d:dim.join(' '),fill:'none',stroke:'#2C3746','stroke-width':'1.4','marker-end':'url(#ah)'}));
    s.append(svgEl('path',{d:hi.join(' '),fill:'none',stroke:C.teal,'stroke-width':'2','marker-end':'url(#ahh)'}));
    plane.append(s);
    vis.nodes.forEach(function(n){
      var p=L.pos[n.id]; var k=gkind(n);
      var b=el('button','gnode'+(n.id===sel?' on':'')+(sel&&!near[n.id]?' dim':'')); b.type='button'; b.dataset.id=n.id; b.dataset.label=n.label; b.setAttribute('aria-pressed',n.id===sel?'true':'false');
      b.style.left=(p.x-75)+'px'; b.style.top=(p.y-22)+'px'; b.style.borderLeftColor=GKIND[k];
      b.append(el('span','l',n.label), el('span','m',n.kind==='module'?'module':(n.module||n.kind)));
      b.title=n.label+(n.module?' · '+n.module:'');
      b.addEventListener('click',function(){ gState.selected=n.id; draw(); });
      plane.append(b);
    });
    canvas.append(holder);
    var z=el('div','zoom');
    var zin=el('button',null,'+'); zin.type='button'; zin.setAttribute('aria-label','Zoom in'); zin.addEventListener('click',function(){ gState.zoom=Math.min(2,round(gState.zoom+0.15,2)); draw(); });
    var zout=el('button',null,'−'); zout.type='button'; zout.setAttribute('aria-label','Zoom out'); zout.addEventListener('click',function(){ gState.zoom=Math.max(0.3,round(gState.zoom-0.15,2)); draw(); });
    var rs=el('button','wide','Reset'); rs.type='button'; rs.addEventListener('click',function(){ gState.selected=null; gState.zoom=1; draw(); });
    z.append(zin,zout,rs); canvas.append(z);
    paintSide();
  }
  function bootMs(label){ if(!boot||!boot.providers) return null; for(var i=0;i<boot.providers.length;i++){ if(boot.providers[i].token===label) return boot.providers[i].durationMs; } return null; }
  function paintSide(){
    selCard.replaceChildren();
    var byId={}; data.nodes.forEach(function(n){ byId[n.id]=n; });
    var n=byId[gState.selected];
    if(!n){ selCard.append(el('span','muted','Nothing selected')); var hh=el('h2','mono','Click a node'); hh.style.fontSize='17px'; selCard.append(hh); selCard.append(el('div','muted','Its injections and injectors show here.')); }
    else {
      var info=el('span',null,(n.kind==='module'?'module':gkind(n))+' · '+(n.module||n.label)); info.style.cssText='font-size:12px;color:#9AA7B4'; selCard.append(info);
      var h=el('h2','mono',n.label); h.style.cssText='font-size:17px;word-break:break-all'; selCard.append(h);
      var meta=el('div','mono'); meta.style.cssText='font-size:12px;color:#9AA7B4;display:flex;flex-direction:column;gap:4px';
      meta.append(el('span',null,'kind: '+n.kind)); var ms=bootMs(n.label); meta.append(el('span',null,ms==null?'construction time not recorded':'constructed in '+fmtMs(ms))); selCard.append(meta);
      var kindsOut=n.kind==='module'?{imports:1,provides:1}:{injects:1};
      var outs=data.edges.filter(function(e){ return e.from===n.id&&kindsOut[e.kind]; }).map(function(e){ return byId[e.to]; }).filter(Boolean);
      var ins=data.edges.filter(function(e){ return e.to===n.id&&(e.kind==='injects'||e.kind==='imports'); }).map(function(e){ return byId[e.from]; }).filter(Boolean);
      function list(titleText,items,arrow,color){ selCard.append(el('h3',null,titleText+' ('+items.length+')')); var d=el('div','deps'); items.forEach(function(o){ var s=el('span',null,arrow+' '+o.label); s.style.color=color; s.addEventListener('click',function(){ gState.selected=o.id; draw(); }); d.append(s); }); if(!items.length) d.append(el('span','faint','none')); selCard.append(d); }
      list(n.kind==='module'?'Imports and provides':'Injects',outs,'→',C.teal);
      list(n.kind==='module'?'Imported by':'Injected by',ins,'←',C.blue);
    }
  }
  function paintChecks(){
    checks.replaceChildren(el('h2',null,'Graph checks'));
    function line(mark,color,text){ var d=el('div','check-line'); var m=el('span',null,mark); m.style.color=color; d.append(m,el('span',null,text)); checks.append(d); }
    var inj=data.edges.filter(function(e){ return e.kind==='injects'; }); var out={}; inj.forEach(function(e){ (out[e.from]=out[e.from]||[]).push(e.to); });
    var color={}, cycle=null;
    function visit(id,stack){ if(cycle) return; color[id]=1; stack.push(id); (out[id]||[]).forEach(function(t){ if(cycle) return; if(color[t]===1){ cycle=stack.slice(stack.indexOf(t)).concat([t]); } else if(!color[t]) visit(t,stack); }); stack.pop(); color[id]=2; }
    Object.keys(out).forEach(function(id){ if(!color[id]) visit(id,[]); });
    var byId={}; data.nodes.forEach(function(n){ byId[n.id]=n; });
    if(cycle) line('!',C.amber,'Circular dependency: '+cycle.map(function(id){ return byId[id]?byId[id].label:id; }).join(' → '));
    else line('✓',C.teal,'No circular dependencies');
    var injected={}; inj.forEach(function(e){ injected[e.to]=1; });
    var unused=data.nodes.filter(function(n){ return n.kind==='provider' && !!n.module && !injected[n.id] && !isInternal(n.label) && n.label.indexOf('Symbol(')!==0; });
    if(unused.length) line('!',C.amber,unused.length===1?unused[0].label+' is registered but never injected':unused.length+' providers are registered but never injected: '+unused.slice(0,3).map(function(n){ return n.label; }).join(', ')+(unused.length>3?', …':''));
    var internals=data.nodes.filter(function(n){ return isInternal(n.label)||n.label.indexOf('Symbol(')===0; }).length;
    if(internals) line('i','#9AA7B4',internals+' framework-internal tokens '+(gState.hideInternal?'hidden':'shown'));
    if(boot&&boot.providers&&boot.providers.length){ var slow=boot.providers.slice().sort(function(a,b){ return b.durationMs-a.durationMs; })[0]; line('i','#9AA7B4','Slowest to build: '+slow.token+' ('+fmtMs(slow.durationMs)+')'); }
  }
  bMer.addEventListener('click',function(){ if(!data) return; var v=subset(); var safe=function(s){ return String(s).replace(/[^A-Za-z0-9_]/g,'_'); };
    var lines=['graph LR']; v.nodes.forEach(function(n){ lines.push('  '+safe(n.id)+'["'+n.label.replace(/"/g,"'")+'"]'); }); v.edges.forEach(function(e){ lines.push('  '+safe(e.from)+' --> '+safe(e.to)); });
    download('dependency-graph.mmd',lines.join('\n'),'text/plain'); });
  bJson.addEventListener('click',function(){ if(data) download('dependency-graph.json',JSON.stringify(data,null,2),'application/json'); });

  Promise.all([load('/api/graph'), ENABLED.boot?load('/api/boot').catch(function(){ return null; }):Promise.resolve(null)]).then(function(r){
    data=r[0]; boot=r[1]; var st=data.stats;
    sub.textContent='From the DI container at boot: '+st.modules+' modules · '+(st.providers+st.controllers+st.resolvers)+' providers · '+st.edges+' edges. Click a node to see who it injects and who injects it.';
    draw(); paintChecks();
  }).catch(function(e){ canvas.append(el('div','empty',String(e))); });
}

/* ================= Temporal swarm ================= */
var swQueue='all', swSel=null, swWf={};
function renderSwarm(root){
  var head=el('header','head'); var titles=el('div','titles'); titles.append(el('h1',null,'Temporal worker swarm'));
  titles.append(el('span','sub','Every worker that polls, grouped by host. Each square is one worker; click one for its slots, pollers and activities.')); head.append(titles);
  var qBox=el('div'); head.append(qBox); root.append(head);
  var stats=el('section','kpis tight'); stats.setAttribute('aria-label','Swarm totals'); root.append(stats);
  var r1=el('div','row2'); root.append(r1);
  var hostsCard=card('grow3'); hostsCard.style.gap='14px'; r1.append(hostsCard);
  var detail=el('aside','card grow1'); detail.style.gap='10px'; r1.append(detail);
  var r2=el('div','row2'); root.append(r2);
  var qCard=card('half'); r2.append(qCard); var wfCard=card('half'); r2.append(wfCard);
  var foot=el('p','foot'); root.append(foot);
  var snap=null;

  function paint(s){
    snap=s;
    setStatus('Temporal',s.connected?'Connected':'Not connected',(s.address||'—')+' · ns '+(s.namespace||'default'),s.connected?C.teal:C.red);
    var names=['all'].concat(s.queues.map(function(q){ return q.name; })); if(names.indexOf(swQueue)<0) swQueue='all';
    qBox.replaceChildren(seg(names.map(function(n){ return {value:n,label:n==='all'?'All queues':n}; }),swQueue,function(v){ swQueue=v; paint(snap); })); qBox.firstChild.setAttribute('aria-label','Task queue');
    var inQ=function(w){ return swQueue==='all'||w.taskQueues.indexOf(swQueue)>=0; };
    var all=[]; s.hosts.forEach(function(h){ h.workers.forEach(function(w){ if(inQ(w)) all.push({w:w,host:h.host}); }); });
    var by=function(st){ return all.filter(function(x){ return x.w.state===st; }).length; };
    var hostCount=s.hosts.filter(function(h){ return h.workers.some(inQ); }).length;
    var wc=s.workflowCounts; var poll=by('polling');
    var tiles=[
      ['Workers',String(all.length),hostCount+' hosts'+(poll?' · '+poll+' load unknown':''),C.text],
      ['Busy',String(by('busy')),'polling + executing',C.teal],
      ['Idle',String(by('idle')),'polling, no tasks',C.tealText],
      ['Slots full',String(by('full')),'at maxConcurrent',C.amber],
      ['No heartbeat',String(by('stale')),'over '+Math.round((INFO.staleAfterMs||60000)/1000)+' s',C.redText],
      ['Running workflows',wc?fmtInt(wc.running):'—',wc?wc.failedLastHour+' failed in the last hour':'visibility count unavailable',C.text]
    ];
    stats.replaceChildren.apply(stats,tiles.map(function(t){ var k=el('div','kpi'); k.append(el('span','label',t[0])); var v=el('strong',null,t[1]); v.style.cssText='font-size:22px;color:'+t[3]; k.append(v); k.append(el('span','note',t[2])); return k; }));
    if(s.error && !s.connected){ var e=el('div','kpi'); e.style.gridColumn='1 / -1'; var t=el('span',null,'Temporal is not reachable: '+s.error); t.style.color=C.redText; e.append(t); stats.append(e); }

    hostsCard.replaceChildren();
    var lg=el('span','legend'); [['busy','busy'],['idle','idle'],['full','slots full'],['stale','no heartbeat']].concat(poll?[['polling','polling · load unknown']]:[]).forEach(function(p){ var x=el('span'); var q=el('span',null,'■ '); q.style.color=ST_COLOR[p[0]]; x.append(q,document.createTextNode(p[1])); lg.append(x); });
    hostsCard.append(cardHead('Hosts',lg));
    var grid=el('div','hosts');
    s.hosts.forEach(function(h){ var ws=h.workers.filter(inQ); if(!ws.length) return;
      var c=el('div','host'); var hd=el('div','hd'); hd.append(el('span','mono',h.host));
      hd.append(el('span','mono',h.cpuPercent!=null||h.rssBytes!=null?'cpu '+(h.cpuPercent!=null?Math.round(h.cpuPercent)+'%':'—')+' · mem '+(h.rssBytes!=null?round(h.rssBytes/1073741824,1)+' GB':'—'):'cpu — · mem —')); c.append(hd);
      var sq=el('div','squares');
      ws.forEach(function(w){ var b=el('button','sq st-'+w.state+(swSel===w.identity?' sel':'')); b.type='button'; var lab=w.identity+' · '+ST_LABEL[w.state]; b.title=lab; b.setAttribute('aria-label',lab); b.addEventListener('click',function(){ swSel=w.identity; paint(snap); }); sq.append(b); });
      c.append(sq); grid.append(c); });
    if(!grid.children.length) hostsCard.append(el('div','empty',s.queues.length?'No workers are polling '+(swQueue==='all'?'these task queues':swQueue)+'.':'No task queues configured. Name them in temporal.taskQueues, or enable worker telemetry.'));
    else hostsCard.append(grid);

    detail.replaceChildren(el('span','muted','Selected worker'));
    var pick=all.filter(function(x){ return x.w.identity===swSel; })[0]||all[0];
    if(!pick){ detail.append(el('div','empty','No workers seen on this queue.')); }
    else {
      var w=pick.w, L=w.load; var h2=el('h2','mono',w.identity.indexOf('@')>0?w.identity.split('@')[0]+' @ '+pick.host:w.identity+' @ '+pick.host); h2.style.cssText='font-size:15px;word-break:break-all'; detail.append(h2);
      var badge=el('span','badge',ST_LABEL[w.state]); badge.style.color=w.state==='idle'?C.tealText:(w.state==='polling'?'#9AA7B4':ST_COLOR[w.state]); detail.append(badge);
      var kv=el('div','kv'); function row(k,v){ kv.append(el('span',null,k),el('span',null,v==null||v===''?'—':String(v))); }
      row('task queue',w.taskQueues.join(', ')); row('build id',L&&L.buildId);
      row('workflow slots',L?L.inFlightWorkflowTasks+' / '+(L.maxWorkflowTasks==null?'?':L.maxWorkflowTasks):null);
      row('activity slots',L?L.inFlightActivities+' / '+(L.maxActivities==null?'?':L.maxActivities):null);
      row('sticky cache',L?L.cachedWorkflows:null); row('last heartbeat',w.lastSeenAt?ago(w.lastSeenAt):null);
      detail.append(kv);
      detail.append(el('h3',null,'Activities registered'));
      var acts=el('span','mono',L?((L.activities||[]).join(', ')||'none'):'Load unknown: enable worker telemetry with telemetry: { sink }'); acts.style.cssText='font-size:12px;color:#9AA7B4;line-height:1.6'; detail.append(acts);
      var btns=el('div'); btns.style.cssText='display:flex;flex-wrap:wrap;gap:8px;margin-top:4px';
      var ui=el('a','btn sm','Open in Temporal UI');
      if(s.uiUrl){ ui.href=s.uiUrl+'/namespaces/'+encodeURIComponent(s.namespace||'default')+'/task-queues/'+encodeURIComponent(w.taskQueues[0]||''); ui.target='_blank'; ui.rel='noopener'; }
      else { ui.setAttribute('aria-disabled','true'); ui.title='Set temporal.uiUrl to link to the Temporal Web UI'; }
      btns.append(ui); detail.append(btns);
    }

    qCard.replaceChildren(el('h2',null,'Task queues'));
    var sc=el('div','scroll'); var t2=el('table'); t2.style.minWidth='440px'; var hr=el('tr'); ['Queue','Workers','Backlog','Schedule→start','Tasks/s'].forEach(function(x){ hr.append(el('th',null,x)); }); t2.append(hr);
    s.queues.filter(function(q){ return swQueue==='all'||q.name===swQueue; }).forEach(function(q){
      var tr=el('tr'); var has=q.workflow.backlog!=null||q.activity.backlog!=null;
      var bl=(q.workflow.backlog||0)+(q.activity.backlog||0); var age=Math.max(q.workflow.backlogAgeMs||0,q.activity.backlogAgeMs||0); var rate=(q.workflow.dispatchRate||0)+(q.activity.dispatchRate||0);
      var color=age>=60000?C.redText:(bl>=100||age>=1000?C.amber:C.text);
      tr.append(el('td','mono',q.name)); tr.append(el('td','mono',String(q.workers)));
      var a=el('td','mono',has?fmtInt(bl):'—'); a.style.color=color; tr.append(a);
      var b=el('td','mono',has?(bl?fmtAge(age):'0 ms'):'—'); b.style.color=color; tr.append(b);
      tr.append(el('td','mono',has?String(round(rate,rate<10?1:0)):'—'));
      if(q.error){ tr.title=q.error; tr.firstChild.style.color=C.redText; }
      t2.append(tr); });
    sc.append(t2); qCard.append(sc);

    paintWorkflows();
    foot.replaceChildren(document.createTextNode('Queue figures come from Temporal’s DescribeTaskQueue, refreshed every few seconds while this page is open. Worker load needs '), el('span','mono','telemetry'), document.createTextNode(' on '), el('span','mono','createTemporalWorker'), document.createTextNode('.'));
  }
  var wfLoading=false;
  function paintWorkflows(){
    wfCard.replaceChildren(el('h2',null,'Recent workflows'));
    if(!snap.listWorkflows){ wfCard.append(el('div','empty','Workflow listing is off in this profile (temporal.listWorkflows).')); return; }
    var queues=swQueue==='all'?snap.queues.map(function(q){ return q.name; }):[swQueue];
    var key=queues.join(','); var cached=swWf[key];
    if(cached && Date.now()-cached.at<15000){ drawWf(cached); return; }
    var box=el('div','empty','Loading…'); wfCard.append(box);
    if(wfLoading) return; wfLoading=true;
    Promise.all(queues.slice(0,12).map(function(q){ return load('/api/temporal/workflows?queue='+encodeURIComponent(q)+'&limit='+(queues.length>1?6:12)).then(function(d){ return {ok:true,items:d.workflows||[]}; }).catch(function(e){ return {ok:false,error:String(e.message||e)}; }); })).then(function(res){
      wfLoading=false;
      var items=[], errors=[]; res.forEach(function(r){ if(r.ok) items=items.concat(r.items); else errors.push(r.error); });
      items.sort(function(a,b){ return (b.startTime||0)-(a.startTime||0); });
      swWf[key]={at:Date.now(),items:items.slice(0,10),errors:errors}; if(snap) drawWf(swWf[key]);
    });
  }
  function drawWf(c){
    wfCard.replaceChildren(el('h2',null,'Recent workflows'));
    if(c.errors.length && !c.items.length){ var e=el('div','empty','Could not list workflows: '+c.errors[0]); e.style.color=C.redText; wfCard.append(e); return; }
    if(!c.items.length){ wfCard.append(el('div','empty','No workflows on '+(swQueue==='all'?'these queues':swQueue)+' yet.')); return; }
    c.items.forEach(function(w){
      var st=String(w.status||'').toUpperCase(); var color=st==='RUNNING'?C.blue:(st==='COMPLETED'?C.teal:(st==='FAILED'||st==='TERMINATED'||st==='TIMED_OUT'?C.redText:C.amber));
      var r=el('div'); r.style.cssText='display:flex;align-items:center;gap:12px;padding:8px 0;border-top:1px solid #1E2631;font-size:13px';
      var d=el('span','dot'); d.style.background=color; r.append(d);
      var ty=el('span','mono',w.type||'workflow'); var col=el('div'); col.style.cssText='flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:2px'; col.append(ty); r.append(col);
      var id=el('span','mono',w.workflowId); id.style.cssText='font-size:12px;color:#9AA7B4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'; id.title=w.workflowId;
      if(snap.uiUrl){ var a=el('a','mono',w.workflowId); a.href=snap.uiUrl+'/namespaces/'+encodeURIComponent(snap.namespace||'default')+'/workflows/'+encodeURIComponent(w.workflowId)+(w.runId?'/'+encodeURIComponent(w.runId):''); a.target='_blank'; a.rel='noopener'; a.style.cssText=id.style.cssText; a.title=w.workflowId; id=a; }
      col.append(id);
      var when=w.closeTime&&w.startTime?' · '+fmtMs(w.closeTime-w.startTime):(w.startTime?' · '+ago(w.startTime):'');
      var s=el('span',null,title(st)+when); s.style.cssText='font-size:12px;flex:0 0 auto;text-align:right;color:'+color; r.append(s);
      wfCard.append(r);
    });
  }
  var off=onSwarm(paint);
  if(!lastSwarm) stats.append(el('div','empty','Connecting to Temporal…'));
  return function(){ off(); };
}

/* ================= Module & environments ================= */
var PANEL_NOTE={performance:'throughput, latency, heap, event loop',requests:'per-request steps, timings, N+1 flags',orm:'query shapes only, values never captured',errors:'exceptions grouped by type',logs:'live logs tagged with requestId',graph:'modules and providers from the container',models:'@Document models; sampling reads one document',routes:'endpoints and their guard chain',cache:'hit and miss by store; can clear keys',scheduler:'jobs and last runs; can run a job now',temporal:'workers, task queues, recent workflows',boot:'module init order and provider timings',config:'resolved config, secrets redacted'};
var RISK_LABEL={safe:'safe',sampled:'sampled',sensitive:'sensitive',data:'touches data',writes:'writes'};
var RISK_COLOR={safe:C.teal,sampled:C.blue,sensitive:C.amber,data:C.amber,writes:C.redText};
var setEnv=null, setOn={};
function renderSettings(root){
  statusEl.hidden=true;
  if(!setEnv) setEnv=INFO.profile;
  var head=el('header','head'); var titles=el('div','titles'); titles.style.flexBasis='360px'; titles.append(el('h1',null,'Module & environments'));
  titles.append(el('span','sub','What each environment exposes. Off by default; production needs an explicit opt-in, and then only read-only, sampled panels.')); head.append(titles);
  var envBox=el('div'); head.append(envBox); root.append(head);
  var guards=el('section','guards'); guards.setAttribute('aria-label','Guard status'); root.append(guards);
  var row=el('div','row2'); root.append(row);
  var pCard=card('half'); pCard.style.gap='4px'; var cCard=card('half'); cCard.style.gap='10px'; row.append(pCard,cCard);
  var mounted={}; INFO.panels.forEach(function(p){ mounted[p.id]=1; });
  function defaults(env){ var on={}; var prof=INFO.profiles[env]; (prof?prof.panels:[]).forEach(function(id){ on[id]=1; }); if(env===INFO.profile) on=Object.assign({},mounted); if(env==='production'&&!INFO.allowSensitiveInProduction) (INFO.sensitivePanels||[]).forEach(function(id){ delete on[id]; }); return on; }
  function paint(){
    var env=setEnv, prod=env==='production'; if(!setOn[env]) setOn[env]=defaults(env); var on=setOn[env]; var prof=INFO.profiles[env]||{};
    envBox.replaceChildren(seg(['development','staging','production'].map(function(e){ return {value:e,label:e}; }),env,function(v){ setEnv=v; paint(); })); envBox.firstChild.setAttribute('aria-label','Environment');
    var rate=prof.sampleRate==null?1:prof.sampleRate;
    var g=[
      {label:'Module',value:'Enabled',note:'enabled: true',color:C.teal},
      {label:'Production gate',value:prod?'Opted in, read-only':'Not needed',note:prod?'allowInProduction: true':'NODE_ENV='+env,color:prod?C.amber:C.teal},
      {label:'Access',value:INFO.allowRemote?'Remote, behind your guards':'Loopback only',note:'allowRemote: '+INFO.allowRemote,color:C.text},
      {label:'Sampling',value:rate>=1?'Every request':Math.round(rate*100)+'% of requests',note:'ring buffers, in memory only',color:C.text}
    ];
    guards.replaceChildren.apply(guards,g.map(function(x){ var k=el('div','kpi'); k.append(el('span','label',x.label)); var v=el('strong',null,x.value); v.style.color=x.color; k.append(v); k.append(el('span','note',x.note)); return k; }));
    pCard.replaceChildren(); var h=el('h2',null,'Panels in '+env); h.style.marginBottom='8px'; pCard.append(h);
    INFO.catalog.forEach(function(p){
      var c=!!on[p.id]; var r=el('div','panelrow');
      var tx=el('div','txt'); tx.append(el('span',null,p.title),el('span',null,PANEL_NOTE[p.id]||'')); r.append(tx);
      var tg=el('span','tag',RISK_LABEL[p.risk]||p.risk); tg.style.color=RISK_COLOR[p.risk]||C.faint; r.append(tg);
      var sw=el('button','switch'); sw.type='button'; sw.setAttribute('role','switch'); sw.setAttribute('aria-checked',c?'true':'false'); sw.setAttribute('aria-label',p.title); sw.append(el('span'));
      sw.addEventListener('click',function(){ if(c) delete on[p.id]; else on[p.id]=1; paint(); }); r.append(sw);
      pCard.append(r);
    });
    var note=el('span','muted','Switches preview a configuration; they do not change the running app.'); note.style.cssText='font-size:12px;margin-top:8px'; pCard.append(note);
    cCard.replaceChildren();
    var copy=el('button','btn sm','Copy'); copy.type='button'; cCard.append(cardHead('app.module.ts',copy));
    var base={}; (prof.panels||[]).forEach(function(id){ base[id]=1; });
    var overrides=INFO.catalog.filter(function(p){ return !!on[p.id]!==!!base[p.id]; }).map(function(p){ return '      '+p.id+': '+(!!on[p.id])+','; });
    var queues=lastSwarm?lastSwarm.queues.map(function(q){ return "'"+q.name+"'"; }):[];
    var code='NaelDevtoolsModule.forRootAsync({\n  inject: [ConfigService],\n  useFactory: (config: ConfigService) => ({\n    enabled: config.get<boolean>(\'devtools.enabled\') ?? false,\n    profile: \''+env+'\',\n'+
      (prod?'    allowInProduction: true, // readOnly is forced on\n':'')+
      '    allowRemote: '+INFO.allowRemote+',\n    sampleRate: '+rate+',\n'+
      (overrides.length?'    panels: {\n'+overrides.join('\n')+'\n    },\n':'')+
      (on.temporal?'    temporal: { taskQueues: ['+queues.join(', ')+'] },\n':'')+
      '  }),\n})';
    var pre=el('pre','code',code); cCard.append(pre);
    copy.addEventListener('click',function(){ if(navigator.clipboard) navigator.clipboard.writeText(code).then(function(){ copy.textContent='Copied'; setTimeout(function(){ copy.textContent='Copy'; },1200); }); });
    var f=el('span','muted'); f.style.fontSize='12px'; f.append(document.createTextNode('Each panel is a plugin: optional ones like '),el('span','mono','@nl-framework/temporal'),document.createTextNode(' register their panel only when installed.')); cCard.append(f);
  }
  paint();
  statusEl.hidden=true;
  // The generated snippet names the configured task queues once the first swarm snapshot arrives.
  var queuesKnown=!!lastSwarm;
  var off=ENABLED.temporal?onSwarm(function(){ if(!queuesKnown){ queuesKnown=true; paint(); } }):null;
  return function(){ if(off) off(); };
}

/* ================= inspector pages ================= */
function inspector(id,loader,liveType){
  return function(root){
    var p=pageById(id);
    var head=el('header','head'); var t=el('div','titles'); t.append(el('h1',null,p.label)); if(PAGE_TEXT[id]) t.append(el('span','sub',PAGE_TEXT[id])); head.append(t); root.append(head);
    var body=el('div'); body.id='tab-'+id; body.style.cssText='display:flex;flex-direction:column;gap:16px'; root.append(body);
    loader();
    if(liveType){ startEvents(); var off=onEvent(liveType,debounce(loader,600)); return off; }
    return null;
  };
}
function refreshRequests(){ load('/api/requests?limit=100').then(renderRequests).catch(function(e){ var r=document.getElementById('tab-requests'); if(r) r.replaceChildren(el('div','empty',String(e))); }); }
function refreshScheduler(){ load('/api/scheduler').then(renderScheduler).catch(function(e){ var r=document.getElementById('tab-scheduler'); if(r) r.replaceChildren(el('div','empty',String(e))); }); }
function loadInto(id,path,fn){ return function(){ load(path).then(function(d){ if(document.getElementById('tab-'+id)) fn(d); }).catch(function(e){ var r=document.getElementById('tab-'+id); if(r) r.replaceChildren(el('div','empty',String(e))); }); }; }
var RENDER={
  overview:renderOverview, graph:renderGraphPage, swarm:renderSwarm, settings:renderSettings,
  requests:inspector('requests',refreshRequests,'request:end'),
  orm:inspector('orm',loadInto('orm','/api/queries',function(d){ renderOrm(d); }),'orm:query'),
  errors:inspector('errors',loadInto('errors','/api/exceptions',function(d){ renderErrors(d); }),'exception'),
  logs:inspector('logs',loadInto('logs','/api/logs',function(d){ renderLogs(d); }),'log'),
  models:inspector('models',loadInto('models','/api/models',function(d){ renderModels(d); })),
  routes:inspector('routes',loadInto('routes','/api/routes',function(d){ renderRoutes(d); })),
  cache:inspector('cache',loadInto('cache','/api/cache',function(d){ renderCache(d); }),'cache'),
  scheduler:inspector('scheduler',refreshScheduler),
  boot:inspector('boot',loadInto('boot','/api/boot',function(d){ renderBoot(d); })),
  config:inspector('config',loadInto('config','/api/config',function(d){ renderConfig(d); }))
};

/* ================= boot ================= */
function start(info){
  INFO=info; READ_ONLY=!!info.readOnly; ENABLED={};
  (info.panels||[]).forEach(function(p){ ENABLED[p.id]=true; });
  if(!info.catalog) info.catalog=info.panels;
  if(!info.profiles) info.profiles={};
  railEl=document.getElementById('rail'); pageRoot=document.getElementById('page');
  buildRail(); startMetrics();
  window.addEventListener('hashchange',route);
  route();
}
document.addEventListener('DOMContentLoaded',function(){
  load('/api/panels').then(start).catch(function(e){
    document.getElementById('page').replaceChildren(el('div','empty','Could not load '+BASE+'/api/panels: '+String(e)));
  });
});
`;
