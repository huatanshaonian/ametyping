// Isolated Windose + headless Chrome. Verifies 项目管理 › 节点卡片的「交接…」/「交接主控…」按钮与交接对话框：
// worker 对话框（模型池默认继承、摘要与关终端勾选）、master 对话框（flagship 默认、无关终端选项、主控提示），
// 以及提交后经 HTTP（_origin=ui）走到服务端交接引擎并回显结果。
'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),cp=require('child_process'),assert=require('assert/strict');
const WebSocket=require('ws'),R=path.resolve(__dirname,'..'),auth=require('../server/auth');
const T=fs.mkdtempSync(path.join(os.tmpdir(),'windose-handoff-ui-')),CFG=path.join(T,'config.json'),PORT=18983,CDP=18984;
const OUT=process.env.AME_HANDOFF_UI_OUT||path.join(__dirname,'out','shots','handoff');fs.mkdirSync(OUT,{recursive:true});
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
  const proj=(await post('/api/mesh/project',{name:'隐身飞行器气动/电磁耦合优化'})).project;
  const master=(await post('/api/mesh/node',{projectId:proj.id,machine:'huatanshaonian',sessionId:'agy:m1',role:'master',alias:'总控架构师',tool:'agy',cwd:'D:/ametyping'})).node;
  const worker=(await post('/api/mesh/node',{projectId:proj.id,machine:'dell97',sessionId:'codex:w1',role:'worker',alias:'求解小队长',tool:'codex',model:'gpt-6.1-terra',pool:'heavy-reasoner',cwd:'/data/cem',goal:'补完 MoM 远场单测',fromNodeId:master.id})).node;
  check('fixture project has a master and a worker',Boolean(proj&&master&&worker));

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
  await js(`const p=await import('/js/apps/projects.js');p.open(${JSON.stringify(proj.id)},{tab:'topo'});await new Promise(r=>setTimeout(r,500));const mx=document.querySelector('.win.top .winbtns button:nth-child(2)');if(mx)mx.click();await new Promise(r=>setTimeout(r,400));window.dispatchEvent(new Event('resize'));`);
  await sleep(900);

  const btnOf=(role)=>`[...document.querySelectorAll('.pm-node.role-${role} .pm-node-btns button')]`;
  check('worker card shows 交接… next to 归档退役',await js(`const b=${btnOf('worker')}.map(x=>x.textContent);return b.includes('交接…')&&b.indexOf('交接…')<b.indexOf('归档退役');`));
  check('master card shows 交接主控… and still no 归档退役',await js(`const b=${btnOf('master')}.map(x=>x.textContent);return b.includes('交接主控…')&&!b.includes('归档退役');`));
  check('node buttons wrap inside the card (no horizontal overflow)',await js(`return [...document.querySelectorAll('.pm-node')].every(e=>e.scrollWidth<=e.clientWidth+1);`));
  await js(`document.querySelector('.pm-node.role-worker').scrollIntoView({block:'center'});`);await sleep(200);
  await shot('handoff-01-cards.png');

  await js(`${btnOf('worker')}.find(x=>x.textContent==='交接…').click();`);await sleep(700);
  check('worker dialog opens with title, inherited pool, summary + close-terminal checked',await js(`const d=document.querySelector('.dlg .dlgbox');if(!d)return false;const sel=d.querySelector('select');const chks=[...d.querySelectorAll('input[type=checkbox]')];return d.querySelector('.dlgt').textContent.includes('交接节点「求解小队长」')&&sel.value==='heavy-reasoner'&&chks.length===2&&chks.every(c=>c.checked)&&d.textContent.includes('生成前任会话摘要');`));
  await js(`document.querySelector('.dlg textarea').value='从 #3 的断点继续，远场积分别再用旧的高斯阶数';`);
  await shot('handoff-02-worker-dialog.png');
  await js(`document.querySelector('.dlg .dlgx').click();`);await sleep(200);

  await js(`${btnOf('master')}.find(x=>x.textContent==='交接主控…').click();`);await sleep(700);
  check('master dialog defaults to flagship, has no close-terminal option, and warns the old session is kept',await js(`const d=document.querySelector('.dlg .dlgbox');const sel=d.querySelector('select');return d.querySelector('.dlgt').textContent.includes('交接主控「总控架构师」')&&sel.value==='flagship'&&d.querySelectorAll('input[type=checkbox]').length===1&&d.textContent.includes('原主控会话不会被关闭')&&d.querySelector('.btn.go').textContent==='交接主控';`));
  await shot('handoff-03-master-dialog.png');

  // Submit: both machines are offline in this isolated server, so the engine runs (UI origin accepted) and reports a launch failure.
  await js(`document.querySelector('.dlg .btn.go').click();`);await sleep(2500);
  const state=JSON.parse((await request('/api/mesh/projects',{headers:{Cookie:cookie}})).body||'{}');
  const p1=(state.projects||[]).find(x=>x.id===proj.id)||{};
  check('UI-origin master handoff reached the engine (no 安全保护 refusal) and left the original master in place after launch failure',
    await js(`return document.body.innerText.includes('交接')&&!document.body.innerText.includes('安全保护');`) && (p1.nodes||[]).filter(n=>n.role==='master'&&!n.archived).length===1);
  await shot('handoff-04-master-submitted.png');

  await js(`document.documentElement.dataset.theme='win98';`);await sleep(200);
  await js(`${btnOf('worker')}.find(x=>x.textContent==='交接…').click();`);await sleep(700);
  await shot('handoff-05-worker-dialog-win98.png');
  check('dialog does not overflow horizontally',await js(`const d=document.querySelector('.dlg .dlgbox');return d.scrollWidth<=d.clientWidth+1;`));
  check('browser has no uncaught exceptions',errors.length===0);
  fs.writeFileSync(path.join(OUT,'results.json'),JSON.stringify({completed:true,checks},null,2));
 }finally{ws?.close();chrome?.kill();srv?.kill();await sleep(500);try{fs.rmSync(T,{recursive:true,force:true});}catch{}}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
