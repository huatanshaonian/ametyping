'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),http=require('http');
const {openVault}=require('../server/vault/database'),{createMemory}=require('../server/vault/memory'),{createReview}=require('../server/vault/review'),{createAsk}=require('../server/ai/ask');
function fixture(ask){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ame-memory-review-')),vault=openVault(dir),memory=createMemory(vault);
  const review=createReview({vault,memory,ask,machines:()=>['box'],model:()=>({model:'fixture',provider:'claude'})});
  return {dir,vault,memory,review,close(){review.close();vault.close();fs.rmSync(dir,{recursive:true,force:true});}};}
const row=body=>({scope:'global',owner:'',name:'original',body});
const op=(action,target,name,body)=>({action,target,scope:'global',owner:'',name,body});
const group=operations=>({title:'拆分原文',reason:'一事一条',category:'split',operations});
async function ready(review,id){for(let i=0;i<100;i++){const r=review.read(id);if(r.status!=='running')return r;await new Promise(r=>setTimeout(r,5));}throw Error('timeout');}
test('alignment detects exact cross-scope duplicates, retains full evidence and does not change memory',()=>{
  const f=fixture();try{
    const a=f.memory.save(row('中文规则 🌈')),b=f.memory.save({scope:'machine',owner:'box',name:'机器',body:'中文规则  🌈'});
    const r=f.review.alignment([{kind:'memory',id:a.id},{kind:'memory',id:b.id}]);
    assert.equal(r.pairs.length,1);assert.equal(r.pairs[0].kind,'identical');assert.equal(r.pairs[0].sameScope,false);assert.equal(f.memory.history(a.id).length,1);
    assert.throws(()=>f.review.alignment([{kind:'memory',id:a.id,revision:0}]),/版本已更新/);
  }finally{f.close();}
});
test('AI produces a proposal only; selected split group applies atomically with edits and provenance',async()=>{
  let sent;
  const f=fixture(async(...args)=>{sent=args;return {summary:'拆分建议',groups:[group([op('create','','条目一','第一条'),op('create','','条目二','第二条'),op('disable','item1','original','原文')]),group([op('create','','未选择','不应用')])]};});
  try{
    const a=f.memory.save(row('原文')),secret=f.memory.save({scope:'machine',owner:'box',name:'private',body:'UNSELECTED-MEMORY'});
    const started=f.review.start({refs:[{kind:'memory',id:a.id}],instruction:'逐条拆分',apiOnly:true});
    assert.equal((await ready(f.review,started.id)).status,'ready');assert.equal(f.memory.list().length,2);
    assert.equal(sent[2],'memory');assert.equal(sent[3].apiOnly,true);assert.ok(!sent[0].includes(secret.body));
    const applied=f.review.apply({id:started.id,groups:[0],edits:[{group:0,operation:0,body:'审阅后的第一条'}]});
    assert.equal(applied.changed.length,3);assert.equal(f.memory.list().find(x=>x.id===a.id).enabled,0);
    assert.equal(f.memory.list().find(x=>x.name==='条目一').body,'审阅后的第一条');assert.ok(!f.memory.list().some(x=>x.name==='未选择'));
    const r=f.review.read(started.id);assert.deepEqual(r.appliedGroups,[0]);assert.equal(r.result.groups[0].operations[0].body,'审阅后的第一条');
    assert.equal(f.memory.history(a.id).length,2);assert.throws(()=>f.review.apply({id:started.id,groups:[0]}),/已处理/);
  }finally{f.close();}
});
test('stale memory and observed source both block application; no silent rebase',()=>{
  const f=fixture();try{
    const a=f.memory.save(row('old')),ref={kind:'memory',id:a.id};
    const draft=f.review.manual({refs:[ref],groups:[group([op('update','item1','original','merged')])]});
    f.memory.save({...a,body:'newer'});assert.throws(()=>f.review.apply({id:draft.id,groups:[0]}),/已有更新/);
    const s={path:'/memory.md',scope:'machine',owner:'box',provider:'claude',body:'source old'};f.memory.observe('box',{items:[s]});
    const draft2=f.review.manual({refs:[{kind:'observed',machine:'box',path:s.path}],groups:[group([op('create','','new','new')])]});
    f.memory.observe('box',{items:[{...s,body:'source changed'}]});assert.throws(()=>f.review.apply({id:draft2.id,groups:[0]}),/来源文件已有更新/);
  }finally{f.close();}
});
test('one invalid change rolls back creates, revisions, publication version and apply status',()=>{
  const f=fixture();try{
    const a=f.memory.save(row('original'));
    const draft=f.review.manual({refs:[{kind:'memory',id:a.id}],groups:[group([op('create','','created-first','new'),op('create','','original','duplicate')])]});
    const version=f.vault.db.prepare("SELECT value FROM vault_meta WHERE key='memory_version'").get().value;
    assert.throws(()=>f.review.apply({id:draft.id,groups:[0]}),/同名记忆/);
    assert.equal(f.memory.list().length,1);assert.equal(f.memory.history(a.id).length,1);assert.equal(f.review.read(draft.id).status,'ready');
    assert.equal(f.vault.db.prepare("SELECT value FROM vault_meta WHERE key='memory_version'").get().value,version);
  }finally{f.close();}
});
test('unselected targets, invented owners and managed markers never become applicable proposals',async()=>{
  const f=fixture(async()=>({summary:'bad',groups:[group([op('disable','unselected','bad','bad')])]}));try{
    const a=f.memory.save(row('original')),refs=[{kind:'memory',id:a.id}];
    const r=await ready(f.review,f.review.start({refs}).id);assert.equal(r.status,'failed');assert.match(r.error,/所选/);
    assert.throws(()=>f.review.manual({refs,groups:[group([{...op('create','','new','body'),scope:'machine',owner:'invented'}])]}),/未知/);
    assert.throws(()=>f.review.manual({refs,groups:[group([op('create','','new','<!-- ametyping-memory:start -->')])]}),/正文/);
    assert.equal(f.memory.list().length,1);
  }finally{f.close();}
});
test('API-only calls use HTTP with base-path preservation and never invoke a CLI on failure',async()=>{
  const requests=[];let fail=false,compat=false;
  const server=http.createServer((req,res)=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{
    requests.push({path:req.url,key:req.headers['x-api-key'],body:JSON.parse(b)});
    if(fail){res.writeHead(503);return res.end('{"error":{"message":"fixture API unavailable"}}');}
    if(compat&&JSON.parse(b).output_config){res.writeHead(400);return res.end('{"error":{"message":"output_config unsupported parameter"}}');}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('event: content_block_delta\ndata: '+JSON.stringify({delta:{type:'text_delta',text:'{"summary":"ok","groups":[]}'}})+'\n\nevent: message_delta\ndata: {"delta":{"stop_reason":"end_turn"}}\n\n');
  });});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  const schema={type:'object',properties:{summary:{type:'string'},groups:{type:'array',items:{type:'string'}}},required:['summary','groups']};
  const cli={bin:'CLI-MUST-NOT-RUN',timeoutMs:2000};
  try{
    const a=createAsk({codex:cli,claude:cli,api:{key:()=> 'fixture-key',base:base+'/prefix',timeoutMs:2000},pick:()=>({provider:'claude',model:'fixture'})});
    assert.equal((await a.ask('fixture',schema,'memory',{apiOnly:true})).summary,'ok');assert.equal(requests[0].path,'/prefix/v1/messages');
    fail=true;await assert.rejects(a.ask('fixture',schema,'memory',{apiOnly:true}),/fixture API unavailable/);assert.equal(a.state().length,0);
    const noKey=createAsk({codex:cli,claude:cli,api:{key:()=>''},pick:()=>({provider:'claude',model:'fixture'})});
    await assert.rejects(noKey.ask('fixture',schema,'memory',{apiOnly:true}),/没有配置/);
    fail=false;
    const alias=createAsk({codex:cli,claude:cli,egress:{pick:()=>{throw Error('direct entry must not use inherited proxy');}},
      claudeApis:{resolve:()=>({proxy:'direct',settings:{env:{ANTHROPIC_BASE_URL:base+'/anthropic',ANTHROPIC_AUTH_TOKEN:'alias-key'}}})},
      pick:()=>({provider:'claude',api:'deepseek',model:'deepseek-flash[1m]'})});
    await alias.ask('fixture',schema,'memory',{apiOnly:true});assert.equal(requests.at(-1).path,'/anthropic/v1/messages');assert.equal(requests.at(-1).key,'alias-key');
    assert.equal(requests.at(-1).body.model,'deepseek-flash[1m]');
    compat=true;await alias.ask('fixture',schema,'memory',{apiOnly:true});assert.equal(requests.at(-1).body.output_config,undefined);assert.match(requests.at(-1).body.system,/JSON Schema/);
  }finally{await new Promise(r=>server.close(r));}
});
test('incremental autoReview auto-publishes safe factual creates, holds conflicts for manual review, and skips unchanged sources with zero LLM calls',async()=>{
  let llmCalls=0;
  const f=fixture(async()=>{
    llmCalls++;
    return {
      summary:'增量自动审阅结果',
      groups:[
        {title:'新增个人偏好',reason:'明确无争议的事实与偏好',category:'rewrite',operations:[{action:'create',target:'',scope:'global',owner:'',name:'画图字体偏好',body:'使用 Microsoft YaHei'}]},
        {title:'路径矛盾待核对',reason:'与现有规则存在冲突',category:'conflict',operations:[{action:'update',target:'item2',scope:'global',owner:'',name:'original',body:'冲突合并草案'}]}
      ]
    };
  });
  try{
    f.memory.save(row('existing rule'));
    // 1. No observed sources -> 0 LLM calls
    const r0=await f.review.autoReview();
    assert.equal(r0.skipped,true);assert.equal(llmCalls,0);
    // 2. Observed source identical to existing memory -> covered without LLM call
    f.memory.observe('box',{items:[{path:'/same.md',scope:'machine',owner:'box',provider:'claude',body:'existing rule'}]});
    const r1=await f.review.autoReview();
    assert.equal(r1.skipped,true);assert.equal(llmCalls,0);
    // 3. New observed source -> 1 LLM call, safe group auto-published, conflict group held as 'ready'
    f.memory.observe('box',{items:[{path:'/new.md',scope:'machine',owner:'box',provider:'claude',body:'新增画图字体偏好与路径说明'}]});
    const r2=await f.review.autoReview();
    assert.equal(r2.skipped,false);assert.equal(llmCalls,1);
    assert.equal(r2.autoApplied,1);assert.equal(r2.pendingManual,1);
    assert.ok(f.memory.list().some(m=>m.name==='画图字体偏好'&&m.enabled===1));
    assert.equal(f.review.read(r2.id).status,'ready');
    assert.equal(f.review.read(r2.id).result.groups.length,1);
    assert.equal(f.review.read(r2.id).result.groups[0].category,'conflict');
    // 4. Subsequent autoReview with no new source changes -> skipped with 0 additional LLM calls
    const r3=await f.review.autoReview();
    assert.equal(r3.skipped,true);assert.equal(llmCalls,1);
  }finally{f.close();}
});
test('monthlyReview flags defensive/expression/outdated issues without auto-modifying memory, and supports manual edits, appended ops, partial apply and ignoreGroup',async()=>{
  let calls=0;
  const f=fixture(async()=>{
    calls++;
    return {
      summary:'2026-11 月度记忆体检报告',
      groups:[
        {title:'收敛过度防御规则',reason:'原表述过于绝对死板',category:'defensive',operations:[{action:'update',target:'item1',scope:'global',owner:'',name:'original',body:'适度边界规则'}]},
        {title:'清理已完成的旧重构记录',reason:'重构已在10月完成，无需继续作为活跃指令',category:'outdated',operations:[{action:'disable',target:'item2',scope:'global',owner:'',name:'z-old-task',body:'正在重构某模块'}]}
      ]
    };
  });
  try{
    const m1=f.memory.save(row('严禁任何情况下触碰此模块'));
    const m2=f.memory.save({scope:'global',owner:'',name:'z-old-task',body:'正在重构某模块'});
    const res=await f.review.monthlyReview({month:'2026-11',full:true});
    assert.equal(res.skipped,false);assert.equal(res.autoApplied,0);assert.equal(res.pendingManual,2);
    // Memory is untouched before manual confirmation
    assert.equal(f.memory.list().find(x=>x.id===m1.id).body,'严禁任何情况下触碰此模块');
    assert.equal(f.memory.list().find(x=>x.id===m2.id).enabled,1);
    // Same month does not re-run unless forced
    assert.equal((await f.review.monthlyReview({month:'2026-11',full:true})).reason,'already-ran-for-month');
    assert.equal(calls,1);
    // User edits group 0 AND appends a manual create operation inside group 0, applying only group 0 with keepUnselected=true
    const applied=f.review.apply({
      id:res.id,
      groups:[0],
      keepUnselected:true,
      groupOperations:{
        0:[
          {action:'update',target:'item1',scope:'global',owner:'',name:'original',body:'人工修改后的适度规则'},
          {action:'create',target:'',scope:'global',owner:'',name:'人工补充说明',body:'手动追加的补充条目'}
        ]
      }
    });
    assert.equal(applied.changed.length,2);
    assert.ok(applied.remainingId);
    assert.equal(f.memory.list().find(x=>x.id===m1.id).body,'人工修改后的适度规则');
    assert.ok(f.memory.list().some(x=>x.name==='人工补充说明'&&x.body==='手动追加的补充条目'));
    // Remaining group (group 1 -> now index 0 in remainingId) is still ready for review or ignoreGroup
    const rem=f.review.read(applied.remainingId);
    assert.equal(rem.status,'ready');assert.equal(rem.result.groups.length,1);assert.equal(rem.result.groups[0].category,'outdated');
    const ignored=f.review.ignoreGroup({id:applied.remainingId,group:0});
    assert.equal(ignored.status,'discarded');
  }finally{f.close();}
});
test('reviews may propose new project IDs, but registering them requires explicit approval; autoReview never auto-registers projects',async()=>{
  let sent;
  const proj=(owner,name,body)=>({action:'create',target:'',scope:'project',owner,name,body});
  const f=fixture(async(prompt)=>{sent=prompt;return {summary:'项目归属',groups:[
    {title:'已登记项目规则',reason:'项目规范',category:'scope',operations:[proj('cem-po','求解器约定','CEM 约定')]},
    {title:'新项目规则',reason:'项目规范',category:'scope',operations:[proj('mom-dev','MoM 约定','MoM 约定')]}]};});
  try{
    f.memory.project({id:'cem-po',name:'CEM_PO',paths:[{machine:'box',path:'/w/CEM_PO'}]});
    f.memory.observe('box',{items:[{path:'/home/u/.claude/projects/-home-u-mom_dev/memory/a.md',scope:'machine',owner:'box',provider:'claude',body:'MoM 新规则'}]});
    const auto=await f.review.autoReview();
    assert.match(sent,/cem-po/);assert.match(sent,/-home-u-mom_dev/);
    assert.equal(auto.autoApplied,1);assert.equal(auto.pendingManual,1);
    assert.ok(!f.memory.projects().some(p=>p.id==='mom-dev'));
    const r=f.review.read(auto.id);assert.deepEqual(r.newProjects,['mom-dev']);
    assert.throws(()=>f.review.apply({id:auto.id,groups:[0]}),/需要确认新项目：mom-dev/);
    assert.ok(!f.memory.list().some(m=>m.name==='MoM 约定'));
    f.review.apply({id:auto.id,groups:[0],approveProjects:['mom-dev']});
    assert.ok(f.memory.projects().some(p=>p.id==='mom-dev'));
    assert.ok(f.memory.list().some(m=>m.scope==='project'&&m.owner==='mom-dev'&&m.name==='MoM 约定'));
    const bad=f.memory.save(row('x'));
    assert.throws(()=>f.review.manual({refs:[{kind:'memory',id:bad.id}],groups:[group([proj('global','n','b')])]}),/未知/);
  }finally{f.close();}
});
test('unrelated stale memory does not block other groups, while stale target group stays blocked and monthlyReview excludes ephemeral L1 brief entries',async()=>{
  let sent='';
  const f=fixture(async(prompt)=>{
    sent=prompt;
    return {
      summary:'月度体检',
      groups:[
        {title:'更新条目A',reason:'优化表述',category:'expression',operations:[op('update','item1','rule-a','A-new')]},
        {title:'更新条目B',reason:'优化表述',category:'expression',operations:[op('update','item2','rule-b','B-new')]}
      ]
    };
  });
  try{
    const a=f.memory.save({scope:'global',owner:'',name:'rule-a',body:'A-old',tier:'rule'});
    const b=f.memory.save({scope:'global',owner:'',name:'rule-b',body:'B-old',tier:'rule'});
    f.memory.save({scope:'global',owner:'',name:'近期态势简报',body:'每日自动简报',tier:'brief'});
    const res=await f.review.monthlyReview({month:'2026-12'});
    assert.ok(!sent.includes('每日自动简报'));
    // Externally update B after monthlyReview snapshot was taken
    f.memory.save({...b,body:'B-external-v2'});
    // Group 0 only touches A -> must succeed even though B changed
    const applied=f.review.apply({id:res.id,groups:[0],keepUnselected:true});
    assert.equal(applied.changed.length,1);
    assert.equal(f.memory.list().find(x=>x.id===a.id).body,'A-new');
    assert.ok(applied.remainingId);
    // Remaining group touches B -> must still be blocked with B's name in error (no silent rebase)
    assert.throws(()=>f.review.apply({id:applied.remainingId,groups:[0]}),/分析后原记忆已有更新（rule-b）/);
  }finally{f.close();}
});

