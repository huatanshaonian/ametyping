// Isolated Windose + fake Magpie gateway + headless Chrome. Verifies Clippy multi-turn conversations:
// follow-up context, turn trail, persistence across reload, history list, new chat, reopen and delete.
'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),cp=require('child_process'),assert=require('assert/strict');
const WebSocket=require('ws'),R=path.resolve(__dirname,'..'),auth=require('../server/auth');
const T=fs.mkdtempSync(path.join(os.tmpdir(),'windose-clippy-chat-ui-')),CFG=path.join(T,'config.json'),PORT=18981,CDP=18982;
const OUT=process.env.AME_CLIPPY_UI_OUT||path.join(__dirname,'out','shots','clippy-chat');fs.mkdirSync(OUT,{recursive:true});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env,HOME:T,USERPROFILE:T,AME_REMOTE_CONFIG:CFG,AME_SUMMARY_TICK_MS:'600000'};
cp.execFileSync(process.execPath,[R+'/server/setup.js','init'],{env:{...env,AME_USER:'fixture',AME_PASSWORD:'fixture-long-password'},stdio:'ignore',windowsHide:true});

// Fake gateway: answers Clippy's JSON schema and records whether each prompt carried earlier turns.
const prompts=[];
const gateway=http.createServer((req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'antigravity/gemini-4-hydrogen',magpie_label:'Gemini fixture'}]}));
  if(req.url==='/v1/chat/completions'&&req.method==='POST'){
    let b='';req.on('data',c=>b+=c);req.on('end',()=>{
      const body=JSON.parse(b),prompt=body.messages.map(m=>typeof m.content==='string'?m.content:m.content.map(c=>c.text||'').join('')).join('\n');
      prompts.push(prompt);
      const q=(prompt.split('用户当前问题：').pop()||'').trim();
      const ctx=prompt.includes('最近对话上下文'),follow=prompt.includes('当前问题是对上一轮的追问');
      const out={mood:'explain',headline:`第${prompts.length}问：${q.slice(0,14)}`,
        answer:`${ctx?'已带上文':'无上文'}${follow?'，识别为追问':''}。这是固定的测试回答，用于检查会话持久化与多轮上下文。`,
        key_results:prompts.length===1?['MoM 残差 1e-4（第 37 次迭代）']:[],locations:[],evidence_refs:[],paper_refs:[],item_refs:[],
        actions:prompts.length===1?[{kind:'add_todo',title:'复核残差',text:'复核 dell97 MoM 残差',project:'',due:''}]:[],follow_ups:[]};
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(out)}}]}));
    });return;
  }
  res.writeHead(404);res.end('{}');
});
function request(p,opts={}){return new Promise((resolve,reject)=>{const r=http.request({host:'127.0.0.1',port:PORT,path:p,...opts},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:b}));});r.on('error',reject);r.end(opts.body);});}
function debug(p,method='GET'){return new Promise((resolve,reject)=>{const r=http.request('http://127.0.0.1:'+CDP+p,{method},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{try{resolve(JSON.parse(b));}catch(e){reject(e);}});});r.setTimeout(2000,()=>r.destroy(Error('CDP HTTP timeout')));r.on('error',reject);r.end();});}
let srv,chrome,ws;const checks=[];
const check=(name,ok,extra)=>{if(!ok&&extra!==undefined)console.log('DETAIL',JSON.stringify(extra).slice(0,1500));assert.ok(ok,name);checks.push(name);console.log('PASS '+name);};
(async()=>{
 try{
  await new Promise(r=>gateway.listen(0,'127.0.0.1',r));
  const cfg=JSON.parse(fs.readFileSync(CFG));cfg.web.port=PORT;cfg.summary={codexHome:T,claudeHome:T};cfg.assetsDir='D:/ametyping/app/assets';cfg.magpie={baseURL:'http://127.0.0.1:'+gateway.address().port+'/v1'};fs.writeFileSync(CFG,JSON.stringify(cfg));
  srv=cp.spawn(process.execPath,[R+'/server/server.js'],{env,stdio:'ignore',windowsHide:true});
  for(let i=0;i<100;i++){try{if((await request('/login')).status===200)break;}catch{}await sleep(100);}
  check('conversation API rejects anonymous clients',(await request('/api/research/assistant/conversations')).status===401);
  const body=JSON.stringify({user:'fixture',password:'fixture-long-password',code:auth.totpAt(cfg.totpSecret,Math.floor(Date.now()/30000))});
  const login=await request('/api/login',{method:'POST',headers:{Origin:'http://127.0.0.1:'+PORT,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},body});const cookie=String(login.headers['set-cookie']).split(';')[0];
  chrome=cp.spawn('C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--disable-gpu','--remote-debugging-port='+CDP,'--user-data-dir='+path.join(T,'chrome'),'--no-first-run','--no-proxy-server','about:blank'],{stdio:'ignore',windowsHide:true});
  let ready=false;for(let i=0;i<30;i++){try{await debug('/json/version');ready=true;break;}catch{}await sleep(100);}assert.ok(ready,'isolated Chrome starts');
  const tab=await debug('/json/new?about:blank','PUT');ws=new WebSocket(tab.webSocketDebuggerUrl);await new Promise(r=>ws.on('open',r));
  let id=0;const pending=new Map(),errors=[];
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.id){pending.get(m.id)?.(m);pending.delete(m.id);}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);});
  const call=(method,params={})=>new Promise((r,reject)=>{const n=++id;const t=setTimeout(()=>{pending.delete(n);reject(Error('CDP timed out: '+method));},15000);pending.set(n,m=>{clearTimeout(t);r(m);});ws.send(JSON.stringify({id:n,method,params}));});
  const js=async expression=>{if(expression.includes('await '))expression='(async()=>{'+expression+'})()';const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.result.exceptionDetails)throw Error(JSON.stringify(r.result.exceptionDetails));return r.result.result.value;};
  // Crop to the Clippy balloon so the shots are readable.
  const shot=async name=>{
    const rect=await js("(()=>{const r=document.querySelector('.clippy-root').getBoundingClientRect();return {x:Math.max(0,r.left-16),y:Math.max(0,r.top-16),width:r.width+32,height:r.height+32};})()");
    fs.writeFileSync(path.join(OUT,name),Buffer.from((await call('Page.captureScreenshot',{format:'png',clip:{...rect,scale:1}})).result.data,'base64'));
  };
  const until=async(expr,ms=8000)=>{for(let t=0;t<ms;t+=100){if(await js(expr))return true;await sleep(100);}return false;};
  const ask=async q=>{await js(`document.querySelector('.clippy-input').value=${JSON.stringify(q)};document.querySelector('.clippy-send').click()`);return until("!!document.querySelector('.clippy-headline') && !document.querySelector('.clippy-send').disabled");};
  await call('Runtime.enable');await call('Network.enable');await call('Page.enable');
  await call('Network.setCookie',{name:cookie.split('=')[0],value:cookie.slice(cookie.indexOf('=')+1),url:'http://127.0.0.1:'+PORT+'/'});
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:960,deviceScaleFactor:1,mobile:false});
  await call('Page.navigate',{url:'http://127.0.0.1:'+PORT+'/'});await sleep(1800);
  check('desktop Clippy mounts',await until("!!document.querySelector('.clippy-char')"));
  await js("document.querySelector('.clippy-char').click()");
  check('balloon opens on a fresh browser with the welcome page and new top-bar buttons',await until("!document.querySelector('.clippy-balloon').classList.contains('is-collapsed') && !!document.querySelector('.clippy-greet') && [...document.querySelectorAll('.clippy-head-btn')].some(b=>b.title.startsWith('新聊天')) && [...document.querySelectorAll('.clippy-head-btn')].some(b=>b.title.startsWith('历史会话'))"));
  await shot('01-welcome-empty.png');

  check('first question answered',await ask('dell97 上 MoM 求解器的迭代残差是多少？'));
  check('first turn has no prior context and shows its action card',prompts.length===1&&!prompts[0].includes('最近对话上下文')&&await js("document.querySelectorAll('.clippy-action-card, .clippy-act-card, [class*=action]').length>0"),await js("document.querySelector('.clippy-body').innerText"));
  check('second question answered',await ask('那 dell211 呢？'));
  check('follow-up prompt carries turn 1 and is recognised as a follow-up',prompts[1].includes('dell97 上 MoM 求解器的迭代残差')&&prompts[1].includes('当前问题是对上一轮的追问'));
  check('third question answered',await ask('把两台机器的耗时也对比一下，并说明 GPU 型号差异带来的影响'));
  check('answer view shows a 3-row trail with the newest active and a turn label',await js("document.querySelectorAll('.clippy-trail-row').length===3 && document.querySelectorAll('.clippy-trail-row')[2].classList.contains('is-active') && document.querySelector('.clippy-q-echo').innerText.includes('第 3 轮')"));
  await shot('02-answer-trail.png');
  await js("document.querySelectorAll('.clippy-trail-row')[0].click()");await sleep(150);
  check('clicking a trail row shows that earlier turn',await js("document.querySelector('.clippy-headline').innerText.startsWith('第1问') && document.querySelectorAll('.clippy-trail-row')[0].classList.contains('is-active')"));
  await shot('03-trail-earlier-turn.png');
  const convId=await js("localStorage.getItem('ame.clippy.conversation')");
  check('active conversation id remembered in this browser',/^c[a-z0-9]{8,40}$/.test(convId||''));

  // Reload: conversation restores from the server.
  await call('Page.navigate',{url:'http://127.0.0.1:'+PORT+'/'});await sleep(1800);
  await until("!!document.querySelector('.clippy-char')");await js("document.querySelector('.clippy-char').click()");
  check('after reload the balloon reopens on the latest answer with the full trail',await until("document.querySelectorAll('.clippy-trail-row').length===3 && document.querySelector('.clippy-headline')?.innerText.startsWith('第3问')"),await js("document.querySelector('.clippy-body')?.innerText"));
  await js("document.querySelectorAll('.clippy-trail-row')[0].click()");await sleep(150);
  check('restored turn hides its old action card and explains why',await js("document.querySelector('.clippy-body').innerText.includes('历史动作预览卡')"));
  await shot('04-restored-turn1-actions-hidden.png');
  await js("document.querySelectorAll('.clippy-trail-row')[2].click()");await sleep(100);
  check('fourth question after reload continues the same conversation',await ask('它的显存占用呢'));
  check('server rebuilt history: prompt 4 contains turns from before the reload',prompts[3].includes('dell211')&&prompts[3].includes('当前问题是对上一轮的追问'));
  check('still the same conversation id',(await js("localStorage.getItem('ame.clippy.conversation')"))===convId);

  // New chat.
  await js("[...document.querySelectorAll('.clippy-head-btn')].find(b=>b.title.startsWith('新聊天')).click()");await sleep(150);
  check('new chat returns to welcome and forgets the active id',await js("!!document.querySelector('.clippy-greet') && !document.querySelector('.clippy-conv-strip') && localStorage.getItem('ame.clippy.conversation')===null"));
  check('question in new chat has no earlier context',await ask('文献库里 PO 阴影边界有哪些误差指标？')&&!prompts[4].includes('最近对话上下文'));
  const conv2=await js("localStorage.getItem('ame.clippy.conversation')");
  check('new chat got a different conversation id',conv2&&conv2!==convId);
  await js("document.querySelector('.clippy-back-btn').click()");await sleep(100);
  check('welcome page shows the current-conversation strip',await js("document.querySelector('.clippy-conv-strip')?.innerText.includes('1 轮')"));
  await shot('05-welcome-strip.png');

  // History list via slash command.
  await js("document.querySelector('.clippy-input').value='/history';document.querySelector('.clippy-send').click()");
  check('/history lists both conversations, newest first, current marked',await until("document.querySelectorAll('.clippy-hist-row').length===2") && await js("(()=>{const r=document.querySelectorAll('.clippy-hist-row');return r[0].classList.contains('is-current') && r[1].innerText.includes('4 轮') && r[1].innerText.includes('dell97')})()"));
  await shot('06-history.png');
  await js("document.querySelectorAll('.clippy-hist-open')[1].click()");
  check('opening the older conversation restores its 4 turns',await until("document.querySelectorAll('.clippy-trail-row').length===4") && (await js("localStorage.getItem('ame.clippy.conversation')"))===convId);
  await js("document.querySelector('.clippy-input').value='/history';document.querySelector('.clippy-send').click()");
  await until("document.querySelectorAll('.clippy-hist-row').length===2");
  await js("window.confirm=()=>true;document.querySelectorAll('.clippy-hist-del')[0].click()");
  check('deleting a conversation removes it from the list',await until("document.querySelectorAll('.clippy-hist-row').length===1"));
  const listed=JSON.parse((await request('/api/research/assistant/conversations',{headers:{Cookie:cookie}})).body);
  check('server list agrees after delete',listed.ok&&listed.items.length===1);

  // Themes and narrow screens.
  await js("document.querySelectorAll('.clippy-hist-open')[0].click()");await until("document.querySelectorAll('.clippy-trail-row').length>=2");
  await js("document.documentElement.dataset.shade='night'");await sleep(150);await shot('07-trail-night.png');
  await js("delete document.documentElement.dataset.shade;document.documentElement.dataset.theme='win98'");await sleep(150);await shot('08-trail-win98.png');
  await js("delete document.documentElement.dataset.theme");
  check('trail rows do not overflow the balloon',await js("[...document.querySelectorAll('.clippy-trail-row')].every(e=>e.getBoundingClientRect().right<=document.querySelector('.clippy-balloon').getBoundingClientRect().right+1)"));
  check('browser has no uncaught exceptions',errors.length===0,errors);
  fs.writeFileSync(path.join(OUT,'results.json'),JSON.stringify({completed:true,checks,modelRequests:prompts.length},null,2));
  console.log('shots in '+OUT);
 }finally{ws?.close();chrome?.kill();srv?.kill();gateway.closeAllConnections();gateway.close();await sleep(500);try{fs.rmSync(T,{recursive:true,force:true});}catch{}}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
