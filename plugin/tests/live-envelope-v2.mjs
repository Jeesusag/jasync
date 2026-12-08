// Isolated interoperability fixture; never uses a real vault or key.
import assert from "node:assert/strict";
import { sealV2, openV2 } from "../src/crypto.ts";

const { JASYNC_LIVE_VAULT:vault, JASYNC_LIVE_DEVICE:device, JASYNC_LIVE_TOKEN:token, JASYNC_LIVE_URL:url } = process.env;
const context={vaultId:vault,deviceId:device,fileId:"ea000000-0000-4000-8000-000000000003",operationId:"ea000000-0000-4000-8000-000000000004",baseRevision:"0",kind:"put",payloadFormat:4};
const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
const plaintext=new TextEncoder().encode('{"version":4,"synthetic":true}');
const envelope=await sealV2(key,context,plaintext);
const b64=bytes=>Buffer.from(bytes).toString("base64");
const body=JSON.stringify({operation_id:context.operationId,file_id:context.fileId,base_revision:context.baseRevision,kind:context.kind,protocol_version:2,payload_format:context.payloadFormat,nonce:b64(envelope.nonce),ciphertext:b64(envelope.ciphertext)});
const base=`${url}/v2/vaults/${vault}`,headers={Authorization:`Bearer ${token}`,"Content-Type":"application/json"};
for(let i=0;i<2;i++){
  const response=await fetch(`${base}/operations`,{method:"POST",headers,body});
  assert.equal(response.status,200);
  assert.equal((await response.json()).cursor,"1");
}
const response=await fetch(`${base}/revisions/1`,{headers});
assert.equal(response.status,200);
const revision=await response.json();
assert.equal(revision.protocol_version,2);
const readContext={vaultId:vault,deviceId:revision.device_id,fileId:revision.file_id,operationId:revision.operation_id,baseRevision:revision.base_revision,kind:revision.kind,payloadFormat:revision.payload_format};
const readEnvelope={version:revision.protocol_version,nonce:new Uint8Array(Buffer.from(revision.nonce,"base64")),ciphertext:new Uint8Array(Buffer.from(revision.ciphertext,"base64"))};
assert.deepEqual(await openV2(key,readContext,readEnvelope),plaintext);
await assert.rejects(openV2(key,{...readContext,payloadFormat:3},readEnvelope));
await assert.rejects(openV2(key,{...readContext,deviceId:"ea000000-0000-4000-8000-000000000005"},readEnvelope));
