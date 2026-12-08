import test from "node:test";
import assert from "node:assert/strict";
import { FolderSnapshotApplier } from "../src/folder-snapshot-applier.ts";
import { inspectFolderSnapshot } from "../src/folder-snapshot-history.ts";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { sealFolderOperation,sealFolderOperationV2 } from "../src/folder-operation.ts";
import { importVaultRoot, deriveDeviceKey } from "../src/key-derivation.ts";
import { bootstrapSnapshot, snapshotInflight, snapshotPending } from "../src/snapshot-bootstrap.ts";
import { DownloadJournal } from "../src/download.ts";
import { OperationJournal } from "../src/queue.ts";

const vault="10000000-0000-4000-8000-000000000001", device="20000000-0000-4000-8000-000000000001", folder="40000000-0000-4000-8000-000000000001";
class Storage { data=null; fail=false; async read(){return this.data;} async replace(value){if(this.fail)throw new Error("disk full");this.data=value;} }
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const key=await deriveDeviceKey(root,vault,device,"content"), indexKey=await deriveDeviceKey(root,vault,device,"index"), catalogKey=await deriveDeviceKey(root,vault,device,"catalog");
  const catStorage=new Storage(), idxStorage=new Storage(), history=new Map(), view={entries:[],async listEntries(){return this.entries.map(x=>({...x}));}};
  const index=()=>new EncryptedFolderIndex(idxStorage,indexKey,vault,folder), catalog=()=>new EncryptedCatalog(catStorage,catalogKey,vault,device,".obsidian",true);
  const read=async cursor=>{if(!history.has(cursor))throw new Error("missing history");return {...history.get(cursor)};};
  const keyFor=async()=>key, isActive=()=>true;
  const add=async(action,base,cursor)=>{const op=await sealFolderOperation(key,vault,folder,base,action),revision={cursor,file_id:folder,operation_id:op.operationId,device_id:device,base_revision:base,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};history.set(cursor,revision);return revision;};
  const proof=async rev=>(await inspectFolderSnapshot(vault,rev,keyFor,read,isActive)).proof;
  const applier=()=>new FolderSnapshotApplier({vaultId:vault,source:view,catalog:catalog(),indexFor:async()=>index(),keyFor,readRevision:read,isActive});
  return {key,view,index,catalog,catStorage,idxStorage,add,proof,applier};
}
test("v2 folder snapshot safely replays after catalog failure",async()=>{
  const s=await setup(),op=await sealFolderOperationV2(s.key,vault,device,folder,"0",{version:4,type:"folder",action:"create",path:"a"});
  const rev={cursor:"1",file_id:folder,operation_id:op.operationId,device_id:device,base_revision:"0",kind:op.kind,protocol_version:2,payload_format:4,nonce:op.nonce,ciphertext:op.ciphertext},proof=await s.proof(rev);
  s.view.entries=[{path:"a",kind:"folder"}];s.catStorage.fail=true;await assert.rejects(s.applier().applyReviewed(rev,proof),/disk full/);s.catStorage.fail=false;
  assert.equal((await s.index().get()).revision,"1");assert.deepEqual(await s.catalog().list(),[]);
  await s.applier().applyReviewed(rev,proof);assert.equal((await s.catalog().list())[0].path,"a");
});
test("reviewed folder snapshot reconstructs history and replays without changing files",async()=>{
  const s=await setup();await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  await s.add({version:4,type:"folder",action:"move",from:"a",path:"b"},"1","3");
  await s.add({version:4,type:"folder",action:"delete",path:"b"},"3","5");
  const rev=await s.add({version:4,type:"folder",action:"restore",path:"b"},"5","8"), proof=await s.proof(rev);
  s.view.entries=[{path:"b",kind:"folder"}];const before=structuredClone(s.view.entries);
  await s.applier().applyReviewed(rev,proof);await s.applier().applyReviewed(rev,proof);
  assert.deepEqual(s.view.entries,before);assert.equal((await s.index().get()).revision,"8");assert.deepEqual(await s.catalog().list(),[{fileId:folder,path:"b",kind:"folder"}]);
});
test("snapshot refuses unreviewed or nonempty folders before persisting",async()=>{
  const s=await setup(),rev=await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=await s.proof(rev);
  s.view.entries=[{path:"a",kind:"folder"}];await assert.rejects(s.applier().applyReviewed(rev,"wrong"),/review no longer matches/);
  s.view.entries.push({path:"a/file.md",kind:"file"});await assert.rejects(s.applier().applyReviewed(rev,proof),/contents require review/);
  assert.equal(await s.index().get(),null);assert.deepEqual(await s.catalog().list(),[]);
});
test("snapshot recovers a catalog failure after durable index persistence",async()=>{
  const s=await setup(),rev=await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=await s.proof(rev);s.view.entries=[{path:"a",kind:"folder"}];
  s.catStorage.fail=true;await assert.rejects(s.applier().applyReviewed(rev,proof),/disk full/);s.catStorage.fail=false;
  assert.equal((await s.index().get()).revision,"1");assert.deepEqual(await s.catalog().list(),[]);
  await s.applier().applyReviewed(rev,proof);assert.equal((await s.catalog().list())[0].path,"a");
});
test("snapshot rechecks folder contents after index persistence",async()=>{
  const s=await setup(),rev=await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=await s.proof(rev);let reads=0;
  s.view.listEntries=async()=>++reads===1?[{path:"a",kind:"folder"}]:[{path:"a",kind:"folder"},{path:"a/new.md",kind:"file"}];
  await assert.rejects(s.applier().applyReviewed(rev,proof),/contents require review/);assert.equal((await s.index().get()).revision,"1");assert.deepEqual(await s.catalog().list(),[]);
  s.view.listEntries=async()=>[{path:"a",kind:"folder"}];await s.applier().applyReviewed(rev,proof);assert.equal((await s.catalog().list())[0].path,"a");
});
test("staged snapshot survives catalog failure and resumes before advancing its cut",async()=>{
  const s=await setup();
  await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  const rev=await s.add({version:4,type:"folder",action:"move",from:"a",path:"b"},"1","3"),proof=await s.proof(rev);
  s.view.entries=[{path:"b",kind:"folder"}];
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();
  const source={snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"3",items:[rev],nextAfter:folder}};
  const run=async()=>bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),source,{apply:async item=>s.applier().applyReviewed(item,proof)});
  s.catStorage.fail=true;await assert.rejects(run(),/disk full/);s.catStorage.fail=false;
  assert.deepEqual(snapshotInflight(snapshot.data),rev);assert.equal((await DownloadJournal.load(incoming)).snapshot().cursor,"0");
  assert.equal(await (await OperationJournal.load(outgoing)).confirmedBase(folder),"0");
  assert.equal((await s.index().get()).revision,"3");assert.deepEqual(await s.catalog().list(),[]);
  await run();
  assert.equal(snapshotPending(snapshot.data),false);assert.equal((await DownloadJournal.load(incoming)).snapshot().cursor,"3");
  assert.equal(await (await OperationJournal.load(outgoing)).confirmedBase(folder),"3");assert.equal((await s.catalog().list())[0].path,"b");
});
test("deleted folder snapshot reserves its identity without recreating the directory",async()=>{
  const s=await setup();await s.add({version:4,type:"folder",action:"create",path:"a"},"0","1");
  const deleted=await s.add({version:4,type:"folder",action:"delete",path:"a"},"1","2");
  await s.applier().applyReviewed(deleted,await s.proof(deleted));
  assert.deepEqual(s.view.entries,[]);assert.equal((await s.index().get()).deleted,true);
  assert.deepEqual(await s.catalog().list(),[{fileId:folder,path:"a",kind:"folder"}]);
});
