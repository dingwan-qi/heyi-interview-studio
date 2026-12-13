import test from 'node:test';
import assert from 'node:assert/strict';
import {recall} from '../lib/memory.mjs';
import {streamedMessage} from '../lib/stream.mjs';
import {repositoryHits} from '../lib/vectors.mjs';
import {selectRepositoryMaterials} from '../lib/repository-context.mjs';

test('摘要增量更新，早期原话可召回，复盘只取真人早期证据',async()=>{
  const session={messages:Array.from({length:60},(_,i)=>({id:''+i,speakerId:i%2?'user':'lin',text:'第'+i+'轮'}))};
  session.messages[3].text='预算上限三万元，预留一周验收';
  session.messages[59].text='预算上限三万元';
  let n=0;
  const summarize=async(prev,added)=>{
    if(n++===0) assert.match(added,/预算上限/);
    else { assert.match(prev,/预算/); assert.doesNotMatch(added,/第1轮/); }
    return '预算三万';
  };
  const ctx=await recall(session,null,summarize);
  assert.ok(ctx.messages.some(m=>m.id==='3'));
  assert.equal(session.memory.through,48);
  const review=await recall(session,null,summarize,true);
  assert.ok(review.messages.filter(m=>Number(m.id)<48).every(m=>m.speakerId==='user'));
  assert.equal(n,1);
  session.messages.push(...Array.from({length:12},(_,i)=>({id:String(60+i),speakerId:'user',text:'新增'})));
  await recall(session,null,summarize);
  assert.equal(n,2);
  session.messages.push(...session.messages.slice(-12));
  await recall(session,null,async()=>{throw Error('timeout');});
  assert.match(session.memory.summary,/预算/);
});

test('混合检索能定位长文件深处的相关片段',async()=>{
  const corpora=[{repository:'demo/one',entries:[{name:'notes.md',text:'无关'.repeat(16000)+'延迟预算'.repeat(30)}]}];
  const session={topic:{prompt:'延迟预算'},messages:[]};
  const hits=await repositoryHits(corpora,session);
  assert.ok(hits.size);
  assert.match(selectRepositoryMaterials(corpora,session,hits)[0].text,/延迟预算/);
});

function response(parts,finish) {
  const frame=choice=>'data: '+JSON.stringify({choices:[choice]})+'\r\n\r\n';
  const raw=parts.map(delta=>frame({delta})).join('')+(finish?frame({finish_reason:finish})+'data: [DONE]\n\n':'');
  const bytes=new TextEncoder().encode(raw);
  return new Response(new ReadableStream({start(c){
    for(let i=0;i<bytes.length;i+=5)c.enqueue(bytes.slice(i,i+5));
    c.close();
  }}),{headers:{'content-type':'text/event-stream'}});
}
test('跨字节流式解析只展示发言，隐藏推理及引用，截断时报错',async()=>{
  const output=[];
  const parts=[{reasoning_content:'不可展示'},{content:'{"speech":"我建议'},{content:'先看\\"缓存\\"","citations":[]}'}];
  const msg=await streamedMessage(response(parts,'stop'),v=>output.push(v),true);
  assert.deepEqual(output,['我建议','先看"缓存"']);
  assert.deepEqual(JSON.parse(msg.content).citations,[]);
  await assert.rejects(streamedMessage(response(parts),()=>{},true),/Incomplete/);
});
test('工具调用流拼接参数，不展示工具数据',async()=>{
  const parts=['{"query":','"缓存"}'].map((args,i)=>({tool_calls:[{index:0,id:i?'':'t1',function:{name:i?'':'search_repo',arguments:args}}]}));
  const msg=await streamedMessage(response(parts,'tool_calls'),()=>assert.fail(),false);
  assert.deepEqual(JSON.parse(msg.tool_calls[0].function.arguments),{query:'缓存'});
});