test('apply with groupOperations preserves proposed create tier="rule" when omitted and honors explicit tier override',async()=>{
  const f=fixture(async()=>({
    summary:'增量审阅',
    groups:[
      {
        title:'新增 L0 规则 A',
        reason:'用户明确表达的工作原则',
        category:'tier',
        operations:[{action:'create',target:'',scope:'global',owner:'',tier:'rule',name:'规则A',body:'正文A'}],
      },
      {
        title:'新增 L0 规则 B',
        reason:'用户明确表达的工作原则',
        category:'tier',
        operations:[{action:'create',target:'',scope:'global',owner:'',tier:'rule',name:'规则B',body:'正文B'}],
      },
    ],
  }));
  try{
    f.memory.observe('win',{items:[{path:'C:/Users/TOP/.claude/CLAUDE.md',scope:'machine',owner:'win',provider:'claude',body:'raw source'}]});
    const auto=await f.review.autoReview();
    assert.ok(auto.id);
    // 1. Legacy client payload omitting `tier` in groupOperations must preserve proposed `tier: 'rule'`
    const r1=f.review.apply({
      id:auto.id,
      groups:[0],
      keepUnselected:true,
      groupOperations:{0:[{action:'create',target:'',scope:'global',owner:'',name:'规则A',body:'正文A'}]},
    });
    assert.equal(f.memory.list().find(x=>x.name==='规则A').tier,'rule');
    // 2. Explicit tier override (e.g. user changed dropdown to 'wiki') is honored
    f.review.apply({
      id:r1.remainingId,
      groups:[0],
      groupOperations:{0:[{action:'create',target:'',scope:'global',owner:'',tier:'wiki',name:'规则B',body:'正文B'}]},
    });
    assert.equal(f.memory.list().find(x=>x.name==='规则B').tier,'wiki');
  }finally{f.close();}
});

