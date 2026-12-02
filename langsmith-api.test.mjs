import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { createBackend } from './api.mjs';
const agentId='orch-ceo-founders';
const seed=()=>({agents:[{id:agentId,name:'CEO',role:'Orchestrator',active:true,memory:{},remoteId:'forged-remote-id'}],calendar:{},conversations:[]});
function fixture(t,{host='127.0.0.1',protectedAccounts=true}={}){
  const calls=[];let accountReads=0;
  const fleet={has:id=>id===agentId,run:async(...args)=>{calls.push(args);return {ok:true,summary:'Real orchestrator reply',data:{provider:'langsmith'}};},status:async()=>({provider:'langsmith',ready:true,mapped:5}),close(){}};
  const backend=createBackend({host,port:8000,databasePath:':memory:',ai:{status:async()=>({ready:true}),chat(){throw Error('Must not use local AI.');}},fleet,authProvider:{configured:protectedAccounts},workspaceStore:protectedAccounts?{read(){accountReads++;throw Error('Preview touched an account.');},write(){accountReads++;throw Error('Preview wrote an account.');}}:null,speech:{close(){}}});
  t.after(()=>backend.close());
  async function send(path,body,{remote='127.0.0.1',cookie='',preview=true,extra={}}={}){
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    Object.assign(req,{url:path,method:body?'POST':'GET',socket:{remoteAddress:remote},headers:{host:host+':8000',...(body?{'content-type':'application/json'}:{}),...(preview?{'x-morphx-preview':'app'}:{}),cookie,...extra}});
    const headers={};let status,payload;
    const res={writeHead(value,h){status=value;Object.assign(headers,h);},setHeader(k,v){headers[k]=v;},end(value){payload=value?JSON.parse(value):null;}};
    await backend.handle(req,res);return {status,body:payload,headers};
  }
  return {calls,send,reads:()=>accountReads};
}

test('preview calls the private orchestrator with a tab scope and never touches account storage',async t=>{
  const f=fixture(t),session=randomUUID();
  const result=await f.send('/api/preview/agents/run',{agentId,text:'Hello',previewSession:session,state:seed(),threadId:'forged-thread'},{cookie:'morphx_session=unrelated;morphx_auth=unrelated'});
  assert.equal(result.status,200);assert.equal(result.body.reply,'Real orchestrator reply');assert.equal(result.body.state.conversations.length,2);
  assert.deepEqual(f.calls[0],[agentId,'Hello',{scope:'preview:'+session,preview:true}]);assert.equal(f.reads(),0);assert.equal(result.headers['Set-Cookie'],undefined);
  assert.ok(!JSON.stringify(result.body).includes('forged-remote-id'));
});

test('missing preview identities, cross-site callers and LAN preview requests cannot invoke the owner key',async t=>{
  const f=fixture(t),body={agentId,text:'Hello',state:seed()};
  assert.equal((await f.send('/api/preview/agents/run',body)).status,400);
  assert.equal((await f.send('/api/preview/agents/run',{...body,previewSession:randomUUID()},{remote:'10.0.0.12'})).status,403);
  assert.equal((await f.send('/api/preview/agents/run',{...body,previewSession:randomUUID()},{extra:{origin:'https://untrusted.example'}})).status,403);
  assert.equal(f.calls.length,0);
});

test('desktop account execution still uses the protected workspace flow and a separate scope',async t=>{
  const f=fixture(t,{protectedAccounts:false});
  const boot=await f.send('/api/bootstrap',{state:seed()},{preview:false});
  const cookie=boot.headers['Set-Cookie'].split(';')[0];
  const result=await f.send('/api/agents/run',{agentId,text:'A task'},{cookie,preview:false});
  assert.equal(result.status,200);assert.equal(result.body.revision,2);assert.match(f.calls[0][2].scope,/^local:[a-f0-9]{64}$/);assert.equal(f.calls[0][2].preview,false);
});

test('unconfigured remote accounts cannot use personal private agents even if other app APIs are reachable',async t=>{
  const f=fixture(t,{host:'0.0.0.0',protectedAccounts:false});
  const boot=await f.send('/api/bootstrap',{state:seed()},{remote:'10.0.0.12',preview:false});
  const cookie=boot.headers['Set-Cookie'].split(';')[0];
  const result=await f.send('/api/agents/run',{agentId,text:'A task'},{remote:'10.0.0.12',cookie,preview:false});
  assert.equal(result.status,403);assert.equal(f.calls.length,0);
});
