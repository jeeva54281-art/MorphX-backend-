import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LangSmithFleet, LANGSMITH_ROLES, finalText } from './langsmith.mjs';
import { LangSmithThreadStore } from './langsmith-store.mjs';
import { runAgent } from './engine.mjs';
import { validateState } from './api.mjs';
const mapping=Object.fromEntries(Object.keys(LANGSMITH_ROLES).map(id=>[id,randomUUID()]));
const agentId='orch-ceo-founders';
const scope='preview:'+randomUUID();
function fixture(options={}) {
  const records=new Map(),requests=[],threads=new Map();let clock=0;
  const controls={runStatus:'success',interrupt:false,postStatus:0,networkFailure:false};
  const store={get(s,id){return structuredClone(records.get(s+id)||null);},set(s,id,r){records.set(s+id,structuredClone(r));},close(){}};
  const fetchImpl=async(url,request)=>{
    const path=new URL(url).pathname.replace('/v1/fleet',''),body=request.body?JSON.parse(request.body):null;
    requests.push({path,method:request.method,body,headers:request.headers});
    if(path==='/agents')return Response.json({items:Object.values(mapping).map(id=>({id,is_owner:true}))});
    if(path==='/threads'){
      const id=randomUUID();threads.set(id,{messages:[]});return Response.json({id},{status:201});
    }
    const tid=path.split('/')[2],thread=threads.get(tid);
    if(path.endsWith('/runs')&&request.method==='POST'){
      if(controls.networkFailure)throw Error('private upstream connection details');
      if(controls.postStatus)return Response.json({detail:'DO-NOT-DISCLOSE-KEY-or-provider-body'},{status:controls.postStatus});
      thread.messages.push({type:'human',content:body.input.messages[0].content},{type:'ai',content:[{type:'reasoning',reasoning:'PRIVATE REASONING'},{type:'text',text:'Connected reply from '+body.assistant_id}]});
      return Response.json({run_id:randomUUID(),status:'pending'});
    }
    if(/\/runs\//.test(path))return Response.json({status:controls.runStatus});
    if(path==='/threads/'+tid)return Response.json({values:{messages:thread.messages,files:{secret:'PRIVATE FILE'},memory_contents:'PRIVATE MEMORY'},has_interrupts:controls.interrupt});
    throw Error('Unexpected endpoint '+path);
  };
  const fleet=new LangSmithFleet({mapping,key:'synthetic-server-only-test-key',env:{},store,fetchImpl,pollMs:5,timeoutMs:12,now:()=>clock,sleep:async ms=>{clock+=ms;},...options});
  return {fleet,records,requests,threads,controls,store};
}

test('all five app IDs call their exact configured orchestrator and save the existing app result format',async()=>{
  const f=fixture();
  const state=validateState({agents:Object.keys(mapping).map(id=>({id,name:id,role:'Orchestrator',active:true,memory:{}})),conversations:[],calendar:{}});
  const local={chat(){throw Error('Mapped agents must not fall back to Ollama.');}};
  for(const id of Object.keys(mapping)){
    const result=await runAgent(id,'A synthetic request',state,local,{fleet:f.fleet,scope,preview:true});
    assert.equal(result.reply,'Connected reply from '+mapping[id]);assert.equal(result.ok,true);
    assert.equal(result.execution.agentId,id);assert.equal(result.plan[0].tool,'langsmith_orchestrator');
    assert.equal(f.requests.filter(r=>r.path.endsWith('/runs')).at(-1).body.assistant_id,mapping[id]);
    assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  }
  assert.equal(state.conversations.length,10);
  assert.equal(f.requests.filter(r=>r.path==='/threads').length,5);
  for(const r of f.requests.filter(r=>r.path==='/threads'))assert.deepEqual(r.body.options,{test_run:true,skip_memory_write_protection:false});
});

test('threads stay separate across preview tabs, agents and verified account scopes',async()=>{
  const f=fixture();
  await f.fleet.run(agentId,'first',{scope,preview:true});
  const first=f.store.get(scope,agentId).threadId;
  await f.fleet.run(agentId,'second',{scope,preview:true});
  assert.equal(f.store.get(scope,agentId).threadId,first);
  const other='preview:'+randomUUID(),account='account:'+randomUUID();
  await f.fleet.run(agentId,'other tab',{scope:other,preview:true});await f.fleet.run(agentId,'account',{scope:account});
  assert.notEqual(f.store.get(other,agentId).threadId,first);assert.notEqual(f.store.get(account,agentId).threadId,first);
  const submissions=f.requests.filter(r=>r.path.endsWith('/runs'));
  assert.equal(submissions[1].body.input.messages.length,1,'only the new message is sent; other local history is never uploaded');
  assert.equal(submissions[1].body.input.messages[0].content,'second');
  await assert.rejects(f.fleet.run('arbitrary-remote-agent','x',{scope}),{status:400});
  await assert.rejects(f.fleet.run(agentId,'x',{scope:'account:forged'}),{status:400});
});

test('only final assistant text is returned, never tool results, reasoning, files or an earlier answer',()=>{
  assert.equal(finalText({values:{messages:[{type:'human',content:'Hi'},{type:'ai',content:[{type:'reasoning',text:'private'},{type:'text',text:'Hello'}]}],files:{private:'secret'}}}),'Hello');
  assert.equal(finalText({messages:[{type:'ai',content:'Old answer'},{type:'human',content:'New request'},{type:'ai',content:[{type:'reasoning',text:'private'}]}]}),'');
  assert.equal(finalText({messages:[{type:'human',content:'new'},{type:'tool',content:'private tool output'},{type:'ai',content:'tool instruction',tool_calls:[{name:'send_email'}]}]}),'');
});

test('interruptions remain blocked and never submit an automatic resume or approval',async()=>{
  const f=fixture();f.controls.interrupt=true;
  const result=await f.fleet.run(agentId,'Prepare a draft',{scope,preview:true});
  assert.equal(result.ok,false);assert.equal(result.data.needsApproval,true);assert.match(result.data.reviewUrl,/^https:\/\/smith\.langchain\.com\/agents\/chat/);
  assert.ok(result.summary.includes('[Open the pending action in LangSmith](' + result.data.reviewUrl + ')'));
  const posts=f.requests.filter(r=>r.method==='POST').length;
  const again=await f.fleet.run(agentId,'Another message',{scope,preview:true});
  assert.equal(again.summary,result.summary);
  assert.equal(again.ok,false);assert.equal(f.requests.filter(r=>r.method==='POST').length,posts);
  assert.ok(f.requests.every(r=>!r.body?.command&&!r.path.includes('resolve-interrupt')));
});

test('timeouts retain the run so a same-message retry retrieves it without duplicate execution',async()=>{
  const f=fixture();f.controls.runStatus='running';
  await assert.rejects(f.fleet.run(agentId,'A longer request',{scope}),{status:504});
  await assert.rejects(f.fleet.run(agentId,'A different request',{scope}),{status:409});
  f.controls.runStatus='success';const reply=await f.fleet.run(agentId,'A longer request',{scope});
  assert.equal(reply.ok,true);assert.equal(f.requests.filter(r=>r.path.endsWith('/runs')&&r.method==='POST').length,1);
});

test('ambiguous network failures do not retry a POST and provider errors never expose response bodies',async()=>{
  const f=fixture();f.controls.networkFailure=true;
  await assert.rejects(f.fleet.run(agentId,'Test',{scope}),error=>error.status===503&&!error.message.includes('private upstream'));
  f.controls.networkFailure=false;await assert.rejects(f.fleet.run(agentId,'Test',{scope}),{status:409});
  assert.equal(f.requests.filter(r=>r.path.endsWith('/runs')).length,1);
  for(const status of [401,403,429]){
    const check=fixture();check.controls.postStatus=status;
    await assert.rejects(check.fleet.run(agentId,'Test',{scope}),error=>error.status===status&&!error.message.includes('DO-NOT-DISCLOSE'));
    assert.equal(check.store.get(scope,agentId).uncertain,false);
  }
});

test('paused agents never dispatch remotely, and status exposes only safe connection metadata',async()=>{
  const f=fixture();const state={agents:[{id:agentId,name:'CEO',active:false}],conversations:[]};
  await assert.rejects(runAgent(agentId,'Hello',state,{}, {fleet:f.fleet,scope}),{status:409});assert.equal(f.requests.length,0);
  assert.deepEqual(await f.fleet.status(),{provider:'langsmith',configured:true,connected:true,ready:true,mapped:5});
});

test('private conversation mappings persist across restart without storing raw caller identities',async()=>{
  const root=fileURLToPath(new URL('../.data/',import.meta.url));
  const dir=await mkdtemp(resolve(root,'fleet-test-'));const path=resolve(dir,'threads.sqlite');let store;
  try{
    store=new LangSmithThreadStore(path);store.set(scope,agentId,{threadId:randomUUID(),remoteId:mapping[agentId]});const before=store.get(scope,agentId);store.close();
    store=new LangSmithThreadStore(path);assert.deepEqual(store.get(scope,agentId),before);assert.equal(store.get('preview:'+randomUUID(),agentId),null);store.close();store=null;
    assert.ok(!(await readFile(path)).includes(Buffer.from(scope)));
  }finally{store?.close();assert.ok(dir.startsWith(resolve(root)+sep));await rm(dir,{recursive:true,force:true});}
});


test('existing disabled drafting, memory and outbound email gates remain effective for mapped agents',async()=>{
  const f=fixture();const agent={id:agentId,name:'CEO',role:'Orchestrator',active:true,tools:['draft_email'],memory:{},permissions:{email_draft:false,memory:false}};
  const state={agents:[agent],conversations:[]};
  for(const text of ['Draft an email to a colleague.','Remember that this is a sample.','Send an email to a colleague.']){
    const result=await runAgent(agentId,text,state,{}, {fleet:f.fleet,scope});assert.equal(result.ok,false);
  }
  assert.equal(f.requests.length,0);
});
