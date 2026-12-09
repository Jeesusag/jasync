// Test-only fixed recovery code and token; never use them for actual vaults.
import assert from "node:assert/strict";
import { KeySession } from "../src/key-session.ts";
import { Transport } from "../src/transport.ts";
import { TransportV2 } from "../src/transport-v2.ts";
import { openFolderOperationV2 } from "../src/folder-operation.ts";

const vault="ed000000-0000-4000-8000-000000000001",device="ed000000-0000-4000-8000-000000000002";
const {JASYNC_TEST_RESTORE_URL:url,JASYNC_TEST_RESTORE_TOKEN:token}=process.env;
const requester=async request=>{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});return {status:response.status,text:await response.text()};};
const recovery=new Transport(url,vault,token,requester,true,device),transport=new TransportV2(url,vault,device,token,requester,true);
const code=Buffer.alloc(32,0x43).toString("base64url"),wrongCode=Buffer.alloc(32,0x44).toString("base64url");
const wrong=new KeySession();await assert.rejects(wrong.unlock(wrongCode,vault,recovery));assert.equal(wrong.isUnlocked,false);
const session=new KeySession();await session.unlock(code,vault,recovery);
await transport.requireSyncCapabilities();const revision=await transport.revision("1");await transport.verifyRevision(revision);
const key=await session.deviceKey(device,"content");
assert.deepEqual(await openFolderOperationV2(key,vault,revision),{version:4,type:"folder",action:"create",path:"synthetic-empty"});
await assert.rejects(openFolderOperationV2(key,vault,{...revision,device_id:"ed000000-0000-4000-8000-000000000005"}));
await assert.rejects(openFolderOperationV2(key,vault,{...revision,payload_format:3}));
session.lock();
