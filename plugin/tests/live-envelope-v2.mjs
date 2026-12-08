// Isolated interoperability fixture; never uses a real vault or key.
import assert from "node:assert/strict";
import { sealFolderOperationV2,openFolderOperationV2 } from "../src/folder-operation.ts";

const { JASYNC_LIVE_VAULT:vault, JASYNC_LIVE_DEVICE:device, JASYNC_LIVE_TOKEN:token, JASYNC_LIVE_URL:url } = process.env;
const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
const payload={version:4,type:"folder",action:"create",path:"synthetic-empty"};
const op=await sealFolderOperationV2(key,vault,device,"ea000000-0000-4000-8000-000000000003","0",payload);
const body=JSON.stringify({operation_id:op.operationId,file_id:op.fileId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,payload_format:op.payloadFormat,nonce:op.nonce,ciphertext:op.ciphertext});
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
assert.deepEqual(await openFolderOperationV2(key,vault,revision),payload);
await assert.rejects(openFolderOperationV2(key,vault,{...revision,payload_format:3}));
await assert.rejects(openFolderOperationV2(key,vault,{...revision,device_id:"ea000000-0000-4000-8000-000000000005"}));
