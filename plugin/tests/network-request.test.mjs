import test from "node:test";
import assert from "node:assert/strict";
import { strictRequester } from "../src/network-request.ts";
import { NetworkError,retryableSyncError } from "../src/retry.ts";

const request={url:"https://example.test/v1",method:"GET",headers:{Authorization:"synthetic"},throw:false};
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
