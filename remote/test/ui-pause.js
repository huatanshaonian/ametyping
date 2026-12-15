// Isolated Windose + headless Chrome. Verifies 项目管理「⏸ 暂停项目」真暂停的界面：顶部按钮与确认框、项目列表徽章
// （已暂停 / 静默等待）、触发器与看门狗页的状态条与横幅、「结束静默等待」按钮，以及恢复项目。
'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),cp=require('child_process'),assert=require('assert/strict');
const WebSocket=require('ws'),R=path.resolve(__dirname,'..'),auth=require('../server/auth');
const T=fs.mkdtempSync(path.join(os.tmpdir(),'windose-pause-ui-')),CFG=path.join(T,'config.json'),PORT=18993,CDP=18994;
const OUT=process.env.AME_PAUSE_UI_OUT||path.join(__dirname,'out','shots','pause');fs.mkdirSync(OUT,{recursive:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,HOME:T,USERPROFILE:T,AME_REMOTE_CONFIG:CFG,AME_SUMMARY_TICK_MS:'600000'};
cp.execFileSync(process.execPath,[R+'/server/setup.js','init'],{env:{...env,AME_USER:'fixture',AME_PASSWORD:'fixture-long-password'},stdio:'ignore',windowsHide:true});
function request(p,opts={}){return new Promise((resolve,reject)=>{const r=http.request({host:'127.0.0.1',port:PORT,path:p,...opts},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:b}));});r.on('error',reject);r.end(opts.body);});}
function debug(p,method='GET'){return new Promise((resolve,reject)=>{const r=http.request('http://127.0.0.1:'+CDP+p,{method},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{try{resolve(JSON.parse(b));}catch(e){reject(e);}});});r.setTimeout(2000,()=>r.destroy(Error('CDP HTTP timeout')));r.on('error',reject);r.end();});}
let srv,chrome,ws;const checks=[];
const check=(name,ok)=>{assert.ok(ok,name);checks.push(name);console.log('PASS '+name);};
(async()=>{
 try{
  const cfg=JSON.parse(fs.readFileSync(CFG));cfg.web.port=PORT;cfg.summary={codexHome:T,claudeHome:T};cfg.assetsDir='D:/ametyping/app/assets';fs.writeFileSync(CFG,JSON.stringify(cfg));
  srv=cp.spawn(process.execPath,[R+'/server/server.js'],{env,stdio:'ignore',windowsHide:true});
  for(let i=0;i<100;i++){try{if((await request('/login')).status===200)break;}catch{}await sleep(100);}
  const body=JSON.stringify({user:'fixture',password:'fixture-long-password',code:auth.totpAt(cfg.totpSecret,Math.floor(Date.now()/30000))});
  const login=await request('/api/login',{method:'POST',headers:{Origin:'http://127.0.0.1:'+PORT,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},body});const cookie=String(login.headers['set-cookie']).split(';')[0];
  const post=async(p,d)=>{const b=JSON.stringify(d);return JSON.parse((await request(p,{method:'POST',headers:{Cookie:cookie,Origin:'http://127.0.0.1:'+PORT,'Content-Type':'application/json','Content-Length':Buffer.byteLength(b)},body:b})).body);};
  const projects=async()=>JSON.parse((await request('/api/mesh/projects',{headers:{Cookie:cookie}})).body||'{}').projects||[];
  const proj=(await post('/api/mesh/project',{name:'隐身飞行器气动/电磁耦合优化'})).project;
  const master=(await post('/api/mesh/node',{projectId:proj.id,machine:'huatanshaonian',sessionId:'agy:m1',role:'master',alias:'总控架构师',tool:'agy',cwd:'D:/ametyping'})).node;
  await post('/api/mesh/node',{projectId:proj.id,machine:'dell97',sessionId:'codex:w1',role:'worker',alias:'求解小队长',tool:'codex',model:'gpt-6.1-terra',cwd:'/data/cem',fromNodeId:master.id});
  const quiet=(await post('/api/mesh/project',{name:'FEKO 扫频等待中'})).project;
  await post('/api/mesh/node',{projectId:quiet.id,machine:'dell211',sessionId:'agy:m2',role:'master',alias:'扫频主控',tool:'agy',cwd:'D:/feko'});
  const qr=await post('/api/mesh/watchdog-pause',{projectId:quiet.id,paused:true,reason:'等 FEKO 扫频算完'});
  check('fixture: one active project and one Master quiet wait',Boolean(proj&&master&&qr.ok));

  chrome=cp.spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--disable-gpu','--remote-debugging-port='+CDP,'--user-data-dir='+path.join(T,'chrome'),'--no-first-run','--no-proxy-server','about:blank'],{stdio:'ignore',windowsHide:true});
  let ready=false;for(let i=0;i<30;i++){try{await debug('/json/version');ready=true;break;}catch{}await sleep(100);}assert.ok(ready,'isolated Chrome starts');
  const tab=await debug('/json/new?about:blank','PUT');ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise(r=>ws.on('open',r));
  let id=0;const pending=new Map(),errors=[];
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id);}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text);});
  const call=(method,params={})=>new Promise((r,reject)=>{const n=++id;const t=setTimeout(()=>{pending.delete(n);reject(Error('CDP timed out: '+method));},15000);pending.set(n,m=>{clearTimeout(t);r(m);});ws.send(JSON.stringify({id:n,method,params}));});
  const js=async expression=>{if(/\b(await|return)\b/.test(expression))expression='(async()=>{'+expression+'})()';const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.result.exceptionDetails)throw Error(JSON.stringify(r.result.exceptionDetails));return r.result.result.value;};
  const shot=async name=>{const f=path.join(OUT,name);fs.writeFileSync(f,Buffer.from((await call('Page.captureScreenshot',{format:'png'})).result.data,'base64'));console.log('SHOT: '+f);};
  await call('Runtime.enable');await call('Page.enable');
  await call('Network.setCookie',{name:cookie.split('=')[0],value:cookie.slice(cookie.indexOf('=')+1),url:'http://127.0.0.1:'+PORT+'/'});
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:960,deviceScaleFactor:1,mobile:false});
  await call('Page.navigate',{url:'http://127.0.0.1:'+PORT+'/'});await sleep(2500);
  const openTab=async(pid,t)=>{await js(`const p=await import('/js/apps/projects.js');p.open(${JSON.stringify(pid)},{tab:'${t}'});await new Promise(r=>setTimeout(r,500));const mx=document.querySelector('.win.top .winbtns button:nth-child(2)');if(mx&&!window.__maxed){mx.click();window.__maxed=1;}await new Promise(r=>setTimeout(r,400));window.dispatchEvent(new Event('resize'));`);await sleep(700);};
  const btnText=`[...document.querySelectorAll('button')].map(b=>b.textContent)`;
  await openTab(proj.id,'topo');

  check('toolbar offers ⏸ 暂停项目 and no longer ⏸ 暂停看门狗',await js(`const b=${btnText};return b.includes('⏸ 暂停项目')&&!b.includes('⏸ 暂停看门狗');`));
  check('project list shows 静默等待 for the Master quiet wait',await js(`return [...document.querySelectorAll('.pm-badge.paused')].some(e=>e.textContent==='静默等待');`));
  await shot('pause-01-before.png');

  await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='⏸ 暂停项目').click();`);await sleep(500);
  check('confirm box explains what the pause stops',await js(`const d=document.querySelector('.dlgmsg');return !!d&&d.textContent.includes('暂停项目')&&d.textContent.includes('收件箱')&&d.textContent.includes('不会被打断');`));
  await shot('pause-02-confirm.png');
  await js(`document.querySelector('.dlgmsg .btn.go').click();`);await sleep(1200);
  const p1=(await projects()).find(p=>p.id===proj.id)||{};
  check('server marks the project paused (hard pause + watchdog off)',p1.paused===true&&p1.watchdogPaused===true&&p1.status==='paused');
  check('toolbar switches to ▶ 恢复项目 and the list shows 已暂停',await js(`return ${btnText}.includes('▶ 恢复项目')&&[...document.querySelectorAll('.pm-badge.paused')].some(e=>e.textContent==='已暂停');`));
  await shot('pause-03-paused-topo.png');

  await openTab(proj.id,'events');
  check('events tab shows 项目：已暂停 and the hard-pause banner',await js(`return document.body.innerText.includes('项目：已暂停')&&!!document.querySelector('.pm-wd-paused-banner')&&document.querySelector('.pm-wd-paused-banner').textContent.includes('本项目已暂停');`));
  await shot('pause-04-paused-events.png');

  await openTab(quiet.id,'events');
  check('quiet-wait project: 看门狗：静默等待, 结束静默等待 button, Master banner',await js(`return document.body.innerText.includes('看门狗：静默等待')&&${btnText}.includes('▶ 结束静默等待')&&document.querySelector('.pm-wd-paused-banner').textContent.includes('静默等待中');`));
  await shot('pause-05-quiet-events.png');

  await openTab(proj.id,'topo');
  await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='▶ 恢复项目').click();`);await sleep(1200);
  const p2=(await projects()).find(p=>p.id===proj.id)||{};
  check('resume lifts the pause',p2.paused===false&&p2.watchdogPaused===false&&p2.status==='active');
  check('toolbar is back to ⏸ 暂停项目',await js(`return ${btnText}.includes('⏸ 暂停项目');`));

  // Node card with timers: rendered by the real renderNodeCard (no agent in this fixture can register one over RPC).
  await js(`const {renderNodeCard}=await import('/js/apps/proj-panels.js');const ps=(await (await fetch('/api/mesh/projects')).json()).projects;const p=ps.find(x=>x.id===${JSON.stringify(proj.id)});const w=p.nodes.find(n=>n.role==='worker');p.timers=[{id:'tmr_demo1',nodeId:w.id,dueAt:Date.now()+12*60e3,text:'回来看一下 MoM 远场单测的结果',source:'hook'},{id:'tmr_demo2',nodeId:w.id,dueAt:Date.now()+95*60e3,text:'检查 FEKO 扫频输出',source:'mesh'}];const box=document.createElement('div');box.id='timer-demo';box.style.cssText='position:fixed;left:380px;top:250px;width:560px;z-index:99999;background:var(--surface,#fff);padding:8px;border:2px solid #888';box.append(renderNodeCard(p,w,{say:()=>{},openSendDialog:()=>{}}));document.body.append(box);`);await sleep(300);
  check('node card lists each timer with its due time and a cancel button',await js(`const b=document.getElementById('timer-demo');return b.textContent.includes('定时唤醒：回来看一下 MoM')&&b.textContent.includes('还有 1 小时')&&[...b.querySelectorAll('button')].filter(x=>x.textContent==='取消定时').length===2;`));
  await shot('pause-07-node-timers.png');
  await js(`document.getElementById('timer-demo').remove();`);
  await post('/api/mesh/project-status',{projectId:proj.id,status:'paused'});await sleep(400);
  await js(`document.documentElement.dataset.theme='win98';`);await openTab(proj.id,'events');
  await shot('pause-06-paused-events-win98.png');
  check('banner and bar do not overflow horizontally',await js(`return [...document.querySelectorAll('.pm-wd-paused-banner,.pm-act-bar')].every(e=>e.scrollWidth<=e.clientWidth+1);`));
  check('browser has no uncaught exceptions',errors.length===0);
  fs.writeFileSync(path.join(OUT,'results.json'),JSON.stringify({completed:true,checks},null,2));
 }finally{ws?.close();chrome?.kill();srv?.kill();await sleep(500);try{fs.rmSync(T,{recursive:true,force:true});}catch{}}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
