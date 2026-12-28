import {h, icon} from '../util.js';
import * as net from '../net.js';
import * as wm from '../wm.js';
import * as mesh from '../mesh.js';
import { createReviewPanel } from './knowledge-review.js';
import { renderCiteNodes } from './cite-link.js';
import { renderGitDiff } from './diff-view.js';

const ICON = icon('memory', true);
let app = null;

function normOpenArg(arg) {
  if (!arg) return {};
  if (typeof arg === 'string') return { tab: arg };
  if (typeof arg === 'object') return arg;
  return {};
}

export function open(arg) {
  const opts = normOpenArg(arg);
  if (app) {
    wm.open({ id: 'knowledge' });
    app.applyOpts(opts);
    return;
  }
  app = panel(opts);
  wm.open({ id: 'knowledge', title: '记忆与存档', icon: ICON, content: app.root, width: 960, height: 680, onClose: () => { app.destroy(); app = null; } });
}

const fmtBytes = b => b >= 1048576 ? (b / 1048576).toFixed(2) + ' MB' : b >= 1024 ? (b / 1024).toFixed(1) + ' KB' : (b || 0) + ' B';
const utf8Bytes = (() => {
  const enc = new TextEncoder();
  return (s) => enc.encode(String(s || '')).length;
})();
const BUDGET_WARN = 36 * 1024;
const BUDGET_MAX = 64 * 1024;
const TIER_META = {
  rule: { label: 'L0 铁律', short: 'L0', cls: 'tier-rule', desc: '静态注入系统提示词，计入 64KB 预算' },
  brief: { label: 'L1 简报', short: 'L1', cls: 'tier-brief', desc: '按任务态势动态摘要' },
  wiki: { label: 'L2 百科', short: 'L2', cls: 'tier-wiki', desc: '按需检索长记忆，不占静态预算' }
};
const normTier = (t) => (t === 'brief' || t === 'wiki') ? t : 'rule';
function parseSuspect(m) {
  const rawReason = String((m && m.suspect_reason) || '').trim();
  const explicitFix = String((m && m.suspect_fix) || '').trim();
  if (explicitFix) return { reason: rawReason, fix: explicitFix };
  const idx = rawReason.indexOf(' | 建议：');
  if (idx >= 0) return { reason: rawReason.slice(0, idx).trim(), fix: rawReason.slice(idx + 6).trim() };
  return { reason: rawReason, fix: '' };
}

