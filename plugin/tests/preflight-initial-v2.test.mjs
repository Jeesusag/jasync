import test from "node:test";
import assert from "node:assert/strict";
import { findInitialQueuedCollision,findInitialQueuedCollisionV2,checkInitialQueuedPathsV2,checkQueuedTargetV2 } from "../src/preflight-initial.ts";
import { sealFolderOperationV2 } from "../src/folder-operation.ts";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",remoteId="40000000-0000-4000-8000-000000000001",localId="40000000-0000-4000-8000-000000000002";
const pending=[{fileId:localId,baseRevision:"0"}],catalog=path=>({list:async()=>[{fileId:localId,path}]}),check=()=>{};
const revision=op=>({cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,payload_format:op.payloadFormat,nonce:op.nonce,ciphertext:op.ciphertext});
const source=item=>({snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"1",items:[item],nextAfter:item.file_id},revision:async()=>{throw new Error("unexpected history");}});

test("initial inventories detect a lossy Unicode alias before uploading",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  for(const protocol of [1,2]){
    const context={vaultId:vault,fileId:remoteId,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
    const plain=new TextEncoder().encode(JSON.stringify({version:1,path:"bad\ud800.md",content:"synthetic"}));
    const op=await sealPendingEnvelope(key,context,plain,protocol===2?{deviceId:device,payloadFormat:1}:undefined);
    const item=revision(op);if(protocol===1)delete item.payload_format;
    const found=protocol===1?await findInitialQueuedCollision(vault,".obsidian",pending,catalog("bad\ufffd.md"),source(item),async()=>key,check):await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("bad\ufffd.md"),source(item),async()=>key,check);
    assert.equal(found.localFileId,localId);
  }
});

test("v2 initial inventory detects a remote folder colliding with a queued creation",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),op=await sealFolderOperationV2(key,vault,device,remoteId,"0",{version:4,type:"folder",action:"create",path:"Notes"}),r=revision(op);
  const collision=await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("notes"),source(r),async()=>key,check);
  assert.equal(collision.localFileId,localId);assert.equal(collision.kind,"folder");assert.equal(collision.path,"Notes");
  await assert.rejects(checkInitialQueuedPathsV2(vault,".obsidian",pending,catalog("notes"),source(r),async()=>key,check),/colisión inicial/);
  assert.equal(await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("other"),source(r),async()=>key,check),null);
  assert.equal(await checkInitialQueuedPathsV2(vault,".obsidian",pending,catalog("other"),source(r),async()=>key,check),"1");
  await assert.rejects(findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("notes"),source({...r,device_id:crypto.randomUUID()}),async()=>key,check));
});

test("v2 initial inventory authenticates file contents before comparing paths",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),operationId=crypto.randomUUID();
  const op=await sealPendingEnvelope(key,{vaultId:vault,fileId:remoteId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"note.md","content":"synthetic"}'),{deviceId:device,payloadFormat:1}),r=revision(op);
  const found=await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("NOTE.md"),source(r),async()=>key,check);
  assert.equal(found.path,"note.md");assert.equal(found.kind,"file");
  await assert.rejects(findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("note.md"),source({...r,payload_format:2}),async()=>key,check));
  assert.equal(await findInitialQueuedCollisionV2(vault,".obsidian",[{fileId:remoteId,baseRevision:"0"}],{list:async()=>[{fileId:remoteId,path:"note.md"}]},source(r),async()=>key,check),null);
});

test("initial inventory detects file ancestors but permits actual folder ancestry",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const note=await sealPendingEnvelope(key,{vaultId:vault,fileId:remoteId,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"root.md","content":"synthetic"}'),{deviceId:device,payloadFormat:1});
  const r=revision(note);
  const child=await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("ROOT.md/child.md"),source(r),async()=>key,check);
  assert.equal(child.localFileId,localId);assert.equal(child.path,"root.md");
  assert.ok(await findInitialQueuedCollisionV2(vault,".obsidian",pending,{list:async()=>[{fileId:localId,path:"root.md/sub",kind:"folder"}]},source(r),async()=>key,check));
  assert.equal(await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("root.md-other/child.md"),source(r),async()=>key,check),null);
  const folder=await sealFolderOperationV2(key,vault,device,remoteId,"0",{version:4,type:"folder",action:"create",path:"root/child"});
  const ancestor=await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("root"),source(revision(folder)),async()=>key,check);
  assert.equal(ancestor.localFileId,localId);assert.equal(ancestor.kind,"folder");
  assert.equal(await findInitialQueuedCollisionV2(vault,".obsidian",pending,{list:async()=>[{fileId:localId,path:"root",kind:"folder"}]},source(revision(folder)),async()=>key,check),null);
  const parentFolder=await sealFolderOperationV2(key,vault,device,remoteId,"0",{version:4,type:"folder",action:"create",path:"root"});
  assert.equal(await findInitialQueuedCollisionV2(vault,".obsidian",pending,catalog("root/child.md"),source(revision(parentFolder)),async()=>key,check),null);
  const nested=await sealPendingEnvelope(key,{vaultId:vault,fileId:remoteId,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"root/note.md","content":"synthetic"}'),{deviceId:device,payloadFormat:1});
  assert.equal(await findInitialQueuedCollisionV2(vault,".obsidian",pending,{list:async()=>[{fileId:localId,path:"root",kind:"folder"}]},source(revision(nested)),async()=>key,check),null);
  const legacy=await sealPendingEnvelope(key,{vaultId:vault,fileId:remoteId,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"root.md","content":"synthetic"}'));
  const old=revision(legacy);delete old.payload_format;
  const legacyConflict=await findInitialQueuedCollision(vault,".obsidian",pending,catalog("root.md/child.md"),source(old),async()=>key,check);
  assert.equal(legacyConflict.localFileId,localId);
});

test("move destinations reject remote descendants while valid parent folders remain allowed",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const note=await sealPendingEnvelope(key,{vaultId:vault,fileId:remoteId,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"target/note.md","content":"synthetic"}'),{deviceId:device,payloadFormat:1});
  const target={id:localId,path:"target",folder:true};
  await assert.rejects(checkQueuedTargetV2(vault,".obsidian",target,catalog("old"),source(revision(note)),async()=>key,check),/conflicto/);
  const folder=await sealFolderOperationV2(key,vault,device,remoteId,"0",{version:4,type:"folder",action:"create",path:"target"});
  assert.equal(await checkQueuedTargetV2(vault,".obsidian",{id:localId,path:"target/moved",folder:false},catalog("old"),source(revision(folder)),async()=>key,check),"1");
});
