import test from "node:test";
import assert from "node:assert/strict";
import { FolderRevisionApplier,previewFolderRevision } from "../src/folder-revision-applier.ts";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { sealFolderOperation } from "../src/folder-operation.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",folder="40000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"content"),indexKey=await deriveDeviceKey(root,vault,device,"index"),catalogKey=await deriveDeviceKey(root,vault,device,"catalog");
  const catStorage=new Storage(),idxStorage=new Storage(),view={entries:[],async listEntries(){return this.entries.map(item=>({...item}));}};let active=true;
  const catalog=()=>new EncryptedCatalog(catStorage,catalogKey,vault,device,".obsidian",true),index=()=>new EncryptedFolderIndex(idxStorage,indexKey,vault,folder);
  const applier=()=>new FolderRevisionApplier(vault,view,catalog(),async()=>index(),async()=>key,()=>active);
  const revision=async(value,base,cursor)=>{const op=await sealFolderOperation(key,vault,folder,base,value);return {cursor,file_id:folder,operation_id:op.operationId,device_id:device,base_revision:base,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};};
  const apply=async(target,rev)=>target.applyReviewed(rev,(await previewFolderRevision(key,vault,rev)).proof);
  return {key,view,index,catalog,applier,revision,apply,catStorage,idxStorage,close:()=>{active=false;}};
}
test("reviewed empty folder revisions update only metadata and replay safely",async()=>{
  const s=await setup(),applier=s.applier();
  const actions=[{version:4,type:"folder",action:"create",path:"a"},{version:4,type:"folder",action:"move",from:"a",path:"b"},{version:4,type:"folder",action:"delete",path:"b"},{version:4,type:"folder",action:"restore",path:"b"}];
  for(let i=0;i<actions.length;i++){
    const action=actions[i],rev=await s.revision(action,String(i),String(i+1));s.view.entries=action.action==="delete"?[]:[{path:action.path,kind:"folder"}];
    const before=structuredClone(s.view.entries);await s.apply(applier,rev);await s.apply(applier,rev);
    assert.deepEqual(s.view.entries,before);assert.equal((await s.index().get()).revision,String(i+1));assert.equal(!!(await s.index().get()).deleted,action.action==="delete");
    assert.deepEqual(await s.catalog().list(),[{fileId:folder,path:action.path,kind:"folder"}]);
  }
});
test("review proof, visible contents and catalog descendants block application",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),applier=s.applier();
  s.view.entries=[{path:"a",kind:"folder"}];await assert.rejects(applier.applyReviewed(rev,"0".repeat(64)),/review no longer matches/);
  const other=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");
  await assert.rejects(applier.applyReviewed(other,(await previewFolderRevision(s.key,vault,rev)).proof),/review no longer matches/);
  s.view.entries.push({path:"a/private.tmp",kind:"file"});await assert.rejects(s.apply(applier,rev),/contents require review/);assert.equal(await s.index().get(),null);
  s.view.entries.pop();await s.catalog().adopt("40000000-0000-4000-8000-000000000002","a/tracked.md");
  await assert.rejects(s.apply(applier,rev),/descendants require review/);assert.equal(await s.index().get(),null);
});
test("a move recovers if its catalog update fails after the index advances",async()=>{
  const s=await setup(),create=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");
  s.view.entries=[{path:"a",kind:"folder"}];await s.apply(s.applier(),create);
  const move=await s.revision({version:4,type:"folder",action:"move",from:"a",path:"b"},"1","2");s.view.entries=[{path:"b",kind:"folder"}];
  s.catStorage.fail=true;await assert.rejects(s.apply(s.applier(),move),/disk full/);s.catStorage.fail=false;
  assert.equal((await s.index().get()).path,"b");assert.equal((await s.catalog().list())[0].path,"a");
  await s.apply(s.applier(),move);assert.equal((await s.catalog().list())[0].path,"b");
});
test("replay repairs an interrupted catalog write without dropping the indexed revision",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");s.view.entries=[{path:"a",kind:"folder"}];
  s.catStorage.fail=true;await assert.rejects(s.apply(s.applier(),rev),/disk full/);s.catStorage.fail=false;
  assert.equal((await s.index().get()).revision,"1");assert.deepEqual(await s.catalog().list(),[]);
  await s.apply(s.applier(),rev);assert.deepEqual(await s.catalog().list(),[{fileId:folder,path:"a",kind:"folder"}]);
});
test("a path change after index persistence stops before catalog update",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");let reads=0;
  s.view.listEntries=async()=>++reads===1?[{path:"a",kind:"folder"}]:[{path:"a",kind:"folder"},{path:"a/new.md",kind:"file"}];
  await assert.rejects(s.apply(s.applier(),rev),/contents require review/);assert.equal((await s.index().get()).revision,"1");assert.deepEqual(await s.catalog().list(),[]);
  s.view.listEntries=async()=>[{path:"a",kind:"folder"}];await s.apply(s.applier(),rev);assert.equal((await s.catalog().list())[0].path,"a");
});
test("session closure during path inspection preserves metadata",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");
  s.view.listEntries=async()=>{s.close();return [{path:"a",kind:"folder"}];};
  await assert.rejects(s.apply(s.applier(),rev),/session closed/);assert.equal(await s.index().get(),null);assert.deepEqual(await s.catalog().list(),[]);
});
