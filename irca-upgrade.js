/* IRCA Filing upgrade. Load AFTER the main script. */
(function(){
'use strict';
function load(k){ try{ return JSON.parse(localStorage.getItem(k))||{}; }catch(e){ return {}; } }
function save(k,v){ try{ localStorage.setItem(k,JSON.stringify(v)); }catch(e){} }
var meta=load('ircaMeta'), stamps=load('ircaStamps'), opened=load('ircaOpened');
var ui={q:'',series:'all',to:null,sub:null,sort:'filed'}, indexReady=false;

/* ---------- design: a filing register, blue for Tech, red tape for Esst ---------- */
var css=document.createElement('style');
css.textContent=`
:root{--navy:#17365d;--navy2:#0f2743;--amber:#e0a12b;--bg:#e9edf0;--panel2:#f4f6f8;--line:#cbd3da;--tape:#a8322d;--radius:6px;--shadow:none}
@media(prefers-color-scheme:dark){:root{--bg:#10171f;--panel:#18222d;--panel2:#141d27;--line:#2d3b4a}}
body{font-family:"IBM Plex Sans","Public Sans",system-ui,sans-serif}
.sidebar{background:var(--navy2);border-right:5px solid var(--tape)}
.navbtn{border-radius:4px}
.page-head{border-bottom:2px solid var(--tape);padding-bottom:12px}
.btn,.search input,.seg,.tag{border-radius:4px}
.tag.idx{border-left:4px solid #6fa8e0}
.tag.idx.esst{border-left-color:var(--tape)}
.stat{border-top:3px solid var(--navy)}
.sel-box{min-height:44px;border:1px solid var(--line);border-radius:4px;background:var(--panel);color:var(--ink);padding:0 10px}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
.chips .btn.on{background:var(--navy);color:#fff}
mark{background:#ffe08a;color:#1c1600}
@media(max-width:820px){.bottomnav{grid-template-columns:repeat(6,1fr)}.bottomnav button{font-size:10.5px}}`;
document.head.appendChild(css);

/* ---------- data helpers ---------- */
function fid(d){ var m=/\/d\/([\w-]+)|[?&]id=([\w-]+)/.exec(d.driveLink||''); return d.fileId||(m&&(m[1]||m[2]))||d.id; }
function full(d){ var o=Object.assign({},d), m=meta[fid(d)]||{}; for(var k in m) if(m[k]) o[k]=m[k]; if(!o.issueNo&&o.letterNo) o.issueNo=o.letterNo; return o; }
function ts(s){
  if(!s) return 0;
  var m=/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})/.exec(s);
  if(m) return Date.UTC(+m[3],m[2]-1,+m[1]);
  return Date.parse(s)||Date.parse(String(s).split(',')[0])||0;
}
/* Show a date the way the register does: 22/12/2026 16:10.
   The backend sends ISO (2026-12-22T16:10:00.000Z); show its date and time
   parts as-is, and pass dd/mm/yyyy strings through unchanged. */
