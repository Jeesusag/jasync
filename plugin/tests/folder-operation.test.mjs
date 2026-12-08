import test from "node:test";
import assert from "node:assert/strict";
import { sealFolderOperation,openFolderOperation,sealFolderOperationV2,openFolderOperationV2 } from "../src/folder-operation.ts";
import { seal,sealV2 } from "../src/crypto.ts";

const vault="10000000-0000-4000-8000-000000000001",file="40000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
const revision=op=>({cursor:op.baseRevision==="0"?"1":"2",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});
test("version 2 folder payload binds sender and format and validates decrypted content",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  for(const payload of [{version:4,type:"folder",action:"create",path:"empty"},{version:4,type:"folder",action:"move",from:"empty",path:"renamed"},{version:4,type:"folder",action:"delete",path:"empty"},{version:4,type:"folder",action:"restore",path:"empty"}]){
    const base=payload.action==="create"?"0":"1",op=await sealFolderOperationV2(key,vault,device,file,base,payload),r={...revision(op),payload_format:op.payloadFormat};
    assert.deepEqual(await openFolderOperationV2(key,vault,r),payload);
    for(const changed of [{...r,device_id:crypto.randomUUID()},{...r,file_id:crypto.randomUUID()},{...r,operation_id:crypto.randomUUID()},{...r,payload_format:3},{...r,protocol_version:1},{...r,extra:true}])await assert.rejects(openFolderOperationV2(key,vault,changed));
  }
  const operationId=crypto.randomUUID(),context={vaultId:vault,deviceId:device,fileId:file,operationId,baseRevision:"0",kind:"put",payloadFormat:4};
  for(const json of ['{"version":3,"type":"folder","action":"create","path":"x"}','{"version":4,"type":"folder","action":"create","path":"x","path":"y"}']){
    const encrypted=await sealV2(key,context,new TextEncoder().encode(json));
    const op={fileId:file,operationId,baseRevision:"0",kind:"put",protocolVersion:2,nonce:Buffer.from(encrypted.nonce).toString("base64"),ciphertext:Buffer.from(encrypted.ciphertext).toString("base64")};
    await assert.rejects(openFolderOperationV2(key,vault,{...revision(op),payload_format:4}));
  }
});
test("folder operations authenticate identity, base and action",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  for(const payload of [
    {version:4,type:"folder",action:"create",path:"empty"},
    {version:4,type:"folder",action:"move",path:"renamed",from:"empty"},
    {version:4,type:"folder",action:"delete",path:"empty"},
    {version:4,type:"folder",action:"restore",path:"empty"},
    {version:4,type:"folder",action:"move",path:"EMPTY",from:"empty"},
  ]){
    const base=payload.action==="create"?"0":"1",operation=await sealFolderOperation(key,vault,file,base,payload);
    assert.deepEqual(await openFolderOperation(key,vault,revision(operation)),payload);
    assert.ok(!operation.ciphertext.includes(payload.path));
    await assert.rejects(openFolderOperation(key,vault,{...revision(operation),file_id:crypto.randomUUID()}));
    await assert.rejects(openFolderOperation(key,vault,{...revision(operation),operation_id:crypto.randomUUID()}));
    await assert.rejects(openFolderOperation(key,vault,{...revision(operation),kind:operation.kind==="put"?"delete":"put"}));
  }
});
test("folder operations reject incompatible bases, excluded paths and overlapping moves",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  for(const [base,payload] of [
    ["1",{version:4,type:"folder",action:"create",path:"a"}],
    ["0",{version:4,type:"folder",action:"delete",path:"a"}],
    ["1",{version:4,type:"folder",action:"restore",path:".obsidian/a"}],
    ["1",{version:4,type:"folder",action:"move",from:"a",path:"A/sub"}],
    ["1",{version:4,type:"folder",action:"move",from:"a/b",path:"a"}],
    ["1",{version:4,type:"folder",action:"create",path:"../bad"}],
    ["1",{version:4,type:"folder",action:"delete",path:"a",extra:true}],
  ])await assert.rejects(sealFolderOperation(key,vault,file,base,payload));
});
test("authenticated ambiguous folder JSON is rejected",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),operationId=crypto.randomUUID();
  for(const json of ['{"version":4,"type":"folder","action":"create","path":"a","path":"b"}','{"version":4,"type":"folder","action":"create","path":"a","\\u0070ath":"b"}']){
    const encrypted=await seal(key,{vaultId:vault,fileId:file,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode(json));
    const op={fileId:file,operationId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:Buffer.from(encrypted.nonce).toString("base64"),ciphertext:Buffer.from(encrypted.ciphertext).toString("base64")};
    await assert.rejects(openFolderOperation(key,vault,revision(op)),/Noncanonical/);
  }
});
test("authenticated but inconsistent action and base are rejected",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  for(const [baseRevision,kind,action] of [["1","put","create"],["0","put","restore"],["1","put","delete"]]){
    const operationId=crypto.randomUUID(),payload={version:4,type:"folder",action,path:"a"};
    const encrypted=await seal(key,{vaultId:vault,fileId:file,operationId,baseRevision,kind},new TextEncoder().encode(JSON.stringify(payload)));
    const op={fileId:file,operationId,baseRevision,kind,protocolVersion:1,nonce:Buffer.from(encrypted.nonce).toString("base64"),ciphertext:Buffer.from(encrypted.ciphertext).toString("base64")};
    await assert.rejects(openFolderOperation(key,vault,revision(op)),/context/);
  }
});
