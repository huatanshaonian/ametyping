'use strict';
const crypto=require('crypto');
const {openVault}=require('./database');
const {createMemory}=require('./memory');
const {convert}=require('./opencode');
const {createReview}=require('./review');
const {createMemoryVerifier}=require('./verify');
const path=require('path');
const {createMemoryGit}=require('./memory-git');
const {createMemoryHealth}=require('./health');
const {mineAndRefreshBrief,retroMeshProject}=require('./auto-brief');
const drain=res=>new Promise(resolve=>{const done=()=>{res.off('drain',done);res.off('close',done);resolve();};res.once('drain',done);res.once('close',done);});
function createVaultService({dir,machines,control,fresh,audit,auditLogPath='',log=console.error,ask=null,model=()=>null,onAutoReview=null,linked=()=>[],getEmbed=()=>null,getModelRouter=()=>null,onDiscrepancy=null}){
  const vault=openVault(dir),memory=createMemory(vault,{linked}),memoryGit=createMemoryGit(dir);
  const verifier=createMemoryVerifier({machines,memory,getModelRouter,log});
  // Linked 项目管理 workspaces live outside SQLite, so their signature is part of the published version.
  const version=()=>(vault.db.prepare("SELECT value FROM vault_meta WHERE key='memory_version'").get()?.value||'')+':'+memory.linkSignature();
  let publishedVersion=version();
  const respond=(ws,rid,r)=>{try{ws.send(JSON.stringify({t:'vault-result',rid,...r}));}catch{}};
  function publish(name){
    const m=machines.get(name);if(!m)return;
    // One capable connection owns memory deployment; a read-only duplicate never receives a write bundle.
    const ws=[...(m.sockets||[])].reverse().find(s=>s.readyState===1&&s.memoryAllowed);
    if(ws)try{ws.send(JSON.stringify({t:'memory-bundle',...memory.bundle(name)}));}catch{log('记忆下发连接中断，重连后同步：'+name);}
  }
  const publishAll=()=>{for(const name of machines.keys())publish(name);publishedVersion=version();};
  const review=createReview({vault,memory,ask,model,machines:()=>[...machines.keys()],getEmbed,memoryGit,verifier,onDiscrepancy,
    onAutoApplied:outcome=>{if(outcome.autoApplied>0){publishAll();try{memoryGit.syncCommit(memory.list(),`[${outcome.kind||'auto'}] 自动应用 ${outcome.autoApplied} 条记忆`);}catch{}}if(onAutoReview)try{onAutoReview(outcome);}catch{}}});
  const health=createMemoryHealth({vault,memory,review,auditLogPath:auditLogPath||path.resolve(dir,'..','audit.log')});
  // Also notice migrations performed through the same memory module by an administrator on the NAS.
  const timer=setInterval(()=>{try{if(version()!==publishedVersion)publishAll();}catch(e){log('记忆版本检查失败：'+e.message);}},5000);timer.unref();
  // Ask a machine's archiving agent to rescan now and upload the given sessions first. Resolves to the agent's
  // [{key,session,size}] list, or null when the machine is offline, has no archiving connection, or runs an agent too
  // old to answer within timeoutMs.
  const rushes=new Map();
  function rush(machine,sessions,{timeoutMs=5000}={}){
    const ws=[...(machines.get(machine)?.sockets||[])].reverse().find(s=>s.readyState===1&&s.vaultAllowed);
    if(!ws)return Promise.resolve(null);
    const rid=crypto.randomUUID();
    return new Promise(resolve=>{
      const t=setTimeout(()=>{rushes.delete(rid);resolve(null);},timeoutMs);
      rushes.set(rid,{machine,resolve:files=>{clearTimeout(t);rushes.delete(rid);resolve(files);}});
      try{ws.send(JSON.stringify({t:'vault-rush',rid,sessions:(sessions||[]).slice(0,8)}));}catch{clearTimeout(t);rushes.delete(rid);resolve(null);}
    });
  }
  function message(machine,d,ws){
    if(d.t==='vault-rush-result'){
      const p=typeof d.rid==='string'&&rushes.get(d.rid);
      if(p&&p.machine===machine)p.resolve(d.ok===false?null:(Array.isArray(d.files)?d.files:[]).slice(0,20)
        .filter(f=>f&&/^[a-f0-9]{64}$/.test(f.key||'')&&Number.isSafeInteger(f.size)&&f.size>=0).map(f=>({key:f.key,session:String(f.session||'').slice(0,200),size:f.size})));
      return true;
    }
    if(d.t==='hello'){
      ws.vaultAllowed=d.vaultVersion===1;ws.memoryCapture=d.memoryVersion===1;ws.memoryAllowed=d.memoryVersion===1&&d.memoryAllowed===true&&control;
      if(ws.memoryAllowed)publish(machine);
      return false;
    }
    if(d.t==='vault-request'){
      if(!ws.vaultAllowed)return true;
      try{
        if(typeof d.rid!=='string'||d.rid.length>80)return true;
        const owner=[...(machines.get(machine)?.sockets||[])].reverse().find(s=>s.readyState===1&&s.vaultAllowed);
        if(owner&&owner!==ws)throw Error('同名机器已有另一个采集实例，当前实例等待');
        const fn=d.action==='begin'?vault.begin:d.action==='chunk'?vault.append:d.action==='finish'?vault.finish:null;
        if(!fn)throw Error('未知的存档操作');
        respond(ws,d.rid,{ok:true,...fn(machine,d)});
      }catch(e){respond(ws,d.rid,{ok:false,msg:e.message,retryReset:/整文件校验失败/.test(e.message)});}
      return true;
    }
    if(d.t==='memory-observe'){
      if(ws.memoryCapture)try{memory.observe(machine,d);}catch(e){log('记忆采集失败：'+machine+' '+e.message);}
      return true;
    }
    if(d.t==='memory-applied'){
      if(ws.memoryAllowed)memory.deployed(machine,d);
      return true;
    }
    if(d.t==='memory-verify-result'){
      return verifier.handleMessage(machine,d);
    }
    return false;
  }
  async function handle(req,res,url,sess,json,send,readBody){
    const p=url.pathname;
    if(!/^\/api\/knowledge(?:\/|$)/.test(p))return false;
    res.setHeader('Cache-Control','no-store');
    try{
      if(req.method==='GET'){
        if(p==='/api/knowledge'){
          const latestReady=vault.db.prepare("SELECT id FROM memory_reviews WHERE status='ready' ORDER BY created DESC LIMIT 1").get()?.id||null;
          json(res,200,{ok:true,stats:vault.stats(),health:health.compute(),memories:memory.list(),observed:memory.observed(),projects:memory.projects(),deployments:memory.deployments(),
            pendingSources:review.pendingObserved().length,pendingReviews:review.pendingReviewsCount(),latestReadyReviewId:latestReady,
            machines:[...machines.values()].map(m=>({name:m.name,online:m.online,archive:[...(m.sockets||[])].some(s=>s.vaultAllowed),memory:[...(m.sockets||[])].some(s=>s.memoryAllowed)}))});
        }else if(p==='/api/knowledge/health')json(res,200,{ok:true,health:health.compute()});
        else if(p==='/api/knowledge/sources')json(res,200,{ok:true,items:vault.list(Object.fromEntries(url.searchParams))});
        else if(p==='/api/knowledge/versions')json(res,200,{ok:true,items:vault.db.prepare('SELECT * FROM sources WHERE machine=? AND key=? ORDER BY created DESC,rowid DESC LIMIT 500').all(url.searchParams.get('machine'),url.searchParams.get('key'))});
        else if(p==='/api/knowledge/observed')json(res,200,{ok:true,item:memory.readObserved(url.searchParams.get('machine'),url.searchParams.get('path'))});
        else if(p==='/api/knowledge/history')json(res,200,{ok:true,items:memory.history(url.searchParams.get('id'))});
        else if(p==='/api/knowledge/reviews')json(res,200,{ok:true,items:review.list()});
        else if(p==='/api/knowledge/review/queue')json(res,200,{ok:true,...review.listPendingProposals(),autoApproveEnabled:review.getAutoApproveEnabled(),sweeping:review.isSweeping()});
        else if(p==='/api/knowledge/auto-approvals')json(res,200,{ok:true,enabled:review.getAutoApproveEnabled(),sweeping:review.isSweeping(),items:review.listAutoApprovals(30),gitLog:memoryGit.log(20),
          lastSweep:(()=>{try{return JSON.parse(vault.db.prepare("SELECT value FROM vault_meta WHERE key='last_sweep'").get()?.value||'null');}catch{return null;}})()});
        else if(p==='/api/knowledge/review')json(res,200,{ok:true,item:review.read(url.searchParams.get('id'))});
        else if(p==='/api/knowledge/preview')json(res,200,{ok:true,...memory.bundle(url.searchParams.get('machine')||'')});
        else if(p==='/api/knowledge/similar'){
          const q=String(url.searchParams.get('q')||'').trim().slice(0,500);
          const k=Math.max(1,Math.min(30,Number(url.searchParams.get('k'))||8));
          const embed=typeof getEmbed==='function'?getEmbed():null;
          if(!embed||!q){json(res,200,{ok:true,semantic:embed?'ok':'off',items:[]});return true;}
          const r=await embed.search.queryMemories(q,{topK:k,kinds:['memory']});
          if(!r.ok){json(res,200,{ok:true,semantic:'unavailable',items:[]});return true;}
          const byId=new Map(memory.list().filter(m=>m.enabled).map(m=>[m.id,m]));
          const items=r.items.map(hit=>{const m=byId.get(hit.key);return m?{id:m.id,scope:m.scope,owner:m.owner,name:m.name,body:m.body,score:Number(hit.score.toFixed(4))}:null;}).filter(Boolean);
          json(res,200,{ok:true,semantic:'ok',items,ms:r.ms});
        }else if(p==='/api/knowledge/duplicates'){
          const th=Math.max(0.5,Math.min(0.99,Number(url.searchParams.get('threshold'))||0.75));
          const obs=url.searchParams.get('observed')==='1';
          json(res,200,{ok:true,...review.semanticDuplicates({threshold:th,includeObserved:obs})});
        }
        else if(p==='/api/knowledge/raw'||p==='/api/knowledge/opencode'){
          const m=url.searchParams.get('machine'),key=url.searchParams.get('key'),gen=url.searchParams.get('generation');
          const s=gen?vault.source(m,key,gen):vault.latest(m,key);
          if(!s)throw Error('找不到原始存档');
          if(p.endsWith('/opencode')){
            if(!s.complete)throw Error('请等待原始存档整文件校验完成');
            if(s.kind!=='native')throw Error('此文件是工具输出或事件附件，请下载原文件，不能单独转换为会话');
            const directory=url.searchParams.get('directory')||s.cwd;
            if(!directory||!(/^[A-Za-z]:[\\/]/.test(directory)||directory.startsWith('/')))throw Error('需要目标电脑上的绝对项目目录');
            if(s.provider==='opencode')throw Error('此会话已是 OpenCode：下载原生 JSON 后使用 session import 导入');
            res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Disposition':'attachment; filename="opencode-session.json"','Cache-Control':'no-store'});
            for(const b of convert(s,vault.data(m,key,s.generation),directory)){if(res.destroyed)break;if(!res.write(b))await drain(res);}
            res.end();return true;
          }
          // Fix the generation before streaming; each SQLite iterator is consumed before yielding for backpressure.
          res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="'+(s.provider==='opencode'&&s.kind==='native'?'opencode-session.json':'session-native.jsonl')+'"','Cache-Control':'no-store','X-Archive-SHA256':s.digest,'X-Archive-Complete':String(!!s.complete)});
          let start=0;
          while(start<s.bytes&&!res.destroyed){
            const row=vault.db.prepare('SELECT start,data FROM chunks WHERE machine=? AND key=? AND generation=? AND start=?').get(m,key,s.generation,start);
            if(!row)throw Error('存档数据块缺失');
            const b=Buffer.from(row.data);start+=b.length;if(!res.write(b))await drain(res);
          }res.end();
        }else json(res,404,{ok:false,msg:'找不到接口'});
        return true;
      }
      if(req.method!=='POST'){json(res,405,{ok:false});return true;}
      if(!control){json(res,200,{ok:false,msg:'服务器处于只读模式'});return true;}
      if(!fresh(sess)){json(res,200,{ok:false,need:'totp',msg:'需要再输一次验证码'});return true;}
      const d=JSON.parse(await readBody(req,2*1024*1024));let result;
      if(p==='/api/knowledge/save')result=memory.save(d);
      else if(p==='/api/knowledge/rollback')result=memory.rollback(d.id,d.revision);
      else if(p==='/api/knowledge/align')result=review.alignmentWithSemantic(d.refs);
      else if(p==='/api/knowledge/review/start')result=review.start(d);
      else if(p==='/api/knowledge/review/auto'){
        if(d.async===false)result=await review.autoReview(d);
        else{
          if(vault.db.prepare("SELECT count(*) AS n FROM memory_reviews WHERE status='running'").get().n)result={skipped:true,reason:'running'};
          else if(!review.pendingObserved().length)result={skipped:true,reason:'no-new-sources',autoApplied:0,pendingManual:0};
          else{
            setImmediate(()=>{review.autoReview(d).then(r=>{if(r&&r.autoApplied>0)publishAll();}).catch(()=>{});});
            result={status:'running',async:true};
          }
        }
      }
      else if(p==='/api/knowledge/review/monthly'){
        if(d.async===false)result=await review.monthlyReview({...d,force:d.force!==false});
        else{
          if(vault.db.prepare("SELECT count(*) AS n FROM memory_reviews WHERE status='running'").get().n)result={skipped:true,reason:'running'};
          else{
            const n=review.monthlyNeedsCount({full:d.full===true});
            if(!n.needs)result={skipped:true,reason:'nothing-to-review',...n};
            else{
              setImmediate(()=>{review.monthlyReview({...d,force:d.force!==false}).catch(()=>{});});
              result={status:'running',async:true,...n};
            }
          }
        }
      }
      else if(p==='/api/knowledge/review/manual')result=review.manual(d);
      else if(p==='/api/knowledge/review/apply')result=review.apply(d);
      else if(p==='/api/knowledge/review/ignore-group')result=review.ignoreGroup(d);
      else if(p==='/api/knowledge/review/rebase')result=await review.rebaseGroup(d);
      else if(p==='/api/knowledge/review/auto-approve-config')result=review.setAutoApproveEnabled(Boolean(d.enabled));
      else if(p==='/api/knowledge/review/sweep-approve'){
        if(d.async===false){
          result=await review.sweepAutoApprove({apiOnly:d.apiOnly===true});
          if(result&&result.approved>0)publishAll();
        }else if(review.isSweeping()){
          result={skipped:true,reason:'running'};
        }else{
          setImmediate(()=>{review.sweepAutoApprove({apiOnly:d.apiOnly===true}).then(r=>{if(r&&r.approved>0)publishAll();}).catch(()=>{});});
          result={status:'running',async:true};
        }
      }
      else if(p==='/api/knowledge/review/rollback-approval')result=review.rollbackAutoApproval(d.id);
        else if(p==='/api/knowledge/draft-fix')result=await review.draftSuspectFix({id:d.id,apiOnly:d.apiOnly===true});
        else if(p==='/api/knowledge/verify'){
          if(d.async===true){
            setImmediate(()=>{review.verifyMemory({id:d.id,question:d.question||'',machine:d.machine||'',cwd:d.cwd||'',autoApprove:d.autoApprove!==false}).catch(()=>{});});
            result={status:'verifying',async:true,id:d.id};
          }else{
            result=await review.verifyMemory({id:d.id,question:d.question||'',machine:d.machine||'',cwd:d.cwd||'',autoApprove:d.autoApprove!==false});
            if(result&&result.autoApproved)publishAll();
          }
        }
        else if(p==='/api/knowledge/verify/auto'){
          if(d.async===false){
            result=await review.verifyAmbiguousBatch({limit:d.limit||0,concurrency:d.concurrency||3,autoApprove:d.autoApprove!==false});
            if(result&&result.autoApproved>0)publishAll();
          }else if(review.isVerifying()){
            result={skipped:true,reason:'running'};
          }else{
            const plan=review.planVerifyBatch();
            const detected=plan.candidates,actionable=plan.actionable,skippedDuplicate=plan.skippedDuplicate.length;
            if(!actionable.length){
              result={ok:true,skipped:true,reason:'no-ambiguous',scanned:detected.length,actionable:0,skippedDuplicate};
            }else{
              setImmediate(()=>{review.verifyAmbiguousBatch({limit:d.limit||0,concurrency:d.concurrency||3,autoApprove:d.autoApprove!==false}).then(r=>{if(r&&r.autoApproved>0)publishAll();}).catch(()=>{});});
              result={ok:true,status:'running',async:true,scanned:detected.length,actionable:actionable.length,skippedDuplicate};
            }
          }
        }
        else if(p==='/api/knowledge/review/discard')review.discard(d.id);
      else if(p==='/api/knowledge/promote')result=memory.promoted(d);
      else if(p==='/api/knowledge/flag'){
        result=memory.flag(d.id,{reason:d.reason,suggestedFix:d.suggestedFix,by:d.by||'dashboard'});
        if(d.queueFix!==false)setImmediate(()=>{review.queueSuspectFix({id:result.id}).catch(()=>{});});
      }
      else if(p==='/api/knowledge/unflag')result=memory.unflag(d.id);
      else if(p==='/api/knowledge/tier')result=memory.setTier(d.id,d.tier);
      else if(p==='/api/knowledge/project')memory.project(d);
      else if(p==='/api/knowledge/sync'){
        if(!machines.get(d.machine)?.online)throw Error('目标电脑离线，已发布的记忆会在重连时同步');
        if(d.forceReset===true&&typeof d.target==='string'&&d.target){
          const m=machines.get(d.machine);
          const ws=m&&[...(m.sockets||[])].reverse().find(s=>s.readyState===1&&s.memoryAllowed);
          if(!ws)throw Error('目标电脑未开放记忆写入');
          ws.send(JSON.stringify({t:'memory-apply',target:d.target,forceReset:true}));
        }else{
          publish(d.machine);
        }
      }else throw Error('未知的管理操作');
      if(['/api/knowledge/save','/api/knowledge/rollback','/api/knowledge/promote','/api/knowledge/flag','/api/knowledge/unflag','/api/knowledge/tier','/api/knowledge/project','/api/knowledge/review/apply','/api/knowledge/review/auto','/api/knowledge/review/rollback-approval'].includes(p)){
        publishAll();
        const embed=typeof getEmbed==='function'?getEmbed():null;
        if(embed&&embed.job&&typeof embed.job.syncMemoriesOnce==='function')setImmediate(()=>{embed.job.syncMemoriesOnce().catch(()=>{});});
        if(['/api/knowledge/save','/api/knowledge/rollback','/api/knowledge/promote','/api/knowledge/review/apply'].includes(p)){
          const tag=p.split('/').pop();
          const label=(result&&result.name)||d.name||d.id||'';
          setImmediate(()=>{try{memoryGit.syncCommit(memory.list(),`[${tag}] ${String(label).slice(0,80)}`);}catch{}});
        }
      }
      if((p==='/api/knowledge/save'||p==='/api/knowledge/rollback')&&result&&result.id){
        review.onMemoryChanged([result.id]);
      }else if(p==='/api/knowledge/review/apply'&&result&&Array.isArray(result.changed)){
        const ids=result.changed.map(x=>x&&x.id).filter(Boolean);
        if(ids.length)review.onMemoryChanged(ids);
      }
      audit('knowledge-change',p,String(d.id||d.machine||'').slice(0,200));
      json(res,200,{ok:true,item:result});
    }catch(e){if(!res.headersSent)json(res,200,{ok:false,msg:e.message});else res.destroy();}
    return true;
  }
  const autoBrief={
    mineAndRefreshBrief:({report,date}={})=>mineAndRefreshBrief({memory,report,date,ask}),
    retroMeshProject:({project,boardEntries}={})=>retroMeshProject({memory,project,boardEntries,ask}),
  };
  return {vault,memory,health,getEmbed,autoBrief,review,verifier,autoReview:review.autoReview,monthlyReview:review.monthlyReview,message,handle,publish,publishAll,rush,close:()=>{verifier.close();review.close();clearInterval(timer);vault.close();}};
}
module.exports={createVaultService};
