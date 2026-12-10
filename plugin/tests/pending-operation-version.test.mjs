import test from "node:test";
import assert from "node:assert/strict";
import { encodeAttachment } from "../src/attachment-payload.ts";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";
import { inspectPendingPayload,pendingOperationVersion } from "../src/pending-operation-version.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
async function seal(key,plain,v2=false){return sealPendingEnvelope(key,{vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},plain,v2?{deviceId:device,payloadFormat:2}:undefined);}

test("authenticated canonical attachments are classified in bounded text chunks",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),plain=encodeAttachment("synthetic.bin",new Uint8Array(2*1024*1024));
  for(const v2 of [false,true]){
    const op=await seal(key,plain,v2),original=TextDecoder.prototype.decode;let largest=0,yielded=false;
    try{
      TextDecoder.prototype.decode=function(input,...rest){largest=Math.max(largest,input?.byteLength??0);return original.call(this,input,...rest);};
      setTimeout(()=>{yielded=true;},0);
      assert.equal(await pendingOperationVersion(key,vault,op,device),2);assert.ok(largest<=32768);assert.equal(yielded,true);
    }finally{TextDecoder.prototype.decode=original;}
  }
  plain.fill(0);
});

test("historical JSON layouts remain readable while ambiguous or damaged content is rejected",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),encoder=new TextEncoder();
  const historical=await seal(key,encoder.encode('{"content":"AA==","path":"synthetic.bin","type":"attachment","version":2}'));
  assert.equal(await inspectPendingPayload(key,vault,historical,version=>version),2);
  for(const text of ['{"version":2,"type":"attachment","path":"synthetic.bin","content":"AB=="}','{"version":2,"type":"attachment","path":"synthetic.bin","content":"AA==","version":4}']){
    await assert.rejects(pendingOperationVersion(key,vault,await seal(key,encoder.encode(text))));
  }
});
