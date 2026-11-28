// Isolated HTTP integration; optional headless browser uses a disposable profile, never the user's desktop.
'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),cp=require('child_process'),assert=require('node:assert/strict');
const {openVault,hash}=require('../server/vault/database');
const {createResearchStore}=require('../server/research/database');
const auth=require('../server/auth'),{cases}=require('./fixtures/research');
const R=path.resolve(__dirname,'..'),T=fs.mkdtempSync(path.join(os.tmpdir(),'ame-research-e2e-')),CFG=path.join(T,'config.json');
const PORT=18864,CDP=9364,env={...process.env,AME_REMOTE_CONFIG:CFG,HOME:path.join(T,'home'),USERPROFILE:path.join(T,'home')};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));let cookie='',server,chrome,calls=0;
const api=(method,p,body,anonymous=false,origin=null)=>new Promise((resolve,reject)=>{
  const text=body?JSON.stringify(body):'',req=http.request({host:'127.0.0.1',port:PORT,path:p,method,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(text),Cookie:anonymous?'':cookie,Origin:origin||'http://127.0.0.1:'+PORT}},res=>{
    let data='';res.on('data',b=>data+=b);res.on('end',()=>{let value;try{value=JSON.parse(data);}catch{}resolve({status:res.statusCode,value,raw:data,headers:res.headers});});});req.on('error',reject);req.end(text);
});
async function until(fn){for(let i=0;i<100;i++){try{if(await fn())return;}catch{}await sleep(100);}throw Error('integration timeout');}
async function browser(project){
  const get=(url,method='GET')=>new Promise((resolve,reject)=>{const q=http.request(url,{method},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{try{resolve(JSON.parse(b));}catch(e){reject(e);}});});q.on('error',reject);q.end();});
  const exe=process.env.CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe';
  chrome=cp.spawn(exe,['--headless=new','--disable-gpu','--no-first-run','--no-proxy-server','--remote-debugging-port='+CDP,'--user-data-dir='+path.join(T,'chrome'),'about:blank'],{stdio:'ignore',windowsHide:true});
  await until(async()=>!!(await get('http://127.0.0.1:'+CDP+'/json/version')));
  const tab=await get('http://127.0.0.1:'+CDP+'/json/new?about:blank','PUT');
  const WebSocket=require('../node_modules/ws'),socket=new WebSocket(tab.webSocketDebuggerUrl);await new Promise(r=>socket.once('open',r));
  let id=0;const pending=new Map(),errors=[];
  socket.on('message',raw=>{const m=JSON.parse(raw);if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text);});
  const call=(method,params={})=>new Promise(resolve=>{const n=++id;pending.set(n,resolve);socket.send(JSON.stringify({id:n,method,params}));});
  const evaluate=async expression=>{const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.result.exceptionDetails)throw Error(JSON.stringify(r.result.exceptionDetails));return r.result.result.value;};
  try{
    await call('Runtime.enable');await call('Page.enable');await call('Network.enable');
    const [name,value]=cookie.split('=');await call('Network.setCookie',{name,value,url:'http://127.0.0.1:'+PORT+'/'});
    await call('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
    await call('Page.navigate',{url:'http://127.0.0.1:'+PORT+'/'});
    await until(()=>evaluate("!!document.getElementById('desktop')"));
    await evaluate(`(async()=>{await (await import('/js/mesh.js')).load();(await import('/js/apps/projects.js')).open(${JSON.stringify(project)});})()`);
    await until(()=>evaluate("!![...document.querySelectorAll('.pm-tab')].find(x=>x.textContent.includes('研究与计算'))"));
    await evaluate("[...document.querySelectorAll('.pm-tab')].find(x=>x.textContent.includes('研究与计算')).click()");
    await until(()=>evaluate("document.querySelector('.pr-root')?.textContent.includes('Windows 扫频')"));
    await until(()=>evaluate("document.querySelector('.rr-embedded .rd-overview')?.textContent.includes('跨会话')"));
    assert.equal(await evaluate("document.querySelectorAll('.rr-embedded .rd-card').length"),1);
    assert.equal(await evaluate("document.querySelector('.rr-embedded .rr-raw').open"),false);
    await evaluate("[...document.querySelectorAll('.rr-embedded .rd-card button')].find(b=>b.textContent==='确认目录总结').click()");
    await until(()=>evaluate("document.querySelector('.rr-embedded .rd-card .rr-badge').textContent==='已确认'"));
    await evaluate("[...document.querySelectorAll('.rr-embedded .rd-card button')].find(b=>b.textContent==='修改目录总结').click();document.querySelector('.rd-editor textarea').value='跨会话汇总后的目录工作总览';[...document.querySelectorAll('.rd-editor button')].find(b=>b.textContent==='保存总结').click()");
    await until(()=>evaluate("document.querySelector('.rr-embedded .rd-overview').textContent==='跨会话汇总后的目录工作总览'"));
    assert.equal(await evaluate("!!document.querySelector('.pr-root input[type=password]')"),false);
    await evaluate("[...document.querySelectorAll('.rr-embedded .rd-view-bar button')].find(b=>b.textContent.includes('添加目录')).click()");
    await until(()=>evaluate("!!document.querySelector('.rd-add-dlg[open]')"));
    await evaluate("{const inputs=document.querySelectorAll('.rd-add-dlg input.field');inputs[0].value='dell97';inputs[1].value='/home/dell/CEM_1/manual_branch';inputs[2].value='exp_dev';[...document.querySelectorAll('.rd-add-dlg button')].find(b=>b.textContent.includes('确认添加')).click();}");
    await until(()=>evaluate("document.querySelectorAll('.rr-embedded .rd-card').length===2"));
    await evaluate("{const cardEl=[...document.querySelectorAll('.rr-embedded .rd-card')].find(x=>x.textContent.includes('manual_branch'));[...cardEl.querySelectorAll('button')].find(b=>b.textContent.includes('删除目录')).click();}");
    await until(()=>evaluate("!!document.querySelector('.rd-del-dlg[open]')"));
    await evaluate("[...document.querySelectorAll('.rd-del-dlg button')].find(b=>b.textContent.includes('确认删除')).click()");
    await until(()=>evaluate("document.querySelectorAll('.rr-embedded .rd-card').length===1"));
    await evaluate("document.querySelector('.rr-embedded .rr-raw').open=true");
    await evaluate("const c=[...document.querySelectorAll('.rr-embedded .rr-item')].find(c=>c.querySelector('.rr-item-head b').textContent==='历史计算候选');c.querySelector('.rr-evidence').open=true;[...c.querySelectorAll('button')].find(x=>x.textContent==='查看原文').click()");
    await until(()=>evaluate("!!document.querySelector('dialog[open]')"));
    assert.ok(await evaluate("document.querySelector('dialog').textContent.includes('扫频')"));
    await evaluate("document.querySelector('dialog button').click()");
    assert.ok(await evaluate("!!document.querySelector('.clippy-root') && document.querySelector('.clippy-balloon').classList.contains('is-collapsed')"));
    await evaluate("document.querySelector('.clippy-char').click()");
    await until(()=>evaluate("!document.querySelector('.clippy-balloon').classList.contains('is-collapsed')"));
    await evaluate("document.querySelector('.clippy-char').click()");
    await until(()=>evaluate("document.querySelector('.clippy-balloon').classList.contains('is-collapsed')"));
    assert.equal(await evaluate("[...document.querySelectorAll('.pm-side button')].some(x=>x.textContent==='目录工作总结')"),false);
    const out=path.join(__dirname,'out','shots');fs.mkdirSync(out,{recursive:true});
    const shot=await call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(out,'research-pilot.png'),Buffer.from(shot.result.data,'base64'));
    await evaluate("(async()=>(await import('/js/apps/research-pilots.js')).open())()");
    await until(()=>evaluate("document.querySelector('.rr-root:not(.rr-embedded)')?.textContent.includes('历史计算候选')"));
    await evaluate("document.querySelector('.rr-root:not(.rr-embedded) .rr-raw').open=true");
    await evaluate("window.reviewRoot=()=>document.querySelector('.rr-root:not(.rr-embedded)');window.reviewCard=t=>[...reviewRoot().querySelectorAll('.rr-item')].find(c=>c.querySelector('.rr-item-head b').textContent===t);window.reviewClick=(t,b)=>[...reviewCard(t).querySelectorAll('button')].find(x=>x.textContent===b).click()");
    const initialText=await evaluate("reviewRoot().textContent");
    assert.ok(initialText.includes('CEM_PO')&&initialText.includes('G:/feko_data/CEM_PO'));
    assert.ok(!/SYNTHETIC-CONTROL-DO-NOT-SHOW|不代表|本轮范围/.test(initialText));
    await evaluate("reviewClick('历史计算候选','确认')");
    await until(()=>evaluate("!reviewCard('历史计算候选')"));
    await evaluate("reviewRoot().querySelector('.rr-main select').value='confirmed';reviewRoot().querySelector('.rr-main select').dispatchEvent(new Event('change'))");
    await until(()=>evaluate("reviewCard('历史计算候选')?.textContent.includes('已确认')"));
    await evaluate("reviewClick('历史计算候选','修改');const d=reviewRoot().querySelector('.rr-editor');d.querySelector('input').value='修正后的历史计算';d.querySelectorAll('textarea')[1].value='人工核对后的结论';d.querySelectorAll('select')[2].value='started';[...d.querySelectorAll('button')].find(b=>b.textContent==='保存修改').click()");
    await until(()=>evaluate("!!reviewCard('修正后的历史计算')&&!reviewRoot().querySelector('.rr-editor[open]')"));
    assert.ok(await evaluate("reviewCard('修正后的历史计算').textContent.includes('人工核对后的结论')"));
    await evaluate("[...reviewRoot().querySelectorAll('.rr-main>.pr-toolbar button')].find(b=>b.textContent==='刷新').click()");
    await until(()=>evaluate("!!reviewCard('修正后的历史计算')"));
    await evaluate("reviewRoot().querySelector('.rr-main select').value='pending';reviewRoot().querySelector('.rr-main select').dispatchEvent(new Event('change'))");
    await until(()=>evaluate("reviewRoot().querySelectorAll('.rr-item').length===2"));
    await evaluate("reviewRoot().querySelectorAll('.rr-item input[type=checkbox]').forEach(c=>c.click());[...reviewRoot().querySelectorAll('button')].find(b=>b.textContent.startsWith('合并选中')).click();reviewRoot().querySelector('.rr-editor input').value='合并的计算验证';[...reviewRoot().querySelectorAll('.rr-editor button')].find(b=>b.textContent==='合并').click()");
    await until(()=>evaluate("!!reviewCard('合并的计算验证')"));
    await evaluate("reviewClick('合并的计算验证','撤销上次操作')");
    await until(()=>evaluate("reviewRoot().querySelectorAll('.rr-item').length===2"));
    await evaluate("reviewClick('Windows 扫频','忽略')");
    await until(()=>evaluate("!reviewCard('Windows 扫频')"));
    await evaluate("reviewRoot().querySelector('.rr-main select').value='ignored';reviewRoot().querySelector('.rr-main select').dispatchEvent(new Event('change'))");
    await until(()=>evaluate("!!reviewCard('Windows 扫频')"));
    await evaluate("reviewClick('Windows 扫频','恢复待核对')");
    await until(()=>evaluate("!reviewCard('Windows 扫频')"));
    await evaluate("reviewRoot().querySelector('.rr-main select').value='pending';reviewRoot().querySelector('.rr-main select').dispatchEvent(new Event('change'))");
    await until(()=>evaluate("reviewRoot().querySelectorAll('.rr-item').length===2"));
    await evaluate("reviewRoot().querySelector('.rr-raw').open=false");
    const pilotShot=await call('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(out,'research-pilot-results.png'),Buffer.from(pilotShot.result.data,'base64'));
    assert.deepEqual(errors,[]);console.log('PASS directory summaries, confirm/edit, collapsed source details and review evidence actions');
  }catch(error){
    console.error('BROWSER REVIEW STATE',await evaluate("JSON.stringify({text:document.querySelector('.rr-root:not(.rr-embedded)')?.textContent,errors:"+JSON.stringify(errors)+"})"));throw error;
  }finally{socket.close();}
}

