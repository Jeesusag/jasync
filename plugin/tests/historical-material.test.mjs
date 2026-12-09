import test from "node:test";
import assert from "node:assert/strict";
import { historicalMaterial } from "../src/historical-material.ts";
import { seal } from "../src/crypto.ts";

test("historical lookup refuses substituted cursors, identities and deletions before decryption",async()=>{
  const fileId="40000000-0000-4000-8000-000000000001",revision={cursor:"2",file_id:fileId,kind:"put"};
  let keyReads=0;const options={isActive:()=>true,vaultId:"10000000-0000-4000-8000-000000000001",configDir:".obsidian",transport:{revision:async()=>revision},deviceKey:async()=>{keyReads++;throw new Error("unexpected key");}};
  await assert.rejects(historicalMaterial(options,fileId,"1"),/does not belong/);
  revision.cursor="1";revision.file_id="40000000-0000-4000-8000-000000000002";
  await assert.rejects(historicalMaterial(options,fileId,"1"),/does not belong/);
  revision.file_id=fileId;revision.kind="delete";
  await assert.rejects(historicalMaterial(options,fileId,"1"),/not a live revision/);assert.equal(keyReads,0);
});
test("historical lookup rejects a changed server revision after decryption",async()=>{
  const vaultId="10000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",operationId="30000000-0000-4000-8000-000000000001";
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const sealed=await seal(key,{vaultId,fileId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content:"original"})));
  const b64=bytes=>Buffer.from(bytes).toString("base64"),revision={cursor:"1",file_id:fileId,operation_id:operationId,device_id:device,base_revision:"0",kind:"put",protocol_version:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)};
  let calls=0;const options={vaultId,configDir:".obsidian",isActive:()=>true,deviceKey:async()=>key,transport:{revision:async()=>++calls===1?revision:{...revision,operation_id:crypto.randomUUID()}}};
  await assert.rejects(historicalMaterial(options,fileId,"1"),/Historical revision changed/);
});
