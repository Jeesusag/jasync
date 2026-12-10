import test from "node:test";
import assert from "node:assert/strict";
import { sealPathOperation,openPathOperation,openPathOperationV2 } from "../src/path-operation.ts";
import { seal,sealV2 } from "../src/crypto.ts";

const vault="10000000-0000-4000-8000-000000000001",file="40000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
const revision=op=>({cursor:"2",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});
test("version 2 path operations bind the format, sender and validated body",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),operationId=crypto.randomUUID(),payload={version:3,type:"move",from:"a.md",path:"b.md",format:"markdown",content:"synthetic"};
  const encrypted=await sealV2(key,{vaultId:vault,deviceId:device,fileId:file,operationId,baseRevision:"1",kind:"put",payloadFormat:3},new TextEncoder().encode(JSON.stringify(payload)));
  const op={operationId,fileId:file,baseRevision:"1",kind:"put",protocolVersion:2,nonce:Buffer.from(encrypted.nonce).toString("base64"),ciphertext:Buffer.from(encrypted.ciphertext).toString("base64")},r={...revision(op),payload_format:3};
  assert.deepEqual(await openPathOperationV2(key,vault,r),payload);
  for(const invalid of [{...r,payload_format:4},{...r,device_id:crypto.randomUUID()},{...r,extra:true}])await assert.rejects(openPathOperationV2(key,vault,invalid));
  await assert.rejects(openPathOperationV2(key,vault,{...r,ciphertext:r.ciphertext.slice(0,-1)+"!"}),/Invalid encrypted path operation/);
});
test("move and delete payloads authenticate file identity and base revision",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  for(const payload of [{version:3,type:"move",from:"a.md",path:"b.md",format:"markdown",content:"synthetic"},{version:3,type:"delete",path:"a.md"}]){
    const op=await sealPathOperation(key,vault,file,"1",payload);
    assert.ok(!op.ciphertext.includes(payload.path));
    assert.deepEqual(await openPathOperation(key,vault,revision(op)),payload);
    await assert.rejects(openPathOperation(key,vault,{...revision(op),base_revision:"2"}));
    await assert.rejects(openPathOperation(key,vault,{...revision(op),kind:op.kind==="put"?"delete":"put"}));
  }
});
test("large path revisions retain captured context while decoding yields",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),payload={version:3,type:"move",from:"a.md",path:"b.md",format:"markdown",content:"x".repeat(2*1024*1024)};
  for(const v2 of [false,true]){
    const operation=await sealPathOperation(key,vault,file,"1",payload,".obsidian",v2?{deviceId:device}:undefined),current={...revision(operation),...(v2?{payload_format:3}:{})};
    let yielded=false;setTimeout(()=>{yielded=true;current.file_id=crypto.randomUUID();current.kind="delete";current.ciphertext="invalid";},0);
    assert.deepEqual(await openPathOperation(key,vault,current),payload);assert.equal(yielded,true);
  }
});
test("path operations reject traversal, excluded paths, ambiguous type changes and missing bases",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const create=payload=>sealPathOperation(key,vault,file,"1",payload);
  await assert.rejects(create({version:3,type:"delete",path:"../a.md"}));
  await assert.rejects(create({version:3,type:"delete",path:".obsidian/a.md"}));
  await assert.rejects(create({version:3,type:"move",from:"a.md",path:"b.pdf",format:"markdown",content:"x"}));
  await assert.rejects(create({version:3,type:"move",from:"a.pdf",path:"b.pdf",format:"attachment",content:"AB=="}));
  await assert.rejects(sealPathOperation(key,vault,file,"0",{version:3,type:"delete",path:"a.md"}));
});
test("authenticated revisions cannot introduce excluded source or destination paths",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const payloads=[
    {version:3,type:"move",from:"a.md",path:"cache.tmp/a.md",format:"markdown",content:"synthetic"},
    {version:3,type:"move",from:"cache.tmp/a.md",path:"a.md",format:"markdown",content:"synthetic"},
    {version:3,type:"restore",path:"cache.tmp/a.md",format:"markdown",content:"synthetic"},
    {version:3,type:"delete",path:"cache.tmp/a.md"}
  ];
  for(const payload of payloads){
    const operationId=crypto.randomUUID(),kind=payload.type==="delete"?"delete":"put";
    const envelope=await seal(key,{vaultId:vault,fileId:file,operationId,baseRevision:"1",kind},new TextEncoder().encode(JSON.stringify(payload)));
    const b64=value=>btoa(Array.from(value,byte=>String.fromCharCode(byte)).join(""));
    const op={operationId,fileId:file,baseRevision:"1",kind,protocolVersion:1,nonce:b64(envelope.nonce),ciphertext:b64(envelope.ciphertext)};
    await assert.rejects(openPathOperation(key,vault,revision(op)),/Excluded path|Invalid move operation/);
  }
});
test("authenticated path operation rejects duplicate fields",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),operationId=crypto.randomUUID();
  const envelope=await seal(key,{vaultId:vault,fileId:file,operationId,baseRevision:"1",kind:"delete"},new TextEncoder().encode('{"version":3,"type":"delete","path":"a.md","path":"b.md"}'));
  const b64=value=>btoa(Array.from(value,byte=>String.fromCharCode(byte)).join(""));
  await assert.rejects(openPathOperation(key,vault,revision({operationId,fileId:file,baseRevision:"1",kind:"delete",protocolVersion:1,nonce:b64(envelope.nonce),ciphertext:b64(envelope.ciphertext)})),/Duplicate/);
});