(async()=>{
  const fake=http.createServer((req,res)=>{let text='';req.on('data',b=>text+=b);req.on('end',()=>{
    calls++;const b=JSON.parse(text),events=JSON.parse(b.messages[1].content.split('事件（start 为原事件字符偏移）：\n')[1]);
    const e=events.find(e=>e.role==='user'),evidence=[{ref:e.id}];
    const item=(title,state)=>({title,objective:title,kind:'calculation',state,evidence,runs:[],findings:[],open_questions:[]});
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id:'fake',usage:{prompt_tokens:40,completion_tokens:20},choices:[{finish_reason:'stop',message:{content:JSON.stringify({work_items:[item('Windows 扫频','reported_complete'),item('dell97 网格验证','started')]})}}]}));
  });});await new Promise(r=>fake.listen(0,'127.0.0.1',r));
  try{
    cp.execFileSync(process.execPath,[R+'/server/setup.js','init'],{env:{...env,AME_USER:'u',AME_PASSWORD:'fixture-password-long'},stdio:'ignore',windowsHide:true});
    const cfg=JSON.parse(fs.readFileSync(CFG));cfg.web.port=PORT;cfg.agent={host:'127.0.0.1',port:PORT+1};cfg.summary={enabled:false};cfg.research={key:'fake-private-key',base:'http://127.0.0.1:'+fake.address().port,model:'deepseek-flash'};fs.writeFileSync(CFG,JSON.stringify(cfg));
    const v=openVault(path.join(T,'data')),raw=Buffer.from(cases[0].rows.map(x=>JSON.stringify(x)).join('\n')),key=hash('fixture');
    const b=v.begin('win',{key,path:'G:/feko_data/CEM_PO/session.jsonl',provider:'claude',session:'fixture',parent:'',kind:'native',cwd:'G:/feko_data/CEM_PO',size:raw.length,mtime:1});
    v.append('win',{key,generation:b.generation,start:0,data:raw.toString('base64'),sha256:hash(raw)});v.finish('win',{key,generation:b.generation,sha256:hash(raw)});
    const store=createResearchStore(v),d=store.importSource('pilot-cem-po',{machine:'win',key}),event=[...store.events(d.id)][0];
    const fakeKey=hash('synthetic-control');const fb=v.begin('test',{key:fakeKey,path:'/controls/source.jsonl',provider:'claude',session:'synthetic',parent:'',kind:'native',cwd:'/controls',size:raw.length,mtime:1});
    v.append('test',{key:fakeKey,generation:fb.generation,start:0,data:raw.toString('base64'),sha256:hash(raw)});v.finish('test',{key:fakeKey,generation:fb.generation,sha256:hash(raw)});
    const control=store.importSource('pilot-cem-po',{machine:'test',key:fakeKey}),controlEvent=[...store.events(control.id)][0];
    const pilotFolder=path.join(T,'data','research-pilots','first-round');fs.mkdirSync(pilotFolder,{recursive:true});
    await v.snapshot(path.join(pilotFolder,'knowledge.sqlite'));
    const visible={id:'candidate',title:'历史计算候选',objective:'核对已有研究工作',state:'reported_complete',runs:[],findings:[],open_questions:[],evidence:[{event_id:event.id,quote:event.text,start:0}]};
    fs.writeFileSync(path.join(pilotFolder,'report.json'),JSON.stringify({at:new Date().toISOString(),provider:{model:'test'},scope:'isolated test',samples:[
      {synthetic:false,name:'historical',state:'succeeded',document:d.id,work:[visible]},
      {synthetic:true,name:'control',state:'succeeded',document:control.id,work:[{...visible,title:'SYNTHETIC-CONTROL-DO-NOT-SHOW',evidence:[{event_id:controlEvent.id,quote:controlEvent.text,start:0}]}]}
    ]}));v.close();
    server=cp.spawn(process.execPath,[R+'/server/server.js'],{env,stdio:'ignore',windowsHide:true});
    await until(async()=>!!(await api('GET','/login')).status);
    assert.equal((await api('GET','/api/research?project=x',null,true)).status,401);console.log('PASS research endpoints refuse anonymous access');
    assert.equal((await api('GET','/api/research/pilots',null,true)).status,401);
    const login=await api('POST','/api/login',{user:'u',password:'fixture-password-long',code:auth.totpAt(cfg.totpSecret,Math.floor(Date.now()/30000))});cookie=String(login.headers['set-cookie']||'').split(';')[0];assert.ok(cookie);
    const registered=(await api('GET','/api/mesh/projects')).value.projects;assert.equal(registered.length,1);assert.equal(registered[0].name,'CEM_PO');
    const pilots=(await api('GET','/api/research/pilots')).value;assert.equal(pilots.items[0].count,1);
    const pilot=(await api('GET','/api/research/pilot?id=first-round')).value.item;assert.equal(pilot.samples.length,1);assert.ok(!JSON.stringify(pilot).includes('SYNTHETIC-CONTROL-DO-NOT-SHOW'));
    assert.ok((await api('GET','/api/research/pilot/evidence?id=first-round&event='+event.id)).value.item.text.includes('扫频'));
    assert.equal((await api('GET','/api/research/pilot/evidence?id=first-round&event='+controlEvent.id)).value.ok,false);
    console.log('PASS saved pilots are visible without project binding; synthetic controls and their evidence stay excluded');
    const p=registered[0].id;
    const reviewProjects=(await api('GET','/api/research/review/projects')).value.items;assert.equal(reviewProjects[0].counts.pending,1);assert.ok(reviewProjects[0].directories.some(d=>d.path==='G:/feko_data/CEM_PO'));
    const initial=(await api('GET','/api/research/review/items?project='+p)).value.items[0];
    const confirmed=(await api('POST','/api/research/review',{action:'confirm',id:initial.id,revisions:{[initial.id]:initial.revision}})).value.items[0];assert.equal(confirmed.status,'confirmed');
    assert.equal((await api('POST','/api/research/review',{action:'ignore',id:initial.id,revisions:{[initial.id]:0}})).value.ok,false);
    await api('POST','/api/research/review',{action:'undo',id:confirmed.id,revisions:{[confirmed.id]:confirmed.revision}});
    assert.equal((await api('POST','/api/research/review',{action:'confirm',id:initial.id,revisions:{[initial.id]:0}},false,'https://wrong.invalid')).status,403);
    const sources=(await api('GET','/api/research/sources?project='+p)).value;assert.equal(sources.items.length,1);
    assert.equal((await api('POST','/api/research/import',{project:p,refs:[{machine:'win',key}]},false,'https://wrong.invalid')).status,403);
    const imported=(await api('POST','/api/research/import',{project:p,refs:[{machine:'win',key}]})).value;assert.ok(imported.ok);const document=imported.item[0].id;
    assert.ok((await api('POST','/api/research/enqueue',{project:p,document})).value.ok);
    await until(async()=>{const s=(await api('GET','/api/research?project='+p)).value;return s.jobs[0]?.state==='succeeded';});
    const data=(await api('GET','/api/research?project='+p)).value;assert.equal(data.work.length,2);assert.equal(calls,1);
    assert.equal((await api('POST','/api/research/enqueue',{project:p,document})).value.item.ids.length,0);
    const hit=(await api('GET','/api/research/search?project='+p+'&q='+encodeURIComponent('扫频'))).value.items[0];assert.ok(hit);
    const folder=(await api('GET','/api/research/directories?project='+p)).value.items[0];assert.equal(folder.sessions,1);
    const folderSaved=await api('POST','/api/research/directory',{project:p,id:folder.id,revision:folder.revision,action:'save',body:{overview:'跨会话归并本目录的扫频与网格验证，保留不同目标。',work:[{title:'扫频与网格验证',description:'围绕同一目录整理计算进展。',results:['扫频完成，网格验证进行中'],outputs:[],questions:[],evidence:[{event_id:hit.id,quote:hit.text.slice(0,30)}]}],next_steps:['完成网格验证']}});assert.ok(folderSaved.value.ok,folderSaved.raw);
    assert.equal((await api('POST','/api/research/directory',{project:p,id:folder.id,revision:0,action:'confirm'})).value.ok,false);
    const evidence=(await api('GET','/api/research/evidence?project='+p+'&id='+hit.id)).value.item;assert.ok(evidence.text.includes('扫频'));assert.equal(evidence.digest,hash(raw));
    // A generation can grow by appending. The research snapshot must still download its original exact prefix.
    const growing=openVault(path.join(T,'data')),tail=Buffer.from('\n'+JSON.stringify({type:'user',message:{content:'后续新增内容'}})),all=Buffer.concat([raw,tail]);
    const next=growing.begin('win',{key,path:'G:/feko_data/CEM_PO/session.jsonl',provider:'claude',session:'fixture',parent:'',kind:'native',cwd:'G:/feko_data/CEM_PO',size:all.length,mtime:2});
    growing.append('win',{key,generation:next.generation,start:raw.length,data:tail.toString('base64'),sha256:hash(tail)});growing.finish('win',{key,generation:next.generation,sha256:hash(all)});growing.close();
    const snapshot=await api('GET','/api/research/raw?project='+p+'&id='+document);assert.equal(snapshot.raw,raw.toString());assert.equal(snapshot.headers['x-archive-sha256'],hash(raw));
    console.log('PASS authenticated import, extraction, idempotence, complete-source search and fixed-version evidence');
    const saved=(await api('POST','/api/research/config',{project:p,key:'updated-private-key',model:'deepseek-flash'})).value;assert.ok(saved.ok);assert.ok(!JSON.stringify(saved).includes('updated-private-key'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(T,'data','research-api.json'))).key,'updated-private-key');
    assert.ok(!JSON.stringify((await api('GET','/api/research?project='+p)).value).includes('updated-private-key'));console.log('PASS NAS API settings persist without exposing keys');
    if(process.argv.includes('--browser'))await browser(p);
    assert.equal(calls,1); // Viewing saved pilot results never asks the model again.
  }catch(e){console.error(e);process.exitCode=1;}
  finally{if(chrome)chrome.kill();if(server){server.kill();await new Promise(r=>server.once('exit',r));}await new Promise(r=>fake.close(r));}
})();