test('monthlyReview clusters [8-char ID] citations, injects read-only global catalog across batches, and unlocks styleLocked on full:true',async()=>{
  const prompts=[];
  const f=fixture(async(prompt)=>{
    prompts.push(prompt);
    const items=JSON.parse(prompt.slice(prompt.lastIndexOf('记忆数据：')+5));
    const locked=items.find(x=>x.name==='locked-rule');
    if(!locked)return {summary:'batch',groups:[]};
    return {
      summary:'batch-with-locked',
      groups:[{
        title:'精简旧锁定规则',
        reason:'删去来源与背景故事',
        category:'rewrite',
        operations:[{action:'update',target:locked.label,scope:'global',owner:'',tier:'rule',name:'locked-rule',body:'精简后的祈使规则'}],
      }],
    };
  });
  try{
    f.memory.project({id:'cem',name:'CEM',paths:[]});
    const targetWiki=f.memory.save({scope:'project',owner:'cem',tier:'wiki',name:'z-配对百科',body:'2026-12-31 迁移到 cem_occ'});
    const shortId=targetWiki.id.slice(0,8);
    const citingRule=f.memory.save({scope:'global',owner:'',tier:'rule',name:'a-引用规则',body:`执行细节见 [${shortId}] z-配对百科`});
    const lockedRule=f.memory.save({scope:'global',owner:'',tier:'rule',name:'locked-rule',body:'来源：旧记录\n- 精简前的规则'});
    // Lock lockedRule at its current revision via an expression polish
    const mRev=f.review.manual({
      refs:[{kind:'memory',id:lockedRule.id,revision:lockedRule.revision}],
      groups:[{title:'旧润色',category:'expression',reason:'润色',operations:[{action:'update',target:'item1',scope:'global',owner:'',tier:'rule',name:'locked-rule',body:'来源：旧记录\n- 已润色但仍带来源的规则'}]}],
    });
    f.review.apply({id:mRev.id,groups:[0]});
    for(let i=0;i<10;i++)f.memory.save({scope:'machine',owner:'win',tier:'wiki',name:`filler-${i}`,body:`填充条目 ${i}`});

    // 1. Incremental/regular check (full:false) with small batchItems=5:
    //    - citingRule (global) and targetWiki (project:cem) MUST land in the same batch via [8位ID] citation clustering;
    //    - Each batch prompt receives 全库其余批次记忆目录 listing out-of-batch items, while 记忆数据： stays valid JSON of batch items only;
    //    - lockedRule rewrite is filtered out when full is false.
    const rInc=await f.review.monthlyReview({force:true,batchItems:5});
    assert.ok(rInc.batches>=3);
    assert.equal(rInc.pendingManual,0,'styleLocked rewrite blocked when full is false');
    const itemsPerPrompt=prompts.map(p=>JSON.parse(p.slice(p.lastIndexOf('记忆数据：')+5)));
    const batchOf=id=>itemsPerPrompt.findIndex(arr=>arr.some(x=>x.ref.id===id));
    assert.equal(batchOf(citingRule.id),batchOf(targetWiki.id),'explicit [8-char ID] citation keeps cross-scope pair in same batch');
    assert.ok(prompts[0].includes('全库其余批次记忆目录'),'multi-batch prompt includes global read-only catalog');
    const b0Ids=new Set(itemsPerPrompt[0].map(x=>x.ref.id));
    const otherMem=f.memory.list().find(m=>m.enabled&&!b0Ids.has(m.id));
    assert.ok(prompts[0].includes(`[${otherMem.id.slice(0,8)}]`),'global catalog lists out-of-batch memory shortId');

    // 2. Full re-review (full:true) exempts styleLocked so legacy bloated rules can be rewritten
    prompts.length=0;
    const rFull=await f.review.monthlyReview({force:true,full:true,batchItems:5,month:'2026-12'});
    assert.equal(rFull.pendingManual,1,'full:true unlocks styleLocked rewrite');
    assert.ok(prompts.every(p=>!p.includes('"styleLocked":true')),'full:true omits styleLocked flag in snapshot');
    // Once 2026-12 full check has run, daily-report hook asking for an earlier completed month (2026-11, force:false) must skip
    const rEarlier=await f.review.monthlyReview({month:'2026-11',force:false,full:true});
    assert.equal(rEarlier.skipped,true);
    assert.equal(rEarlier.reason,'already-ran-for-month');

    // 3. Unidirectional lifecycle citation guard: permanent rule/wiki proposals must never forward-reference rolling L1 态势简报,
    //    while historical '来源：近期态势简报…' provenance lines remain valid.
    assert.throws(()=>f.review.manual({
      refs:[{kind:'memory',id:targetWiki.id,revision:targetWiki.revision}],
      groups:[{title:'错误引用简报',category:'rewrite',reason:'r',operations:[
        {action:'update',target:'item1',scope:'project',owner:'cem',tier:'wiki',name:'z-配对百科',body:'MoM 基座已恢复，现状见 CEM 项目态势简报。'},
      ]}],
    }),/不得前向引用滚动更新的态势简报/);

    const okProv=f.review.manual({
      refs:[{kind:'memory',id:targetWiki.id,revision:targetWiki.revision}],
      groups:[{title:'保留历史出处',category:'rewrite',reason:'r',operations:[
        {action:'update',target:'item1',scope:'project',owner:'cem',tier:'wiki',name:'z-配对百科',body:'来源：近期态势简报（更新至 2026-12-08）。\n- 2026-12-31 迁移到 cem_occ，后续进展以仓库 git log 为准。'},
      ]}],
    });
    assert.ok(okProv.id);

    const {createTools}=require('../server/vault/mcp');
    const mcp=createTools({vault:f.vault,memory:f.memory});
    await assert.rejects(
      ()=>mcp.call('memory_propose',{scope:'project',owner:'cem',kind:'fact',title:'测试简报引用拦截',body:'已完成阶段一，后续进展详见近期态势简报。'}),
      /不得前向引用滚动覆盖的态势简报/
    );
  }finally{f.close();}
});
