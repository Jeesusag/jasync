import test from "node:test";
import assert from "node:assert/strict";
import { Transport, TransportError, redeemPairing } from "../src/transport.ts";

const vault="10000000-0000-4000-8000-000000000001", token="A".repeat(43);
const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
test("sends stable encrypted operations and scopes authentication",async()=>{
  const requests=[]; const t=new Transport("https://example.test",vault,token,async r=>{requests.push(r);return {status:200,text:'{"cursor":"1"}'};});
  assert.equal(await t.submit(op),"1"); assert.equal(await t.submit(op),"1");
  assert.equal(requests[0].body,requests[1].body); assert.equal(requests[0].headers.Authorization,`Bearer ${token}`);
  assert.equal(requests[0].url,`https://example.test/v1/vaults/${vault}/operations`);
  assert.ok(!requests[0].url.includes(token));
});
test("requires TLS outside explicit loopback tests and rejects errors",async()=>{
  const request=async()=>({status:409,text:'sensitive server output'});
  assert.throws(()=>new Transport("http://example.test",vault,token,request));
  assert.throws(()=>new Transport("https://user:pass@example.test",vault,token,request));
  const t=new Transport("http://127.0.0.1:8787",vault,token,request,true);
  await assert.rejects(t.submit(op),error=>error instanceof TransportError && error.status===409 && !error.message.includes("sensitive"));
});
test("rejects invalid revision pages and nonmonotonic cursors",async()=>{
  const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
  const t=new Transport("https://example.test",vault,token,async()=>({status:200,text:JSON.stringify([revision])}));
  assert.equal((await t.changes("0"))[0].cursor,"1");
  await assert.rejects(t.changes("1")); await assert.rejects(t.changes("01"));
});
test("redeems a code without placing it in the URL",async()=>{
  let captured; const device="20000000-0000-4000-8000-000000000001";
  const result=await redeemPairing("https://example.test",token,async request=>{captured=request; return {status:200,text:JSON.stringify({vault_id:vault,device_id:device,token})};});
  assert.equal(result.deviceId,device); assert.equal(result.vaultId,vault);
  assert.equal(captured.url,"https://example.test/v1/pair/redeem"); assert.equal(JSON.parse(captured.body).code,token);
  assert.ok(!captured.url.includes(token));
  await assert.rejects(redeemPairing("http://example.test",token,async()=>({status:200,text:"{}"})));
});
test("stores and fetches only an encrypted recovery envelope",async()=>{
  const envelope={version:1,vaultId:vault,kdf:"argon2id-v19-m65536-t3-p1",salt:"A".repeat(22),nonce:"A".repeat(16),ciphertext:"A".repeat(64)};
  let saved;
  const t=new Transport("https://example.test",vault,token,async request=>{
    if(request.method==="PUT"){saved=JSON.parse(request.body);return {status:204,text:""};}
    return {status:200,text:JSON.stringify(saved)};
  });
  await t.storeRecovery(envelope);assert.equal(saved.vault_id,vault);assert.equal(saved.ciphertext,envelope.ciphertext);
  assert.deepEqual(await t.recovery(),envelope);
  await assert.rejects(t.storeRecovery({...envelope,vaultId:"10000000-0000-4000-8000-000000000002"}));
});
