/* EREPAW Welfare Elections - client.
 * All rules (who may vote, PIN checks, counting, timers) are enforced by the
 * server. This file only renders state and calls /api/rpc/<fn>. */
(function () {
"use strict";

var LOGO = "/logo.jpg";
var PAL = ["#036b14","#efa300","#05a5d5","#7bc043","#d9822b","#0b5e9c","#a8d45a","#8a9a8d"];
var POLL_MS = 5000;
var IC={clock:'<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',vote:'<path d="m9 12 2 2 4-4"/><path d="M5 7c0-1.1.9-2 2-2h10a2 2 0 0 1 2 2v12H5V7Z"/><path d="M22 19H2"/>',shield:'<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',chart:'<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',users:'<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',user:'<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',dash:'<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',brief:'<path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><rect width="20" height="14" x="2" y="6" rx="2"/>',set:'<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',key:'<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',out:'<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',check:'<path d="M20 6 9 17l-5-5"/>',plus:'<path d="M5 12h14"/><path d="M12 5v14"/>',trash:'<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',trophy:'<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',eye:'<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',dl:'<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',pr:'<path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect width="12" height="8" x="6" y="14"/>',copy:'<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',print:'<path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/><rect x="6" y="14" width="12" height="8" rx="1"/>',ref:'<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',back:'<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>'};
function ic(n,s){return'<svg class="ic" width="'+(s||18)+'" height="'+(s||18)+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+IC[n]+"</svg>"}

/* ---------- STATE ---------- */
var S = null;            // last server state (public or admin)
var lastJson = "";       // to skip renders when nothing changed
var skew = 0;            // server_time - local time, for accurate countdowns
var photos = {};         // candidate id -> {rev, data}
var offline = false;
var busy = false;
var formKeep = {};       // typed form values survive background re-renders
var ui = {view:"login", role:"voter", tab:"overview", admin:null, voter:null, sel:{}, done:false, msg:null, photo:null, modal:null, fresh:null};
try { ui.admin = sessionStorage.getItem("vs_admin") || null; if (ui.admin) ui.tab = sessionStorage.getItem("vs_tab") || "overview"; } catch (e) {}

function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function $(i){return document.getElementById(i)}
function now(){return Date.now()+skew}
function val(id){var e=$(id);return e?e.value:""}
function clearField(id){var e=$(id);if(e)e.value="";delete formKeep[id]}

/* ---------- API ---------- */
function rpc(fn,args){
  return fetch("/api/rpc/"+fn,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(args||{}),credentials:"same-origin",cache:"no-store"})
  .then(function(r){return r.text().then(function(t){var d=null;try{d=t?JSON.parse(t):null}catch(e){}
    if(!r.ok){var err=new Error(d&&d.message||"Something went wrong. Please try again.");err.status=r.status;throw err}
    return d})},function(){var err=new Error("You appear to be offline. Check your connection and try again.");err.status=0;throw err});
}
function adminRpc(fn,args){
  return rpc(fn,Object.assign({p_token:ui.admin},args||{})).catch(function(e){
    if(e.status===403&&/session/i.test(e.message)){dropAdmin();ui.msg=["e",e.message];render()}
    throw e});
}
function dropAdmin(){ui.admin=null;try{sessionStorage.removeItem("vs_admin")}catch(e){}ui.view="login";ui.role="admin";S=null;lastJson=""}

function refresh(){
  var p=ui.admin?adminRpc("vs_admin_state"):rpc("vs_public_state");
  return p.then(function(d){
    if(!d)return;
    if(d.server_time)skew=new Date(d.server_time).getTime()-Date.now();
    var j=JSON.stringify(Object.assign({},d,{server_time:0}));
    var was=offline;offline=false;
    S=d;
    // Fetch any new candidate photos first, so one render shows everything.
    return loadPhotos().then(function(){if(j!==lastJson||was){lastJson=j;later()}});
  },function(e){if(e.status===0&&!offline){offline=true;later()}});
}
// Refresh and render exactly once (cancels the deferred render refresh() queues).
function refreshNow(){return refresh().then(function(){clearTimeout(t0);render()})}
function loadPhotos(){
  var need=[];allCands().forEach(function(c){if(c.photo_rev&&(!photos[c.id]||photos[c.id].rev!==c.photo_rev))need.push(c.id)});
  if(!need.length)return Promise.resolve();
  return rpc("vs_candidate_photos",{p_ids:need.slice(0,100)}).then(function(m){
    allCands().forEach(function(c){if(m&&m[c.id])photos[c.id]={rev:c.photo_rev,data:m[c.id]}});lastJson=""},function(){});
}

/* ---------- DERIVED STATE ---------- */
function positions(){return S&&S.positions||[]}
function allCands(){var a=[];positions().forEach(function(p){(p.candidates||[]).forEach(function(c){a.push(Object.assign({pos:p.id},c))})});return a}
function cfg(){if(!S)return{open:false,show:false};var e=S.ends_at?new Date(S.ends_at).getTime():null;return{open:!!S.voting_open&&(!e||now()<e),show:!!S.results_public,endsAt:e,timerAt:S.timer_set_at?new Date(S.timer_set_at).getTime():0,flag:S.voting_flag}}
function stats(){var reg=S?S.registered||0:0,v=S?S.voted||0:0;return{reg:reg,voted:v,pct:reg?Math.round(v/reg*100):0}}
function tally(){return S&&S.tally||{}}

/* ---------- TIMER ---------- */
function whenTxt(ts){return new Date(ts).toLocaleString([],{dateStyle:"medium",timeStyle:"short"})}
function timerBanner(){var c=cfg(),e=c.endsAt;if(!e)return"";var t0=c.timerAt||0;
  if(c.open)return'<div class="cdb live" role="timer" aria-label="Time left to vote" data-cd="'+e+'" data-t0="'+t0+'"><div class="cdh"><span class="pulse"></span>'+ic("clock",16)+'Voting closes in<small>'+esc(whenTxt(e))+'</small></div><div class="cdg"><div class="cdu"><b data-u="d">00</b><span>Days</span></div><div class="cdu"><b data-u="h">00</b><span>Hours</span></div><div class="cdu"><b data-u="m">00</b><span>Minutes</span></div><div class="cdu"><b data-u="s">00</b><span>Seconds</span></div></div>'+(t0?'<div class="cdbar" aria-hidden="true"><i data-bar></i></div>':"")+'</div>';
  if(now()>=e)return'<div class="cdb off"><span>'+ic("clock",18)+'Voting has closed</span><small>Closed automatically at '+esc(whenTxt(e))+'</small></div>';
  return'<div class="cdb"><span>'+ic("clock",18)+'Voting is scheduled to close at</span><b style="font-size:16px">'+esc(whenTxt(e))+'</b></div>'}
function cdTick(){var n=now(),expired=false;document.querySelectorAll("[data-cd]").forEach(function(el){var e=+el.dataset.cd,t0=+el.dataset.t0,left=Math.max(0,e-n),sec=Math.floor(left/1000),v={d:Math.floor(sec/86400),h:Math.floor(sec%86400/3600),m:Math.floor(sec%3600/60),s:sec%60};if(!left)expired=true;for(var k in v){var u=el.querySelector('[data-u="'+k+'"]'),tx=String(v[k]).padStart(2,"0");if(u&&u.textContent!==tx)u.textContent=tx}var g=el.querySelector(".cdg");if(g)g.classList.toggle("nod",v.d===0);el.classList.toggle("urg",left>0&&left<300000);var bar=el.querySelector("[data-bar]");if(bar&&e>t0)bar.style.width=Math.min(100,Math.max(0,(n-t0)/(e-t0)*100))+"%"});return expired}
setInterval(function(){if(cdTick()){refresh();later()}},1000);
function localInput(ts){var d=new Date(ts-new Date().getTimezoneOffset()*60000);return d.toISOString().slice(0,16)}

/* ---------- SMALL UI ---------- */
function ask(t,fn,ok){ui.modal={t:t,fn:fn,ok:ok||"Confirm"};render()}
function msg(){return ui.msg?'<div class="msg '+ui.msg[0]+'" role="'+(ui.msg[0]==="e"?"alert":"status")+'">'+esc(ui.msg[1])+"</div>":""}
function fail(e){ui.msg=["e",e&&e.message||"Something went wrong."];render()}

/* ---------- CHART PIECES ---------- */
function ring(p,s,w,col){var r=(s-w)/2,C=2*Math.PI*r,m=s/2;return'<svg width="'+s+'" height="'+s+'" viewBox="0 0 '+s+" "+s+'" role="img" aria-label="Turnout '+p+'%"><circle cx="'+m+'" cy="'+m+'" r="'+r+'" fill="none" stroke="'+(col?"rgba(255,255,255,.25)":"var(--line)")+'" stroke-width="'+w+'"/><circle cx="'+m+'" cy="'+m+'" r="'+r+'" fill="none" stroke="'+(col||"var(--or)")+'" stroke-width="'+w+'" stroke-linecap="round" stroke-dasharray="'+C*p/100+" "+C+'" transform="rotate(-90 '+m+" "+m+')"/><text x="'+m+'" y="'+(m+6)+'" text-anchor="middle" style="font-size:'+s/4.4+'px;font-weight:800;fill:'+(col||"var(--ink)")+'">'+p+"%</text></svg>"}
function trend(){var ts=(S&&S.timeline||[]).map(function(t){return new Date(t).getTime()}),n=ts.length;if(n<2)return'<p class="mut">The chart appears once two votes are in.</p>';var a=ts[0],b=ts[n-1],W=600,H=140,pts=ts.map(function(t,i){return((t-a)/((b-a)||1)*W).toFixed(1)+","+(H-(i+1)/n*(H-12)).toFixed(1)}),f=function(t){return new Date(t).toLocaleString([],{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})};return'<svg class="trend" viewBox="0 0 '+W+" "+(H+22)+'" role="img" aria-label="Votes over time"><path d="M0,'+H+" L"+pts.join(" L")+" L"+W+","+H+' Z" fill="var(--p)" opacity=".14"/><polyline points="'+pts.join(" ")+'" fill="none" stroke="var(--p)" stroke-width="3" stroke-linejoin="round"/><text x="0" y="'+(H+16)+'">'+f(a)+'</text><text x="'+W+'" y="'+(H+16)+'" text-anchor="end">'+f(b)+" · "+n+" votes</text></svg>"}
function avatar(x,sm){var cl="av"+(sm?" sm":""),ph=photos[x.id];if(x.photo_rev&&ph&&ph.rev===x.photo_rev&&/^data:image\/(jpeg|png|webp);base64,/.test(ph.data))return'<img class="'+cl+'" src="'+esc(ph.data)+'" alt="">';return'<div class="'+cl+'" aria-hidden="true">'+esc((x.name||"?").split(/\s+/).filter(Boolean).map(function(w){return w[0]}).slice(0,2).join("").toUpperCase())+"</div>"}

function resultsBody(){
  var c=cfg(),T=tally(),St=stats(),P=positions(),open=c.open;
  var h='<section class="rh"><div><span class="pill"><i></i>'+(open?"Voting open":"Voting closed")+'</span><h2>Live election results</h2><p>'+(open?"Voting is in progress. Figures update as votes arrive.":"Voting is closed. These are the final figures.")+'</p></div><div class="kp">'+ring(St.pct,92,11,"#fff")+'<div class="kpi"><b>'+St.voted+'</b><span>Votes cast</span></div><div class="kpi"><b>'+St.reg+'</b><span>Registered</span></div></div></section>';
  if(!P.length)h+='<div class="card mut">No positions have been set up yet.</div>';
  h+='<div class="rtgrid">';
  P.forEach(function(p){
    var cs=(p.candidates||[]).map(function(x){return{x:x,n:(T[p.id]||{})[x.id]||0}}).sort(function(a,b){return b.n-a.n}),tot=cs.reduce(function(s,a){return s+a.n},0);
    var lead=cs.length&&cs[0].n>0&&(!cs[1]||cs[1].n<cs[0].n),tie=cs.length>1&&cs[0].n>0&&cs[1].n===cs[0].n,w=cs[0];
    h+='<div class="card pc"><div class="pch"><h3>'+esc(p.name)+'</h3>'+(tie?'<span class="tag">Tie for first</span>':"")+'<span class="tag y">'+tot+' vote'+(tot===1?"":"s")+'</span></div>'+
    '<div class="sbar" aria-hidden="true">'+cs.map(function(a,i){return a.n?'<i style="width:'+(a.n/(tot||1)*100)+'%;background:'+PAL[i%8]+'"></i>':""}).join("")+'</div><div class="pcb">';
    if(w&&w.n>0)h+='<div class="spot"><span class="crown">'+ic("trophy",18)+'</span>'+avatar(w.x)+'<b class="nm">'+esc(w.x.name)+'</b><div class="vn">'+(tot?(w.n/tot*100).toFixed(0):0)+'%</div><small>'+w.n+' vote'+(w.n===1?"":"s")+' · '+(tie?"Tied lead":open?"Leading":"Winner")+'</small></div>';
    else h+='<div class="spot"><span class="crown">'+ic("vote",18)+'</span><div class="av" style="background:var(--line);color:var(--mut)">?</div><b class="nm">No votes yet</b><small>Waiting for ballots</small></div>';
    h+='<div>'+(cs.length?cs.map(function(a,i){var pc=tot?a.n/tot*100:0;return'<div class="rk'+(i===0&&lead?" first":"")+'"><span class="n">'+(i+1)+'</span>'+avatar(a.x,1)+'<div><div class="t"><span>'+esc(a.x.name)+'</span><em>'+a.n+' · '+pc.toFixed(1)+'%</em></div><div class="b"><i style="width:'+pc+'%;background:'+PAL[i%8]+'"></i></div></div></div>'}).join(""):'<span class="mut">No candidates</span>')+'</div></div></div>';
  });
  return h+'</div>';
}
function hiddenResults(){return'<div class="card center"><div class="big">'+ic("eye",30)+'</div><h2>Results are hidden</h2><p class="mut" style="margin-top:6px">The election officer has not published the results yet. Check back soon.</p></div>'}

/* ---------- SHELL & LOGIN ---------- */
function brand(){return'<div class="brand"><div class="mark"><img src="'+LOGO+'" alt="EREPAW logo" width="42" height="42"></div><span class="bt"><b>EREPAW</b><small>Welfare Elections</small></span></div>'}
function shell(items,who,body){return'<header class="top">'+brand()+(items.length?'<nav class="nav" aria-label="Main">'+items.map(function(i){return'<button type="button" class="nb'+(ui.tab===i[0]?" on":"")+'"'+(ui.tab===i[0]?' aria-current="page"':"")+' data-act="tab" data-arg="'+i[0]+'">'+ic(i[2])+"<span>"+i[1]+"</span></button>"}).join("")+'</nav>':"")+'<div class="who"><span class="chip" title="'+esc(who)+'">'+ic(ui.admin?"shield":"user",16)+esc(who)+'</span><button type="button" class="ib" title="Sign out" aria-label="Sign out" data-act="logout">'+ic("out")+"</button></div></header><main id=\"main\">"+msg()+(ui.admin?"":timerBanner())+body+"</main>"}

var tn=0;
function toys(){var pp='<s></s><s></s><em>'+ic("check",13)+'</em>';return'<div class="toys" data-act="toyDrop" role="button" tabindex="0" aria-label="Tap to drop a ballot in the box"><div class="drop" id="drop"><i class="bp b1">'+pp+'</i><i class="bp b2">'+pp+'</i><i class="bp b3">'+pp+'</i></div><div class="bbx" id="bbx"><span class="slot"></span><div class="bface">'+ic("vote",26)+'BALLOT</div></div><span class="stk" aria-hidden="true">I<br>VOTED<br>✓</span><span class="fl f1">'+ic("check",20)+'</span><span class="fl f2">'+ic("users",20)+'</span><span class="fl f3">'+ic("shield",20)+'</span><span class="fl f4">'+ic("chart",20)+'</span><span class="tc" id="tc">'+(tn?tn+" ballot"+(tn>1?"s":"")+" dropped":"Tap the box to cast a ballot")+'</span></div>'}
function toyDrop(){var d=$("drop"),b=$("bbx");if(!d)return;tn++;var i=document.createElement("i");i.className="bp x";i.style.marginLeft=(Math.random()*60-56)+"px";i.innerHTML='<s></s><s></s><em>'+ic("check",13)+'</em>';d.appendChild(i);setTimeout(function(){i.remove()},1200);b.classList.remove("bump");void b.offsetWidth;setTimeout(function(){b.classList.add("bump")},700);$("tc").textContent=tn+" ballot"+(tn>1?"s":"")+" dropped";if(tn%5===0)confetti()}

function loginView(){
  var c=cfg(),St=stats(),r=ui.role,form=r==="voter"?
  '<form data-submit="voterLogin" novalidate><h2>Voter sign-in</h2><p class="mut">Use your staff ID and the code from the election officer.</p><label for="sid">Staff ID</label><input id="sid" name="sid" placeholder="e.g. GH-0123" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="40" required><label for="vc">Voting code</label><input id="vc" name="vc" placeholder="6-character code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="12" style="text-transform:uppercase" required><div style="margin-top:20px"><button type="submit" class="btn w">'+ic("vote")+"Continue to ballot</button></div></form>":
  '<form data-submit="adminLogin" novalidate><h2>Admin sign-in</h2><p class="mut">For election officers only.</p><label for="pin">Admin PIN</label><input id="pin" name="pin" type="password" autocomplete="current-password" maxlength="72" required><div style="margin-top:20px"><button type="submit" class="btn w">'+ic("shield")+"Sign in as admin</button></div></form>";
  return'<div class="lg"><section class="side">'+brand().replace('width="42" height="42"','width="60" height="60"')+'<div><h1>Every vote counts, and <span class="hl">every result is public.</span></h1><p style="margin-top:14px;max-width:440px;opacity:.9">Choose the colleagues who will lead our welfare contributions. Sign in to vote, or follow the tally live without signing in.</p><div class="row" style="margin-top:18px"><span class="pill">'+ic("shield",15)+'One-time secure codes</span><span class="pill">'+ic("chart",15)+'Live results</span></div></div>'+toys()+'<div class="glass">'+ring(St.pct,84,10,"#fff")+'<div style="flex:1"><span class="pill"><i></i>'+(c.open?"Voting open":"Voting closed")+'</span><p style="margin:8px 0 6px;font-size:22px;line-height:1.2"><b style="font-size:30px">'+St.voted+"</b> / <b>"+St.reg+'</b> voted</p><p style="margin:0 0 12px;font-size:13px;opacity:.9">'+St.voted+" of "+St.reg+" registered staff have voted ("+St.pct+'%)</p><button type="button" class="btn s" style="background:#fff;color:#036b14" data-act="showPublic">'+ic("chart",16)+"Watch live results</button></div></div></section>"+
  '<section class="pane"><div class="card lc">'+timerBanner()+'<div class="seg" role="tablist" aria-label="Sign in as"><button type="button" role="tab" aria-selected="'+(r==="voter")+'" class="'+(r==="voter"?"on":"")+'" data-act="role" data-arg="voter">'+ic("user")+'Voter</button><button type="button" role="tab" aria-selected="'+(r==="admin")+'" class="'+(r==="admin"?"on":"")+'" data-act="role" data-arg="admin">'+ic("shield")+"Admin</button></div>"+msg()+form+'<button type="button" class="btn g w" style="margin-top:12px" data-act="showPublic">'+ic("chart",16)+'Watch live results</button></div></section></div>'}
function publicView(){var c=cfg();return'<header class="top">'+brand()+'<div class="who"><button type="button" class="btn g s" data-act="logout">'+ic("back",16)+"Back to sign-in</button></div></header><main id=\"main\">"+msg()+timerBanner()+(!S?'<div class="card center"><p class="mut">Loading…</p></div>':c.show?resultsBody():hiddenResults())+"</main>"}

/* ---------- VOTER ---------- */
function ballot(){
  var P=positions(),n=P.filter(function(p){return ui.sel[p.id]}).length,h='<h2>Your ballot</h2><p class="mut">Select one candidate for each position. Tap a selected candidate again to clear it.</p>';
  if(!P.length)h+='<div class="card" style="margin-top:16px">No positions have been set up yet.</div>';
  P.forEach(function(p){
    var cs=p.candidates||[];
    h+='<h3 style="margin:28px 0 12px" id="h-'+esc(p.id)+'">'+esc(p.name)+'</h3><div class="grid" role="radiogroup" aria-labelledby="h-'+esc(p.id)+'">'+cs.map(function(x){var on=ui.sel[p.id]===x.id;return'<button type="button" role="radio" aria-checked="'+on+'" class="cand'+(on?" sel"+(ui.fresh===p.id+x.id?" fresh":""):"")+'" data-act="pick" data-pos="'+esc(p.id)+'" data-arg="'+esc(x.id)+'"><span class="ck">'+ic("check",15)+"</span>"+avatar(x)+"<b>"+esc(x.name)+"</b></button>"}).join("")+(cs.length?"":'<p class="mut">No candidates for this position.</p>')+"</div>";
  });
  return h+'<div class="bar2 noprint"><div><span class="mut" style="white-space:nowrap">'+n+" of "+P.length+' answered</span><div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax="'+P.length+'" aria-valuenow="'+n+'"><i style="width:'+(P.length?n/P.length*100:0)+'%"></i></div><button type="button" class="btn" data-act="submitVote">'+ic("check")+"Submit vote</button></div></div>";
}
function thanks(){return'<div class="card center"><div class="big">'+ic("check",34)+'</div><h2>Thank you, '+esc(ui.done)+'!</h2><p class="mut" style="margin:6px 0 20px">Your vote is recorded and your code can no longer be used.</p><div class="row" style="justify-content:center"><button type="button" class="btn" data-act="showPublic">'+ic("chart")+'See live results</button><button type="button" class="btn g" data-act="logout">Finish</button></div></div>'}

/* ---------- ADMIN ---------- */
function lockNote(){return cfg().open?'<div class="note">'+ic("clock",18)+'<span>Voting is open, so positions and candidates are locked. Close voting to make changes.</span></div>':""}
function overview(){
  var c=cfg(),St=stats();
  return'<h2>Overview</h2><p class="mut">Run the election and watch it progress.</p><div class="stats"><div class="card stat"><div class="si">'+ic("brief",22)+"</div><div><b>"+positions().length+'</b><span class="mut">Positions</span></div></div><div class="card stat"><div class="si">'+ic("user",22)+"</div><div><b>"+allCands().length+'</b><span class="mut">Candidates</span></div></div><div class="card stat"><div class="si">'+ic("users",22)+"</div><div><b>"+St.reg+'</b><span class="mut">Registered</span></div></div><div class="card stat">'+ring(St.pct,56,7)+"<div><b>"+St.voted+'</b><span class="mut">Voted</span></div></div></div>'+
  '<div class="g2"><div class="card"><h3>Election control</h3><p class="mut" style="margin:6px 0 16px">Voting is <b>'+(c.open?"open":"closed")+"</b>. Results are <b>"+(c.show?"public":"hidden from the public")+'</b>.</p><div class="row"><button type="button" class="btn" data-act="toggleVoting">'+(c.open?"Close voting":"Open voting")+'</button><button type="button" class="btn g" data-act="setShow" data-arg="'+(!c.show)+'">'+ic("eye",16)+(c.show?"Hide results":"Publish results")+'</button></div><div class="tmr"><h3>Closing timer</h3><p class="mut" style="margin:6px 0 12px">Voting closes by itself at this time. Everyone can see the countdown.</p>'+timerBanner()+'<form data-submit="setTimer" novalidate><label for="endAt">Close voting at</label><input id="endAt" type="datetime-local" value="'+(c.endsAt?localInput(c.endsAt):"")+'"><div class="row" style="margin-top:12px"><button type="submit" class="btn">'+ic("clock",16)+(c.endsAt?"Update timer":"Set timer")+'</button>'+(c.endsAt?'<button type="button" class="btn g" data-act="clearTimer">Remove timer</button>':"")+'</div></form></div></div><div class="card"><h3>Votes over time</h3><div style="margin-top:10px">'+trend()+"</div></div></div>";
}
function tPos(){var P=positions();return'<h2>Positions</h2><div class="card" style="margin-top:16px">'+lockNote()+'<h3 style="margin-bottom:12px">Add a position</h3><form data-submit="addPos" class="row" novalidate><label for="pn" class="sr">Position name</label><input id="pn" placeholder="e.g. Welfare Chairperson" maxlength="120" style="flex:1;min-width:min(220px,100%)"><button type="submit" class="btn">'+ic("plus")+'Add</button></form></div><div class="card"><h3>All positions ('+P.length+")</h3>"+(P.map(function(p){return'<div class="row sp" style="padding:10px 0;border-bottom:1px solid var(--line)"><b style="min-width:0;overflow-wrap:anywhere">'+esc(p.name)+'</b><button type="button" class="btn d s" data-act="delPos" data-arg="'+esc(p.id)+'">'+ic("trash",15)+"Delete</button></div>"}).join("")||'<p class="mut" style="margin-top:8px">No positions yet. Add the first one above.</p>')+"</div>"}
function tCand(){
  var P=positions(),C=allCands();
  return'<h2>Candidates</h2><div class="card" style="margin-top:16px">'+lockNote()+'<h3 style="margin-bottom:6px">Add a candidate</h3>'+(P.length?'<form data-submit="addCand" novalidate><div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(min(200px,100%),1fr))"><div><label for="cp">Position</label><select id="cp">'+P.map(function(p){return'<option value="'+esc(p.id)+'">'+esc(p.name)+"</option>"}).join("")+'</select></div><div><label for="cn">Full name</label><input id="cn" maxlength="120"></div><div><label for="cf">Photo (optional)</label><input type="file" id="cf" accept="image/jpeg,image/png,image/webp" data-change="loadPhoto"></div></div><div class="row" style="margin-top:16px"><button type="submit" class="btn">'+ic("plus")+'Add candidate</button><span id="pv">'+(ui.photo?'<img class="av sm" src="'+esc(ui.photo)+'" alt="Photo preview">':"")+'</span></div></form>':'<p class="mut">Add a position first.</p>')+'</div><div class="card"><h3>All candidates ('+C.length+')</h3><div class="wrap"><table><thead><tr><th><span class="sr">Photo</span></th><th>Name</th><th>Position</th><th><span class="sr">Actions</span></th></tr></thead><tbody>'+C.map(function(c){var p=P.find(function(x){return x.id===c.pos});return"<tr><td>"+avatar(c,1)+"</td><td><b>"+esc(c.name)+"</b></td><td>"+esc(p?p.name:"—")+'</td><td><button type="button" class="btn d s" data-act="delCand" data-arg="'+esc(c.id)+'">'+ic("trash",15)+"Remove</button></td></tr>"}).join("")+"</tbody></table></div></div>"}
function tVot(){
  var V=S&&S.voters||[];
  return'<div class="ph"><img src="'+LOGO+'" alt=""><div><b>EREPAW Welfare Elections</b><br>Voter codes</div></div><h2>Voters and codes</h2><div class="card noprint" style="margin-top:16px"><h3>Register staff</h3><p class="mut" style="margin:4px 0 10px">One per line: <b>Staff ID, Full name</b>. IDs may use letters, numbers, spaces and . _ / -</p><label for="vl" class="sr">Staff list</label><textarea id="vl" rows="4" placeholder="GH-001, Ama Mensah&#10;GH-002, Kofi Boateng"></textarea><div class="row" style="margin-top:14px"><button type="button" class="btn" data-act="addVoters">'+ic("plus")+'Add to register</button><button type="button" class="btn g" data-act="genAll">'+ic("key",16)+'Generate missing codes</button></div></div><div class="card"><div class="row sp" style="margin-bottom:8px"><h3>Voters ('+V.length+')</h3><span class="row noprint"><button type="button" class="btn g s" data-act="copyCodes">'+ic("copy",15)+'Copy list</button><button type="button" class="btn g s" data-act="print">'+ic("print",15)+'Print slips</button></span></div><div class="wrap"><table><thead><tr><th>Staff ID</th><th>Name</th><th>Code</th><th>Status</th><th class="noprint"><span class="sr">Actions</span></th></tr></thead><tbody>'+V.map(function(v){return"<tr><td>"+esc(v.staff_id)+"</td><td>"+esc(v.name)+'</td><td>'+(v.code?'<span class="code">'+esc(v.code)+'</span>':'<span class="mut">—</span>')+'</td><td><span class="tag '+(v.has_voted?"y":v.locked?"lk":"")+'">'+(v.has_voted?"Voted":v.locked?"Locked (wrong codes)":"Not voted")+'</span></td><td class="noprint"><span class="row" style="flex-wrap:nowrap">'+(v.has_voted?"":'<button type="button" class="btn g s" data-act="gen" data-arg="'+esc(v.staff_id)+'">'+ic("ref",14)+(v.code?"New code":"Generate")+'</button><button type="button" class="btn d s" aria-label="Remove '+esc(v.staff_id)+'" data-act="delV" data-arg="'+esc(v.staff_id)+'">'+ic("trash",14)+"</button>")+"</span></td></tr>"}).join("")+"</tbody></table></div></div>"}
function tSet(){return'<h2>Settings</h2><div class="card" style="margin-top:16px"><h3>Change admin PIN</h3><form data-submit="chPin" novalidate><label for="op">Current PIN</label><input id="op" type="password" autocomplete="current-password" maxlength="72"><label for="np">New PIN (8 to 72 characters)</label><input id="np" type="password" autocomplete="new-password" maxlength="72"><label for="np2">Repeat new PIN</label><input id="np2" type="password" autocomplete="new-password" maxlength="72"><div style="margin-top:14px"><button type="submit" class="btn">'+ic("key",16)+'Save PIN</button></div></form><p class="mut" style="font-size:13px;margin-top:10px">Changing the PIN signs out every other admin session.</p></div><div class="card"><h3>Danger zone</h3><p class="mut" style="margin:4px 0 14px">Deletes every vote and clears all voting codes. Voting must be closed first.</p><button type="button" class="btn d" data-act="resetVotes">'+ic("trash",16)+"Reset all votes and codes</button></div>"}

/* ---------- RESULTS EXPORT ---------- */
function resultRows(){
  var T=tally(),St=stats(),c=cfg(),P=positions(),rows=[["EREPAW Welfare Elections - Results"],["Generated",new Date().toLocaleString()],["Voting status",c.open?"Open":"Closed"],["Registered voters",St.reg],["Votes cast",St.voted],["Turnout",St.pct+"%"],[],["Position","Candidate","Votes","Share of votes","Result"]];
  P.forEach(function(p){
    var cs=(p.candidates||[]).map(function(x){return{x:x,n:(T[p.id]||{})[x.id]||0}}).sort(function(a,b){return b.n-a.n}),tot=cs.reduce(function(s,a){return s+a.n},0),top=cs.length?cs[0].n:0,nTop=cs.filter(function(a){return a.n===top}).length;
    cs.forEach(function(a){rows.push([p.name,a.x.name,a.n,(tot?(a.n/tot*100).toFixed(1):"0.0")+"%",a.n>0&&a.n===top?(nTop>1?"Tie for first":(c.open?"Leading":"Winner")):""])});
    rows.push([p.name,"No selection (abstained)",(T[p.id]||{}).abstain||0,"",""]);rows.push([]);
  });
  return rows;
}
// Neutralise spreadsheet formula injection (=, +, -, @ at the start of a cell).
function csvCell(v){v=String(v==null?"":v);if(/^[=+\-@\t\r]/.test(v))v="'"+v;return/[",\n\r]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v}
function csvText(){return"﻿"+resultRows().map(function(r){return r.map(csvCell).join(",")}).join("\r\n")}
function adminResults(){
  var c=cfg();
  return'<div class="ph"><img src="'+LOGO+'" alt=""><div><b>EREPAW Welfare Elections</b><br>Election results · '+new Date().toLocaleDateString()+'</div></div>'+
  '<div class="card noprint" style="margin-bottom:18px"><div class="row sp"><div><h3>Publish &amp; download</h3><p class="mut" style="margin-top:4px">Results are <b>'+(c.show?"published":"hidden from the public")+'</b>. Voting is <b>'+(c.open?"still open":"closed")+'</b>.</p></div><div class="row">'+
  (c.show?'<button type="button" class="btn g" data-act="pubResults" data-arg="false">'+ic("eye",16)+'Unpublish</button>':'<button type="button" class="btn" data-act="pubResults" data-arg="true">'+ic("eye",16)+'Publish results</button>')+
  '<button type="button" class="btn" data-act="dlResults">'+ic("dl",16)+'Download (CSV)</button><button type="button" class="btn g" data-act="print">'+ic("pr",16)+'Print / Save as PDF</button></div></div>'+(c.open?'<p class="mut" style="margin-top:10px;font-size:13px">Voting is still open, so these figures are not final. Close voting first for official results.</p>':'')+'</div>'+resultsBody();
}

/* ---------- ACTIONS ---------- */
function withBusy(p){busy=true;document.body.classList.add("busy");return Promise.resolve(p).then(function(v){busy=false;document.body.classList.remove("busy");return v},function(e){busy=false;document.body.classList.remove("busy");throw e})}
function adminDo(fn,args,ok){return withBusy(adminRpc(fn,args)).then(function(r){if(ok)ui.msg=["o",typeof ok==="function"?ok(r):ok];return refreshNow().then(function(){return r})},fail)}

var A={
  tab:function(el){ui.tab=el.dataset.arg;ui.msg=null;try{if(ui.admin)sessionStorage.setItem("vs_tab",ui.tab)}catch(e){}render();scrollTo(0,0)},
  role:function(el){ui.role=el.dataset.arg;ui.msg=null;render()},
  showPublic:function(){ui.view="public";ui.done=false;ui.msg=null;render();scrollTo(0,0)},
  logout:function(){
    if(ui.admin){rpc("vs_admin_logout",{p_token:ui.admin}).catch(function(){});dropAdmin();ui.role="admin"}
    ui.voter=null;ui.done=false;ui.sel={};ui.msg=null;ui.view="login";formKeep={};refresh();render();scrollTo(0,0)},
  toyDrop:toyDrop,
  voterLogin:function(){
    var s=val("sid").trim(),code=val("vc").trim().toUpperCase();
    if(!s||!code){ui.msg=["e","Enter your staff ID and voting code."];return render()}
    return withBusy(rpc("vs_voter_login",{p_staff_id:s,p_code:code})).then(function(r){
      if(!r||!r.ok){ui.msg=["e",r&&r.error||"Sign-in failed."];return render()}
      clearField("vc");clearField("sid");
      ui.voter={staff_id:r.staff_id,name:r.name,code:code};ui.msg=null;ui.sel={};ui.tab="ballot";render();scrollTo(0,0)},fail)},
  adminLogin:function(){
    var p=val("pin");if(!p){ui.msg=["e","Enter the admin PIN."];return render()}
    return withBusy(rpc("vs_admin_login",{p_pin:p})).then(function(r){
      clearField("pin");
      if(!r||!r.ok){ui.msg=["e",r&&r.error||"Sign-in failed."];return render()}
      ui.admin=r.token;try{sessionStorage.setItem("vs_admin",r.token)}catch(e){}
      ui.tab="overview";ui.msg=null;lastJson="";return refreshNow().then(function(){scrollTo(0,0)})},fail)},
  pick:function(el){var p=el.dataset.pos,c=el.dataset.arg;if(ui.sel[p]===c)delete ui.sel[p];else{ui.sel[p]=c;ui.fresh=p+c}render()},
  submitVote:function(){
    if(!cfg().open){ui.msg=["e","Voting has closed."];return render()}
    var P=positions(),miss=P.filter(function(p){return!ui.sel[p.id]}).length;
    ask(miss?miss+" position(s) have no selection. Submit anyway? You cannot change your vote afterwards.":"Submit your vote? You cannot change it afterwards.",function(){
      var picks={};P.forEach(function(p){picks[p.id]=ui.sel[p.id]||"abstain"});
      return withBusy(rpc("vs_cast_vote",{p_staff_id:ui.voter.staff_id,p_code:ui.voter.code,p_picks:picks})).then(function(r){
        if(!r||!r.ok){ui.msg=["e",r&&r.error||"Your vote was not recorded."];if(r&&/already been used|closed/i.test(r.error||"")){ui.voter=null;ui.sel={}}return render()}
        ui.done=ui.voter.name||ui.voter.staff_id;ui.voter=null;ui.sel={};ui.msg=null;refresh();render();scrollTo(0,0)},fail)},"Submit vote")},
  mYes:function(){var f=ui.modal.fn;ui.modal=null;render();return f()},
  mNo:function(){ui.modal=null;render()},
  toggleVoting:function(){var c=cfg();if(c.open)ask("Close voting now? Voters will no longer be able to submit ballots.",function(){return adminDo("vs_admin_set_voting",{p_open:false},"Voting is closed.")},"Close voting");else return adminDo("vs_admin_set_voting",{p_open:true},"Voting is open.")},
  setShow:function(el){var on=el.dataset.arg==="true";return adminDo("vs_admin_set_results_public",{p_public:on},on?"Results are now published.":"Results are now hidden from the public.")},
  pubResults:function(el){var on=el.dataset.arg==="true";ask(on?"Publish the results? Anyone can then see them from the sign-in page and from their ballot screen.":"Hide the results from the public again?",function(){return adminDo("vs_admin_set_results_public",{p_public:on},on?"Results are now published.":"Results are now hidden from the public.")},on?"Publish results":"Hide results")},
  setTimer:function(){var v=val("endAt"),ts=v?new Date(v).getTime():NaN;if(isNaN(ts)){ui.msg=["e","Pick a date and time first."];return render()}if(ts<=Date.now()+5000){ui.msg=["e","Pick a time in the future."];return render()}
    return adminDo("vs_admin_set_timer",{p_ends_at:new Date(ts).toISOString()},function(){return cfg().open?"Timer set. Voting will close automatically at "+whenTxt(ts)+".":"Timer set for "+whenTxt(ts)+". It starts counting down once voting is opened."}).then(function(){delete formKeep.endAt;render()})},
  clearTimer:function(){return adminDo("vs_admin_set_timer",{p_ends_at:null},"Timer removed.").then(function(){delete formKeep.endAt;render()})},
  addPos:function(){var n=val("pn").trim();if(!n){ui.msg=["e","Enter a position name."];return render()}return adminDo("vs_admin_add_position",{p_name:n},"Position added.").then(function(r){if(r)clearField("pn");render()})},
  delPos:function(el){var id=el.dataset.arg;ask("Delete this position and all its candidates?",function(){return adminDo("vs_admin_delete_position",{p_id:id},"Position deleted.")},"Delete")},
  loadPhoto:function(el){var f=el.files&&el.files[0];if(!f)return;if(!/^image\/(jpeg|png|webp)$/.test(f.type)||f.size>15*1024*1024){ui.msg=["e","Choose a JPEG, PNG or WebP image under 15 MB."];el.value="";return render()}
    var r=new FileReader();r.onload=function(){var im=new Image();im.onload=function(){var s=260,cv=document.createElement("canvas"),m=Math.min(im.width,im.height),x=(im.width-m)/2,y=(im.height-m)/2;cv.width=cv.height=s;var cx=cv.getContext("2d");cx.fillStyle="#fff";cx.fillRect(0,0,s,s);cx.drawImage(im,x,y,m,m,0,0,s,s);ui.photo=cv.toDataURL("image/jpeg",.82);var pv=$("pv");if(pv)pv.innerHTML='<img class="av sm" src="'+ui.photo+'" alt="Photo preview">'};im.onerror=function(){ui.msg=["e","That image could not be read."];render()};im.src=r.result};r.readAsDataURL(f)},
  addCand:function(){var n=val("cn").trim();if(!n){ui.msg=["e","Enter the candidate’s name."];return render()}
    return adminDo("vs_admin_add_candidate",{p_position_id:val("cp"),p_name:n,p_photo:ui.photo||null},"Candidate added.").then(function(r){if(r){clearField("cn");ui.photo=null;var f=$("cf");if(f)f.value=""}render()})},
  delCand:function(el){var id=el.dataset.arg;ask("Remove this candidate?",function(){return adminDo("vs_admin_delete_candidate",{p_id:id},"Candidate removed.")},"Remove")},
  addVoters:function(){
    var list=[],seen={};val("vl").split(/\r?\n/).forEach(function(l){var p=l.split(","),id=(p[0]||"").trim();if(!id||seen[id.toLowerCase()])return;seen[id.toLowerCase()]=1;list.push({staff_id:id,name:p.slice(1).join(",").trim()})});
    if(!list.length){ui.msg=["e","Enter at least one line: Staff ID, Full name."];return render()}
    return adminDo("vs_admin_add_voters",{p_voters:list},function(r){return r.added+" staff added."+(r.skipped?" "+r.skipped+" already registered.":"")+(r.invalid?" "+r.invalid+" skipped because the staff ID has characters that are not allowed.":"")}).then(function(r){if(r)clearField("vl");render()})},
  genAll:function(){return adminDo("vs_admin_generate_missing_codes",{},function(n){return n+" code"+(n===1?"":"s")+" generated."})},
  gen:function(el){var id=el.dataset.arg;return adminDo("vs_admin_generate_code",{p_staff_id:id},"New code generated for "+id+".")},
  delV:function(el){var id=el.dataset.arg;ask("Remove "+id+" from the register?",function(){return adminDo("vs_admin_delete_voter",{p_staff_id:id},"Voter removed.")},"Remove")},
  copyCodes:function(){var t=(S&&S.voters||[]).map(function(v){return v.staff_id+"\t"+v.name+"\t"+(v.code||"")}).join("\n");try{navigator.clipboard.writeText(t).then(function(){ui.msg=["o","Copied to clipboard."];render()},function(){ui.msg=["e","Copy was blocked. Use Print slips instead."];render()})}catch(e){ui.msg=["e","Copy was blocked. Use Print slips instead."];render()}},
  print:function(){window.print()},
  chPin:function(){var o=val("op"),p=val("np"),p2=val("np2");if(p.length<8||p.length>72){ui.msg=["e","Use a PIN of 8 to 72 characters."];return render()}if(p!==p2){ui.msg=["e","The new PINs do not match."];return render()}
    return adminDo("vs_admin_change_pin",{p_current_pin:o,p_new_pin:p},"PIN updated. Other admin sessions were signed out.").then(function(){clearField("op");clearField("np");clearField("np2");render()})},
  resetVotes:function(){ask("Delete ALL votes and clear every voting code? This cannot be undone.",function(){return adminDo("vs_admin_reset_votes",{},"Votes cleared. Generate new codes before the next round.")},"Reset everything")},
  dlResults:function(){
    try{var b=new Blob([csvText()],{type:"text/csv;charset=utf-8"}),a=document.createElement("a");a.href=URL.createObjectURL(b);a.download="EREPAW_Election_Results_"+new Date().toISOString().slice(0,10)+".csv";document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},500);ui.msg=["o","Results downloaded as a CSV file (opens in Excel)."]}
    catch(e){ui.msg=["e","Download was blocked. Use Print / Save as PDF instead."]}render()}
};

function dispatch(name,el,ev){
  var f=A[name];if(!f)return;
  var asyncAct=/^(voterLogin|adminLogin|addPos|addCand|addVoters|genAll|gen|setTimer|clearTimer|chPin|toggleVoting|setShow|mYes)$/.test(name);
  if(asyncAct&&busy)return;
  if(ev)ev.preventDefault();
  try{var r=f(el);if(r&&r.catch)r.catch(function(){})}catch(e){fail(e)}
}
document.addEventListener("click",function(ev){var el=ev.target.closest("[data-act]");if(el&&document.getElementById("app").contains(el))dispatch(el.dataset.act,el,ev)});
document.addEventListener("submit",function(ev){var f=ev.target.closest("form[data-submit]");if(f){ev.preventDefault();dispatch(f.dataset.submit,f)}});
document.addEventListener("change",function(ev){var el=ev.target;if(el.dataset&&el.dataset.change)dispatch(el.dataset.change,el)});
document.addEventListener("keydown",function(ev){
  if(ev.key==="Escape"&&ui.modal){A.mNo();return}
  var el=ev.target;if((ev.key==="Enter"||ev.key===" ")&&el.getAttribute&&el.getAttribute("role")==="button"&&el.dataset.act){ev.preventDefault();dispatch(el.dataset.act,el)}
});
document.addEventListener("visibilitychange",function(){if(!document.hidden)refresh()});

/* ---------- RENDER & BOOT ---------- */
function render(){
  var app=$("app"),h;
  // Keep what the user has typed when the page re-renders with fresh data.
  app.querySelectorAll("input[id]:not([type=file]),textarea[id],select[id]").forEach(function(e){formKeep[e.id]=e.value});
  var fid=document.activeElement&&app.contains(document.activeElement)?document.activeElement.id:null,selS=null,selE=null;
  try{if(fid){selS=document.activeElement.selectionStart;selE=document.activeElement.selectionEnd}}catch(e){}
  if(ui.admin)h=shell([["overview","Overview","dash"],["positions","Positions","brief"],["candidates","Candidates","users"],["voters","Voters","key"],["results","Results","chart"],["settings","Settings","set"]],"Administrator",!S?'<div class="card center"><p class="mut">Loading…</p></div>':(({overview:overview,positions:tPos,candidates:tCand,voters:tVot,results:adminResults,settings:tSet})[ui.tab]||overview)());
  else if(ui.voter)h=shell([["ballot","Ballot","vote"],["results","Results","chart"]],ui.voter.name||ui.voter.staff_id,ui.tab==="results"?(cfg().show?resultsBody():hiddenResults()):ballot());
  else if(ui.done)h=shell([],ui.done,thanks());
  else h=ui.view==="public"?publicView():loginView();
  if(ui.modal)h+='<div class="ov" role="dialog" aria-modal="true" aria-labelledby="mt"><div class="card"><h3 id="mt">'+esc(ui.modal.ok)+'?</h3><p class="mut" style="margin:8px 0 20px">'+esc(ui.modal.t)+'</p><div class="row" style="justify-content:flex-end"><button type="button" class="btn g" data-act="mNo">Cancel</button><button type="button" class="btn" id="myes" data-act="mYes">'+esc(ui.modal.ok)+"</button></div></div></div>";
  if(offline)h+='<div class="offline" role="alert">Connection lost. Retrying…</div>';
  fxPre();app.innerHTML=h;
  Object.keys(formKeep).forEach(function(id){var e=$(id);if(e&&e.type!=="file")e.value=formKeep[id]});
  if(ui.modal){var y=$("myes");if(y)y.focus()}
  else if(fid){var f=$(fid);if(f){f.focus();try{if(selS!=null)f.setSelectionRange(selS,selE)}catch(e){}}}
  // Keep the active tab visible in the horizontally scrolling mobile nav.
  var on=app.querySelector(".nav .nb.on"),nav=on&&on.parentNode;if(nav&&nav.scrollWidth>nav.clientWidth)nav.scrollLeft=Math.max(0,on.offsetLeft-(nav.clientWidth-on.offsetWidth)/2);
  fxPost();cdTick();
}
var fx={ch:false},lastKey="",t0;
function fxPre(){var k=ui.admin?"a"+ui.tab:ui.voter?"v"+ui.tab:ui.done?"done":ui.view+ui.role;fx.ch=k!==lastKey;lastKey=k;$("app").classList.toggle("anim",fx.ch)}
function fxPost(){
  var calm=window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches;
  if(fx.ch&&!calm){
    document.querySelectorAll("#app .stat b,#app .kpi b").forEach(function(el){var m=el.textContent.match(/^(\d+)(%?)$/);if(!m)return;var n=+m[1],s=m[2],st=performance.now();(function f(t){var p=Math.min(1,(t-st)/900),e=1-Math.pow(1-p,3);el.textContent=Math.round(n*e)+s;if(p<1)requestAnimationFrame(f)})(st)});
    if(ui.done&&!ui.admin&&!ui.voter)confetti();
  }
  ui.fresh=null;
}
function confetti(){var c=["#036b14","#efa300","#05a5d5","#7bc043","#ffffff"],w=document.createElement("div");w.setAttribute("aria-hidden","true");w.style.cssText="position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:30";for(var i=0;i<46;i++){var s=document.createElement("i");s.style.cssText="position:absolute;top:-14px;left:"+Math.random()*100+"%;width:"+(6+Math.random()*7)+"px;height:"+(10+Math.random()*8)+"px;background:"+c[i%5]+";border-radius:2px;box-shadow:0 0 0 1px rgba(0,0,0,.08);--x:"+(Math.random()*160-80)+"px;--r:"+(Math.random()*720-360)+"deg;animation:fall "+(1.8+Math.random()*1.6)+"s "+Math.random()*.5+"s cubic-bezier(.3,.6,.4,1) both";w.appendChild(s)}document.body.appendChild(w);setTimeout(function(){w.remove()},4200)}
// Background refreshes wait while someone is typing, so the field keeps focus.
function later(){clearTimeout(t0);t0=setTimeout(function(){var a=document.activeElement;if(a&&a.matches&&a.matches("input,textarea,select")&&!ui.modal){t0=setTimeout(later,1500);return}render()},120)}

render();
refreshNow().then(function(){document.documentElement.setAttribute("data-ready","1")});
setInterval(function(){if(!document.hidden)refresh()},POLL_MS);
})();
