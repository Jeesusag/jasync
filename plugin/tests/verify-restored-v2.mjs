// Test-only fixed key; this fixture must never be used for actual vault data.
import assert from "node:assert/strict";
import { openFolderOperationV2 } from "../src/folder-operation.ts";

let input="";
for await (const part of process.stdin) input+=part;
const revision=JSON.parse(input),vault="ed000000-0000-4000-8000-000000000001";
const key=await crypto.subtle.importKey("raw",new Uint8Array(32).fill(0x72),"AES-GCM",false,["decrypt"]);
assert.deepEqual(await openFolderOperationV2(key,vault,revision),{version:4,type:"folder",action:"create",path:"synthetic-empty"});
const wrongKey=await crypto.subtle.importKey("raw",new Uint8Array(32).fill(0x73),"AES-GCM",false,["decrypt"]);
await assert.rejects(openFolderOperationV2(wrongKey,vault,revision));
await assert.rejects(openFolderOperationV2(key,vault,{...revision,device_id:"ed000000-0000-4000-8000-000000000005"}));
await assert.rejects(openFolderOperationV2(key,vault,{...revision,payload_format:3}));
