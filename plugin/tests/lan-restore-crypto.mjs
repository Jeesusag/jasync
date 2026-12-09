// Synthetic data only. Input and output are captured by the isolated Docker test.
import assert from "node:assert/strict";
import { createRecovery,recoverMasterKey } from "../src/recovery.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { seal,open } from "../src/crypto.ts";
import { Transport } from "../src/transport.ts";

let input="";for await(const chunk of process.stdin)input+=chunk;
const data=JSON.parse(input),context={vaultId:data.vault,fileId:data.fileId??"31000000-0000-4000-8000-000000000001",operationId:data.operationId??"32000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put"};
const encode=bytes=>Buffer.from(bytes).toString("base64"),decode=text=>new Uint8Array(Buffer.from(text,"base64"));
if(data.mode==="seed"){
  const recovery=await createRecovery(data.vault),root=await importVaultRoot(recovery.masterKey),key=await deriveDeviceKey(root,data.vault,data.device,"content");
  recovery.masterKey.fill(0);
  const sealed=await seal(key,context,new TextEncoder().encode("synthetic LAN restore"));
  const transport=new Transport(data.url,data.vault,data.token,async request=>{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body});return {status:response.status,text:await response.text()};},true,data.device);
  await transport.storeRecovery(recovery.envelope);
  await transport.submit({operationId:context.operationId,fileId:context.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:encode(sealed.nonce),ciphertext:encode(sealed.ciphertext)});
  process.stdout.write(JSON.stringify({code:recovery.code}));
}else if(data.mode==="live-verify"){
  const transport=new Transport(data.url,data.vault,data.token,async request=>{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body});return {status:response.status,text:await response.text()};},true,data.device);
  const envelope=await transport.recovery(),revision=await transport.revision("1");
  assert.equal(revision.device_id,data.writer);assert.equal(revision.operation_id,context.operationId);
  if(data.wrongCode)await assert.rejects(recoverMasterKey(data.wrongCode,envelope,data.vault));
  const raw=await recoverMasterKey(data.code,envelope,data.vault),root=await importVaultRoot(raw);raw.fill(0);
  const key=await deriveDeviceKey(root,data.vault,data.writer,"content"),plain=await open(key,context,{version:1,nonce:decode(revision.nonce),ciphertext:decode(revision.ciphertext)});
  assert.equal(new TextDecoder().decode(plain),"synthetic LAN restore");plain.fill(0);
}else if(data.mode==="verify"){
  const wrong=(data.code[0]==="A"?"B":"A")+data.code.slice(1);
  await assert.rejects(recoverMasterKey(wrong,data.envelope,data.vault));
  const raw=await recoverMasterKey(data.code,data.envelope,data.vault),root=await importVaultRoot(raw);raw.fill(0);
  const key=await deriveDeviceKey(root,data.vault,data.device,"content"),plain=await open(key,context,{version:1,nonce:decode(data.nonce),ciphertext:decode(data.ciphertext)});
  assert.equal(new TextDecoder().decode(plain),"synthetic LAN restore");
  const corrupted=decode(data.ciphertext);corrupted[0]^=1;
  await assert.rejects(open(key,context,{version:1,nonce:decode(data.nonce),ciphertext:corrupted}));
}else throw new Error("invalid synthetic test mode");
