import test from "node:test";
import assert from "node:assert/strict";
import { inspectFolderSnapshot } from "../src/folder-snapshot-history.ts";
import { folderRevisionProof } from "../src/folder-index-transition.ts";
import { sealFolderOperation,sealFolderOperationV2 } from "../src/folder-operation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",folder="40000000-0000-4000-8000-000000000001";
async function setup(){
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),history=new Map();
  const add=async(action,base,cursor)=>{const op=await sealFolderOperation(key,vault,folder,base,action),revision={cursor,file_id:folder,operation_id:op.operationId,device_id:device,base_revision:base,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};history.set(cursor,revision);return revision;};
  const read=async cursor=>{const revision=history.get(cursor);if(!revision)throw new Error("missing history");return {...revision};};
  return {key,history,add,read};
}
test("folder snapshot authenticates a noncontiguous create, move, delete and restore history",async()=>{
  const s=await setup();await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  await s.add({version:4,type:"folder",action:"move",from:"a",path:"b"},"1","3");
  const deleted=await s.add({version:4,type:"folder",action:"delete",path:"b"},"3","5");
  const restored=await s.add({version:4,type:"folder",action:"restore",path:"b"},"5","8");
  const inspect=revision=>inspectFolderSnapshot(vault,revision,async()=>s.key,s.read,()=>true);
  assert.deepEqual(await inspect(deleted),{folderId:folder,revision:"5",path:"b",deleted:true,proof:await folderRevisionProof(vault,deleted)});
  assert.deepEqual(await inspect(restored),{folderId:folder,revision:"8",path:"b",deleted:false,proof:await folderRevisionProof(vault,restored)});
});
test("folder snapshot rejects missing, substituted and inconsistent history",async()=>{
  const s=await setup(),created=await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  const move=await s.add({version:4,type:"folder",action:"move",from:"a",path:"b"},"1","2");
  const inspect=read=>inspectFolderSnapshot(vault,move,async()=>s.key,read,()=>true);
  await assert.rejects(inspect(async()=>{throw new Error("offline");}),/offline/);
  await assert.rejects(inspect(async()=>({...created,file_id:"40000000-0000-4000-8000-000000000002"})),/base unavailable/);
  const wrong=await s.add({version:4,type:"folder",action:"create",path:"different"},"0","1");
  await assert.rejects(inspect(async()=>wrong),/history differs/);
  const bad={...created,ciphertext:(created.ciphertext[0]==="A"?"B":"A")+created.ciphertext.slice(1)};
  await assert.rejects(inspect(async()=>bad));
});
test("folder snapshot stops when the session closes during history retrieval",async()=>{
  const s=await setup();await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  const move=await s.add({version:4,type:"folder",action:"move",from:"a",path:"b"},"1","2");let active=true;
  await assert.rejects(inspectFolderSnapshot(vault,move,async()=>s.key,async cursor=>{active=false;return s.read(cursor);},()=>active),/session closed/);
});
test("folder snapshot authenticates each writer's own content key",async()=>{
  const first=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),second=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),other="20000000-0000-4000-8000-000000000002";
  const create=await sealFolderOperation(first,vault,folder,"0",{version:4,type:"folder",action:"create",path:"a"});
  const move=await sealFolderOperation(second,vault,folder,"1",{version:4,type:"folder",action:"move",from:"a",path:"b"});
  const revision=(op,cursor,writer)=>({cursor,file_id:folder,operation_id:op.operationId,device_id:writer,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});
  const older=revision(create,"1",device),latest=revision(move,"2",other),keyFor=async id=>id===device?first:second;
  assert.equal((await inspectFolderSnapshot(vault,latest,keyFor,async()=>older,()=>true)).path,"b");
  await assert.rejects(inspectFolderSnapshot(vault,latest,async()=>second,async()=>older,()=>true));
});
test("folder snapshot reconstructs authenticated mixed-protocol history",async()=>{
  const s=await setup(),created=await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  const op=await sealFolderOperationV2(s.key,vault,device,folder,"1",{version:4,type:"folder",action:"move",from:"a",path:"b"});
  const latest={cursor:"3",file_id:folder,operation_id:op.operationId,device_id:device,base_revision:"1",kind:op.kind,protocol_version:2,payload_format:4,nonce:op.nonce,ciphertext:op.ciphertext};
  const material=await inspectFolderSnapshot(vault,latest,async()=>s.key,async()=>created,()=>true);
  assert.equal(material.path,"b");assert.equal(material.revision,"3");
  await assert.rejects(inspectFolderSnapshot(vault,{...latest,payload_format:3},async()=>s.key,async()=>created,()=>true));
  await assert.rejects(inspectFolderSnapshot(vault,{...latest,device_id:crypto.randomUUID()},async()=>s.key,async()=>created,()=>true));
  await assert.rejects(inspectFolderSnapshot(vault,latest,async()=>s.key,async()=>({...created,protocol_version:2,payload_format:1}),()=>true),/base unavailable/);
});
test("folder snapshot rejects a protocol downgrade in history",async()=>{
  const s=await setup(),create=await sealFolderOperationV2(s.key,vault,device,folder,"0",{version:4,type:"folder",action:"create",path:"a"});
  const older={cursor:"1",file_id:folder,operation_id:create.operationId,device_id:device,base_revision:"0",kind:create.kind,protocol_version:2,payload_format:4,nonce:create.nonce,ciphertext:create.ciphertext};
  const latest=await s.add({version:4,type:"folder",action:"move",from:"a",path:"b"},"1","2");
  await assert.rejects(inspectFolderSnapshot(vault,latest,async()=>s.key,async()=>older,()=>true),/protocol regressed/);
});
test("folder snapshot rejects invalid delete and restore transitions",async()=>{
  const s=await setup();await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  await s.add({version:4,type:"folder",action:"delete",path:"a"},"1","2");
  const secondDelete=await s.add({version:4,type:"folder",action:"delete",path:"a"},"2","3");
  await assert.rejects(inspectFolderSnapshot(vault,secondDelete,async()=>s.key,s.read,()=>true),/history differs/);
  const restoreWithoutDelete=await s.add({version:4,type:"folder",action:"restore",path:"a"},"1","4");
  await assert.rejects(inspectFolderSnapshot(vault,restoreWithoutDelete,async()=>s.key,s.read,()=>true),/history differs/);
});