export function panel(initialArg='memory'){
  const initOpts=normOpenArg(initialArg);
  const root=h('div',{class:'aim knowledge'}),note=h('p',{class:'gnote'}),stats=h('p',{class:'ghint knowledge-stats-line'});
  const kpiBar=h('div',{class:'knowledge-kpis'});
  const tabs=h('div',{class:'capi-btns knowledge-tabs'}),content=h('div',{class:'knowledge-body-wrap'}),refresh=h('button',{class:'btn',text:'刷新',onclick:()=>load()});
  let data=null,dead=false,mode=initOpts.tab||'memory',page=0,seq=0,reviewPanel=null,scopeFilter=initOpts.scope||'all',tierFilter=initOpts.tier||'all',ownerFilter=initOpts.owner||'',pendingCompose=initOpts.compose||null;
  const button=(text,onclick,cls='')=>h('button',{class:'btn'+(cls?' '+cls:''),type:'button',text,onclick});
  const selected=new Map();
  const expandedMemoryIds=new Set();
  const selection=h('span',{class:'knowledge-sel-pill',text:'已选 0 条'});
  const selActions=h('span',{class:'capi-btns',style:'display:none'},
    selection,
    button('整理所选',()=>show('review'),'go'),
    button('清空',()=>{selected.clear();selectionChanged();draw();}));
  const selectionChanged=()=>{
    selection.textContent='已选 '+selected.size+' 条';
    selection.classList.toggle('has-sel',selected.size>0);
    selActions.style.display=selected.size>0?'inline-flex':'none';
  };
  const check=(key,ref)=>{
    const box=h('input',{type:'checkbox',checked:selected.has(key)});
    box.addEventListener('change',()=>{if(box.checked)selected.set(key,ref);else selected.delete(key);selectionChanged();});
    return box;
  };
  const say=(s,bad=false)=>{note.textContent=s;note.className='gnote'+(bad?' bad':'');};
  const get=async p=>{const r=await fetch('/api/knowledge'+p,{cache:'no-store'});if(!r.ok)throw Error('读取失败');const d=await r.json();if(d.ok===false)throw Error(d.msg||'读取失败');return d;};
  async function post(p,d){const r=await net.post('/api/knowledge/'+p,d);if(!r.ok){say(r.msg||'保存失败',true);return false;}await load();say('已保存到 NAS；在线电脑会同步，离线电脑重连后同步');return true;}

  function renderKpis(){
    if(!data)return;
    const enabled=data.memories.filter(m=>m.enabled);
    const globals=enabled.filter(m=>m.scope==='global');
    const machines=enabled.filter(m=>m.scope==='machine');
    const projects=enabled.filter(m=>m.scope==='project');
    const machineOwners=new Set(machines.map(m=>m.owner).filter(Boolean));
    const projectOwners=new Set(projects.map(m=>m.owner).filter(Boolean));
    const jumpScope=s=>{scopeFilter=s;show('memory');};
    kpiBar.replaceChildren(
      h('div',{class:'knowledge-kpi scope-global',onclick:()=>jumpScope('global')},
        h('span',{class:'knowledge-kpi-label',text:'🌐 共享全局记忆'}),
        h('strong',{text:globals.length+' 条'}),
        h('small',{text:'全网在线机器自动同步下发'})),
      h('div',{class:'knowledge-kpi scope-machine',onclick:()=>jumpScope('machine')},
        h('span',{class:'knowledge-kpi-label',text:'💻 机器专属记忆'}),
        h('strong',{text:machines.length+' 条'}),
        h('small',{text:'覆盖 '+machineOwners.size+' 台指定机器环境'})),
      h('div',{class:'knowledge-kpi scope-project',onclick:()=>jumpScope('project')},
        h('span',{class:'knowledge-kpi-label',text:'📁 项目专属记忆'}),
        h('strong',{text:projects.length+' 条'}),
        h('small',{text:'关联 '+ Math.max(projectOwners.size,new Set(data.projects.map(p=>p.id)).size) +' 个映射项目'})),
      h('div',{class:'knowledge-kpi scope-sources',onclick:()=>{if(data.pendingReviews&&data.latestReadyReviewId){show('review');reviewPanel?.show(data.latestReadyReviewId);}else show(data.pendingReviews?'review':'sources');}},
        h('span',{class:'knowledge-kpi-label',text:data.pendingReviews?'⚠️ 待人工裁决方案':'📥 待审阅采集来源'}),
        h('strong',{text:data.pendingReviews?(data.pendingReviews+' 份待裁决'):((data.pendingSources??data.observed.length)+' 份新增')}),
        h('small',{text:data.pendingReviews?'点击直接修改、确认或丢弃':'共 '+data.observed.length+' 份来源 · 每 5 分钟采集'})),
      h('div',{class:'knowledge-kpi scope-archive',onclick:()=>show('health')},
        h('span',{class:'knowledge-kpi-label',text:'🩺 记忆系统健康'}),
        h('strong',{text:data.health?(`7天 ${data.health.usage.w7.reads} 读 / ${data.health.usage.w7.propose} 写`):(data.stats.versions+' 个归档')}),
        h('small',{text:data.health?(`峰值 L0 ${fmtBytes(data.health.l0.maxMachineL0Bytes)} · L2 ${data.health.inventory.wikiCount} 条`):('NAS SQLite · '+(data.stats.bytes/1048576).toFixed(1)+' MB')}))
    );
  }

  function renderHealthView(){
    const hp=data&&data.health;
    if(!hp){content.append(h('p',{class:'ghint',text:'暂无记忆健康统计数据'}));return;}
    const w7=hp.usage.w7,w28=hp.usage.w28,tg=hp.targets,gov=hp.governance,inv=hp.inventory,l0=hp.l0;
    const badge=(ok,txt)=>h('small',{class:'knowledge-badge '+(ok?'scope-global':'tier-suspect'),text:txt});
    const kvRows=(obj,emptyTxt)=>{
      const entries=Object.entries(obj||{}).sort((a,b)=>b[1]-a[1]);
      if(!entries.length)return [h('small',{class:'ghint',text:emptyTxt})];
      return entries.map(([k,v])=>h('div',{style:'display:flex;justify-content:space-between;padding:2px 0;border-bottom:1px dotted #d4d0c8;font-size:12px'},
        h('span',{text:k}),h('b',{text:v+' 次'})));
    };
    const machEntries=Object.entries(l0.byMachine||{}).sort((a,b)=>b[1].totalBytes-a[1].totalBytes);
    content.append(
      h('div',{class:'knowledge-banner'},
        h('span',{text:'统一记忆框架健康指标（单一真源：NAS 统一库；L0 铁律 + 3KB L2 标题索引静态常驻，L2 wiki 正文经 MCP 按需读取，L0 仅人工审批）。'})),
      h('div',{class:'knowledge-card-grid'},
        h('div',{class:'knowledge-row knowledge-card'},
          h('div',{class:'knowledge-card-head'},
            h('b',{text:'📤 主动沉淀（memory_propose）'}),
            badge(w7.proposePerDay>=tg.proposePerDay,`7天日均 ${w7.proposePerDay}/d（目标 ≥ ${tg.proposePerDay}/d）`)),
          h('small',{text:`近 7 天 ${w7.propose} 次 · 近 28 天 ${w28.propose} 次（日均 ${w28.proposePerDay}/d） · 冲突标黄 ${w28.flags} 次`})),
        h('div',{class:'knowledge-row knowledge-card'},
          h('div',{class:'knowledge-card-head'},
            h('b',{text:'🔍 按需读取（memory_get + memory_search）'}),
            badge(w7.readsPerDay>=tg.readsPerDay,`7天日均 ${w7.readsPerDay}/d（目标 ≥ ${tg.readsPerDay}/d）`)),
          h('small',{text:`近 7 天 ${w7.reads} 次 · 近 28 天 ${w28.reads} 次（日均 ${w28.readsPerDay}/d） · MCP 总调用 28天 ${w28.total} 次`})),
        h('div',{class:'knowledge-row knowledge-card'},
          h('div',{class:'knowledge-card-head'},
            h('b',{text:'📏 L0 静态注入体积与分层库存'}),
            badge(l0.maxMachineL0Bytes<=tg.maxL0Bytes,`峰值 ${fmtBytes(l0.maxMachineL0Bytes)}（目标 ≤ ${fmtBytes(tg.maxL0Bytes)}）`)),
          h('small',{text:`共享全局 L0：${l0.globalRuleCount} 条 (${fmtBytes(l0.globalRuleBytes)}) ｜ L2 百科：${inv.wikiCount} 条 (${fmtBytes(inv.wikiBytes)}) ｜ L1 简报：${inv.briefCount} 条 ｜ 疑似过时：${inv.suspectCount} 条`})),
        h('div',{class:'knowledge-row knowledge-card'},
          h('div',{class:'knowledge-card-head'},
            h('b',{text:'🛡️ 审批队列与自动放行质量'}),
            badge(gov.pendingCount<=tg.maxPendingCount&&gov.oldestPendingDays<=tg.maxPendingDays&&gov.rollbackPct30d<=tg.maxRollbackPct,
              `待审 ${gov.pendingCount} 份 · 最久 ${gov.oldestPendingDays} 天 · 回滚率 ${gov.rollbackPct30d}%`)),
          h('small',{text:`近 30 天自动放行 L2/润色 ${gov.autoApprovals30d} 次，回滚 ${gov.autoRolledBack30d} 次（目标：待审 ≤ ${tg.maxPendingCount} / ≤ ${tg.maxPendingDays} 天，回滚率 ≤ ${tg.maxRollbackPct}%）`})),
        h('div',{class:'knowledge-row knowledge-card'},
          h('div',{class:'knowledge-card-head'},
            h('b',{text:'🧹 记忆漂移（重复 / 标黄未修 / 层级膨胀）'}),
            badge((inv.duplicatePairs==null||inv.duplicatePairs<=(tg.maxDuplicatePairs??5))&&(gov.unhandledSuspects||0)<=(tg.maxUnhandledSuspects??0)&&(inv.ruleSharePct||0)<=(tg.maxRuleSharePct??40),
              `近似重复 ${inv.duplicatePairs==null?'—':inv.duplicatePairs} 对 · 标黄未修 ${gov.unhandledSuspects||0} 条 · rule 占比 ${inv.ruleSharePct||0}%`)),
          h('small',{text:`近似重复按向量相似度 ≥ 0.85 统计；标黄未修指没有待审修订提案的标黄条目（最久 ${gov.oldestUnhandledSuspectDays||0} 天）；rule 占比不含简报（目标 ≤ ${tg.maxRuleSharePct??40}%）。月度体检会覆盖全库并处理这三类。`})),
        h('div',{class:'knowledge-row knowledge-card'},
          h('div',{class:'knowledge-card-head'},h('b',{text:'🤖 近 28 天按 Harness / 工具调用分布'})),
          h('div',{style:'display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:4px'},
            h('div',{},h('small',{class:'ghint',text:'按客户端 Harness：'}),...kvRows(w28.byClient,'暂无调用')),
            h('div',{},h('small',{class:'ghint',text:'按 MCP 工具：'}),...kvRows(w28.byTool,'暂无调用')))),
        h('div',{class:'knowledge-row knowledge-card'},
          h('div',{class:'knowledge-card-head'},h('b',{text:'💻 各机器 L0 体积（含 L2 标题索引）与 28 天调用'})),
          ...(machEntries.length?machEntries.map(([mName,info])=>h('div',{style:'display:flex;justify-content:space-between;padding:3px 0;border-bottom:1px dotted #d4d0c8;font-size:12px'},
            h('span',{text:`${mName}（L0 ${info.ruleCount} 条 + 索引 ${fmtBytes(info.indexBytes)}）`}),
            h('b',{text:`${fmtBytes(info.totalBytes)} · 调用 ${(w28.byMachine[mName]||0)} 次`}))):[h('small',{class:'ghint',text:'暂无机器专属条目'})]))
      )
    );
  }

  async function showHistory(m){
    try{
      const d=await get('/history?id='+encodeURIComponent(m.id));
      const versions=d.items.map(x=>h('details',{class:'knowledge-version-item'},
        h('summary',{text:'v'+x.revision+(x.revision===m.revision?'（当前版本）':'')+' · '+new Date(x.updated).toLocaleString()+(x.source?' · '+x.source:'')}),
        x.revision!==m.revision?renderGitDiff(m.body,x.body,{mode:'update',title:`若回滚至 v${x.revision} 的变化（当前 v${m.revision} → v${x.revision}）`}):h('pre',{text:x.body}),
        h('div',{class:'capi-btns'},
          ...(x.revision!==m.revision?[button(`↩ 一键回滚到 v${x.revision}`,async()=>{
            if(!confirm(`确认将「${m.name}」回滚到 v${x.revision} 吗？（会以新版本保存并同步，不会丢失历史）`))return;
            await post('rollback',{id:m.id,revision:x.revision});
          },'go')]:[]),
          button('以此版本编辑',()=>editor({...m,body:x.body}))
        )));
      content.replaceChildren(h('div',{class:'knowledge-toolbar'},button('返回',draw),h('b',{text:'修订历史：'+m.name})),...versions);
    }catch(e){say(e.message,true);}
  }

  function resolveMeshProjectId(ownerId){
    if(!ownerId)return '';
    const mList=mesh.list();
    const direct=mList.find(p=>p.id===ownerId||p.name===ownerId);
    if(direct)return direct.id;
    const kp=(data&&data.projects||[]).find(p=>p.id===ownerId&&p.mesh);
    if(kp&&kp.mesh)return kp.mesh;
    return '';
  }

  function jumpToMeshProject(meshId){
    if(!meshId)return;
    try{location.hash='#proj='+encodeURIComponent(meshId)+'&tab=research';}catch{}
    import('./projects.js').then(m=>m.open(meshId,{tab:'research'})).catch(()=>{});
  }

  function editor(item={scope:'global',owner:'',tier:'rule',name:'',body:'',enabled:1},source=null){
    const scope=h('select',{class:'field'},...['global','machine','project'].map((v,i)=>h('option',{value:v,text:['共享全局','指定机器','指定项目'][i]})));
    scope.value=item.scope||'global';
    const tierSel=h('select',{class:'field'},
      h('option',{value:'rule',text:'L0 铁律（静态注入，计入 64KB 预算）'}),
      h('option',{value:'brief',text:'L1 态势简报（动态摘要）'}),
      h('option',{value:'wiki',text:'L2 长记忆百科（按需检索，不占预算）'}));
    tierSel.value=normTier(item.tier);
    const owner=h('input',{class:'field',value:item.owner||'',placeholder:'机器名或项目 ID（共享全局留空）'});
    const projPick=h('select',{class:'field',style:'margin-top:4px',hidden:scope.value!=='project'});
    const fillProjPick=()=>{
      const seen=new Set();
      const opts=[h('option',{value:'',text:'— 快速选择协同项目或已映射项目 —'})];
      for(const mp of mesh.list()){
        if(seen.has(mp.id))continue;seen.add(mp.id);
        opts.push(h('option',{value:mp.id,text:`[协同项目] ${mp.name} (${mp.id})`,selected:mp.id===owner.value}));
      }
      for(const kp of (data&&data.projects)||[]){
        if(!kp.id||seen.has(kp.id))continue;seen.add(kp.id);
        opts.push(h('option',{value:kp.id,text:`[记忆目录] ${kp.name||kp.id} (${kp.id})`,selected:kp.id===owner.value}));
      }
      projPick.replaceChildren(...opts);
    };
    fillProjPick();
    if(!mesh.list().length)mesh.load().then(()=>{if(!dead)fillProjPick();}).catch(()=>{});
    projPick.addEventListener('change',()=>{if(projPick.value)owner.value=projPick.value;});
    scope.addEventListener('change',()=>{projPick.hidden=scope.value!=='project';});
    const name=h('input',{class:'field',value:item.name||'',placeholder:'记忆名称'}),body=h('textarea',{class:'field knowledge-body'});
    const originalBody=item.body||'';
    const isSuspect=Number(item.suspect)===1;
    const suspectInfo=isSuspect?parseSuspect(item):{reason:'',fix:''};
    body.value=originalBody;
    const diffWrap=h('div',{class:'git-diff-live-wrap'});
    const refreshDiff=()=>{
      diffWrap.replaceChildren(
        renderGitDiff(originalBody,body.value,{
          mode:item.id&&!source?'update':'create',
          title:item.id&&!source?'修改前（当前正文）→ 修改后（当前编辑稿）':'新增内容预览'
        })
      );
    };
    body.addEventListener('input',refreshDiff);
    refreshDiff();
    const suspectBox=isSuspect?h('div',{class:'knowledge-editor-suspect'},
      h('div',{},h('b',{text:'⚠️ 疑似过时原因：'}),h('span',{text:suspectInfo.reason||'已标记为疑似与当前代码或环境不符'})),
      ...(suspectInfo.fix?[
        h('div',{},h('b',{text:'💡 建议修正内容：'})),
        h('pre',{class:'knowledge-editor-suspect-fix',text:suspectInfo.fix}),
        h('div',{class:'capi-btns'},
          button('一键填入建议内容并对比',()=>{body.value=suspectInfo.fix;refreshDiff();},'go'),
          button('还原当前原文',()=>{body.value=originalBody;refreshDiff();})
        )
      ]:[
        h('div',{class:'capi-btns'},
          (()=>{
            const draftBtn=button('🤖 按过时原因起草修订稿',async()=>{
              draftBtn.disabled=true;draftBtn.textContent='正在起草修订稿…';
              try{
                const r=await net.post('/api/knowledge/draft-fix',{id:item.id});
                if(!r.ok||!r.item?.body)throw Error(r.msg||'起草失败');
                if(!dead){body.value=r.item.body;refreshDiff();say('已生成建议修订稿，请核对下方 +/- 对比后再点击「应用修订并解除告警」');}
              }catch(err){if(!dead)say(err.message||'起草失败',true);}
              finally{if(!dead){draftBtn.disabled=false;draftBtn.textContent='🤖 按过时原因起草修订稿';}}
            },'go');
            return draftBtn;
          })(),
          button('还原当前原文',()=>{body.value=originalBody;refreshDiff();})
        )
      ])
    ):null;
    const enabled=h('input',{type:'checkbox',checked:item.enabled===undefined?true:!!item.enabled});
    const adopt=h('input',{type:'checkbox',checked:false});
    const form=h('form',{class:'knowledge-editor knowledge-card'},
      h('h3',{class:'knowledge-section-title',text:source?'导入来源并发布记忆':(item.id?(isSuspect?'核对并修订疑似过时记忆：'+item.name:'编辑记忆：'+item.name):'新增统一记忆')}),
      ...(suspectBox?[suspectBox]:[]),
      h('div',{class:'knowledge-editor-grid'},
        h('label',{},h('span',{class:'knowledge-field-lbl',text:'作用域范围'}),scope),
        h('label',{},h('span',{class:'knowledge-field-lbl',text:'归属机器/项目'}),owner,projPick),
        h('label',{},h('span',{class:'knowledge-field-lbl',text:'记忆层级'}),tierSel),
        h('label',{},h('span',{class:'knowledge-field-lbl',text:'记忆名称'}),name)
      ),
      diffWrap,
      h('label',{class:'knowledge-editor-body-lbl'},h('span',{class:'knowledge-field-lbl',text:'修订后正文 (Markdown，修改上方对比将实时刷新)'}),body),
      h('label',{class:'knowledge-check-lbl'},enabled,'启用并自动下发同步'),
      ...(source?[h('label',{class:'knowledge-check-lbl'},adopt,'接管来源：备份原文后移入托管区块，后续以 NAS 为准（确认记忆发布快照不会改写）')]:[]),
      h('div',{class:'capi-btns'},
        h('button',{class:'btn go',type:'submit',text:source?'导入并发布':(isSuspect?'应用修订并解除告警':'保存并发布')}),
        ...(isSuspect?[button('保留原文（忽略告警）',async()=>{await post('unflag',{id:item.id});})]:[]),
        button('取消',draw)));
    const formErr=h('p',{class:'gnote bad',style:'margin-top:6px'});
    form.append(formErr);
    form.addEventListener('submit',async e=>{
      e.preventDefault();
      formErr.textContent='';
      const submitBtn=form.querySelector('button[type="submit"]');
      const origTxt=submitBtn?submitBtn.textContent:'';
      if(submitBtn){submitBtn.disabled=true;submitBtn.textContent='保存中…';}
      try{
        const ownerVal=scope.value==='global'?'':owner.value.trim();
        const d={...item,scope:scope.value,owner:ownerVal,tier:tierSel.value,name:name.value.trim(),body:body.value,enabled:enabled.checked};
        if(isSuspect)d.suspect=false;
        if(source){delete d.id;delete d.revision;Object.assign(d,{machine:source.machine,path:source.path,sha256:source.sha256,adopt:adopt.checked});}
        if(d.scope==='project'&&ownerVal){
          const mp=mesh.list().find(p=>p.id===ownerVal);
          const already=(data&&data.projects||[]).some(p=>p.id===ownerVal);
          if(mp&&!already){try{await net.post('/api/knowledge/project',{id:mp.id,name:mp.name,mesh:mp.id,paths:[]});}catch{}}
        }
        const ok=await post(source?'promote':'save',d);
        if(!ok&&!dead)formErr.textContent=note.textContent||'保存失败，请检查权限或刷新重试';
      }catch(err){
        if(!dead)formErr.textContent=err.message||'保存失败';
      }finally{
        if(submitBtn&&!dead){submitBtn.disabled=false;submitBtn.textContent=origTxt;}
      }
    });
    content.replaceChildren(form);
  }

  function renderMemoryCard(m){
    const tier=normTier(m.tier),tm=TIER_META[tier],isSuspect=Number(m.suspect)===1;
    const tierPick=h('select',{class:'field knowledge-tier-pick',title:'快捷切换记忆层级','aria-label':'快捷切换记忆层级'},
      h('option',{value:'rule',text:'L0 铁律'}),
      h('option',{value:'brief',text:'L1 简报'}),
      h('option',{value:'wiki',text:'L2 百科'}));
    tierPick.value=tier;
    tierPick.addEventListener('change',async()=>{
      const next=tierPick.value;
      if(next===tier)return;
      const ok=await post('tier',{id:m.id,tier:next});
      if(!ok)tierPick.value=tier;
    });
    const suspectInfo=isSuspect?parseSuspect(m):{reason:'',fix:''};
    const verifyAsk=m.enabled?h('input',{class:'field knowledge-verify-ask',maxlength:'1000',placeholder:'核实要点（可选，回车开始）',title:'留空按默认要点核实（模棱两可/疑似过时的表述）；填写后作为本次只读 Agent 的核查重点','aria-label':'核实要点'}):null;
    const verifyBtn=m.enabled?button('🔍 核实',async()=>{
      if(verifyBtn.disabled)return;
      const question=verifyAsk.value.trim();
      verifyBtn.disabled=true;verifyAsk.disabled=true;verifyBtn.textContent='核实中…';
      try{
        say(`正在对应目录启动只读 Agent 核实「${m.name}」${question?'（自定义要点）':''}（复用 AmeTeam fast-coder 模型池）…`);
        const r=await net.post('/api/knowledge/verify',question?{id:m.id,question}:{id:m.id});
        if(dead)return;
        if(!r.ok)throw Error(r.msg||'核实失败');
        const it=r.item||{};
        if(it.skipped&&it.code==='no_target'){say(it.msg||'无法定位在线机器或项目目录',true);}
        else if(!it.ok&&it.msg){say(it.msg,true);}
        else if(it.autoApproved){await load();say(`已核实并自动修正「${m.name}」（${it.harness}/${it.model} @ ${it.machine}）：${it.summary||'已低风险自动放行'}`);}
        else if(it.changed){await load();say(`只读核实完成（${it.harness}/${it.model} @ ${it.machine}）：${it.summary||'已生成带证据修订提案'}，请在「对齐与智能整理」查看`);}
        else{say(`只读核实完成（${it.harness}/${it.model} @ ${it.machine}）：${it.summary||'与当前目录现状一致，无需修改'}`);}
      }catch(e){if(!dead)say(e.message||'只读核实失败',true);}
      finally{if(!dead){verifyBtn.disabled=false;verifyAsk.disabled=false;verifyBtn.textContent='🔍 核实';}}
    }):null;
    verifyAsk?.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();verifyBtn.click();}});
    const actions=h('div',{class:'capi-btns knowledge-card-actions'},
      ...(isSuspect?[
        button(suspectInfo.fix?'查看对比 / 应用修订':'核对并修订',()=>editor(m),'go'),
        button('保留原文（忽略告警）',()=>post('unflag',{id:m.id}),'knowledge-unflag-btn')
      ]:[
        button('编辑',()=>editor(m))
      ]),
      button(m.enabled?'停用':'启用',()=>post('save',{...m,enabled:!m.enabled})),
      button('修订历史',()=>showHistory(m)),
      tierPick);
    if(m.source&&m.source.startsWith('memory-review:'))actions.append(button('整理来源',()=>{show('review');reviewPanel?.show(m.source.slice(14));}));
    const scopeText=(m.scope==='global'?'共享全局':m.scope==='machine'?'机器：':'项目：')+(m.owner||'')+' · v'+m.revision+(m.enabled?'':' · 已停用');
    const scopeCls=m.enabled?'scope-'+m.scope:'scope-disabled';
    const isLong=m.body.length>140||m.body.split('\n').length>3;
    const isExpanded=isLong&&expandedMemoryIds.has(m.id);
    const bodyBox=h('pre',{class:'knowledge-preview'+(isLong?(isExpanded?' is-expanded':' is-collapsed'):'')},...renderCiteNodes(m.body));
    const toggleBtn=isLong?h('button',{class:'knowledge-expand-btn',type:'button',text:isExpanded?'收起全文 ▴':('展开全文 ('+m.body.length+' 字) ▾'),onclick:()=>{
      const collapsed=bodyBox.classList.toggle('is-collapsed');
      bodyBox.classList.toggle('is-expanded',!collapsed);
      if(collapsed)expandedMemoryIds.delete(m.id);else expandedMemoryIds.add(m.id);
      toggleBtn.textContent=collapsed?('展开全文 ('+m.body.length+' 字) ▾'):'收起全文 ▴';
    }}):null;
    const suspectNote=isSuspect?h('div',{class:'knowledge-suspect-note'},
      h('b',{text:'⚠️ 疑似过时原因：'}),
      h('span',{text:suspectInfo.reason||'已标记为疑似与当前代码或环境不符'}),
      suspectInfo.fix?h('span',{style:'margin-left:6px;color:#116329;font-weight:600',text:'（已附建议修订，点下方「查看对比 / 应用修订」核对）'}):null,
      m.suspect_at?h('small',{text:' · '+new Date(m.suspect_at).toLocaleString()}):null):null;
    return h('div',{class:'knowledge-row knowledge-fact '+scopeCls+(isSuspect?' is-suspect':'')},
      h('div',{class:'knowledge-card-head'},
        h('label',{class:'knowledge-card-title'},check('m:'+m.id,{kind:'memory',id:m.id}),h('b',{text:m.name})),
        h('div',{class:'knowledge-badges'},
          ...(isSuspect?[h('small',{class:'knowledge-badge suspect-badge',text:'⚠️ 疑似过时'})]:[]),
          h('small',{class:'knowledge-badge '+tm.cls,text:tm.label,title:tm.desc}),
          h('small',{class:'knowledge-badge '+scopeCls,text:scopeText}),
          h('small',{class:'knowledge-badge source-badge',text:'来源：'+m.source})
        )
      ),
      suspectNote,
      bodyBox,
      toggleBtn,
      actions,
      verifyBtn?h('div',{class:'knowledge-verify-row'},verifyAsk,verifyBtn):null);
  }

  async function draw(){
    if(!data||dead)return;reviewPanel?.destroy();reviewPanel=null;content.replaceChildren();
    if(mode==='memory'){
      const search=h('input',{class:'field',placeholder:'搜索名称、正文或归属'});
      const scope=h('select',{class:'field', style:'max-width:150px'},...['all','global','machine','project','disabled'].map((v,i)=>h('option',{value:v,text:['全部范围','共享全局','机器记忆','项目记忆','已停用'][i]})));
      scope.value=scopeFilter;
      const countBadge=h('small',{class:'ghint'});
      const selectAllBtn=button('全选当前',()=>{});
      const ownerPill=ownerFilter?h('span',{class:'knowledge-sel-pill has-sel'},
        '归属：'+ownerFilter+' ',
        h('button',{type:'button',class:'btn',style:'padding:0 4px;margin-left:4px',text:'×',title:'清除归属筛选',onclick:()=>{ownerFilter='';draw();}})
      ):null;
      const topBar=h('div',{class:'knowledge-toolbar knowledge-filter-bar'},
        search,scope,ownerPill,countBadge,selectAllBtn,button('+ 新增记忆',()=>editor(ownerFilter?{scope:scopeFilter==='machine'?'machine':'project',owner:ownerFilter,tier:'rule',name:'',body:'',enabled:1}:undefined),'go'));
      const enabledMems=data.memories.filter(m=>m.enabled);
      const suspectMems=enabledMems.filter(m=>Number(m.suspect)===1);
      const l0Mems=enabledMems.filter(m=>normTier(m.tier)==='rule');
      let globalBytes=0,machineBytes=0,projectBytes=0;
      for(const m of l0Mems){
        const b=utf8Bytes(m.body);
        if(m.scope==='global')globalBytes+=b;
        else if(m.scope==='machine')machineBytes+=b;
        else projectBytes+=b;
      }
      const totalL0Bytes=globalBytes+machineBytes+projectBytes;
      const estTokens=Math.round(totalL0Bytes/3.5);
      const budgetPct=Math.min(100,(totalL0Bytes/BUDGET_MAX)*100);
      const budgetCls=totalL0Bytes>BUDGET_MAX?'is-over':totalL0Bytes>BUDGET_WARN?'is-warn':'is-ok';
      const budgetBar=h('div',{class:'knowledge-budget-bar '+budgetCls},
        h('div',{class:'knowledge-budget-head'},
          h('span',{class:'knowledge-budget-title',text:'📏 L0 铁律静态注入预算 (64 KB 上限)'}),
          h('span',{class:'knowledge-budget-nums'},
            h('strong',{text:`${(totalL0Bytes/1024).toFixed(1)} KB / 64.0 KB`}),
            h('small',{text:` · 约 ${estTokens.toLocaleString()} tokens（全局 ${(globalBytes/1024).toFixed(1)} KB · 项目 ${(projectBytes/1024).toFixed(1)} KB${machineBytes?' · 机器 '+(machineBytes/1024).toFixed(1)+' KB':''}）`})
          )
        ),
        h('div',{class:'knowledge-budget-track',title:`已用 ${(totalL0Bytes/1024).toFixed(1)} KB / 64.0 KB（36 KB 警戒线）`},
          h('div',{class:'knowledge-budget-fill',style:`width:${budgetPct.toFixed(1)}%`}),
          h('span',{class:'knowledge-budget-mark',style:'left:56.25%',title:'36 KB 建议警戒线'})
        )
      );
      const tierCounts={
        all:data.memories.length,
        rule:data.memories.filter(m=>normTier(m.tier)==='rule').length,
        brief:data.memories.filter(m=>normTier(m.tier)==='brief').length,
        wiki:data.memories.filter(m=>normTier(m.tier)==='wiki').length,
        suspect:data.memories.filter(m=>Number(m.suspect)===1).length
      };
      const tierTabsWrap=h('div',{class:'knowledge-tier-tabs'});
      const tierBtns=[];
      const syncTierTabs=()=>{for(const b of tierBtns)b.classList.toggle('go',b.dataset.tier===tierFilter);};
      for(const [tv,tl] of [
        ['all',`全部 (${tierCounts.all})`],
        ['rule',`L0 铁律 (${tierCounts.rule})`],
        ['brief',`L1 态势简报 (${tierCounts.brief})`],
        ['wiki',`L2 长记忆百科 (${tierCounts.wiki})`],
        ['suspect',`⚠️ 疑似过时 (${tierCounts.suspect})`]
      ]){
        const b=button(tl,()=>{tierFilter=tv;syncTierTabs();filter();});
        b.dataset.tier=tv;
        if(tv==='suspect'&&tierCounts.suspect>0)b.classList.add('has-suspect');
        tierBtns.push(b);tierTabsWrap.append(b);
      }
      syncTierTabs();
      const suspectBanner=suspectMems.length?h('div',{class:'knowledge-banner knowledge-suspect-banner'},
        h('span',{text:`⚠️ 疑似过时预警：当前有 ${suspectMems.length} 条启用记忆被标记为疑似过时，建议核查修订、降级为 L2 百科或解除标记。`}),
        button(tierFilter==='suspect'?'显示全部层级':`仅看疑似过时 (${suspectMems.length})`,()=>{
          tierFilter=tierFilter==='suspect'?'all':'suspect';
          syncTierTabs();
          filter();
        },'go')
      ):null;
      const groupsWrap=h('div',{class:'knowledge-groups'});
      content.append(
        ...(suspectBanner?[suspectBanner]:[]),
        ...(data.pendingReviews?[h('div',{class:'knowledge-banner',style:'border-left-color:#c97a10;background:#fff8eb'},
          h('span',{text:`⚠️ 当前有 ${data.pendingReviews} 条待审阅提案，点击直接看 Diff 确认、自动过筛或忽略。`}),
          button('前往待审阅队列',()=>{show('review');},'go'))]:[]),
        budgetBar,
        topBar,tierTabsWrap,groupsWrap);

      const filter=()=>{
        scopeFilter=scope.value;
        const q=search.value.trim().toLocaleLowerCase();
        const ownerLow=ownerFilter.trim().toLocaleLowerCase();
        const linkedIds=new Set();
        if(ownerLow){
          linkedIds.add(ownerLow);
          for(const p of data.projects||[]){
            if(String(p.id||'').toLowerCase()===ownerLow||String(p.mesh||'').toLowerCase()===ownerLow){
              if(p.id)linkedIds.add(String(p.id).toLowerCase());
              if(p.mesh)linkedIds.add(String(p.mesh).toLowerCase());
            }
          }
        }
        const list=data.memories.filter(m=>{
          const scopeOk=scope.value==='all'?true:(scope.value==='disabled'?!m.enabled:(m.enabled&&m.scope===scope.value));
          const tierOk=tierFilter==='all'?true:(tierFilter==='suspect'?Number(m.suspect)===1:normTier(m.tier)===tierFilter);
          const ownerOk=!ownerLow||linkedIds.has(String(m.owner||'').toLowerCase());
          const qOk=!q||[m.name,m.body,m.owner,m.source,m.suspect_reason||''].join(' ').toLocaleLowerCase().includes(q);
          return scopeOk&&tierOk&&ownerOk&&qOk;
        });
        countBadge.textContent=list.length+' 条记忆';
        selectAllBtn.onclick=()=>{for(const m of list)selected.set('m:'+m.id,{kind:'memory',id:m.id});selectionChanged();filter();};

        const sections=[];
        const buildGroup=(cls,iconStr,title,desc,items,subGroupFn=null)=>{
          if(!items.length)return;
          const groupBody=h('div',{class:'knowledge-group-body'});
          if(subGroupFn){
            const map=new Map();
            for(const item of items){
              const k=subGroupFn(item)||'未指定';
              if(!map.has(k))map.set(k,[]);
              map.get(k).push(item);
            }
            for(const [subKey,subItems] of map){
              const rawOwner=subKey.startsWith('项目：')?subKey.slice(3):'';
              const meshId=rawOwner?resolveMeshProjectId(rawOwner):'';
              const subHeader=h('div',{class:'knowledge-subgroup-head'},
                h('b',{text:subKey}),
                h('small',{class:'ghint',text:subItems.length+' 条'}),
                meshId?button('↗ 打开项目管理',()=>jumpToMeshProject(meshId)):null,
                button('勾选 '+subKey,()=>{for(const m of subItems)selected.set('m:'+m.id,{kind:'memory',id:m.id});selectionChanged();filter();}),
                button('取消',()=>{for(const m of subItems)selected.delete('m:'+m.id);selectionChanged();filter();}));
              const subGrid=h('div',{class:'knowledge-card-grid'},...subItems.map(renderMemoryCard));
              groupBody.append(h('div',{class:'knowledge-subgroup'},subHeader,subGrid));
            }
          }else{
            groupBody.append(h('div',{class:'knowledge-card-grid'},...items.map(renderMemoryCard)));
          }
          sections.push(h('section',{class:'knowledge-group '+cls},
            h('div',{class:'knowledge-group-head'},
              h('div',{class:'knowledge-group-title'},
                h('span',{class:'knowledge-group-icon',text:iconStr}),
                h('h3',{text:title}),
                h('span',{class:'knowledge-count-pill',text:items.length+' 条'}),
                h('small',{class:'ghint',text:desc})
              ),
              h('div',{class:'capi-btns'},
                button('勾选本组',()=>{for(const m of items)selected.set('m:'+m.id,{kind:'memory',id:m.id});selectionChanged();filter();}),
                button('取消本组',()=>{for(const m of items)selected.delete('m:'+m.id);selectionChanged();filter();}),
                button('整理本组',()=>{selected.clear();for(const m of items)selected.set('m:'+m.id,{kind:'memory',id:m.id});selectionChanged();say(`已选中「${title}」共 ${items.length} 条记忆 —— 请在下方确认整理方式与 AI 模型，点击「智能整理所选」开始分析`);show('review');})
              )
            ),
            groupBody));
        };

        const enabledList=list.filter(m=>m.enabled);
        const disabledList=list.filter(m=>!m.enabled);
        buildGroup('scope-global','🌐','共享全局记忆','跨机器通用研发规范与协作偏好，自动下发至所有在线电脑',enabledList.filter(m=>m.scope==='global'));
        buildGroup('scope-machine','💻','机器专属记忆','绑定特定电脑的本地路径、硬件与环境说明，仅下发至对应机器',enabledList.filter(m=>m.scope==='machine'),m=>'机器：'+(m.owner||'未指定'));
        buildGroup('scope-project','📁','项目专属记忆','随项目目录映射下发至对应工作区',enabledList.filter(m=>m.scope==='project'),m=>'项目：'+(m.owner||'未指定'));
        if(disabledList.length)buildGroup('scope-disabled','⏸','已停用记忆','保留历史但不参与下发同步',disabledList);
        if(!sections.length)sections.push(h('p',{class:'ghint',text:'当前筛选条件下没有匹配的记忆条目。'}));
        groupsWrap.replaceChildren(...sections);
      };
      search.addEventListener('input',filter);scope.addEventListener('change',filter);filter();
    }else if(mode==='sources'){
      const byMachine=new Map();
      for(const s of data.observed){
        if(!byMachine.has(s.machine))byMachine.set(s.machine,[]);
        byMachine.get(s.machine).push(s);
      }
      content.append(h('div',{class:'knowledge-banner'},
        h('span',{text:'📥 各电脑 Agent 每 5 分钟自动扫描并增量上报本地记忆文件。每日随日报自动审阅新增来源（无争议直接入库，矛盾项留待裁决）。'}),
        h('div',{class:'capi-btns'},
          button('增量自动审阅新来源',async()=>{
            say('正在增量审阅新采集的记忆来源…');
            const r=await net.post('/api/knowledge/review/auto',{});
            if(!r.ok){say(r.msg||'自动审阅失败',true);return;}
            await load();
            if(r.item?.skipped)say('没有新增或变更的待审阅来源（0 Token 消耗）');
            else say(`自动审阅完成：已直接入库 ${r.item.autoApplied||0} 条无争议记忆，${r.item.pendingManual||0} 组矛盾/争议待人工裁决`);
            if(r.item?.pendingManual>0)show('review');
          },'go'),
          button('勾选全部来源并智能整理',()=>{
            selected.clear();
            for(const m of data.memories.filter(x=>x.enabled))selected.set('m:'+m.id,{kind:'memory',id:m.id});
            for(const s of data.observed)selected.set('s:'+JSON.stringify([s.machine,s.path]),{kind:'observed',machine:s.machine,path:s.path});
            selectionChanged();say(`已选中全部 ${data.observed.length} 份采集来源（并附带 ${data.memories.filter(x=>x.enabled).length} 条已发布记忆用于去重比对）—— 请点击下方「智能整理所选」开始 AI 审阅`);show('review');
          }),
          button('取消全选',()=>{selected.clear();selectionChanged();draw();}))));
      const groupsWrap=h('div',{class:'knowledge-groups'});
      for(const [mach,items] of byMachine){
        const mInfo=data.machines.find(x=>x.name===mach);
        const cards=items.map(s=>h('div',{class:'knowledge-row knowledge-source-card'},
          h('div',{class:'knowledge-card-head'},
            h('label',{class:'knowledge-card-title'},
              check('s:'+JSON.stringify([s.machine,s.path]),{kind:'observed',machine:s.machine,path:s.path}),
              h('b',{text:s.machine+' · '+s.provider})
            ),
            h('div',{class:'knowledge-badges'},
              h('small',{class:'knowledge-badge scope-'+(s.scope||'machine'),text:s.scope==='global'?'全局候选':s.scope==='project'?'项目候选':'机器候选'}),
              s.updated?h('small',{class:'knowledge-badge source-badge',text:new Date(s.updated).toLocaleDateString()}):null
            )
          ),
          h('small',{class:'knowledge-path',text:s.path}),
          h('div',{class:'capi-btns'},button('查看并导入',async()=>{
            try{const d=await get('/observed?'+new URLSearchParams({machine:s.machine,path:s.path}));if(d.item)editor({scope:s.scope,owner:s.owner,name:s.path.split(/[\\/]/).pop(),body:d.item.body,enabled:1},s);}catch(e){say(e.message,true);}
          }))));
        groupsWrap.append(h('section',{class:'knowledge-group scope-machine'},
          h('div',{class:'knowledge-group-head'},
            h('div',{class:'knowledge-group-title'},
              h('span',{class:'knowledge-group-icon',text:'🖥️'}),
              h('h3',{text:mach}),
              h('span',{class:'knowledge-count-pill'+(mInfo?.online?' online':''),text:mInfo?.online?'在线':'离线'}),
              h('small',{class:'ghint',text:items.length+' 份采集文件'})
            ),
            h('div',{class:'capi-btns'},
              button('勾选该机器来源',()=>{for(const s of items)selected.set('s:'+JSON.stringify([s.machine,s.path]),{kind:'observed',machine:s.machine,path:s.path});selectionChanged();draw();}),
              button('取消该机器',()=>{for(const s of items)selected.delete('s:'+JSON.stringify([s.machine,s.path]));selectionChanged();draw();}),
              button('整理该机器来源',()=>{
                selected.clear();
                const enabledMems=data.memories.filter(x=>x.enabled&&(x.scope!=='machine'||x.owner===mach));
                for(const m of enabledMems)selected.set('m:'+m.id,{kind:'memory',id:m.id});
                for(const s of items)selected.set('s:'+JSON.stringify([s.machine,s.path]),{kind:'observed',machine:s.machine,path:s.path});
                selectionChanged();
                say(`已选中「${mach}」的 ${items.length} 份来源（并自动附带 ${enabledMems.length} 条现有记忆用于跨机器去重与归类）—— 请点击下方「智能整理所选」生成方案`);
                show('review');
              })
            )
          ),
          h('div',{class:'knowledge-group-body'},h('div',{class:'knowledge-card-grid'},...cards))));
      }
      content.append(groupsWrap);
    }else if(mode==='review'){
      reviewPanel=createReviewPanel({refs:()=>[...selected.values()],clearSelection:()=>{selected.clear();selectionChanged();},get,notify:say,applied:()=>refreshMetaOnly(),initialReviewId:data.latestReadyReviewId||null});content.append(reviewPanel.root);
    }else if(mode==='projects'){
      content.append(h('div',{class:'knowledge-banner'},h('span',{text:'📁 项目专属记忆下发到每台电脑登记的全部目录。目录内的 git 仓库会自动展开到同一仓库的所有 worktree；关联「项目管理」项目后，那里的工作区（数据、结果类除外）也会一起下发。'})));
      let meshProjects=[];const version=++seq;
      try{const r=await fetch('/api/mesh/projects',{cache:'no-store'});if(r.ok)meshProjects=(await r.json()).projects||[];}catch{}
      if(dead||mode!=='projects'||version!==seq)return;
      const id=h('input',{class:'field',placeholder:'项目 ID，例如 cem'}),name=h('input',{class:'field',placeholder:'项目名称'}),machine=h('input',{class:'field',placeholder:'机器名'}),path=h('input',{class:'field',placeholder:'该电脑上的绝对路径'});
      const form=h('form',{class:'knowledge-editor knowledge-card'},
        h('h3',{class:'knowledge-section-title',text:'新增项目或给项目添加目录'}),
        h('div',{class:'knowledge-editor-grid'},id,name,machine,path),
        h('div',{class:'capi-btns'},h('button',{class:'btn go',type:'submit',text:'添加目录'})));
      form.addEventListener('submit',e=>{e.preventDefault();post('project',{id:id.value.trim(),name:name.value.trim(),paths:machine.value.trim()?[{machine:machine.value.trim(),path:path.value.trim()}]:[]});});
      const grouped=new Map();
      for(const r of data.projects){if(!grouped.has(r.id))grouped.set(r.id,{id:r.id,name:r.name,mesh:r.mesh||'',dirs:[]});if(r.machine)grouped.get(r.id).dirs.push(r);}
      const listWrap=h('div',{class:'knowledge-card-grid'});
      for(const p of grouped.values()){
        const linked=meshProjects.find(m=>m.id===p.mesh);
        const pick=h('select',{class:'field',style:'max-width:220px'},h('option',{value:'',text:'不关联项目管理'}),
          ...meshProjects.map(m=>h('option',{value:m.id,text:m.name+'（'+(m.workspaces||[]).length+' 个工作区）',selected:m.id===p.mesh})));
        pick.addEventListener('change',()=>post('project',{id:p.id,name:p.name,mesh:pick.value,paths:[]}));
        const machines=[...new Set([...p.dirs.map(d=>d.machine),...data.deployments.filter(x=>x.target===p.id).map(x=>x.machine)])].sort();
        const rows=[];
        for(const m of machines){
          const dep=data.deployments.find(x=>x.machine===m&&x.target===p.id);
          rows.push(h('div',{class:'knowledge-group-head'},h('b',{text:'💻 '+m}),
            dep?h('small',{class:'knowledge-badge '+(dep.status==='applied'?'scope-machine':'scope-disabled'),text:dep.status==='applied'?'已同步':'冲突或未写入'}):h('small',{class:'ghint',text:'尚无下发记录'})));
          for(const d of p.dirs.filter(d=>d.machine===m))rows.push(h('div',{class:'knowledge-dep-row'},
            h('small',{class:'knowledge-path',text:d.path}),
            h('small',{class:'knowledge-badge scope-project',text:d.source==='linked'?'来自项目管理':'手动登记'}),
            ...(d.source==='manual'?[button('移除',()=>post('project',{id:p.id,name:p.name,paths:[{machine:m,path:d.path,remove:true}]}))]:[])));
          // What the agent actually wrote, including the worktrees it expanded and their branches.
          for(const x of dep?.dirs||[])rows.push(h('p',{class:'ghint knowledge-dep-row'+(x.ok?'':' bad'),
            text:'　↳ '+x.path+(x.branch?' ['+x.branch+']':'')+(x.source==='worktree'?' · worktree':'')+(x.ok?'':' · '+x.msg)}));
          if(dep?.detail)rows.push(h('p',{class:'ghint bad',text:dep.detail}));
        }
        listWrap.append(h('div',{class:'knowledge-row knowledge-fact scope-project'},
          h('div',{class:'knowledge-card-head'},h('b',{text:p.name+' · '+p.id}),
            h('small',{class:'knowledge-badge scope-project',text:data.memories.filter(x=>x.enabled&&x.scope==='project'&&x.owner===p.id).length+' 条记忆'})),
          h('div',{class:'capi-btns'},pick,linked?h('small',{class:'ghint',text:'项目管理：'+(linked.workspaces||[]).map(w=>w.machine+':'+w.path+(w.snapshot?.gitBranch?' ['+w.snapshot.gitBranch+']':'')).join('，')||'暂无工作区'}):null),
          ...rows,
          h('div',{class:'capi-btns'},
            linked?button('↗ 打开项目管理',()=>jumpToMeshProject(linked.id),'go'):null,
            button('改 ID',()=>{const to=prompt('新的项目 ID（记忆和目录一起迁移，旧 ID 的托管区块会被清理）',p.id);if(to&&to!==p.id)post('project',{op:'rename',id:p.id,to:to.trim(),name:prompt('项目名称',p.name)||p.name});}),
            button('删除项目',()=>{if(confirm('删除项目 '+p.id+'？项目下有启用的记忆时会拒绝删除。'))post('project',{op:'delete',id:p.id});}))));
      }
      content.append(form,listWrap);
    }else if(mode==='sync'){
      content.append(h('div',{class:'knowledge-banner'},h('span',{text:'🔄 记忆库发生变更时，NAS 实时推送到所有在线电脑并写入工具受管区块；离线电脑重连后自动补齐，本地每 5 分钟巡检一次。'})));
      const grid=h('div',{class:'knowledge-card-grid'});
      for(const m of data.machines){
        const deps=data.deployments.filter(x=>x.machine===m.name);
        const depRows=deps.map(x=>{
          const isBlockConflict=x.status==='conflict'&&/托管内容被本地修改|发现未登记的托管块/.test(String(x.detail||''));
          return h('div',{class:'knowledge-dep-row',style:'display:flex;align-items:center;justify-content:space-between;gap:8px'},
            h('p',{class:'ghint'+(x.status==='conflict'?' bad':''),style:'margin:0',
              text:x.machine+' / '+x.target+'：'+(x.status==='applied'?'已同步':'冲突或未写入')+(x.detail?' · '+x.detail:'')}),
            ...(isBlockConflict&&m.online?[button('以 NAS 为准重置托管块',async()=>{
              if(!confirm(`确认以 NAS 最新记忆重置「${m.name}」上「${x.target}」的托管区块吗？\n原文件会先自动备份，托管区块外的本地内容不会改动。`))return;
              await post('sync',{machine:m.name,target:x.target,forceReset:true});
            })]:[])
          );
        });
        grid.append(h('div',{class:'knowledge-row knowledge-machine-card '+(m.online?'is-online':'is-offline')},
          h('div',{class:'knowledge-card-head'},
            h('b',{text:m.name+(m.online?' · 在线':' · 离线')}),
            h('div',{class:'knowledge-badges'},
              h('small',{class:'knowledge-badge '+(m.archive?'scope-global':'scope-disabled'),text:'完整采集：'+(m.archive?'已接入':'待更新 agent')}),
              h('small',{class:'knowledge-badge '+(m.memory?'scope-machine':'scope-disabled'),text:'记忆下发：'+(m.memory?'已接入':'未开放')})
            )
          ),
          h('div',{class:'capi-btns'},
            button('同步记忆',()=>post('sync',{machine:m.name}),'go'),
            button('预览组合',async()=>{
              try{const d=await get('/preview?machine='+encodeURIComponent(m.name));content.replaceChildren(button('返回',draw),...d.targets.map(t=>h('div',{class:'knowledge-card'},h('h3',{text:t.target}),h('pre',{text:t.items.map(x=>'## '+x.name+'\n'+x.body).join('\n\n')}))));}catch(e){say(e.message,true);}
            })),
          ...(depRows.length?[h('div',{class:'knowledge-dep-list'},...depRows)]:[h('small',{class:'ghint',text:'暂无下发记录'})])
        ));
      }
      content.append(grid);
    }else if(mode==='health'){
      renderHealthView();
    }else{
      const version=++seq;
      try{const d=await get('/sources?limit=100&offset='+page*100);if(dead||version!==seq||mode!=='archive')return;
        content.append(h('div',{class:'knowledge-banner'},
          h('span',{text:'原生会话按字节保存，包含源记录中的工具输出、压缩内容和子会话。已校验表示该版本完整接收；外部附件和项目文件不由会话记录自动携带。'})));
        const grid=h('div',{class:'knowledge-card-grid'});
        for(const s of d.items){
          const links=h('div',{class:'capi-btns'},h('a',{class:'btn',text:'下载原始记录',href:'/api/knowledge/raw?'+new URLSearchParams({machine:s.machine,key:s.key,generation:s.generation})}));
          links.append(button('文件版本',async()=>{try{const versions=await get('/versions?'+new URLSearchParams({machine:s.machine,key:s.key}));content.replaceChildren(button('返回',draw),...versions.items.map(v=>h('div',{class:'knowledge-row knowledge-card'},h('small',{text:new Date(v.created).toLocaleString()+' · '+v.bytes+' 字节 · '+(v.complete?'已校验':'未完成')}),h('a',{class:'btn',text:'下载此版本',href:'/api/knowledge/raw?'+new URLSearchParams({machine:v.machine,key:v.key,generation:v.generation})}))));}catch(e){say(e.message,true);}}));
          if(s.complete&&s.kind==='native'&&s.provider!=='opencode'&&s.cwd)links.append(h('a',{class:'btn',text:'导出 OpenCode 接力会话',href:'/api/knowledge/opencode?'+new URLSearchParams({machine:s.machine,key:s.key,generation:s.generation})}));
          grid.append(h('div',{class:'knowledge-row knowledge-archive-card'},
            h('div',{class:'knowledge-card-head'},
              h('b',{text:s.machine+' · '+s.provider+' · '+s.session}),
              h('div',{class:'knowledge-badges'},
                h('small',{class:'knowledge-badge '+(s.kind==='native'?'scope-global':'scope-project'),text:s.kind}),
                h('small',{class:'knowledge-badge '+(s.complete?'scope-machine':'scope-disabled'),text:s.complete?'SHA-256 已校验':'同步中'})
              )
            ),
            h('small',{class:'knowledge-path',text:s.path}),
            h('small',{text:s.kind+' · '+fmtBytes(s.bytes)+' ('+s.bytes+' / '+s.size+' 字节) · '+(s.complete?'整文件 SHA-256 已校验':'同步中')+(s.parent?' · 父会话 '+s.parent:'')}),
            links));
        }
        content.append(grid,h('div',{class:'capi-btns knowledge-pager'},button('上一页',()=>{page=Math.max(0,page-1);draw();}),h('span',{text:'第 '+(page+1)+' 页'}),button('下一页',()=>{if(d.items.length===100){page++;draw();}})));
      }catch(e){say(e.message,true);}
    }
  }
  async function refreshMetaOnly(){try{const d=await get('');if(dead)return;data=d;stats.textContent='NAS SQLite：'+d.stats.versions+' 个原生会话归档文件，'+(d.stats.bytes/1048576).toFixed(1)+' MB；'+d.memories.length+' 条统一记忆。';renderKpis();}catch(e){say(e.message,true);}}
  async function load(){try{const d=await get('');if(dead)return;data=d;stats.textContent='NAS SQLite：'+d.stats.versions+' 个原生会话归档文件，'+(d.stats.bytes/1048576).toFixed(1)+' MB；'+d.memories.length+' 条统一记忆。';renderKpis();if(pendingCompose){const c=pendingCompose;pendingCompose=null;mode='memory';syncTabBtns();editor({scope:c.scope||'project',owner:c.owner||'',name:c.name||'',body:c.body||'',enabled:1});}else{await draw();}}catch(e){say(e.message,true);}}
  const tabBtns=[];
  const syncTabBtns=()=>{for(const b of tabBtns)b.classList.toggle('go',b.dataset.tab===mode);};
  const show=id=>{mode=id;seq++;syncTabBtns();draw();};
  const applyOpts=(opts={})=>{
    if(opts.scope)scopeFilter=opts.scope;
    if(opts.tier)tierFilter=opts.tier;
    if(opts.owner!==undefined)ownerFilter=opts.owner||'';
    if(opts.compose){
      mode='memory';seq++;syncTabBtns();
      if(data)editor({scope:opts.compose.scope||'project',owner:opts.compose.owner||'',tier:opts.compose.tier||'rule',name:opts.compose.name||'',body:opts.compose.body||'',enabled:1});
      else pendingCompose=opts.compose;
      return;
    }
    show(opts.tab||mode||'memory');
  };
  for(const [id,title]of [['memory','统一记忆'],['sources','记忆来源'],['review','对齐与智能整理'],['projects','项目目录'],['sync','同步状态'],['health','记忆健康'],['archive','完整会话']]){
    const b=button(title,()=>{if(id==='memory'&&mode!=='memory'){scopeFilter='all';tierFilter='all';ownerFilter='';}show(id);});b.dataset.tab=id;tabBtns.push(b);tabs.append(b);
  }
  syncTabBtns();
  const headerBar=h('div',{class:'knowledge-top-bar'},
    tabs,
    h('div',{class:'knowledge-toolbar knowledge-sel-bar'},
      selActions,
      refresh));
  root.append(kpiBar,headerBar,note,stats,content);load();return{root,show,applyOpts,destroy(){dead=true;seq++;reviewPanel?.destroy();}};
}