function fmtDate(s){
  if(!s) return '';
  var m=/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(s));
  if(m) return m[3]+'/'+m[2]+'/'+m[1]+(m[4]?' '+m[4]+':'+m[5]:'');
  return String(s);
}
function filedAt(d){ return stamps[d.id]||ts(d.filedAt)||ts(d.received)||ts(d.docDate); }
function letterAt(d){ return ts(d.docDate)||filedAt(d); }
function docs(){ return state.filed.map(full); }
function hay(d){
  var f=fileByIndex(d.fileIndex)||{};
  return [d.title,d.letterNo,d.issueNo,d.consumer,d.consumerNo,d.issuedTo,d.docDate,d.body,f.index,f.subject,f.fileNo]
    .join(' ').replace(/\s+/g,' ').toLowerCase();
}
/* every word must match; "quoted text" matches as a phrase */
function terms(q){ return (q.toLowerCase().match(/"[^"]+"|[^\s"]+/g)||[]).map(function(t){return t.replace(/"/g,'');}); }
function hit(text,q){ return terms(q).every(function(t){return text.indexOf(t)>-1;}); }
function mark(text,q){
  var t=terms(q); if(!t.length) return esc(text);
  var re=new RegExp('('+t.map(function(w){return w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}).join('|')+')','gi');
  return text.split(re).map(function(p,i){return i%2?'<mark>'+esc(p)+'</mark>':esc(p);}).join('');
}
function snippet(d,q){
  var b=String(d.body||'').replace(/\s+/g,' '), t=terms(q), low=b.toLowerCase();
  for(var i=0;i<t.length;i++){ var p=low.indexOf(t[i]);
    if(p>-1) return '<div class="suggest">…'+mark(b.slice(Math.max(0,p-60),p+110),q)+'…</div>'; }
  return '';
}
function row(d){
  return '<div class="filed-row"><div><span class="tag idx">'+esc(d.fileIndex)+'</span> '+
    (d.issuedTo?'<span class="tag">To '+esc(d.issuedTo)+'</span>':'')+
    '<h4>'+mark(d.title||'Untitled',ui.q)+'</h4><div class="doc-meta">No. '+mark(d.issueNo||d.letterNo||'—',ui.q)+
    ', dated '+esc(fmtDate(d.docDate)||'—')+(d.consumer?'<br>'+mark(d.consumer+' '+(d.consumerNo||''),ui.q):'')+'</div>'+snippet(d,ui.q)+
    '</div><div class="filed-actions">'+
    (/^https:/.test(d.driveLink||'')?'<a class="btn small" target="_blank" rel="noopener" href="'+esc(d.driveLink)+'">Open</a>':'')+
    '<button class="btn small" data-edit="'+esc(d.id)+'">Edit details</button></div></div>';
}
function panel(list,empty){
  return '<section class="panel">'+(list.slice(0,100).map(row).join('')||'<div class="empty">'+empty+'</div>')+'</section>'+
    (list.length>100?'<p>Showing 100 of '+list.length+'. Type more to narrow.</p>':'');
}

/* ---------- Search tab ---------- */
function results(){
  var list=docs().filter(function(d){
    return (ui.series==='all'||String(d.fileIndex).indexOf(ui.series)===0) && hit(hay(d),ui.q);
  });
  var by=ui.sort==='letter'?letterAt:filedAt;
  list.sort(function(a,b){return by(b)-by(a);});
  return '<p>'+list.length+' documents</p>'+panel(list,'No document matches. Try fewer words.');
}
function opt(v,label,cur){ return '<option value="'+v+'"'+(v===cur?' selected':'')+'>'+label+'</option>'; }
function searchView(){
  $('view').innerHTML='<div class="page-head"><h2>Search letters</h2></div><div class="toolbar">'+
    '<div class="search">'+ICONS.search+'<input id="q" type="search" autocomplete="off" placeholder="Subject, consumer, issue no. or words from the letter" value="'+esc(ui.q)+'"></div>'+
    '<select class="sel-box" id="qs" aria-label="File series">'+opt('all','All files',ui.series)+opt('Tech-','Technical',ui.series)+opt('Esst-','Establishment',ui.series)+'</select>'+
    '<select class="sel-box" id="qo" aria-label="Sort">'+opt('filed','Newest filed',ui.sort)+opt('letter','Newest letter date',ui.sort)+'</select></div>'+
    '<div id="res">'+results()+'</div>';
  function redo(){ ui.q=$('q').value; ui.series=$('qs').value; ui.sort=$('qo').value; $('res').innerHTML=results(); }
  $('q').oninput=$('qs').onchange=$('qo').onchange=redo;
}

/* ---------- Issued to tags ---------- */
var TAGS=['AGM T&C','CEO, BEC','AGM, BED','AGM, Goalpara ED','CEO, Goalpara Circle','SDE','Other','Not set'];
var SUB_ABBR={AESD:'Abhayapuri ESD',DESD:'Dudhnoi ESD',GESD:'Goalpara ESD',BESD:'Bongaigaon ESD'};
function tagOf(d){
  var t=String(d.issuedTo||'').toLowerCase();
  if(!t.trim()) return 'Not set';
  if(/t\s*&\s*c/.test(t)) return 'AGM T&C';
  if(/\bsde\b|sub[-\s]?divisional engineer/.test(t)) return 'SDE';
  if(/goalpara\s+(electrical\s+)?circle|\bgpec\b/.test(t)) return 'CEO, Goalpara Circle';
  if(/\bbec\b|bongaigaon electrical circle/.test(t)) return 'CEO, BEC';
  if(/\bged\b|goalpara\s+(electrical\s+division|ed)\b/.test(t)) return 'AGM, Goalpara ED';
  if(/\bbed\b|bongaigaon electrical division/.test(t)) return 'AGM, BED';
  return 'Other';
}
function subTagOf(d){
  var t=String(d.issuedTo||'');
  var m=/BESD[-\s]?(I{1,3}|IV|V)/i.exec(t);
  if(m) return 'BESD-'+m[1].toUpperCase();
  m=/\b(AESD|DESD|GESD|BESD)\b/i.exec(t);
  if(m) return SUB_ABBR[m[1].toUpperCase()];
  m=/([A-Za-z]+)\s+ESD/i.exec(t);
  if(m) return m[1].charAt(0).toUpperCase()+m[1].slice(1).toLowerCase()+' ESD';
  m=/([A-Za-z]+)\s+(?:Electrical\s+)?Sub[-\s]?Division/i.exec(t);
  if(m) return m[1].charAt(0).toUpperCase()+m[1].slice(1).toLowerCase()+' ESD';
  return 'Not set';
}

/* ---------- Issued to tab ---------- */
function issuedView(){
  var all=docs();
  function of(n){ return all.filter(function(d){return tagOf(d)===n;}); }
  if(!ui.to) ui.to=TAGS[0];
  ui.q='';
  var list=of(ui.to).sort(function(a,b){return letterAt(b)-letterAt(a);});
  var subsHtml='';
  if(ui.to==='SDE'){
    var subs={}; of('SDE').forEach(function(d){ subs[subTagOf(d)]=1; });
    var names=Object.keys(subs).sort();
    if(ui.sub) list=list.filter(function(d){return subTagOf(d)===ui.sub;});
    subsHtml='<div class="chips"><button class="btn small'+(!ui.sub?' on':'')+'" data-sub="">All sub-divisions ('+of('SDE').length+')</button>'+
      names.map(function(n){
        var c=of('SDE').filter(function(d){return subTagOf(d)===n;}).length;
        return '<button class="btn small'+(n===ui.sub?' on':'')+'" data-sub="'+esc(n)+'">'+esc(n)+' ('+c+')</button>';
      }).join('')+'</div>';
  }
  $('view').innerHTML='<div class="page-head"><h2>Issued to</h2></div><div class="chips">'+TAGS.map(function(n){
      return '<button class="btn small'+(n===ui.to?' on':'')+'" data-to="'+esc(n)+'">'+esc(n)+' ('+of(n).length+')</button>';
    }).join('')+'</div>'+subsHtml+panel(list,'No letters here yet. Use Edit details on a letter to set who it was issued to.');
}

/* ---------- Files tab sorting and search ---------- */
var fileSort='new';
filteredFiles=function(){
  var q=state.fileSearch.trim(), all=docs(), last={}, text={};
  all.forEach(function(d){ last[d.fileIndex]=Math.max(last[d.fileIndex]||0,filedAt(d)); text[d.fileIndex]=(text[d.fileIndex]||'')+' '+hay(d); });
  var list=FILES.filter(function(f){
    if(state.fileFilter==='tech'&&f.index.indexOf('Tech-')) return false;
    if(state.fileFilter==='esst'&&f.index.indexOf('Esst-')) return false;
    return hit((f.index+' '+f.subject+' '+f.fileNo+' '+(text[f.index]||'')).toLowerCase(),q);
  });
  var key={new:function(f){return last[f.index]||0;}, common:function(f){return countFor(f.index);},
    recent:function(f){return opened[f.index]||0;}}[fileSort];
  if(key) list.sort(function(a,b){return key(b)-key(a);});
  return list;
};

/* ---------- navigation and rendering ---------- */
ICONS.search2=ICONS.search.replace(/18/g,'20');
ICONS.issued='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/></svg>';
NAV.splice(2,0,{id:'search2',label:'Search'},{id:'issued',label:'Issued to'});
var baseRender=render;
render=function(){
  if(state.view==='search2'){ renderNav(); searchView(); }
  else if(state.view==='issued'){ renderNav(); issuedView(); }
  else baseRender();
  if(state.view==='files'){
    var s=document.createElement('select'); s.className='sel-box'; s.setAttribute('aria-label','Sort files');
    s.innerHTML=opt('new','Newly filed first',fileSort)+opt('common','Most filed',fileSort)+opt('recent','Recently opened',fileSort)+opt('no','File number',fileSort);
    s.onchange=function(){ fileSort=s.value; render(); };
    var bar=document.querySelector('.toolbar'); if(bar) bar.appendChild(s);
  }
  if(state.view==='file'){
    opened[state.fileDetail]=Date.now(); save('ircaOpened',opened);
    document.querySelectorAll('[data-correct]').forEach(function(b){
      b.insertAdjacentHTML('afterend','<button class="btn small" data-edit="'+esc(b.getAttribute('data-correct'))+'">Edit details</button>');
    });
  }
  document.querySelectorAll('.tag.idx').forEach(function(t){ if(t.textContent.indexOf('Esst')===0) t.classList.add('esst'); });
};
var baseFile=fileDocument;
fileDocument=function(doc,i){ stamps[doc.id]=Date.now(); save('ircaStamps',stamps); baseFile(doc,i); };

/* ---------- edit details ---------- */
var FIELDS=[['issuedTo','Issued to'],['issueNo','Issue no.'],['consumer','Consumer name'],['consumerNo','Consumer no.'],['body','Words from the letter']];
document.body.insertAdjacentHTML('beforeend','<div class="overlay" id="ed" role="dialog" aria-modal="true"><div class="sheet"><h3>Edit details</h3><div class="add-form">'+
  FIELDS.map(function(f){return '<div class="field"><label for="ed_'+f[0]+'">'+f[1]+'</label>'+(f[0]==='body'?'<textarea rows="4" id="ed_body"></textarea>':'<input id="ed_'+f[0]+'"'+(f[0]==='issuedTo'?' list="tos"':'')+'>')+'</div>';}).join('')+
  '<datalist id="tos"><option value="AGM T&amp;C"><option value="CEO, BEC"><option value="AGM, BED"><option value="AGM, Goalpara ED"><option value="CEO, Goalpara Circle"><option value="SDE"></datalist></div>'+
  '<div class="sheet-actions"><button class="btn" id="edX">Cancel</button><button class="btn primary" id="edOk">Save details</button></div></div></div>');
var editing=null;
document.addEventListener('click',function(e){
  var s=e.target.closest('[data-sub]'); if(s){ ui.sub=s.getAttribute('data-sub')||null; render(); return; }
  var t=e.target.closest('[data-to]'); if(t){ ui.to=t.getAttribute('data-to'); ui.sub=null; render(); return; }
  var b=e.target.closest('[data-edit]'); if(!b) return;
  editing=docs().filter(function(d){return String(d.id)===b.getAttribute('data-edit');})[0]; if(!editing) return;
  FIELDS.forEach(function(f){ $('ed_'+f[0]).value=editing[f[0]]||''; });
  $('ed').classList.add('open');
});
$('edX').onclick=function(){ $('ed').classList.remove('open'); };
$('edOk').onclick=function(){
  var id=fid(editing), m=meta[id]||{};
  FIELDS.forEach(function(f){ m[f[0]]=$('ed_'+f[0]).value.trim(); });
  meta[id]=m; save('ircaMeta',meta); $('ed').classList.remove('open'); render();
  if(state.connected&&indexReady) apiPost({action:'meta',fileId:id,meta:m})
    .then(function(){toast('Details saved to the register.');})
    .catch(function(err){toast('Saved on this device only: '+err.message);});
  else toast('Details saved on this device only.');
};

/* ---------- letter text from the office script ---------- */
function loadIndex(){
  if(!state.scriptUrl) return;
  fetch(state.scriptUrl+(state.scriptUrl.indexOf('?')>-1?'&':'?')+'action=index&pin='+encodeURIComponent(getPin()))
    .then(function(r){return r.json();})
    .then(function(j){
      if(!j||!j.index) return;
      indexReady=true;
      for(var k in j.index) meta[k]=j.index[k];
      render();
    }).catch(function(){});
}
var baseConnect=connect;
connect=function(t){ return baseConnect(t).then(function(ok){ if(ok) loadIndex(); return ok; }); };
render(); loadIndex();
})();
