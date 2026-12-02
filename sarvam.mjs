import { request } from 'node:https';
import { getCACertificates, rootCertificates } from 'node:tls';
import { randomBytes } from 'node:crypto';
import { AUDIO_LIMIT } from './speech.mjs';
const fail=(status,message)=>Object.assign(new Error(message),{status});
const ORIGIN='https://api.sarvam.ai';

// No redirects, global TLS changes, SDK downloads or browser credentials.
export function sarvamFetch(url,{method='POST',headers={},body,signal}={}){
  return new Promise((resolve,reject)=>{
    const target=new URL(url);
    if(target.origin!==ORIGIN)return reject(Error('Invalid Sarvam origin.'));
    const req=request(target,{method,headers,family:4,ca:[...rootCertificates,...getCACertificates('system')],signal},res=>{
      let size=0;const chunks=[];
      res.on('data',chunk=>{size+=chunk.length;if(size>1000000)req.destroy(Error('Sarvam response size limit.'));else chunks.push(chunk);});
      res.on('error',reject);res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));
    });
    req.setTimeout(65000,()=>req.destroy(Error('Sarvam request timed out.')));req.on('error',reject);req.end(body);
  });
}
async function call(key,path,body,headers,{fetchImpl,signal,timeout=65000}={}){
  if(!key)throw fail(503,'Sarvam is not configured. Add the server key to the private .env file.');
  if(signal?.aborted)throw fail(499,'Voice input was cancelled.');
  const combined=signal?AbortSignal.any([signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout);
  let response;
  try{response=await fetchImpl(ORIGIN+path,{method:'POST',headers:{'api-subscription-key':key,...headers},body,redirect:'error',signal:combined});}
  catch{
    if(signal?.aborted)throw fail(499,'Voice input was cancelled.');
    throw fail(combined.aborted?504:503,combined.aborted?'Sarvam took too long. Try a shorter request.':'Cannot reach Sarvam. Check your connection and try again.');
  }
  if(!response.ok){
    const code=response.status;
    const message=code===401||code===403?'Sarvam rejected the API key or this service is unavailable for the key. Check its access and credits.'
      :code===402?'Sarvam credits are exhausted. Add credits to continue.'
      :code===429?'Sarvam has reached its request limit. Please wait and try again.'
      :code===413?'The recording is too large. Hold the orb for a shorter message.'
      :code===422||code===400?(path==='/speech-to-text'?'Sarvam could not read this recording. Use clear speech under 30 seconds.':'Sarvam rejected this chat request. Check the configured model and try again.')
      :'Sarvam could not complete this request. Please try again.';
    throw fail([401,403,402,429,413,422,400].includes(code)?code:502,message);
  }
  try{return await response.json();}catch{throw fail(502,'Sarvam returned an unreadable response.');}
}
export class SarvamChat {
  constructor({key=process.env.SARVAM_API_KEY,model=process.env.MORPHX_SARVAM_CHAT_MODEL||'sarvam-105b-conversations',fetchImpl=sarvamFetch}={}){
    if(!['sarvam-105b-conversations','sarvam-105b'].includes(model))throw Error('Choose a supported Sarvam chat model.');
    this.key=key;this.model=model;this.fetch=fetchImpl;this.connected=null;
  }
  async status(){return {provider:'sarvam',model:this.model,configured:Boolean(this.key),connected:this.connected,ready:Boolean(this.key)};}
  async chat(messages,{signal}={}){
    const data=await call(this.key,'/v1/chat/completions',JSON.stringify({model:this.model,messages,stream:false,reasoning_effort:null,max_tokens:1024,temperature:.3}),{'Content-Type':'application/json'},{fetchImpl:this.fetch,signal});
    const message=data.choices?.[0]?.message;
    if(message?.tool_calls?.length)throw fail(502,'Sarvam requested a tool this chat cannot execute. Please ask for a draft or an explanation.');
    const text=typeof message?.content==='string'?message.content.trim():'';
    if(!text)throw fail(502,'Sarvam returned no answer. Please try again.');
    this.connected=true;return text.slice(0,16000);
  }
}
const audioTypes={'audio/webm':'webm','audio/mp4':'m4a','audio/ogg':'ogg','audio/wav':'wav','audio/x-wav':'wav'};
const languages=new Set(['hi-IN','bn-IN','kn-IN','ml-IN','mr-IN','od-IN','pa-IN','ta-IN','te-IN','en-IN','gu-IN','as-IN','ur-IN','ne-IN','kok-IN','ks-IN','sd-IN','sa-IN','sat-IN','mni-IN','brx-IN','mai-IN','doi-IN']);
export function speechLanguage(value){if(!value||['auto','unknown'].includes(value))return 'unknown';if(/^en(?:-|$)/i.test(value))return 'en-IN';return languages.has(value)?value:'unknown';}
export class SarvamSpeech {
  constructor({key=process.env.SARVAM_API_KEY,model=process.env.MORPHX_SARVAM_SPEECH_MODEL||'saaras:v4',fetchImpl=sarvamFetch}={}){
    if(!['saaras:v4','saaras:v3'].includes(model))throw Error('Choose a supported Sarvam speech model.');
    this.key=key;this.model=model;this.fetch=fetchImpl;this.pending=false;
  }
  status(){return {available:Boolean(this.key),engine:'sarvam',model:this.model,maxRecordingMs:29000,autoDetect:true};}
  warm(){} // No recording or provider request is made until an intentional hold.
  close(){}
  async transcribe(audio,language,{signal,contentType='audio/webm'}={}){
    if(this.pending)throw fail(429,'A recording is still being transcribed. Please wait.');
    if(signal?.aborted)throw fail(499,'Voice input was cancelled.');
    const type=String(contentType).split(';')[0].toLowerCase();
    if(!audioTypes[type])throw fail(415,'This recording format is not supported.');
    if(!Buffer.isBuffer(audio)||!audio.length)throw fail(400,'No audio was captured. Hold the orb and speak again.');
    if(audio.length>AUDIO_LIMIT)throw fail(413,'The recording is too large. Try a shorter message.');
    this.pending=true;
    try{
      const boundary='----MorphX'+randomBytes(16).toString('hex'),parts=[];
      for(const [name,value]of Object.entries({model:this.model,mode:'transcribe',language_code:speechLanguage(language)}))parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice.${audioTypes[type]}"\r\nContent-Type: ${type}\r\n\r\n`),audio,Buffer.from(`\r\n--${boundary}--\r\n`));
      const body=Buffer.concat(parts);
      const data=await call(this.key,'/speech-to-text',body,{'Content-Type':'multipart/form-data; boundary='+boundary,'Content-Length':String(body.length)},{fetchImpl:this.fetch,signal});
      if(signal?.aborted)throw fail(499,'Voice input was cancelled.');
      if(typeof data.transcript!=='string')throw fail(502,'Sarvam returned no transcript. Hold the orb and try again.');
      return {text:data.transcript.trim().slice(0,12000),engine:'sarvam',model:this.model,language:typeof data.language_code==='string'?data.language_code:null};
    }finally{this.pending=false;}
  }
}
