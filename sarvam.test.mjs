import test from 'node:test';
import assert from 'node:assert/strict';
import { SarvamChat,SarvamSpeech,speechLanguage } from './sarvam.mjs';
import { createBackend } from './api.mjs';
import { Readable } from 'node:stream';
const key='synthetic-private-key';
function capture(result){const calls=[];return {calls,fetchImpl:async(url,options)=>{calls.push({url,...options});return Response.json(result);}};}

test('Sarvam chat uses the conversational model, disables reasoning and exposes only the answer',async()=>{
  const f=capture({choices:[{message:{content:'Hello MorphX',reasoning_content:'PRIVATE THOUGHTS'}}]});
  const chat=new SarvamChat({key,fetchImpl:f.fetchImpl});
  assert.equal(await chat.chat([{role:'user',content:'Hello'}]),'Hello MorphX');
  const request=f.calls[0],body=JSON.parse(request.body);
  assert.equal(request.url,'https://api.sarvam.ai/v1/chat/completions');assert.equal(body.model,'sarvam-105b-conversations');assert.equal(body.reasoning_effort,null);assert.equal(body.stream,false);
  assert.equal(request.headers['api-subscription-key'],key);assert.ok(!request.body.includes(key));assert.equal(request.redirect,'error');
  assert.equal((await chat.status()).connected,true);assert.ok(!JSON.stringify(await chat.status()).includes(key));
});

test('speech preserves multilingual text, auto-detects language, and sends the correct MIME type',async()=>{
  for(const [type,ext]of [['audio/webm;codecs=opus','webm'],['audio/mp4','m4a'],['audio/wav','wav']]){
    const f=capture({transcript:'कल meeting at five बजे',language_code:'hi-IN'}),speech=new SarvamSpeech({key,fetchImpl:f.fetchImpl});
    const result=await speech.transcribe(Buffer.from('synthetic audio'),'unknown',{contentType:type});
    assert.equal(result.text,'कल meeting at five बजे');assert.equal(result.engine,'sarvam');assert.equal(result.language,'hi-IN');
    const request=f.calls[0],body=request.body.toString();
    assert.equal(request.url,'https://api.sarvam.ai/speech-to-text');assert.match(body,new RegExp('filename="voice\\.'+ext+'"'));assert.match(body,/name="language_code"\r\n\r\nunknown/);assert.match(body,/saaras:v4/);assert.match(body,/name="mode"\r\n\r\ntranscribe/);
    assert.ok(!body.includes(key));assert.ok(!JSON.stringify(speech.status()).includes(key));assert.equal(speech.status().maxRecordingMs,29000);
  }
});

test('opening speech status never requests audio or calls the provider, and missing keys never make requests',async()=>{
  const f=capture({}),speech=new SarvamSpeech({key:'',fetchImpl:f.fetchImpl});speech.status();speech.warm();
  await assert.rejects(speech.transcribe(Buffer.from('test'),'auto'),{status:503});
  await assert.rejects(new SarvamChat({key:'',fetchImpl:f.fetchImpl}).chat([]),{status:503});assert.equal(f.calls.length,0);
});

test('language codes support automatic detection and sanitize unsupported or malformed input',()=>{
  for(const value of [undefined,'auto','unknown','invalid\r\nheader'])assert.equal(speechLanguage(value),'unknown');
  for(const value of ['en-US','en-GB','en-IN'])assert.equal(speechLanguage(value),'en-IN');
  assert.equal(speechLanguage('hi-IN'),'hi-IN');assert.equal(speechLanguage('ta-IN'),'ta-IN');
});

test('provider failures are safe, service-specific and never return raw errors or switch providers',async()=>{
  for(const code of [400,401,402,403,429,500]){
    const fetchImpl=async()=>Response.json({error:{message:'PRIVATE '+key}},{status:code});
    await assert.rejects(new SarvamChat({key,fetchImpl}).chat([]),error=>error.status>=400&&!error.message.includes(key)&&!error.message.includes('PRIVATE')&&!error.message.includes('recording'));
  }
  for(const message of [{content:null},{content:'',reasoning_content:'private'},{content:'private tool instructions',tool_calls:[{name:'send_email'}]}]){
    await assert.rejects(new SarvamChat({key,...capture({choices:[{message}]})}).chat([]),{status:502});
  }
});

