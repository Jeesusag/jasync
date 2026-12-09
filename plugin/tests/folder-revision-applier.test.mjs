import test from "node:test";
import assert from "node:assert/strict";
import { FolderRevisionApplier,previewFolderRevision } from "../src/folder-revision-applier.ts";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { sealFolderOperation,sealFolderOperationV2 } from "../src/folder-operation.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { DownloadJournal,revisionAnchor } from "../src/download.ts";
import { OperationJournal } from "../src/queue.ts";
import { applyPendingFolderReview as applyReviewed } from "../src/review-pending-folder.ts";
const applyPendingFolderReview=(download,outgoing,applier,proof,active,pathState,guard)=>applyReviewed(download,outgoing,applier,proof,active,pathState,{revision:async()=>download.snapshot().inflight},new Storage(),guard);
import { sealPathOperation } from "../src/path-operation.ts";
import { assertPendingPathsDisjoint } from "../src/folder-pending-paths.ts";
import { seal,sealV2 } from "../src/crypto.ts";
import { encodeAttachment } from "../src/attachment-payload.ts";
import { encodeBase64 } from "../src/base64.ts";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { LockedPathGuard } from "../src/locked-path-guard.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",folder="40000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"content"),indexKey=await deriveDeviceKey(root,vault,device,"index"),catalogKey=await deriveDeviceKey(root,vault,device,"catalog");
  const catStorage=new Storage(),idxStorage=new Storage(),view={entries:[],async listEntries(){return this.entries.map(item=>({...item}));}};let active=true;
  const intentKey=await deriveDeviceKey(root,vault,device,"intent"),pathState={observed:new ObservedPathJournal(new Storage(),intentKey,vault,device),locked:new LockedPathGuard(new Storage())};
  const catalog=()=>new EncryptedCatalog(catStorage,catalogKey,vault,device,".obsidian",true),index=()=>new EncryptedFolderIndex(idxStorage,indexKey,vault,folder);
  const applier=()=>new FolderRevisionApplier(vault,view,catalog(),async()=>index(),async()=>key,()=>active);
  const revision=async(value,base,cursor)=>{const op=await sealFolderOperation(key,vault,folder,base,value);return {cursor,file_id:folder,operation_id:op.operationId,device_id:device,base_revision:base,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};};
  const apply=async(target,rev)=>target.applyReviewed(rev,(await previewFolderRevision(key,vault,rev)).proof);
  return {key,view,index,catalog,applier,revision,apply,catStorage,idxStorage,pathState,close:()=>{active=false;}};
}
test("folder review stops if the staged server revision changes before application",async()=>{
  const s=await setup(),revision=await s.revision({version:4,type:"folder",action:"create",path:"remote"},"0","1");
  const download=await DownloadJournal.loadV2(new Storage()),outgoing=await OperationJournal.load(new Storage());
  await download.stage(revision);s.view.entries=[{path:"remote",kind:"folder"}];
  const proof=(await previewFolderRevision(s.key,vault,revision)).proof;let reads=0;
  const source={revision:async()=>++reads===1?revision:{...revision,operation_id:crypto.randomUUID()}};
  await assert.rejects(applyReviewed(download,outgoing,s.applier(),proof,()=>true,s.pathState,source,new Storage()),/differs from staged/);
  assert.equal(reads,2);assert.deepEqual(download.snapshot().inflight,revision);assert.equal(download.snapshot().cursor,"0");
  assert.equal(await s.index().get(),null);assert.deepEqual(await outgoing.pending(),[]);
});
test("folder review refuses a changed earlier snapshot cut",async()=>{
  const s=await setup(),first=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),second={...first,cursor:"2",operation_id:crypto.randomUUID()};
  const revision=await s.revision({version:4,type:"folder",action:"create",path:"remote"},"0","3");
  const download=await DownloadJournal.loadV2(new Storage()),outgoing=await OperationJournal.load(new Storage()),snapshot=new Storage();
  await download.stage(first);await download.commit("1");await download.stage(second);await download.commit("2");await download.stage(revision);
  snapshot.data=JSON.stringify({version:2,protocol:2,cut:"1",after:folder,inflight:null,done:true,finished:true,cut_anchor:await revisionAnchor(first)});
  s.view.entries=[{path:"remote",kind:"folder"}];const proof=(await previewFolderRevision(s.key,vault,revision)).proof;
  const source={revision:async cursor=>cursor==="1"?{...first,operation_id:crypto.randomUUID()}:cursor==="2"?second:revision};
  await assert.rejects(applyReviewed(download,outgoing,s.applier(),proof,()=>true,s.pathState,source,snapshot),/differs from snapshot cut/);
  assert.equal(download.snapshot().cursor,"2");assert.deepEqual(download.snapshot().inflight,revision);assert.equal(await s.index().get(),null);
});
test("folder review retains its staged revision when the server changes during application",async()=>{
  const s=await setup(),revision=await s.revision({version:4,type:"folder",action:"create",path:"remote"},"0","1");
  const download=await DownloadJournal.loadV2(new Storage()),outgoing=await OperationJournal.load(new Storage());
  await download.stage(revision);s.view.entries=[{path:"remote",kind:"folder"}];
  const proof=(await previewFolderRevision(s.key,vault,revision)).proof;let changed=false;
  const source={revision:async()=>changed?{...revision,operation_id:crypto.randomUUID()}:revision};
  const original=s.applier(),applier={applyReviewed:async(...args)=>{await original.applyReviewed(...args);changed=true;}};
  await assert.rejects(applyReviewed(download,outgoing,applier,proof,()=>true,s.pathState,source,new Storage()),/differs from staged/);
  assert.deepEqual(download.snapshot().inflight,revision);assert.equal(download.snapshot().cursor,"0");
  assert.equal(await outgoing.confirmedBase(folder),"0");assert.equal((await s.index().get()).revision,"1");
  changed=false;await applyReviewed(download,outgoing,original,proof,()=>true,s.pathState,source,new Storage());
  assert.equal(download.snapshot().cursor,"1");assert.equal(await outgoing.confirmedBase(folder),"1");
});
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
test("reviewed v2 folder revisions authenticate and recover an interrupted catalog write",async()=>{
  const s=await setup(),legacy=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");
  s.view.entries=[{path:"a",kind:"folder"}];await s.apply(s.applier(),legacy);
  const op=await sealFolderOperationV2(s.key,vault,device,folder,"1",{version:4,type:"folder",action:"move",from:"a",path:"b"});
  const rev={cursor:"2",file_id:folder,operation_id:op.operationId,device_id:device,base_revision:"1",kind:op.kind,protocol_version:2,payload_format:4,nonce:op.nonce,ciphertext:op.ciphertext};
  s.view.entries=[{path:"b",kind:"folder"}];const proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  await assert.rejects(s.applier().applyReviewed({...rev,payload_format:3},proof));
  assert.equal((await s.index().get()).path,"a");
  s.catStorage.fail=true;await assert.rejects(s.applier().applyReviewed(rev,proof),/disk full/);s.catStorage.fail=false;
  assert.equal((await s.index().get()).path,"b");assert.equal((await s.catalog().list())[0].path,"a");
  await s.applier().applyReviewed(rev,proof);await s.applier().applyReviewed(rev,proof);
  assert.equal((await s.catalog().list())[0].path,"b");
});
test("v2 folder review preserves unrelated queued work and fences overlapping paths",async()=>{
  for(const overlap of [false,true]){
    const s=await setup(),remote=await sealFolderOperationV2(s.key,vault,device,folder,"0",{version:4,type:"folder",action:"create",path:"remote"});
    const rev={cursor:"1",file_id:folder,operation_id:remote.operationId,device_id:device,base_revision:"0",kind:remote.kind,protocol_version:2,payload_format:4,nonce:remote.nonce,ciphertext:remote.ciphertext};
    const pending=await sealFolderOperationV2(s.key,vault,device,"40000000-0000-4000-8000-000000000002","0",{version:4,type:"folder",action:"create",path:overlap?"remote/nested":"other"});
    const download=await DownloadJournal.loadV2(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);await outgoing.enqueue(pending);
    s.view.entries=[{path:"remote",kind:"folder"}];const proof=(await previewFolderRevision(s.key,vault,rev)).proof;
    const guard={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true};
    if(overlap){
      await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState,guard),/Pending path conflicts/);
      assert.equal(download.snapshot().cursor,"0");assert.equal(await s.index().get(),null);
    }else{
      await applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState,guard);
      assert.equal(download.snapshot().cursor,"1");assert.equal((await s.catalog().list())[0].path,"remote");
    }
    assert.deepEqual(await outgoing.pending(),[pending]);
  }
});
test("v2 pending discriminator must match the authenticated body and sender",async()=>{
  const s=await setup(),remote=await s.revision({version:4,type:"folder",action:"create",path:"remote"},"0","1");
  const guard={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true},fileId="40000000-0000-4000-8000-000000000002",operationId=crypto.randomUUID();
  const context={vaultId:vault,deviceId:device,fileId,operationId,baseRevision:"0",kind:"put",payloadFormat:3};
  const encrypted=await sealV2(s.key,context,new TextEncoder().encode(JSON.stringify({version:4,type:"folder",action:"create",path:"other"})));
  const pending={operationId,fileId,baseRevision:"0",kind:"put",protocolVersion:2,payloadFormat:3,nonce:encodeBase64(encrypted.nonce),ciphertext:encodeBase64(encrypted.ciphertext)};
  await assert.rejects(assertPendingPathsDisjoint(guard,remote,[pending]),/requires review/);
  const valid=await sealFolderOperationV2(s.key,vault,device,fileId,"0",{version:4,type:"folder",action:"create",path:"other"});
  await assert.rejects(assertPendingPathsDisjoint({...guard,deviceId:crypto.randomUUID()},remote,[valid]),/requires review/);
});
test("v2 pending file moves fence either endpoint of a reviewed folder",async()=>{
  const s=await setup(),remote=await s.revision({version:4,type:"folder",action:"create",path:"remote"},"0","1");
  const guard={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true},fileId="40000000-0000-4000-8000-000000000002";
  for(const [from,path,conflicts] of [["other/a.md","other/b.md",false],["other/a.md","remote/b.md",true],["remote/a.md","other/b.md",true]]){
    const operationId=crypto.randomUUID(),kind="put",payload={version:3,type:"move",from,path,format:"markdown",content:"synthetic"};
    const encrypted=await sealV2(s.key,{vaultId:vault,deviceId:device,fileId,operationId,baseRevision:"1",kind,payloadFormat:3},new TextEncoder().encode(JSON.stringify(payload)));
    const pending={operationId,fileId,baseRevision:"1",kind,protocolVersion:2,payloadFormat:3,nonce:encodeBase64(encrypted.nonce),ciphertext:encodeBase64(encrypted.ciphertext)};
    if(conflicts)await assert.rejects(assertPendingPathsDisjoint(guard,remote,[pending]),/Pending path conflicts/);
    else await assertPendingPathsDisjoint(guard,remote,[pending]);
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
test("reviewed staged folder revision recovers after download cursor write fails",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  s.view.entries=[{path:"a",kind:"folder"}];const downloadStorage=new Storage(),outStorage=new Storage(),download=await DownloadJournal.load(downloadStorage),outgoing=await OperationJournal.load(outStorage);
  await download.stage(rev);downloadStorage.fail=true;
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState),/disk full/);downloadStorage.fail=false;
  assert.equal((await s.index().get()).revision,"1");assert.equal((await s.catalog().list())[0].path,"a");
  const reopened=await DownloadJournal.load(downloadStorage),reopenedOutgoing=await OperationJournal.load(outStorage);assert.equal(reopened.snapshot().cursor,"0");assert.deepEqual(reopened.snapshot().inflight,rev);
  await applyPendingFolderReview(reopened,reopenedOutgoing,s.applier(),proof,()=>true,s.pathState);assert.equal(reopened.snapshot().cursor,"1");assert.equal(reopened.snapshot().inflight,null);
  const next=await sealFolderOperation(s.key,vault,folder,"1",{version:4,type:"folder",action:"delete",path:"a"});await reopenedOutgoing.enqueue(next);assert.deepEqual(await reopenedOutgoing.pending(),[next]);
});
test("pending local folder operation blocks remote review without changing metadata",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);
  const local=await sealFolderOperation(s.key,vault,folder,"0",{version:4,type:"folder",action:"create",path:"b"});await outgoing.enqueue(local);s.view.entries=[{path:"a",kind:"folder"}];
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState),/Local operation conflicts/);
  assert.equal(download.snapshot().cursor,"0");assert.deepEqual(download.snapshot().inflight,rev);assert.deepEqual(await outgoing.pending(),[local]);assert.equal(await s.index().get(),null);assert.deepEqual(await s.catalog().list(),[]);
});
test("a local folder operation arriving during review preserves the staged revision",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);
  const local=await sealFolderOperation(s.key,vault,folder,"0",{version:4,type:"folder",action:"create",path:"b"});
  s.view.entries=[{path:"a",kind:"folder"}];const original=s.applier();
  const applier={applyReviewed:async(...args)=>{await original.applyReviewed(...args);await outgoing.enqueue(local);}};
  await assert.rejects(applyPendingFolderReview(download,outgoing,applier,proof,()=>true,s.pathState),/Local operation conflicts/);
  assert.equal(download.snapshot().cursor,"0");assert.deepEqual(download.snapshot().inflight,rev);
  assert.deepEqual(await outgoing.pending(),[local]);assert.equal(await outgoing.confirmedBase(folder),"0");
  assert.equal((await s.index().get()).revision,"1");
});
test("inconsistent outgoing base blocks reviewed folder before metadata changes",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);await outgoing.advanceBase(folder,"2");s.view.entries=[{path:"a",kind:"folder"}];
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState),/journal base differs/);
  assert.equal(download.snapshot().cursor,"0");assert.deepEqual(download.snapshot().inflight,rev);assert.equal(await s.index().get(),null);
});
test("an uncataloged pending creation blocks adopting a conflicting remote folder",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);
  const local=await sealFolderOperation(s.key,vault,"40000000-0000-4000-8000-000000000002","0",{version:4,type:"folder",action:"create",path:"a"});await outgoing.enqueue(local);s.view.entries=[{path:"a",kind:"folder"}];
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState),/Pending local operations require reconciliation/);
  assert.deepEqual(await outgoing.pending(),[local]);assert.equal(download.snapshot().cursor,"0");assert.deepEqual(download.snapshot().inflight,rev);assert.equal(await s.index().get(),null);assert.deepEqual(await s.catalog().list(),[]);
});
test("a queued move with an uncataloged destination blocks folder review",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","2"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const downloadStorage=new Storage();downloadStorage.data=JSON.stringify({version:1,cursor:"1",inflight:null});const download=await DownloadJournal.load(downloadStorage),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);
  const file="40000000-0000-4000-8000-000000000002";await outgoing.advanceBase(file,"1");
  const move=await sealPathOperation(s.key,vault,file,"1",{version:3,type:"move",from:"old.md",path:"a/new.md",format:"markdown",content:"synthetic"});await outgoing.enqueue(move);s.view.entries=[{path:"a",kind:"folder"}];
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState),/Pending local operations require reconciliation/);
  assert.deepEqual(await outgoing.pending(),[move]);assert.equal(download.snapshot().cursor,"1");assert.equal(await s.index().get(),null);assert.deepEqual(await s.catalog().list(),[]);
  const guard={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true};
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState,guard),/Pending path conflicts/);
  assert.deepEqual(await outgoing.pending(),[move]);assert.equal(await s.index().get(),null);
});
test("authenticated disjoint pending paths allow reviewed folder without losing queued work",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);
  const local=await sealFolderOperation(s.key,vault,"40000000-0000-4000-8000-000000000002","0",{version:4,type:"folder",action:"create",path:"elsewhere"});await outgoing.enqueue(local);s.view.entries=[{path:"a",kind:"folder"}];
  const guard={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true};
  await applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState,guard);assert.deepEqual(await outgoing.pending(),[local]);assert.equal(download.snapshot().cursor,"1");assert.equal((await s.index().get()).path,"a");
});
test("unreadable pending operations block selective folder review",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);
  const wrongKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),local=await sealFolderOperation(wrongKey,vault,"40000000-0000-4000-8000-000000000002","0",{version:4,type:"folder",action:"create",path:"elsewhere"});await outgoing.enqueue(local);s.view.entries=[{path:"a",kind:"folder"}];
  const guard={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true};
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState,guard),/Pending operation requires review/);assert.equal(download.snapshot().cursor,"0");assert.deepEqual(await outgoing.pending(),[local]);assert.equal(await s.index().get(),null);
});
test("selective guard authenticates pending notes and attachments and checks their paths",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),other="40000000-0000-4000-8000-000000000002";
  const options={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true};
  for(const [path,attachment] of [["a/note.md",false],["elsewhere/note.md",false],["a/image.png",true],["elsewhere/image.png",true]]){
    const id=crypto.randomUUID(),context={vaultId:vault,fileId:other,operationId:id,baseRevision:"0",kind:"put"};
    const plain=attachment?encodeAttachment(path,new Uint8Array([1,2,3])):new TextEncoder().encode(JSON.stringify({version:1,path,content:"synthetic"}));
    const e=await seal(s.key,context,plain),op={operationId:id,fileId:other,baseRevision:"0",kind:"put",protocolVersion:1,nonce:encodeBase64(e.nonce),ciphertext:encodeBase64(e.ciphertext)};
    if(path.startsWith("a/"))await assert.rejects(assertPendingPathsDisjoint(options,rev,[op]),/Pending path conflicts/);
    else await assertPendingPathsDisjoint(options,rev,[op]);
  }
});
test("single-decryption path validation rejects a note encrypted as a deletion",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),other="40000000-0000-4000-8000-000000000002",id=crypto.randomUUID();
  const context={vaultId:vault,fileId:other,operationId:id,baseRevision:"1",kind:"delete"},plain=new TextEncoder().encode(JSON.stringify({version:1,path:"elsewhere.md",content:"synthetic"})),e=await seal(s.key,context,plain);
  const op={operationId:id,fileId:other,baseRevision:"1",kind:"delete",protocolVersion:1,nonce:encodeBase64(e.nonce),ciphertext:encodeBase64(e.ciphertext)};
  await assert.rejects(assertPendingPathsDisjoint({vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true},rev,[op]),/Pending operation requires review/);
});
test("unreconciled observed and locked path changes block folder review",async()=>{
  for(const type of ["observed","locked"]){
    const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
    const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);s.view.entries=[{path:"a",kind:"folder"}];
    if(type==="observed")await s.pathState.observed.append({type:"move",from:"old.md",to:"a/new.md"});else await s.pathState.locked.observe();
    await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState),/Observed path changes require reconciliation/);
    assert.equal(download.snapshot().cursor,"0");assert.deepEqual(download.snapshot().inflight,rev);assert.equal(await s.index().get(),null);assert.deepEqual(await s.catalog().list(),[]);
  }
});
test("path event arriving during folder application prevents cursor advancement",async()=>{
  const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
  const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);let reads=0;
  s.view.listEntries=async()=>{if(++reads===2)await s.pathState.observed.append({type:"delete",path:"a/old.md"});return [{path:"a",kind:"folder"}];};
  await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState),/Observed path changes require reconciliation/);
  assert.equal(download.snapshot().cursor,"0");assert.deepEqual(download.snapshot().inflight,rev);assert.equal((await s.index().get()).revision,"1");assert.equal(await outgoing.confirmedBase(folder),"0");
  const [event]=(await s.pathState.observed.snapshot()).events;await s.pathState.observed.removeHead(event.id);s.view.listEntries=async()=>[{path:"a",kind:"folder"}];
  await applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState);assert.equal(download.snapshot().cursor,"1");assert.equal(await outgoing.confirmedBase(folder),"1");
});
test("authenticated observed paths allow unrelated work but fence either end of a move",async()=>{
  for(const event of [
    {type:"move",from:"outside/old.md",to:"elsewhere/new.md"},
    {type:"move",from:"a/old.md",to:"elsewhere/new.md"},
    {type:"move",from:"outside/old.md",to:"A/new.md"},
    {type:"folder-delete",path:"a"},
  ]){
    const s=await setup(),rev=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1"),proof=(await previewFolderRevision(s.key,vault,rev)).proof;
    const download=await DownloadJournal.load(new Storage()),outgoing=await OperationJournal.load(new Storage());await download.stage(rev);await s.pathState.observed.append(event);s.view.entries=[{path:"a",kind:"folder"}];
    const guard={vaultId:vault,deviceId:device,contentKey:s.key,keyFor:async()=>s.key,isActive:()=>true};
    if("from" in event && event.from==="outside/old.md" && event.to==="elsewhere/new.md"){
      await applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState,guard);assert.equal(download.snapshot().cursor,"1");
    }else{
      await assert.rejects(applyPendingFolderReview(download,outgoing,s.applier(),proof,()=>true,s.pathState,guard),/Observed path conflicts/);assert.equal(download.snapshot().cursor,"0");assert.equal(await s.index().get(),null);
    }
    assert.deepEqual((await s.pathState.observed.snapshot()).events.map(item=>item.event),[event]);
  }
});
