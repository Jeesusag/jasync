import test from "node:test";
import assert from "node:assert/strict";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";
import { open,openV2 } from "../src/crypto.ts";
import { decodeBase64 } from "../src/base64.ts";

const context={vaultId:"10000000-0000-4000-8000-000000000001",fileId:"20000000-0000-4000-8000-000000000001",operationId:"30000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put"};
const deviceId="40000000-0000-4000-8000-000000000001";

test("large encrypted envelopes yield during encoding and preserve authenticated metadata",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const plain=Uint8Array.from({length:2*1024*1024},(_,i)=>(i*37)%251),original=crypto.subtle.encrypt;
  try{
    for(const version of [1,2]){
      let yielded=false;const options={deviceId,payloadFormat:2};
      crypto.subtle.encrypt=async function(...args){
        const result=await original.apply(this,args);
        setTimeout(()=>{yielded=true;options.payloadFormat=1;},0);
        return result;
      };
      const operation=await sealPendingEnvelope(key,context,plain,version===2?options:undefined);
      assert.equal(yielded,true);
      const envelope={version,nonce:decodeBase64(operation.nonce,12),ciphertext:decodeBase64(operation.ciphertext,plain.length+16)};
      const recovered=version===1?await open(key,context,envelope):await openV2(key,{...context,deviceId,payloadFormat:2},envelope);
      assert.deepEqual(recovered,plain);
      if(version===2)assert.equal(operation.payloadFormat,2);
    }
  }finally{crypto.subtle.encrypt=original;}
});

test("ciphertext encoding remains canonical around block boundaries",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),boundary=3*262144;
  for(const length of [0,1,2,3,boundary-17,boundary-16,boundary-15,boundary+1]){
    const plain=Uint8Array.from({length},(_,i)=>i%251),op=await sealPendingEnvelope(key,context,plain);
    const ciphertext=decodeBase64(op.ciphertext,length+16);
    assert.equal(op.ciphertext,Buffer.from(ciphertext).toString("base64"));
    assert.deepEqual(await open(key,context,{version:1,nonce:decodeBase64(op.nonce,12),ciphertext}),plain);
  }
});