test('speech cancellation ignores late results and the concurrency lock releases after failure',async()=>{
  let finish,calls=0;const fetchImpl=async()=>{calls++;return new Promise(resolve=>{finish=resolve;});};
  const speech=new SarvamSpeech({key,fetchImpl}),abort=new AbortController();
  const first=speech.transcribe(Buffer.from('synthetic'),'auto',{signal:abort.signal});
  await assert.rejects(speech.transcribe(Buffer.from('second'),'auto'),{status:429});
  abort.abort();finish(Response.json({transcript:'late result'}));await assert.rejects(first,{status:499});assert.equal(calls,1);
  const again=speech.transcribe(Buffer.from('new'),'auto');finish(Response.json({transcript:'new result'}));assert.equal((await again).text,'new result');
});

test('empty, oversized and unsupported recordings never reach Sarvam',async()=>{
  const f=capture({}),speech=new SarvamSpeech({key,fetchImpl:f.fetchImpl});
  await assert.rejects(speech.transcribe(Buffer.alloc(0),'auto'),{status:400});
  await assert.rejects(speech.transcribe(Buffer.alloc(8*1024*1024+1),'auto'),{status:413});
  await assert.rejects(speech.transcribe(Buffer.from('test'),'auto',{contentType:'text/plain'}),{status:415});
  const abort=new AbortController();abort.abort();await assert.rejects(speech.transcribe(Buffer.from('test'),'auto',{signal:abort.signal}),{status:499});assert.equal(f.calls.length,0);
});


test('the app gateway routes main chat to Sarvam, keeps Fleet separate, and preserves the recorded audio format',async()=>{
  const calls=[],fleetCalls=[];
  const fetchImpl=async(url,options)=>{calls.push({url,...options});return Response.json(url.endsWith('/speech-to-text')?{transcript:'कल meeting है',language_code:'hi-IN'}:{choices:[{message:{content:'Sarvam main chat reply'}}]});};
  const backend=createBackend({host:'127.0.0.1',port:8000,databasePath:':memory:',workspaceStore:null,authProvider:{configured:false},ai:new SarvamChat({key,fetchImpl}),speech:new SarvamSpeech({key,fetchImpl}),fleet:{has:id=>id==='orch-ceo-founders',run:async(id,text,context)=>{fleetCalls.push(context);return {ok:true,summary:'Fleet reply',data:{provider:'langsmith'}};},close(){}}});
  async function send(path,body,contentType='application/json'){
    const req=Readable.from([Buffer.isBuffer(body)?body:Buffer.from(JSON.stringify(body))]);
    Object.assign(req,{url:path,method:'POST',socket:{remoteAddress:'127.0.0.1'},headers:{host:'127.0.0.1:8000','content-type':contentType,'x-morphx-preview':'app','x-morphx-speech-language':'unknown'}});
    let status,result;await backend.handle(req,{on(){},removeListener(){},writeHead(s){status=s;},end(data){result=JSON.parse(data);}});return {status,result};
  }
  const state={agents:[{id:'morph',name:'MORPH',role:'Companion',active:true,memory:{}},{id:'orch-ceo-founders',name:'CEO',role:'Orchestrator',active:true,memory:{}}],conversations:[],calendar:{}};
  try{
    const chat=await send('/api/preview/agents/run',{agentId:'morph',text:'Hello',state});assert.equal(chat.status,200);assert.equal(chat.result.reply,'Sarvam main chat reply');
    const remote=await send('/api/preview/agents/run',{agentId:'orch-ceo-founders',text:'Hello',state,previewSession:'11111111-1111-4111-8111-111111111111'});assert.equal(remote.result.reply,'Fleet reply');assert.equal(fleetCalls.length,1);assert.equal(calls.length,1);
    const voice=await send('/api/voice/transcribe',Buffer.from('synthetic audio'),'audio/mp4');assert.equal(voice.status,200);assert.equal(voice.result.text,'कल meeting है');assert.match(calls.at(-1).body.toString(),/filename="voice.m4a"/);
    assert.ok(!JSON.stringify(voice.result).includes(key));
  }finally{backend.close();}
});
