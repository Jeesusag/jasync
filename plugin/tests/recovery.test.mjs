import test from "node:test";
import assert from "node:assert/strict";
import { createRecovery, recoverMasterKey } from "../src/recovery.ts";

test("recovery wraps a random master key and rejects a wrong code or context",async()=>{
  const vault="10000000-0000-4000-8000-000000000001";
  const created=await createRecovery(vault);
  assert.equal(created.code.length,43); assert.equal(created.masterKey.length,32);
  assert.deepEqual(await recoverMasterKey(created.code,created.envelope,vault),created.masterKey);
  const wrong=(created.code[0]==="A"?"B":"A")+created.code.slice(1);
  await assert.rejects(recoverMasterKey(wrong,created.envelope,vault));
  await assert.rejects(recoverMasterKey(created.code,created.envelope,"10000000-0000-4000-8000-000000000002"));
  const altered={...created.envelope,nonce:(created.envelope.nonce[0]==="A"?"B":"A")+created.envelope.nonce.slice(1)};
  await assert.rejects(recoverMasterKey(created.code,altered,vault));
  await assert.rejects(recoverMasterKey(created.code,{...created.envelope,kdf:"unsupported"},vault));
});

test("oversized recovery fields are rejected before base64 decoding or key derivation",async()=>{
  const vault="10000000-0000-4000-8000-000000000001",validCode="A".repeat(43);
  const envelope={version:1,vaultId:vault,kdf:"argon2id-v19-m65536-t3-p1",salt:"A".repeat(22),nonce:"A".repeat(16),ciphertext:"A".repeat(64)};
  const original=globalThis.atob;let calls=0;
  globalThis.atob=value=>{calls++;return original(value);};
  try{
    await assert.rejects(recoverMasterKey("A".repeat(1000000),envelope,vault),/Invalid recovery data/);
    assert.equal(calls,0);
    await assert.rejects(recoverMasterKey(validCode,{...envelope,ciphertext:"A".repeat(1000000)},vault),/Invalid recovery data/);
    assert.equal(calls,3);
  }finally{globalThis.atob=original;}
});

test("randomness failure clears partially generated recovery secrets",async()=>{
  const vault="10000000-0000-4000-8000-000000000001",original=crypto.getRandomValues,seen=[];
  try{
    crypto.getRandomValues=function(buffer){seen.push(buffer);buffer.fill(0xa5);if(seen.length===4)throw new Error("synthetic randomness failure");return buffer;};
    await assert.rejects(createRecovery(vault),/synthetic randomness failure/);
    assert.equal(seen.length,4);assert.deepEqual([...seen[0]],Array(32).fill(0));assert.deepEqual([...seen[1]],Array(32).fill(0));
  }finally{crypto.getRandomValues=original;}
});

test("recovery reports bounded progress without changing derived keys or exposing UI failures",async()=>{
  const vault="10000000-0000-4000-8000-000000000001",createdProgress=[],openedProgress=[];
  const created=await createRecovery(vault,percent=>{createdProgress.push(percent);if(percent===1)throw new Error("synthetic UI error");});
  const opened=await recoverMasterKey(created.code,created.envelope,vault,percent=>openedProgress.push(percent));
  assert.deepEqual(opened,created.masterKey);opened.fill(0);created.masterKey.fill(0);
  for(const values of [createdProgress,openedProgress]){
    assert.ok(values.length>1 && values.length<=101);assert.equal(values.at(-1),100);
    assert.ok(values.every((value,index)=>Number.isInteger(value) && value>=0 && value<=100 && (index===0 || values[index-1]<value)));
  }
});
