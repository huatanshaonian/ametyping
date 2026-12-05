// Isolated Windose + headless Chrome. Verifies AI 与额度 › 模型路由 › 并发上限 (ai-hub.js concurrency caps editor):
// defaults shown (claude project cap 2, agy global soft 10), adding a harness+model rule, saving to mesh-config.json.
'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),cp=require('child_process'),assert=require('assert/strict');
const WebSocket=require('ws'),R=path.resolve(__dirname,'..'),auth=require('../server/auth');
const T=fs.mkdtempSync(path.join(os.tmpdir(),'windose-caps-ui-')),CFG=path.join(T,'config.json'),PORT=18973,CDP=18974;
const OUT=process.env.AME_CAPS_UI_OUT||path.join(__dirname,'out','shots','mesh-caps');fs.mkdirSync(OUT,{recursive:true});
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
  const headers={Cookie:cookie};
  const cfg0=JSON.parse((await request('/api/mesh/config',{headers})).body);
  check('GET /api/mesh/config returns resolved default caps',JSON.stringify(cfg0.concurrencyCaps.map(r=>[r.harness,r.model,r.projectMax,r.globalSoft]))===JSON.stringify([['claude','',2,0],['agy','',0,10]]));
  chrome=cp.spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--disable-gpu','--remote-debugging-port='+CDP,'--user-data-dir='+path.join(T,'chrome'),'--no-first-run','--no-proxy-server','about:blank'],{stdio:'ignore',windowsHide:true});
  let ready=false;for(let i=0;i<30;i++){try{await debug('/json/version');ready=true;break;}catch{}await sleep(100);}assert.ok(ready,'isolated Chrome starts');
  const tab=await debug('/json/new?about:blank','PUT');ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise(r=>ws.on('open',r));
  let id=0;const pending=new Map(),errors=[];
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id);}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text);});
  const call=(method,params={})=>new Promise((r,reject)=>{const n=++id;const t=setTimeout(()=>{pending.delete(n);reject(Error('CDP timed out: '+method));},10000);pending.set(n,m=>{clearTimeout(t);r(m);});ws.send(JSON.stringify({id:n,method,params}));});
  const js=async expression=>{if(expression.includes('await '))expression='(async()=>{'+expression+'})()';const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.result.exceptionDetails)throw Error(JSON.stringify(r.result.exceptionDetails));return r.result.result.value;};
  const shot=async name=>fs.writeFileSync(path.join(OUT,name),Buffer.from((await call('Page.captureScreenshot',{format:'png'})).result.data,'base64'));
  await call('Runtime.enable');await call('Page.enable');
  await call('Network.setCookie',{name:cookie.split('=')[0],value:cookie.slice(cookie.indexOf('=')+1),url:'http://127.0.0.1:'+PORT+'/'});
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:960,deviceScaleFactor:1,mobile:false});
  await call('Page.navigate',{url:'http://127.0.0.1:'+PORT+'/#magpie'});await sleep(1800);
  await js("[...document.querySelectorAll('.ai-hub > .skp-tabs .skp-tab')].find(b=>b.dataset.tab==='models').click()");await sleep(900);
  await js("document.querySelector('.skp-caps').scrollIntoView({block:'start'})");await sleep(150);
  check('caps card lists the two default rules',await js("document.querySelectorAll('.skp-caps tbody tr').length===2 && document.querySelector('.skp-caps tbody tr select').value==='claude' && document.querySelector('.skp-caps tbody tr select:not(:first-child), .skp-caps tbody tr td:nth-child(2) select').value===''"));
  check('old single Claude-cap input is gone',await js("![...document.querySelectorAll('.skp-toolbar small')].some(e=>e.textContent.includes('Claude 上限'))"));
  await shot('caps-default.png');
  await js("[...document.querySelectorAll('.skp-caps button')].find(b=>b.textContent.includes('添加规则')).click()");await sleep(100);
  await js("{const tr=[...document.querySelectorAll('.skp-caps tbody tr')].pop();const sm=tr.querySelector('td:nth-child(2) select');window.capModelOpts=[...sm.options].map(o=>o.textContent);sm.value='gpt-6.2-terra';sm.dispatchEvent(new Event('change'));const ins=tr.querySelectorAll('input');const set=(el,v)=>{el.value=v;el.dispatchEvent(new Event('input'))};set(ins[0],'1');set(ins[1],'3')}");
  check('codex model dropdown offers 全部模型, pool models and 自定义',await js("window.capModelOpts[0]==='全部模型' && window.capModelOpts.includes('gpt-6.2-terra') && window.capModelOpts.includes('gpt-6.2-sol') && window.capModelOpts.at(-1)==='自定义…' && !window.capModelOpts.includes('opus')"));
  await shot('caps-edited.png');
  await js("[...document.querySelectorAll('.skp-caps button')].find(b=>b.textContent.includes('保存并发上限')).click()");await sleep(600);
  const cfg1=JSON.parse((await request('/api/mesh/config',{headers})).body);
  check('saved rule persists in mesh config',cfg1.concurrencyCaps.length===3&&cfg1.concurrencyCaps.some(r=>r.harness==='codex'&&r.model==='gpt-6.2-terra'&&r.projectMax===1&&r.globalSoft===3));
  check('save button no longer dirty and message shown',await js("[...document.querySelectorAll('.skp-caps button')].some(b=>b.textContent==='保存并发上限') && document.querySelector('.skp-pools .skp-msg').textContent.includes('3 条')"));
  await shot('caps-saved.png');
  await js("[...document.querySelectorAll('.skp-caps button')].find(b=>b.textContent.includes('添加规则')).click()");
  await js("{const tr=[...document.querySelectorAll('.skp-caps tbody tr')].pop();const i=tr.querySelector('select');i.value='claude';i.dispatchEvent(new Event('change'))}");
  await js("[...document.querySelectorAll('.skp-caps button')].find(b=>b.textContent.includes('保存并发上限')).click()");await sleep(300);
  check('duplicate rule is rejected before saving',await js("document.querySelector('.skp-pools .skp-msg').classList.contains('bad')"));
  await shot('caps-duplicate.png');
  await js("document.documentElement.dataset.theme='win98'");await sleep(150);await shot('caps-win98.png');
  check('caps table does not overflow its card',await js("[...document.querySelectorAll('.skp-caps .skp-card')].every(e=>e.scrollWidth<=e.clientWidth+1)"));
  check('browser has no uncaught exceptions',errors.length===0);
  fs.writeFileSync(path.join(OUT,'results.json'),JSON.stringify({completed:true,checks},null,2));
 }finally{ws?.close();chrome?.kill();srv?.kill();await sleep(500);try{fs.rmSync(T,{recursive:true,force:true});}catch{}}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
