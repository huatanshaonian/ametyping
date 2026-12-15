'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {stripProvenance}=require('../agent/memory-provenance');

test('drops a leading provenance paragraph entirely', ()=>{
  const body='来源：nas:nightly/2026-12-09/262459eaa33f。依据类型：查证（2026-12-09 日报）。\n\nAWS 上 frp 的管理页为 https://frp.huatan.org。';
  assert.equal(stripProvenance(body),'AWS 上 frp 的管理页为 https://frp.huatan.org。');
});

test('keeps non-provenance sentences of the first paragraph', ()=>{
  const body='来源：huatanshaonian:C:/x/datacat-design.md（2026-12-06）。下列内容是记录当日的状态，使用前查账本 docs/inventory.md。\n\n- 条目';
  assert.equal(stripProvenance(body),'下列内容是记录当日的状态，使用前查账本 docs/inventory.md。\n\n- 条目');
});

test('does not split on 。 inside brackets or quotes', ()=>{
  const body='来源：nas:nightly/a（原文写“上线。实测”）。依据类型：实测（读 5 份 .out。）。建议层级 rule。使用前请核对。\n\n正文';
  assert.equal(stripProvenance(body),'使用前请核对。\n\n正文');
});

test('handles 来源为 / 来源记录日期 variants', ()=>{
  assert.equal(stripProvenance('来源为 dell97 上的 Claude 项目记忆，各项日期见括号。进入任务时以仓库实际状态为准。\n\n正文'),'进入任务时以仓库实际状态为准。\n\n正文');
  assert.equal(stripProvenance('来源记录日期：2026-09-01 与 2026-09-14；git.huatan.org 一项补充自 x（2026-12-06）。\n来源记录日期：同上。\n\n- a\n- b'),'- a\n- b');
});

test('leaves bodies without leading provenance untouched', ()=>{
  for(const body of ['用户 2026-09-08 要求：所有算例存 npz。\n\n来源：别处。','- 来源：列表项不动\n\n正文','',undefined]){
    assert.equal(stripProvenance(body),String(body??''));
  }
});

test('never empties a provenance-only memory', ()=>{
  const body='来源：nas:retro/x。';
  assert.equal(stripProvenance(body),body);
});

const fs=require('fs'),os=require('os'),path=require('path'),crypto=require('crypto');
const {createMemorySync}=require('../agent/memory-sync');
const {openVault}=require('../server/vault/database');
const {createMemory}=require('../server/vault/memory');
const {createTools}=require('../server/vault/mcp');
const PROV='来源：nas:nightly/2026-12-09/262459eaa33f。依据类型：查证（2026-12-09 日报）。使用前请核对。\n\n';

test('memory-sync exports (CLAUDE.md / briefs / per-item files) omit leading provenance', async ()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ame-prov-sync-')),home=path.join(tmp,'home');
  fs.mkdirSync(home,{recursive:true});
  const sync=createMemorySync({home,name:'test-box',send:()=>{},folder:async p=>path.resolve(p),canWrite:()=>true,enabled:true,autoApply:true,worktrees:async()=>[],gitExclude:async()=>{}});
  await sync.handle({t:'memory-bundle',machine:'test-box',projects:[],targets:[{target:'global',revision:crypto.createHash('sha256').update('g').digest('hex'),items:[
    {id:'r1',name:'规则',scope:'global',tier:'rule',body:PROV+'规则正文'},
    {id:'b1',name:'简报',scope:'global',tier:'brief',body:PROV+'简报正文'},
  ]}]});
  const mem=path.join(home,'.ametyping','memory');
  for(const file of [path.join(home,'.claude','CLAUDE.md'),path.join(mem,'briefs','global.md'),path.join(mem,'exports','global','r1.md'),path.join(mem,'exports','global','b1.md')]){
    const text=fs.readFileSync(file,'utf8');
    assert.ok(!text.includes('262459eaa33f')&&!text.includes('依据类型'),file);
    assert.ok(text.includes('使用前请核对。'),file);
  }
  assert.ok(fs.readFileSync(path.join(home,'.claude','CLAUDE.md'),'utf8').includes('规则正文'));
});

test('MCP brief/search omit provenance; memory_get keeps the full body', async ()=>{
  const vault=openVault(fs.mkdtempSync(path.join(os.tmpdir(),'ame-prov-mcp-')));
  try{
    const memory=createMemory(vault);
    const r=memory.save({scope:'global',owner:'',name:'frp 管理页',body:PROV+'frp 管理页正文',tier:'rule'});
    memory.save({scope:'global',owner:'',name:'简报',body:PROV+'简报正文',tier:'brief'});
    const api=createTools({vault,memory,getEmbed:()=>null});
    const search=await api.call('memory_search',{query:'frp'});
    const hit=search.items.find(x=>x.id===r.id);
    assert.equal(hit.body,'使用前请核对。\n\nfrp 管理页正文');
    const brief=await api.call('memory_brief',{});
    assert.ok(brief.items.length&&brief.items.every(x=>!x.body.includes('来源')));
    assert.equal((await api.call('memory_get',{id:r.id})).body,PROV+'frp 管理页正文');
  }finally{vault.close?.();}
});
