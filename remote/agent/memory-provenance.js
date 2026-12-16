'use strict';
// 记忆正文开头的「来源：…」「依据类型：…」「建议层级 …」句子只供 NAS 记忆审阅追溯，
// 导出给 agent（CLAUDE.md / AGENTS.md / GEMINI.md、L1 简报、MCP 检索）时去掉，节省启动上下文。
// 只处理正文第一段，按句删除；同段中的其他句子（如「使用前请核对」）保留。存储与审阅编辑不受影响。
const LEAD=/^(来源|依据类型|建议层级)/;
const OPEN='（(「『“[【',CLOSE='）)」』”]】';

function sentences(text){
  const out=[];let depth=0,cur='';
  for(const ch of text){
    cur+=ch;
    if(OPEN.includes(ch))depth++;
    else if(CLOSE.includes(ch))depth=Math.max(0,depth-1);
    else if(ch==='。'&&depth===0){out.push(cur);cur='';}
  }
  if(cur)out.push(cur);
  return out;
}

// 拆成 {provenance, body}：provenance 为首段中的来源类句子，body 为其余正文。
// 只有来源、没有正文时不拆（provenance 为空，body 为原文），与 stripProvenance 的「不导出空条目」一致。
function splitProvenance(body){
  const raw=String(body??'');
  const text=raw.replace(/^\s+/,'');
  if(!LEAD.test(text))return {provenance:'',body:raw};
  const gap=text.search(/\n[ \t]*\n/);
  const first=gap<0?text:text.slice(0,gap),rest=gap<0?'':text.slice(gap).replace(/^\s+/,'');
  const parts=sentences(first);
  const provenance=parts.filter(s=>LEAD.test(s.trim())).join('').trim();
  const kept=parts.filter(s=>!LEAD.test(s.trim())).join('').trim();
  const out=kept&&rest?kept+'\n\n'+rest:kept||rest;
  return out.trim()?{provenance,body:out}:{provenance:'',body:raw};
}

function stripProvenance(body){
  return splitProvenance(body).body;
}

// 把来源段接回正文开头；正文已自带来源开头（旧版核实 Agent 会原样保留）时不重复添加。
function joinProvenance(provenance,body){
  const p=String(provenance||'').trim(),b=String(body||'').trim();
  if(!p||!b||LEAD.test(b))return b;
  return p+'\n\n'+b;
}

module.exports={stripProvenance,splitProvenance,joinProvenance};
