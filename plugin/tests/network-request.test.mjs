import test from "node:test";
import assert from "node:assert/strict";
import { strictRequester } from "../src/network-request.ts";
import { NetworkError,retryableSyncError } from "../src/retry.ts";

const request={url:"https://example.test/v1",method:"GET",headers:{Authorization:"synthetic"},throw:false};
test("rate-limit wait is bounded and read only from a visible response header",async()=>{
  const original=globalThis.fetch;
  try{
    for(const [header,expected] of [["60",60],["1",1],["3600",3600],["0",undefined],["3601",undefined],["tomorrow",undefined],["999999999",undefined],[null,undefined]]){
      globalThis.fetch=async()=>({status:429,headers:{get:()=>header},body:null});
      const response=await strictRequester(request);assert.equal(response.retryAfterSeconds,expected);
    }
    globalThis.fetch=async()=>({status:200,headers:{get:()=>"60"},body:null});
    assert.equal((await strictRequester(request)).retryAfterSeconds,undefined);
  }finally{globalThis.fetch=original;}
});
test("a shorter request timeout aborts the in-flight fetch",async()=>{
  const original=globalThis.fetch;let aborted=false;
  try{
    globalThis.fetch=async(_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener("abort",()=>{aborted=true;reject(new DOMException("aborted","AbortError"));},{once:true}));
    await assert.rejects(strictRequester({...request,timeoutMs:5}),NetworkError);assert.equal(aborted,true);
    await assert.rejects(strictRequester({...request,timeoutMs:0}),/Invalid request timeout/);
  }finally{globalThis.fetch=original;}
});
test("deadline completes even when fetch ignores abort and disposes a late response",async()=>{
  const original=globalThis.fetch;let resolveFetch,aborted=false,cancelled=false;
  try{
    globalThis.fetch=async(_url,options)=>{options.signal.addEventListener("abort",()=>{aborted=true;});return new Promise(resolve=>{resolveFetch=resolve;});};
    await assert.rejects(strictRequester({...request,timeoutMs:5}),NetworkError);assert.equal(aborted,true);
    resolveFetch({status:200,body:{cancel:async()=>{cancelled=true;}}});await new Promise(resolve=>setTimeout(resolve,0));assert.equal(cancelled,true);
  }finally{globalThis.fetch=original;}
});
test("deadline completes while a response body read ignores cancellation",async()=>{
  const original=globalThis.fetch;let resolveRead,cancelled=false,released=false;
  try{
    globalThis.fetch=async()=>({status:200,body:{getReader:()=>({read:()=>new Promise(resolve=>{resolveRead=resolve;}),cancel:()=>{cancelled=true;return new Promise(()=>{});},releaseLock:()=>{released=true;}})}});
    await assert.rejects(strictRequester({...request,timeoutMs:5}),NetworkError);assert.equal(cancelled,true);
    resolveRead({done:true});await new Promise(resolve=>setTimeout(resolve,0));assert.equal(released,true);
  }finally{globalThis.fetch=original;}
});
test("fetch connectivity and timeout failures are classified without leaking details",async()=>{
  const original=globalThis.fetch;
  try{
    for(const failure of [new TypeError("synthetic sensitive URL"),new DOMException("synthetic timeout","AbortError")]){
      globalThis.fetch=async()=>{throw failure;};
      await assert.rejects(strictRequester(request),error=>error instanceof NetworkError && retryableSyncError(error) && !error.message.includes("synthetic"));
    }
    const local=new Error("local failure");globalThis.fetch=async()=>{throw local;};
    await assert.rejects(strictRequester(request),error=>error===local && !retryableSyncError(error));
  }finally{globalThis.fetch=original;}
});
test("response stream failures are retryable, while local processing errors are not",async()=>{
  const original=globalThis.fetch;let released=false;
  try{
    globalThis.fetch=async()=>({status:200,body:{getReader:()=>({read:async()=>{throw new TypeError("stream failed");},releaseLock:()=>{released=true;}})}});
    await assert.rejects(strictRequester(request),NetworkError);assert.equal(released,true);
    globalThis.fetch=async()=>({status:200,body:{getReader:()=>{throw new TypeError("local reader failure");}}});
    await assert.rejects(strictRequester(request),error=>error instanceof TypeError && !retryableSyncError(error));
  }finally{globalThis.fetch=original;}
});
test("streaming decode handles UTF-8 boundaries and rejects oversized responses",async()=>{
  const original=globalThis.fetch;let cancelled=false,released=false;
  try{
    const bytes=new TextEncoder().encode('contenido 😀 sintético'),parts=[bytes.slice(0,11),bytes.slice(11,13),bytes.slice(13)];
    globalThis.fetch=async()=>({status:200,body:{getReader:()=>({read:async()=>parts.length?{done:false,value:parts.shift()}:{done:true},releaseLock:()=>{released=true;}})}});
    assert.equal((await strictRequester(request)).text,'contenido 😀 sintético');assert.equal(released,true);
    const malformed=[Uint8Array.of(0x61,0xf0),Uint8Array.of(0x9f,0x62)];
    globalThis.fetch=async()=>({status:200,body:{getReader:()=>({read:async()=>malformed.length?{done:false,value:malformed.shift()}:{done:true},releaseLock:()=>{}})}});
    assert.equal((await strictRequester(request)).text,new TextDecoder().decode(Uint8Array.of(0x61,0xf0,0x9f,0x62)));
    let first=true;released=false;
    globalThis.fetch=async()=>({status:200,body:{getReader:()=>({read:async()=>first?(first=false,{done:false,value:new Uint8Array(35_010_001)}):{done:true},cancel:async()=>{cancelled=true;},releaseLock:()=>{released=true;}})}});
    await assert.rejects(strictRequester(request),/Response too large/);assert.equal(cancelled,true);assert.equal(released,true);
  }finally{globalThis.fetch=original;}
});
test("many tiny response fragments reconstruct the exact text",async()=>{
  const original=globalThis.fetch,text="nota😀".repeat(6000),bytes=new TextEncoder().encode(text);let offset=0;
  try{
    globalThis.fetch=async()=>({status:200,body:{getReader:()=>({read:async()=>offset<bytes.length?{done:false,value:bytes.subarray(offset,++offset)}:{done:true},releaseLock:()=>{}})}});
    assert.equal((await strictRequester(request)).text,text);
  }finally{globalThis.fetch=original;}
});
test("an oversized response fails promptly when stream cancellation never settles",async()=>{
  const original=globalThis.fetch;let aborted=false,released=false;
  try{
    globalThis.fetch=async(_url,options)=>{options.signal.addEventListener("abort",()=>{aborted=true;});return {status:200,body:{getReader:()=>({read:async()=>({done:false,value:new Uint8Array(35_010_001)}),cancel:()=>new Promise(()=>{}),releaseLock:()=>{released=true;}})}};};
    let timer;try{
      await assert.rejects(Promise.race([strictRequester(request),new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error("stalled")),1000);})]),/Response too large/);
    }finally{clearTimeout(timer);}
    assert.equal(aborted,true);assert.equal(released,true);
  }finally{globalThis.fetch=original;}
});
