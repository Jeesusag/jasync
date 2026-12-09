import test from "node:test";
import assert from "node:assert/strict";
import { historicalMaterial,verifyHistoricalMaterial } from "../src/historical-material.ts";
import { seal } from "../src/crypto.ts";
import { Transport,operationDigest } from "../src/transport.ts";

test("historical lookup refuses substituted cursors, identities and deletions before decryption",async()=>{
  const fileId="40000000-0000-4000-8000-000000000001",revision={cursor:"2",file_id:fileId,kind:"put"};
  let keyReads=0;const options={isActive:()=>true,vaultId:"10000000-0000-4000-8000-000000000001",configDir:".obsidian",transport:{revision:async()=>revision},deviceKey:async()=>{keyReads++;throw new Error("unexpected key");}};
  await assert.rejects(historicalMaterial(options,fileId,"1"),/does not belong/);
  revision.cursor="1";revision.file_id="40000000-0000-4000-8000-000000000002";
  await assert.rejects(historicalMaterial(options,fileId,"1"),/does not belong/);
  revision.file_id=fileId;revision.kind="delete";
  await assert.rejects(historicalMaterial(options,fileId,"1"),/not a live revision/);assert.equal(keyReads,0);
});
test("historical verification uses compact digest and falls back to a full revision",async()=>{
  const vaultId="10000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",operationId="30000000-0000-4000-8000-000000000001";
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),sealed=await seal(key,{vaultId,fileId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content:"original"})));
  const b64=bytes=>Buffer.from(bytes).toString("base64"),op={fileId,operationId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)};
  const revision={cursor:"1",file_id:fileId,operation_id:operationId,device_id:device,base_revision:"0",kind:"put",protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext},digest=await operationDigest(vaultId,device,op);
  let mode="compact",full=0,compact=0;
  const transport=new Transport("https://example.test",vaultId,"A".repeat(43),async request=>{
    if(request.url.endsWith("/digest")){compact++;return mode==="missing"?{status:404,text:""}:{status:200,text:JSON.stringify({cursor:"1",digest:mode==="changed"?"A".repeat(43)+"=":digest})};}
    full++;return {status:200,text:JSON.stringify(revision)};
  });
  const options={vaultId,configDir:".obsidian",isActive:()=>true,deviceKey:async()=>key,transport};
  const material=await historicalMaterial(options,fileId,"1");assert.equal(full,1);assert.equal(compact,1);
  await verifyHistoricalMaterial(options,"1",material.historyAnchor,material.historyDigest);assert.equal(full,1);assert.equal(compact,2);
  mode="changed";await assert.rejects(verifyHistoricalMaterial(options,"1",material.historyAnchor,material.historyDigest),/Historical revision changed/);
  mode="missing";await verifyHistoricalMaterial(options,"1",material.historyAnchor,material.historyDigest);assert.equal(full,2);
});
test("historical lookup rejects a changed server revision after decryption",async()=>{
  const vaultId="10000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",operationId="30000000-0000-4000-8000-000000000001";
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const sealed=await seal(key,{vaultId,fileId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content:"original"})));
  const b64=bytes=>Buffer.from(bytes).toString("base64"),revision={cursor:"1",file_id:fileId,operation_id:operationId,device_id:device,base_revision:"0",kind:"put",protocol_version:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)};
  let calls=0;const options={vaultId,configDir:".obsidian",isActive:()=>true,deviceKey:async()=>key,transport:{revision:async()=>++calls===1?revision:{...revision,operation_id:crypto.randomUUID()}}};
  await assert.rejects(historicalMaterial(options,fileId,"1"),/Historical revision changed/);
});
