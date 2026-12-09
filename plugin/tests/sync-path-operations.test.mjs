import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { enqueueExplicitPathChange,recordObservedDelete,recordObservedFolderChange,recordObservedMove } from "../src/local-path-operation.ts";
import { preparePathReview } from "../src/review-path-operation.ts";
import { preparePreservedOperation } from "../src/preserved-operation.ts";
import { RevisionConflictError,TransportError } from "../src/transport.ts";
import { enqueueDeletedRestore,prepareDeletedRestore } from "../src/restore-deleted.ts";
import { OperationJournal } from "../src/queue.ts";
import { restoreLocalMarkdown } from "../src/restore-local.ts";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { ObservedPathWorker } from "../src/observed-path-worker.ts";
import { sealFolderOperation } from "../src/folder-operation.ts";
import { DownloadJournal } from "../src/download.ts";

const vaultId="10000000-0000-4000-8000-000000000001",devices=["20000000-0000-4000-8000-000000000001","20000000-0000-4000-8000-000000000002"];
class Storage{data=null;fail=false;async read(){return this.data;}async replace(v){if(this.fail)throw new Error("disk full");this.data=v;}}
function attachSnapshot(transport,revisions){
  transport.snapshot=async(cut,after)=>{if(transport.offline)throw new TransportError(503);cut??=String(revisions.length);const latest=new Map();for(const item of revisions)if(BigInt(item.cursor)<=BigInt(cut))latest.set(item.file_id,item);const item=[...latest.values()].sort((a,b)=>a.file_id.localeCompare(b.file_id)).find(value=>!after || value.file_id>after);return {cut,items:item?[item]:[],nextAfter:item?.file_id??""};};
  transport.submitConditional=async(op,cut)=>{if(!revisions.some(item=>item.operation_id===op.operationId) && cut!==String(revisions.length))throw new RevisionConflictError();return transport.submit(op);};
}
class Vault{
  files=new Map();allPaths(){return [...this.files.keys()];}async list(){return this.allPaths();}
  async readText(p){if(!this.files.has(p))throw new Error("missing");return this.files.get(p);}
  async createText(p,t){if(this.files.has(p))throw new Error("exists");this.files.set(p,t);}
  async processText(p,fn){if(!this.files.has(p))throw new Error("missing");this.files.set(p,fn(this.files.get(p)));}
}
test("ambiguous locked-path marker stops the engine before network or vault writes",async()=>{
  const vault=new Vault(),stores=new Map(),deviceId=devices[0],raw='{"version":1,"generation":1,"dirty":true,"dir\\u0074y":false}';let calls=0;
  const storage=prefix=>{if(!stores.has(prefix))stores.set(prefix,new Storage());return stores.get(prefix);};
  storage(`locked-${deviceId.replaceAll("-","")}`).data=raw;
  const options={vaultId,deviceId,configDir:".obsidian",vault,source:vault,storage,transport:{requireSyncCapabilities:async()=>{calls++;}},deviceKey:async()=>{throw new Error("unexpected key");},isActive:()=>true,approveNew:true};
  await assert.rejects(syncMarkdown(options),/Duplicate/);assert.equal(calls,0);assert.equal(vault.files.size,0);
  assert.equal(storage(`locked-${deviceId.replaceAll("-","")}`).data,raw);
});
test("current engine retains an unsupported folder revision without advancing its cursor",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),writer=devices[0],reader=devices[1],key=await deriveDeviceKey(root,vaultId,writer,"content");
  const op=await sealFolderOperation(key,vaultId,crypto.randomUUID(),"0",{version:4,type:"folder",action:"create",path:"empty"});
  const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:writer,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
  const stores=new Map(),vault=new Vault(),options={vaultId,deviceId:reader,source:vault,vault,storage:prefix=>{if(!stores.has(prefix))stores.set(prefix,new Storage());return stores.get(prefix);},transport:{requireSyncCapabilities:async()=>{},changes:async after=>after==="0"?[revision]:[],submit:async()=>{throw new Error("unexpected upload");}},deviceKey:(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),isActive:()=>true,approveNew:true};
  for(let i=0;i<2;i++){
    await assert.rejects(syncMarkdown(options),/Unsupported encrypted revision/);
    const state=(await DownloadJournal.load(options.storage(`in-${reader.replaceAll("-","")}`))).snapshot();
    assert.equal(state.cursor,"0");assert.deepEqual(state.inflight,revision);assert.equal(vault.files.size,0);
  }
});
test("large folder moves and deletes recover lost acknowledgements across clients",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),revisions=[];
  let loseAck=false,moveSubmissions=0,lostOperation=null;
  const clients=devices.map(deviceId=>{
    const vault=new Vault(),stores=new Map();
    const transport={requireSyncCapabilities:async()=>{},changes:async after=>revisions.filter(r=>BigInt(r.cursor)>BigInt(after)).slice(0,1),history:async id=>revisions.filter(r=>r.file_id===id).slice(-1),revision:async cursor=>revisions.find(r=>r.cursor===cursor),submit:async op=>{
      const prior=revisions.find(r=>r.operation_id===op.operationId);if(prior)return prior.cursor;
      const current=[...revisions].reverse().find(r=>r.file_id===op.fileId);if((current?.cursor??"0")!==op.baseRevision)throw new RevisionConflictError();
      const cursor=String(revisions.length+1);revisions.push({cursor,file_id:op.fileId,operation_id:op.operationId,device_id:deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});
      if(loseAck && ++moveSubmissions===52){lostOperation={...op};loseAck=false;throw new TransportError(503);}
      return cursor;
    }};
    attachSnapshot(transport,revisions);
    return {vault,options:{vaultId,deviceId,configDir:".obsidian",source:vault,vault,storage:prefix=>{if(!stores.has(prefix))stores.set(prefix,new Storage());return stores.get(prefix);},transport,deviceKey:(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),isActive:()=>true,approveNew:true}};
  });
  for(let i=0;i<101;i++)clients[0].vault.files.set(`folder/${i}.md`,`content ${i}`);
  await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  const identities=new Map(revisions.map(r=>[r.file_id,r.cursor]));assert.equal(identities.size,101);
  for(let i=0;i<101;i++)for(const client of clients){client.vault.files.delete(`folder/${i}.md`);client.vault.files.set(`renamed/${i}.md`,`content ${i}`);}
  await enqueueExplicitPathChange(clients[0].options,{type:"folder-move",from:"folder",to:"renamed"});
  loseAck=true;await assert.rejects(syncMarkdown(clients[0].options),TransportError);
  const storage=clients[0].options.storage(`out-${devices[0].replaceAll("-","")}`),pending=await (await OperationJournal.load(storage)).pending();
  assert.equal(pending.length,50);assert.deepEqual(pending[0],lostOperation);
  await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  assert.equal((await (await OperationJournal.load(storage)).pending()).length,0);assert.equal(revisions.length,202);
  for(const revision of revisions.slice(101))assert.equal(revision.base_revision,identities.get(revision.file_id));
  assert.equal(new Set(revisions.slice(101).map(r=>r.file_id)).size,101);
  for(let i=0;i<101;i++)for(const client of clients)assert.equal(client.vault.files.get(`renamed/${i}.md`),`content ${i}`);
  const moved=new Map(revisions.slice(101).map(r=>[r.file_id,r.cursor]));
  for(let i=0;i<101;i++)for(const client of clients)client.vault.files.delete(`renamed/${i}.md`);
  await enqueueExplicitPathChange(clients[0].options,{type:"folder-delete",path:"renamed"});
  moveSubmissions=0;loseAck=true;await assert.rejects(syncMarkdown(clients[0].options),TransportError);
  const pendingDeletes=await (await OperationJournal.load(storage)).pending();assert.equal(pendingDeletes.length,50);assert.deepEqual(pendingDeletes[0],lostOperation);
  await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  assert.equal((await (await OperationJournal.load(storage)).pending()).length,0);assert.equal(revisions.length,303);
  for(const revision of revisions.slice(202)){assert.equal(revision.kind,"delete");assert.equal(revision.base_revision,moved.get(revision.file_id));}
  assert.equal(new Set(revisions.slice(202).map(r=>r.file_id)).size,101);
  assert.equal(clients[0].vault.files.size,0);assert.equal(clients[1].vault.files.size,0);
});
test("two clients reconcile explicit move and delete while preserving local edits",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),revisions=[];
  const clients=devices.map(deviceId=>{
    const vault=new Vault(),stores=new Map();
    const transport={requireSyncCapabilities:async()=>{},offline:false,changes:async after=>{if(transport.offline)throw new TransportError(503);return revisions.filter(r=>BigInt(r.cursor)>BigInt(after)).slice(0,1);},history:async id=>revisions.filter(r=>r.file_id===id).slice(-1),revision:async cursor=>revisions.find(r=>r.cursor===cursor),submit:async op=>{
      if(transport.offline)throw new TransportError(503);
      const prior=revisions.find(r=>r.operation_id===op.operationId);if(prior)return prior.cursor;
      const current=[...revisions].reverse().find(r=>r.file_id===op.fileId);if((current?.cursor??"0")!==op.baseRevision)throw new RevisionConflictError();
      const cursor=String(revisions.length+1);revisions.push({cursor,file_id:op.fileId,operation_id:op.operationId,device_id:deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});return cursor;
    }};
    attachSnapshot(transport,revisions);
    return {vault,transport,options:{vaultId,deviceId,configDir:".obsidian",source:vault,vault,storage:prefix=>{if(!stores.has(prefix))stores.set(prefix,new Storage());return stores.get(prefix);},transport,deviceKey:(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),isActive:()=>true,approveNew:true}};
  });
  clients[0].vault.files.set("old.md","base");await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  clients[0].vault.files.delete("old.md");clients[0].vault.files.set("new.md","base");
  assert.equal(await recordObservedMove(clients[0].options,"untracked.md","ignored.md"),"untracked");
  assert.equal(await recordObservedMove(clients[0].options,"old.md","new.md"),"recorded");
  clients[0].transport.offline=true;await assert.rejects(syncMarkdown(clients[0].options),TransportError);
  const moveQueue=await OperationJournal.load(clients[0].options.storage(`out-${devices[0].replaceAll("-","")}`));
  assert.equal((await moveQueue.pending()).length,1);
  clients[0].transport.offline=false;await syncMarkdown(clients[0].options);
  clients[1].vault.files.set("old.md","local edit");
  await assert.rejects(syncMarkdown(clients[1].options),/requires review/);
  assert.equal(await recordObservedMove(clients[1].options,"old.md","different.md"),"review");
  const move=await preparePathReview(clients[1].options);assert.equal(move.type,"move");assert.equal(clients[1].vault.files.get(move.copy),"base");
  clients[1].vault.files.set("local-copy.md",clients[1].vault.files.get("old.md"));clients[1].vault.files.delete("old.md");clients[1].vault.files.set("new.md","base");
  await syncMarkdown(clients[1].options);await syncMarkdown(clients[0].options);
  assert.equal(clients[0].vault.files.get("local-copy.md"),"local edit");
  clients[0].vault.files.set("new.md","later revision");await syncMarkdown(clients[0].options);
  const movedRevision=revisions.find(r=>r.file_id===revisions[0].file_id && r.base_revision==="1").cursor;
  // A changed selected revision after backing up must not replace the note.
  const beforeDivergence=new Set(clients[0].vault.files.keys()),lookup=clients[0].transport.revision,create=clients[0].vault.createText.bind(clients[0].vault);let diverged=false;
  clients[0].transport.revision=async cursor=>{const item=await lookup(cursor);return diverged && cursor==="1"?{...item,operation_id:crypto.randomUUID()}:item;};
  clients[0].vault.createText=async(path,text)=>{await create(path,text);if(path.startsWith("jasync-before-restore-"))diverged=true;};
  await assert.rejects(restoreLocalMarkdown(clients[0].options,"new.md","1"),/Historical revision changed/);
  assert.equal(clients[0].vault.files.get("new.md"),"later revision");
  for(const path of clients[0].vault.files.keys())if(!beforeDivergence.has(path))clients[0].vault.files.delete(path);
  clients[0].transport.revision=lookup;clients[0].vault.createText=create;
  const originalStorage=clients[0].options.storage;
  clients[0].options.storage=name=>name.startsWith("keep-")?{read:async()=>null,replace:async()=>{throw new Error("archive full");}}:originalStorage(name);
  await assert.rejects(restoreLocalMarkdown(clients[0].options,"new.md","1"),/archive full/);
  assert.equal(clients[0].vault.files.get("new.md"),"later revision");clients[0].options.storage=originalStorage;
  const beforeRestoreNames=new Set(clients[0].vault.files.keys()),originalProcess=clients[0].vault.processText.bind(clients[0].vault);
  clients[0].vault.processText=async(path,fn)=>{const copy=[...clients[0].vault.files.keys()].find(name=>!beforeRestoreNames.has(name) && name.startsWith("jasync-before-restore-"));clients[0].vault.files.set(copy,"altered copy");await originalProcess(path,fn);};
  const beforeHistoricalRestore=await restoreLocalMarkdown(clients[0].options,"new.md",movedRevision);
  assert.equal(clients[0].vault.files.get(beforeHistoricalRestore),"altered copy");
  const restoreId=beforeHistoricalRestore.slice("jasync-before-restore-".length,-".md".length),recoveredRestore=await preparePreservedOperation(clients[0].options,restoreId);
  assert.equal(clients[0].vault.files.get(recoveredRestore),"later revision");
  clients[0].vault.files.delete(recoveredRestore);clients[0].vault.files.set(beforeHistoricalRestore,"later revision");clients[0].vault.processText=originalProcess;
  assert.equal(clients[0].vault.files.get(beforeHistoricalRestore),"later revision");assert.equal(clients[0].vault.files.get("new.md"),"base");
  await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  assert.equal(await recordObservedDelete(clients[0].options,"untracked.md"),"untracked");
  await assert.rejects(recordObservedDelete(clients[0].options,"new.md"),/still exists/);
  clients[0].vault.files.delete("new.md");assert.equal(await recordObservedDelete(clients[0].options,"new.md"),"recorded");await syncMarkdown(clients[0].options);
  await assert.rejects(syncMarkdown(clients[1].options),/requires review/);
  assert.equal(await recordObservedDelete(clients[1].options,"new.md"),"review");
  const deletion=await preparePathReview(clients[1].options);assert.deepEqual(deletion,{type:"delete",path:"new.md",queued:false});
  clients[1].vault.files.set("before-delete.md",clients[1].vault.files.get("new.md"));clients[1].vault.files.delete("new.md");
  await syncMarkdown(clients[1].options);await syncMarkdown(clients[0].options);
  assert.equal(clients[0].vault.files.get("before-delete.md"),"base");assert.equal(clients[1].vault.files.has("new.md"),false);
  const originalRevisionLookup=clients[0].transport.revision,beforeInvalidLookup=clients[0].vault.files.size;
  clients[0].transport.revision=async cursor=>({...await originalRevisionLookup(cursor),cursor:String(BigInt(cursor)+1n)});
  await assert.rejects(prepareDeletedRestore(clients[0].options,"new.md",movedRevision),/differs from confirmed/);
  assert.equal(clients[0].vault.files.size,beforeInvalidLookup);clients[0].transport.revision=originalRevisionLookup;
  const copy=await prepareDeletedRestore(clients[0].options,"new.md",movedRevision);
  assert.equal(clients[0].vault.files.get(copy),"base");
  await assert.rejects(enqueueDeletedRestore(clients[0].options,"new.md",movedRevision),/destination unavailable/);
  clients[0].vault.files.set("new.md","different");
  await assert.rejects(enqueueDeletedRestore(clients[0].options,"new.md",movedRevision),/differs/);
  clients[0].vault.files.set("new.md","base");await enqueueDeletedRestore(clients[0].options,"new.md",movedRevision);
  await syncMarkdown(clients[0].options);await assert.rejects(syncMarkdown(clients[1].options),/destination requires review/);
  const restoration=await preparePathReview(clients[1].options);assert.equal(restoration.type,"restore");assert.equal(clients[1].vault.files.get(restoration.copy),"base");
  clients[1].vault.files.set("new.md","base");await syncMarkdown(clients[1].options);
  assert.equal(clients[1].vault.files.get("new.md"),"base");
  await syncMarkdown(clients[0].options);
  clients[1].transport.offline=true;clients[1].vault.files.set("new.md","queued edit");
  await assert.rejects(syncMarkdown(clients[1].options),TransportError);
  clients[1].vault.files.set("new.md","later edit");
  clients[0].vault.files.set("final.md",clients[0].vault.files.get("new.md"));clients[0].vault.files.delete("new.md");
  await enqueueExplicitPathChange(clients[0].options,{type:"move",from:"new.md",to:"final.md"});await syncMarkdown(clients[0].options);
  clients[1].transport.offline=false;await assert.rejects(syncMarkdown(clients[1].options));
  const outgoing=clients[1].options.storage(`out-${devices[1].replaceAll("-","")}`),beforeReview=clients[1].vault.files.size;
  const queuedOperation=(await (await OperationJournal.load(outgoing)).pending())[0];
  const preservedBase=clients[1].options.storage(`base-${devices[1].replaceAll("-","")}-${queuedOperation.operationId.replaceAll("-","")}`);
  preservedBase.fail=true;await assert.rejects(preparePathReview(clients[1].options),/disk full/);preservedBase.fail=false;
  assert.equal((await (await OperationJournal.load(outgoing)).pending()).length,1);
  outgoing.fail=true;await assert.rejects(preparePathReview(clients[1].options),/disk full/);
  assert.equal((await (await OperationJournal.load(outgoing)).pending()).length,1);assert.equal(clients[1].vault.files.size,beforeReview+2);
  outgoing.fail=false;
  const queuedMove=await preparePathReview(clients[1].options);
  assert.equal(clients[1].vault.files.size,beforeReview+2);
  assert.equal(queuedMove.type,"move");assert.equal(queuedMove.queued,true);assert.equal(queuedMove.queuedKind,"edit");
  assert.equal(clients[1].vault.files.get(queuedMove.queuedCopy),"queued edit");assert.equal(clients[1].vault.files.get("new.md"),"later edit");
  const restoredQueued=await preparePreservedOperation(clients[1].options,queuedOperation.operationId);
  assert.equal(clients[1].vault.files.get(restoredQueued),"queued edit");clients[1].vault.files.delete(restoredQueued);
  clients[1].vault.files.set("later-edit.md",clients[1].vault.files.get("new.md"));clients[1].vault.files.delete("new.md");clients[1].vault.files.set("final.md",clients[1].vault.files.get(queuedMove.copy));
  await syncMarkdown(clients[1].options);await syncMarkdown(clients[0].options);
  assert.equal(clients[0].vault.files.get(queuedMove.queuedCopy),"queued edit");assert.equal(clients[0].vault.files.get("later-edit.md"),"later edit");
  clients[1].transport.offline=true;clients[1].vault.files.set("final.md","offline before delete");
  await assert.rejects(syncMarkdown(clients[1].options),TransportError);
  clients[1].vault.files.set("final.md","later before delete");
  clients[0].vault.files.delete("final.md");await enqueueExplicitPathChange(clients[0].options,{type:"delete",path:"final.md"});
  clients[0].transport.offline=true;await assert.rejects(syncMarkdown(clients[0].options),TransportError);
  assert.equal((await (await OperationJournal.load(clients[0].options.storage(`out-${devices[0].replaceAll("-","")}`))).pending()).length,1);
  clients[0].transport.offline=false;await syncMarkdown(clients[0].options);
  clients[1].transport.offline=false;await assert.rejects(syncMarkdown(clients[1].options));
  const queuedDelete=await preparePathReview(clients[1].options);
  assert.equal(queuedDelete.type,"delete");assert.equal(queuedDelete.queuedKind,"edit");
  assert.equal(clients[1].vault.files.get(queuedDelete.queuedCopy),"offline before delete");assert.equal(clients[1].vault.files.get("final.md"),"later before delete");
  clients[1].vault.files.set("after-delete-copy.md",clients[1].vault.files.get("final.md"));clients[1].vault.files.delete("final.md");
  await syncMarkdown(clients[1].options);await syncMarkdown(clients[0].options);
  assert.equal(clients[0].vault.files.get(queuedDelete.queuedCopy),"offline before delete");assert.equal(clients[0].vault.files.get("after-delete-copy.md"),"later before delete");
  assert.equal(clients[0].vault.files.has("final.md"),false);
  clients[0].vault.files.set("case.md","case content");await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  clients[0].vault.files.delete("case.md");clients[0].vault.files.set("CASE.md","case content");
  assert.equal(await recordObservedMove(clients[0].options,"case.md","CASE.md"),"recorded");
  await syncMarkdown(clients[0].options);
  await assert.rejects(syncMarkdown(clients[1].options),/requires review/);
  const caseMove=await preparePathReview(clients[1].options);assert.equal(caseMove.type,"move");
  clients[1].vault.files.delete("case.md");clients[1].vault.files.set("CASE.md",clients[1].vault.files.get(caseMove.copy));
  await syncMarkdown(clients[1].options);
  assert.equal(clients[1].vault.files.get("CASE.md"),"case content");
  clients[0].vault.files.set("folder/a.md","one");clients[0].vault.files.set("folder/sub/b.md","two");
  await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  clients[0].vault.files.delete("folder/a.md");clients[0].vault.files.delete("folder/sub/b.md");
  clients[0].vault.files.set("renamed/a.md","one");clients[0].vault.files.set("renamed/sub/b.md","two");
  await enqueueExplicitPathChange(clients[0].options,{type:"folder-move",from:"folder",to:"renamed"});
  const submit=clients[0].transport.submit;let sent=0;
  clients[0].transport.submit=async op=>{if(++sent===2)throw new TransportError(503);return submit(op);};
  await assert.rejects(syncMarkdown(clients[0].options),TransportError);
  clients[0].transport.submit=submit;await syncMarkdown(clients[0].options);
  for(const [from,to] of [["folder/a.md","renamed/a.md"],["folder/sub/b.md","renamed/sub/b.md"]]){
    await assert.rejects(syncMarkdown(clients[1].options),/requires review/);
    const review=await preparePathReview(clients[1].options);assert.equal(review.from,from);assert.equal(review.path,to);
    clients[1].vault.files.delete(from);clients[1].vault.files.set(to,clients[1].vault.files.get(review.copy));
  }
  await syncMarkdown(clients[1].options);
  assert.equal(clients[1].vault.files.get("renamed/a.md"),"one");assert.equal(clients[1].vault.files.get("renamed/sub/b.md"),"two");
  clients[1].transport.offline=true;clients[1].vault.files.set("renamed/a.md","queued folder edit");
  await assert.rejects(syncMarkdown(clients[1].options),TransportError);
  clients[1].vault.files.set("renamed/a.md","local after folder delete");
  await assert.rejects(enqueueExplicitPathChange(clients[0].options,{type:"folder-delete",path:"renamed"}),/still exists/);
  clients[0].vault.files.delete("renamed/a.md");clients[0].vault.files.delete("renamed/sub/b.md");
  assert.equal(await recordObservedDelete(clients[0].options,"renamed/a.md"),"recorded");
  assert.equal(await recordObservedFolderChange(clients[0].options,{type:"folder-delete",path:"renamed"}),"deferred");
  await syncMarkdown({...clients[0].options,deferredPaths:[{from:"renamed",folder:true}]});
  assert.equal(await recordObservedFolderChange(clients[0].options,{type:"folder-delete",path:"renamed"}),"recorded");await syncMarkdown(clients[0].options);
  assert.equal(await recordObservedFolderChange(clients[0].options,{type:"folder-delete",path:"renamed"}),"untracked");
  clients[1].transport.offline=false;let savedQueued="";
  for(const path of ["renamed/a.md","renamed/sub/b.md"]){
    await assert.rejects(syncMarkdown(clients[1].options));
    const review=await preparePathReview(clients[1].options);assert.equal(review.type,"delete");assert.equal(review.path,path);
    if(path==="renamed/a.md"){
      assert.equal(review.queued,true);savedQueued=review.queuedCopy;assert.equal(clients[1].vault.files.get(savedQueued),"queued folder edit");
      clients[1].vault.files.set("preserved-folder-edit.md",clients[1].vault.files.get(path));
    }
    clients[1].vault.files.delete(path);
  }
  await syncMarkdown(clients[1].options);await syncMarkdown(clients[0].options);
  assert.equal(clients[0].vault.files.get("preserved-folder-edit.md"),"local after folder delete");
  assert.equal(clients[0].vault.files.get(savedQueued),"queued folder edit");
  clients[0].vault.files.set("deferred.md","base");await syncMarkdown(clients[0].options);await syncMarkdown(clients[1].options);
  clients[0].transport.offline=true;clients[0].vault.files.set("deferred.md","queued before delete");
  await assert.rejects(syncMarkdown(clients[0].options),TransportError);
  clients[0].vault.files.delete("deferred.md");
  const observedStorage=clients[0].options.storage(`observed-${devices[0].replaceAll("-","")}`);
  const observedKey=await clients[0].options.deviceKey(devices[0],"intent");
  const openWorker=()=>new ObservedPathWorker(new ObservedPathJournal(observedStorage,observedKey,vaultId,devices[0]),event=>event.type==="delete"?recordObservedDelete(clients[0].options,event.path):recordObservedMove(clients[0].options,event.from,event.to));
  let worker=openWorker();await worker.record({type:"delete",path:"deferred.md"});
  assert.equal(await worker.process(),"deferred");
  worker=openWorker();assert.equal((await worker.snapshot()).events[0].event.deferred,true);
  clients[0].transport.offline=false;
  await syncMarkdown(clients[0].options);
  assert.equal(await worker.process(),"recorded");assert.equal((await worker.snapshot()).events.length,0);await syncMarkdown(clients[0].options);
  assert.equal(await recordObservedDelete(clients[0].options,"deferred.md"),"untracked");
  await assert.rejects(syncMarkdown(clients[1].options),/requires review/);
  assert.equal(clients[1].vault.files.get("deferred.md"),"queued before delete");
  clients[0].vault.files.set("deferred-move.md","base");await syncMarkdown(clients[0].options);
  clients[0].transport.offline=true;clients[0].vault.files.set("deferred-move.md","queued before move");
  await assert.rejects(syncMarkdown(clients[0].options),TransportError);
  clients[0].vault.files.delete("deferred-move.md");clients[0].vault.files.set("deferred-moved.md","queued before move");
  await worker.record({type:"move",from:"deferred-move.md",to:"deferred-moved.md"});
  assert.equal(await worker.process(),"deferred");worker=openWorker();assert.equal((await worker.snapshot()).events[0].event.deferred,true);
  clients[0].transport.offline=false;
  await syncMarkdown(clients[0].options);
  assert.equal(await worker.process(),"recorded");assert.equal((await worker.snapshot()).events.length,0);
  await syncMarkdown(clients[0].options);assert.equal(clients[0].vault.files.get("deferred-moved.md"),"queued before move");
  clients[0].vault.files.set("overlap/a.md","one");clients[0].vault.files.set("overlap/b.md","two");await syncMarkdown(clients[0].options);
  clients[0].vault.files.delete("overlap/a.md");clients[0].vault.files.delete("overlap/b.md");
  clients[0].vault.files.set("moved-overlap/a.md","one");clients[0].vault.files.set("moved-overlap/b.md","two");
  assert.equal(await recordObservedMove(clients[0].options,"overlap/a.md","moved-overlap/a.md"),"recorded");
  assert.equal(await recordObservedFolderChange(clients[0].options,{type:"folder-move",from:"overlap",to:"moved-overlap"}),"deferred");
  await syncMarkdown({...clients[0].options,deferredPaths:[{from:"overlap",to:"moved-overlap",folder:true}]});
  assert.equal(await recordObservedFolderChange(clients[0].options,{type:"folder-move",from:"overlap",to:"moved-overlap"}),"recorded");await syncMarkdown(clients[0].options);
  assert.equal(await recordObservedFolderChange(clients[0].options,{type:"folder-move",from:"overlap",to:"moved-overlap"}),"untracked");
});
