import { NetworkError } from "../src/retry.ts";
import test from "node:test";
import { withVaultOperation } from "../src/vault-operation-lease.ts";
import { KeySession } from "../src/key-session.ts";
import assert from "node:assert/strict";
import { syncV2,FolderReviewRequired } from "../src/sync-engine-v2.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { DownloadJournal } from "../src/download.ts";
import { snapshotInflightV2,snapshotPendingV2 } from "../src/snapshot-bootstrap.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { FolderSnapshotApplier } from "../src/folder-snapshot-applier.ts";
import { inspectFolderSnapshot } from "../src/folder-snapshot-history.ts";
import { sealFolderOperation,sealFolderOperationV2 } from "../src/folder-operation.ts";
import { FolderRevisionApplier,previewFolderRevision } from "../src/folder-revision-applier.ts";
import { applyPendingFolderReview } from "../src/review-pending-folder.ts";
import { OperationJournal } from "../src/queue.ts";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { LockedPathGuard } from "../src/locked-path-guard.ts";
import { enqueueLocalMarkdown } from "../src/local-upload.ts";
import { enqueueAttachment } from "../src/local-attachment.ts";
import { enqueuePathChange } from "../src/local-path-operation.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";
import { RevisionConflictError,CancellationConflictError } from "../src/transport.ts";
import { migrateLegacyFileV2 } from "../src/legacy-migration-v2.ts";
import { preparePreservedOperation } from "../src/preserved-operation.ts";
import { preserveLocalConflict } from "../src/resolve-conflict.ts";
import { copyRemoteAttachmentForReview,prepareQueuedAttachmentForReview,preserveAttachmentConflict } from "../src/resolve-attachment-conflict.ts";
import { preparePathReview } from "../src/review-path-operation.ts";
import { enqueueReviewedFolderOperation } from "../src/local-folder-operation.ts";
import { inspectFolderCreationCollision } from "../src/folder-collision-review.ts";
import { cancelCollidingFolderCreation,inspectPreservedFolderCreation } from "../src/folder-collision-resolve.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",suffix=device.replaceAll("-","");
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
async function fixture(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),stores=new Map(),files=new Map(),folders=new Set(),revisions=[];
  const storage=prefix=>{if(!stores.has(prefix))stores.set(prefix,new Storage());return stores.get(prefix);};
  const key=(id,purpose)=>deriveDeviceKey(root,vault,id,purpose),vaultAdapter={allPaths:()=>[...folders,...files.keys()],async createText(path,text){if(files.has(path))throw new Error("exists");files.set(path,text);},async processText(path,fn){files.set(path,fn(files.get(path)));},async createBinary(path,bytes){if(files.has(path))throw new Error("exists");files.set(path,bytes.slice());},async processBinary(path,fn){files.set(path,fn(files.get(path).slice()));}};
  const source={list:async()=>[...files].filter(([,v])=>typeof v==="string").map(([p])=>p),readText:async path=>files.get(path)};
  const binary={source:{list:async()=>[...files].filter(([,v])=>v instanceof Uint8Array).map(([p])=>p),readBinary:async path=>files.get(path).slice()},vault:vaultAdapter};
  const folderSource={listEntries:async()=>[...folders].map(path=>({path,kind:"folder"})).concat([...files.keys()].map(path=>({path,kind:"file"})))};
  const transport={async requireSyncCapabilities(){},async cancelOperation(){},async submit(op){const cursor=String(revisions.length+1);revisions.push({cursor,file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,...(op.protocolVersion===2?{payload_format:op.payloadFormat}:{}),nonce:op.nonce,ciphertext:op.ciphertext});return cursor;},async changes(after){return revisions.filter(item=>BigInt(item.cursor)>BigInt(after)).slice(0,1);},async revision(cursor){const item=revisions.find(value=>value.cursor===cursor);if(!item)throw new Error("missing revision");return {...item};},async snapshot(cut,after){cut??=String(revisions.length);const latest=new Map();for(const item of revisions)if(BigInt(item.cursor)<=BigInt(cut))latest.set(item.file_id,item);const item=[...latest.values()].sort((a,b)=>a.file_id.localeCompare(b.file_id)).find(value=>!after || value.file_id>after);return item?{cut,items:[{...item}],nextAfter:item.file_id}:{cut,items:[],nextAfter:""};}};
  transport.vaultCursor=async()=>String(revisions.length);
  transport.submitConditional=async(op,cut)=>{const existing=revisions.find(item=>item.operation_id===op.operationId);if(existing)return existing.cursor;if(cut!==String(revisions.length))throw new RevisionConflictError();return transport.submit(op);};
  transport.history=async(fileId,before="0")=>revisions.filter(item=>item.file_id===fileId && (before==="0" || BigInt(item.cursor)<BigInt(before))).slice(-1).reverse();
  const options={vaultId:vault,deviceId:device,configDir:".obsidian",source,vault:vaultAdapter,storage,transport,deviceKey:key,isActive:()=>true,approveNew:true,binary,folderSource};
  return {options,storage,stores,files,folders,revisions,key,transport,folderSource};
}

test("v2 optionally queues an empty nested folder and reuses its identity",async()=>{
  const f=await fixture();f.folders.add("parent");f.folders.add("parent/empty");
  await syncV2(f.options);assert.equal(f.revisions.length,0);
  await syncV2({...f.options,queueEmptyFolders:true});
  assert.equal(f.revisions.length,1);assert.equal(f.revisions[0].payload_format,4);
  const operation=await previewFolderRevision(await f.key(device,"content"),vault,f.revisions[0]);
  assert.equal(operation.operation.path,"parent/empty");assert.equal(operation.operation.action,"create");
  await syncV2({...f.options,queueEmptyFolders:true});assert.equal(f.revisions.length,1);
});

test("v2 requires approval and preserves work when an empty folder becomes nonempty",async()=>{
  const f=await fixture();f.folders.add("empty");
  await assert.rejects(syncV2({...f.options,queueEmptyFolders:true,approveNew:false}),/New folders require approval/);
  assert.equal(f.revisions.length,0);
  let scans=0;const source={listEntries:async()=>{scans++;if(scans===3)f.files.set("empty/new.md","synthetic");return f.folderSource.listEntries();}};
  await assert.rejects(syncV2({...f.options,folderSource:source,queueEmptyFolders:true}),/contents require review/);
  assert.equal(f.revisions.length,0);assert.equal(f.files.get("empty/new.md"),"synthetic");
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);
});

test("v2 does not treat excluded descendants as empty folders",async()=>{
  const f=await fixture();f.folders.add("has-hidden");f.files.set("has-hidden/.DS_Store","synthetic");
  await syncV2({...f.options,queueEmptyFolders:true});assert.equal(f.revisions.length,0);
});

test("v2 retries an automatically queued folder after losing its acknowledgement",async()=>{
  const f=await fixture();f.folders.add("empty");
  const submit=f.transport.submitConditional;let lost=true;
  f.transport.submitConditional=async(op,cut)=>{const cursor=await submit(op,cut);if(lost){lost=false;throw new NetworkError();}return cursor;};
  await assert.rejects(syncV2({...f.options,queueEmptyFolders:true}),NetworkError);
  const pending=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();
  assert.equal(pending.length,1);assert.equal(f.revisions.length,1);
  await syncV2({...f.options,queueEmptyFolders:true});
  assert.equal(f.revisions.length,1);assert.equal(f.revisions[0].operation_id,pending[0].operationId);
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);
});

test("v2 stops new uploads if a tracked folder disappears or is recreated after deletion",async()=>{
  const f=await fixture();f.folders.add("empty");const options={...f.options,queueEmptyFolders:true};
  await syncV2(options);assert.equal(f.revisions.length,1);
  f.folders.delete("empty");f.files.set("new.md","synthetic");
  await assert.rejects(syncV2(options),/Tracked folder change requires review/);
  assert.equal(f.revisions.length,1);assert.equal(f.files.get("new.md"),"synthetic");
  f.folders.add("empty");await syncV2(options);assert.equal(f.revisions.length,2);
  const contentKey=await f.key(device,"content"),catalogKey=await f.key(device,"catalog"),indexKey=await f.key(device,"index");
  const catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true);
  const indexFor=async id=>new EncryptedFolderIndex(f.storage(`fidx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const journal=await OperationJournal.load(f.storage(`out-${suffix}`));f.folders.delete("empty");
  await enqueueReviewedFolderOperation({vaultId:vault,deviceId:device,source:f.folderSource,catalog,indexFor,journal,contentKey,isActive:()=>true},{version:4,type:"folder",action:"delete",path:"empty"},2);
  await syncV2(options);assert.equal(f.revisions.length,3);
  f.folders.add("empty");f.files.set("later.md","synthetic");
  await assert.rejects(syncV2(options),/Tracked folder change requires review/);
  assert.equal(f.revisions.length,3);assert.equal(f.files.get("later.md"),"synthetic");
});

test("v2 retains an acknowledged folder operation if its contents change during submission",async()=>{
  const f=await fixture();f.folders.add("empty");const options={...f.options,queueEmptyFolders:true};
  const submit=f.transport.submitConditional;let injected=false;
  f.transport.submitConditional=async(op,cut)=>{const cursor=await submit(op,cut);if(!injected){injected=true;f.files.set("empty/new.md","synthetic");}return cursor;};
  await assert.rejects(syncV2(options),/contents require review/);
  const pending=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();
  assert.equal(pending.length,1);assert.equal(f.revisions.length,1);assert.equal(f.files.get("empty/new.md"),"synthetic");
  await assert.rejects(syncV2(options),/contents require review/);
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),pending);
  f.files.delete("empty/new.md");await syncV2(options);
  assert.equal(f.revisions.length,1);assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);
});

test("v2 holds new notes while a tracked attachment is missing",async()=>{
  const f=await fixture();
  f.files.set("attachment.pdf",Uint8Array.of(1,2,3));
  await syncV2(f.options);
  assert.equal(f.revisions.length,1);
  f.files.delete("attachment.pdf");f.files.set("new.md","synthetic note");
  for(let attempt=0;attempt<2;attempt++){
    await assert.rejects(syncV2(f.options),error=>error.message==="Missing attachments require review" && error.issues[0].path==="attachment.pdf" && error.issues[0].reason==="missing");
    assert.equal(f.revisions.length,1);
    assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);
    assert.equal(f.files.get("new.md"),"synthetic note");
  }
  f.files.set("attachment.pdf",Uint8Array.of(1,2,3));
  await syncV2(f.options);
  assert.equal(f.revisions.length,2);
});

test("concurrent folder creation keeps the losing operation for review",async()=>{
  const f=await fixture();await syncV2(f.options);
  const key=await f.key(device,"content"),catalogKey=await f.key(device,"catalog"),indexKey=await f.key(device,"index");
  const catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true);
  const indexFor=async id=>new EncryptedFolderIndex(f.storage(`fidx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const journal=await OperationJournal.load(f.storage(`out-${suffix}`));f.folders.add("shared");
  const local=await enqueueReviewedFolderOperation({vaultId:vault,deviceId:device,source:f.folderSource,catalog,indexFor,journal,contentKey:key,isActive:()=>true},{version:4,type:"folder",action:"create",path:"shared"},2);
  const other="20000000-0000-4000-8000-000000000002",otherKey=await f.key(other,"content");
  const remote=await sealFolderOperationV2(otherKey,vault,other,crypto.randomUUID(),"0",{version:4,type:"folder",action:"create",path:"shared"});
  let injected=false;const submit=f.transport.submitConditional;
  f.transport.submitConditional=async(op,cut)=>{
    if(!injected){injected=true;f.revisions.push({cursor:"1",file_id:remote.fileId,operation_id:remote.operationId,device_id:other,base_revision:"0",kind:remote.kind,protocol_version:2,payload_format:4,nonce:remote.nonce,ciphertext:remote.ciphertext});}
    return submit(op,cut);
  };
  await assert.rejects(syncV2(f.options),FolderReviewRequired);
  assert.equal(injected,true);assert.equal(f.revisions.length,1);assert.equal(f.revisions[0].operation_id,remote.operationId);
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[local]);
  const download=(await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot();
  assert.equal(download.cursor,"0");assert.equal(download.inflight.operation_id,remote.operationId);
  assert.equal(f.folders.has("shared"),true);
  await assert.rejects(syncV2(f.options),/colisión inicial/);
  assert.equal(f.revisions.length,1);assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[local]);
  const reopened=await OperationJournal.load(f.storage(`out-${suffix}`));
  const review=await inspectFolderCreationCollision({vaultId:vault,deviceId:device,path:"shared",catalog,journal:reopened,contentKey:key,transport:f.transport,keyFor:id=>f.key(id,"content"),isActive:()=>true});
  assert.deepEqual(review,{localId:local.fileId,localPath:"shared",operationId:local.operationId,remoteId:remote.fileId,remotePath:"shared",remoteKind:"folder",remoteCursor:"1"});
  assert.deepEqual(await reopened.pending(),[local]);assert.equal(f.revisions.length,1);
  const snapshot=f.transport.snapshot;let fenced=false;
  const changing={...f.transport,snapshot:async(...args)=>{if(!fenced){fenced=true;await reopened.beginCancellation(local.operationId);}return snapshot(...args);}};
  await assert.rejects(inspectFolderCreationCollision({vaultId:vault,deviceId:device,path:"shared",catalog,journal:reopened,contentKey:key,transport:changing,keyFor:id=>f.key(id,"content"),isActive:()=>true}),/changed during review/);
  assert.deepEqual(await reopened.pending(),[local]);assert.equal((await reopened.cancellation()).operation.operationId,local.operationId);
});

test("folder collision cancellation archives ciphertext and recovers a lost response",async()=>{
  const f=await fixture();await syncV2(f.options);f.folders.add("shared");
  const contentKey=await f.key(device,"content"),catalogKey=await f.key(device,"catalog"),indexKey=await f.key(device,"index");
  const catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true);
  const indexFor=async id=>new EncryptedFolderIndex(f.storage(`fidx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  let journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const local=await enqueueReviewedFolderOperation({vaultId:vault,deviceId:device,source:f.folderSource,catalog,indexFor,journal,contentKey,isActive:()=>true},{version:4,type:"folder",action:"create",path:"shared"},2);
  const other="20000000-0000-4000-8000-000000000002",otherKey=await f.key(other,"content"),remote=await sealFolderOperationV2(otherKey,vault,other,crypto.randomUUID(),"0",{version:4,type:"folder",action:"create",path:"shared"});
  f.revisions.push({cursor:"1",file_id:remote.fileId,operation_id:remote.operationId,device_id:other,base_revision:"0",kind:remote.kind,protocol_version:2,payload_format:4,nonce:remote.nonce,ciphertext:remote.ciphertext});
  let calls=0;const transport={...f.transport,cancelOperation:async()=>{calls++;if(calls===1)throw new NetworkError();}};
  const options=()=>({vaultId:vault,deviceId:device,path:"shared",source:f.folderSource,catalog,journal,contentKey,indexFor,storage:f.storage,deviceKey:f.key,transport,keyFor:id=>f.key(id,"content"),isActive:()=>true});
  const review=await inspectFolderCreationCollision(options());
  await assert.rejects(cancelCollidingFolderCreation(options(),review),/requires review/);
  assert.equal(calls,0);assert.deepEqual(await journal.pending(),[local]);
  f.folders.delete("shared");
  const child=crypto.randomUUID();await catalog.adopt(child,"shared/child.md");
  await assert.rejects(cancelCollidingFolderCreation(options(),review),/descendants require review/);
  assert.equal(calls,0);assert.equal(await journal.cancellation(),null);assert.deepEqual(await journal.pending(),[local]);
  assert.equal((await catalog.list()).some(item=>item.fileId===child),true);
  await catalog.releaseCancelledCreation(child,"shared/child.md");
  const archiveStorage=f.storage(`keep-${suffix}-${local.operationId.replaceAll("-","")}`),writeArchive=archiveStorage.replace.bind(archiveStorage);
  archiveStorage.replace=async()=>{throw new Error("synthetic archive failure");};
  await assert.rejects(cancelCollidingFolderCreation(options(),review),/archive failure/);
  assert.equal(calls,0);assert.equal(await journal.cancellation(),null);assert.deepEqual(await journal.pending(),[local]);archiveStorage.replace=writeArchive;
  await assert.rejects(cancelCollidingFolderCreation(options(),review),NetworkError);
  assert.equal(calls,1);assert.deepEqual(await journal.pending(),[local]);assert.equal((await journal.cancellation()).confirmed,false);
  const archived=await OperationJournal.load(f.storage(`keep-${suffix}-${local.operationId.replaceAll("-","")}`));assert.deepEqual(await archived.pending(),[local]);
  journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  journal.finishCancellation=async()=>{throw new Error("synthetic finalization failure");};
  await assert.rejects(cancelCollidingFolderCreation(options(),review),/finalization failure/);
  assert.equal(calls,2);assert.equal((await journal.cancellation()).confirmed,true);assert.deepEqual(await journal.pending(),[local]);
  assert.equal((await catalog.list()).some(item=>item.fileId===local.fileId),false);
  journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  assert.deepEqual(await cancelCollidingFolderCreation(options(),review),{archivedOperationId:local.operationId});
  assert.equal(calls,3);assert.deepEqual(await journal.pending(),[]);assert.equal(await journal.cancellation(),null);
  assert.equal((await catalog.list()).some(item=>item.fileId===local.fileId),false);assert.deepEqual(await archived.pending(),[local]);
  assert.equal(f.revisions.length,1);assert.equal(f.revisions[0].operation_id,remote.operationId);
  assert.deepEqual(await inspectPreservedFolderCreation({...options(),configDir:".obsidian"},local.operationId),{operationId:local.operationId,folderId:local.fileId,path:"shared"});
  await assert.rejects(inspectPreservedFolderCreation({...options(),configDir:".obsidian",deviceKey:async()=>otherKey},local.operationId));
});

test("a committed folder cancellation conflict remains recoverable and never clears local intent",async()=>{
  const f=await fixture(),contentKey=await f.key(device,"content"),catalogKey=await f.key(device,"catalog"),indexKey=await f.key(device,"index");
  f.folders.add("shared");
  const catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true);
  const indexFor=async id=>new EncryptedFolderIndex(f.storage(`fidx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const local=await enqueueReviewedFolderOperation({vaultId:vault,deviceId:device,source:f.folderSource,catalog,indexFor,journal,contentKey,isActive:()=>true},{version:4,type:"folder",action:"create",path:"shared"},2);
  const other="20000000-0000-4000-8000-000000000002",otherKey=await f.key(other,"content"),remote=await sealFolderOperationV2(otherKey,vault,other,crypto.randomUUID(),"0",{version:4,type:"folder",action:"create",path:"shared"});
  f.revisions.push({cursor:"1",file_id:remote.fileId,operation_id:remote.operationId,device_id:other,base_revision:"0",kind:remote.kind,protocol_version:2,payload_format:4,nonce:remote.nonce,ciphertext:remote.ciphertext});
  let calls=0;const transport={...f.transport,cancelOperation:async()=>{calls++;throw new CancellationConflictError();}};
  const options={vaultId:vault,deviceId:device,path:"shared",source:f.folderSource,catalog,journal,contentKey,indexFor,storage:f.storage,deviceKey:f.key,transport,keyFor:id=>f.key(id,"content"),isActive:()=>true};
  const review=await inspectFolderCreationCollision(options);f.folders.delete("shared");
  for(let i=0;i<2;i++)await assert.rejects(cancelCollidingFolderCreation(options,review),CancellationConflictError);
  assert.equal(calls,2);assert.deepEqual(await journal.pending(),[local]);assert.equal((await journal.cancellation()).confirmed,false);
  assert.equal((await catalog.list()).some(item=>item.fileId===local.fileId),true);
  assert.deepEqual(await inspectPreservedFolderCreation({...options,configDir:".obsidian"},local.operationId),{operationId:local.operationId,folderId:local.fileId,path:"shared"});
  assert.equal(f.revisions[0].operation_id,remote.operationId);
});

test("separate engine and migration calls cannot concurrently open the same device journals",async()=>{
  const f=await fixture();let unblock,started;
  const wait=new Promise(resolve=>{unblock=resolve;}),entered=new Promise(resolve=>{started=resolve;});
  f.transport.requireSyncCapabilities=async()=>{started();await wait;throw new Error("synthetic preflight failure");};
  const first=syncV2(f.options);await entered;
  let probeStarted=false;
  await assert.rejects(withVaultOperation(vault,device,async()=>{probeStarted=true;}),/Vault operation already in progress/);assert.equal(probeStarted,false);
  await assert.rejects(syncV2({...f.options}),/Vault operation already in progress/);
  await assert.rejects(syncMarkdown({...f.options}),/Vault operation already in progress/);
  await assert.rejects(migrateLegacyFileV2({...f.options},crypto.randomUUID()),/Vault operation already in progress/);
  for(const review of [preserveLocalConflict,copyRemoteAttachmentForReview,prepareQueuedAttachmentForReview,preserveAttachmentConflict,preparePathReview])await assert.rejects(review({...f.options}),/Vault operation already in progress/);
  const other=await fixture();other.options.deviceId="20000000-0000-4000-8000-000000000002";other.transport.requireSyncCapabilities=async()=>{throw new Error("other device reached preflight");};
  await assert.rejects(syncV2(other.options),/other device reached preflight/);
  unblock();await assert.rejects(first,/synthetic preflight failure/);
  f.transport.requireSyncCapabilities=async()=>{throw new Error("lease released");};await assert.rejects(syncV2(f.options),/lease released/);
  await assert.rejects(withVaultOperation(vault,device,async()=>{await assert.rejects(syncMarkdown(f.options),/Vault operation already in progress/);throw new Error("probe failed");}),/probe failed/);
  await assert.rejects(syncV2(f.options),/lease released/);
});
test("both engines stop after the key session changes during network preflight",async()=>{
  for(const sync of [syncMarkdown,syncV2]){
    const f=await fixture(),session=new KeySession();let envelope;
    const recovery={storeRecovery:async value=>{envelope=value;},recovery:async()=>envelope};
    const code=await session.prepare(vault);await session.publish(code,recovery);f.options.isActive=session.activeFor(vault);
    let resume,signal;const paused=new Promise(resolve=>{resume=resolve;}),entered=new Promise(resolve=>{signal=resolve;});
    f.transport.requireSyncCapabilities=async()=>{signal();await paused;};
    const running=sync(f.options);await entered;
    const before=new Map([...f.stores].map(([name,store])=>[name,store.data]));
    session.lock();await session.unlock(code,vault,recovery);resume();
    await assert.rejects(running,/Sync session closed/);
    assert.equal(f.revisions.length,0);assert.equal(f.files.size,0);
    assert.deepEqual(new Map([...f.stores].map(([name,store])=>[name,store.data])),before);
    session.lock();
  }
});
test("both engines retain a committed operation when its acknowledgement outlives the key session",async()=>{
  for(const sync of [syncMarkdown,syncV2]){
    const f=await fixture(),session=new KeySession();let envelope;
    const recovery={storeRecovery:async value=>{envelope=value;},recovery:async()=>envelope};
    const code=await session.prepare(vault);await session.publish(code,recovery);f.options.isActive=session.activeFor(vault);
    await sync(f.options);f.files.set("synthetic.md","synthetic edit");
    let resume,signal;const paused=new Promise(resolve=>{resume=resolve;}),entered=new Promise(resolve=>{signal=resolve;});
    const submit=f.transport.submitConditional;let sent;
    f.transport.submitConditional=async(op,cut)=>{sent={...op};const cursor=await submit(op,cut);signal();await paused;return cursor;};
    const running=sync(f.options);await entered;assert.equal(f.revisions.length,1);
    session.lock();await session.unlock(code,vault,recovery);resume();await assert.rejects(running,/Sync session closed/);
    const outgoing=await OperationJournal.load(f.storage(`out-${suffix}`)),pending=await outgoing.pending();
    assert.equal(pending.length,1);assert.deepEqual(pending[0],sent);assert.equal(f.files.get("synthetic.md"),"synthetic edit");
    f.options.isActive=session.activeFor(vault);f.transport.submitConditional=submit;await sync(f.options);
    assert.equal(f.revisions.length,1);assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);session.lock();
  }
});
test("v2 initial snapshot recognizes only an unchanged probe with matching local evidence",async()=>{
  for(const mode of ["valid","edited","missing-proof","different-anchor"]){
    const f=await fixture(),id=crypto.randomUUID(),path=`jasync-test-${id}.md`,content="Nota sintética de prueba de Jasync.\n",key=await f.key(device,"content");
    const op=await sealPendingEnvelope(key,{vaultId:vault,fileId:id,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path,content})));
    await f.transport.submit(op);const revision=f.revisions[0];f.files.set(path,mode==="edited"?"human edit":content);
    if(mode!=="missing-proof"){
      const indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog");
      const index=new EncryptedIndex(f.storage(`syn-idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id),catalog=new EncryptedCatalog(f.storage(`syn-cat-${suffix}`),catalogKey,vault,device);
      await index.put({fileId:id,revision:"1",path,content},null);await catalog.adopt(id,path);
      const incoming=await DownloadJournal.load(f.storage(`syn-in-${suffix}`));await incoming.stage(mode==="different-anchor"?{...revision,operation_id:crypto.randomUUID()}:revision);await incoming.commit("1");
    }
    if(mode==="valid"){
      await syncV2(f.options);assert.equal(f.files.get(path),content);assert.equal(f.revisions.length,1);
      assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"1");
    }else{
      await assert.rejects(syncV2(f.options),/ruta inicial|Synthetic probe changed/);
      assert.equal(f.files.get(path),mode==="edited"?"human edit":content);assert.equal(f.revisions.length,1);
    }
  }
});

test("v2 cycle uploads files, verifies their bases and resumes incremental sync",async()=>{
  const f=await fixture();f.files.set("note.md","synthetic note");f.files.set("file.bin",Uint8Array.of(1,2,3));
  const cuts=[],submit=f.transport.submitConditional;f.transport.submitConditional=async(op,cut)=>{cuts.push(cut);return submit(op,cut);};
  await syncV2(f.options);assert.equal(f.revisions.length,2);assert.deepEqual(f.revisions.map(item=>item.payload_format).sort(),[1,2]);
  assert.deepEqual(cuts,["0","1"]);
  assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"2");
  await syncV2(f.options);assert.equal(f.revisions.length,2);
});
test("v2 content edits use the vault cursor and retry a lost acknowledgement",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","edited");
  const submit=f.transport.submitConditional;let lost=true,cutSeen;
  f.transport.submitConditional=async(op,cut)=>{cutSeen=cut;const result=await submit(op,cut);if(lost){lost=false;throw new NetworkError();}return result;};
  await assert.rejects(syncV2(f.options),/Network request failed/);assert.equal(cutSeen,"1");assert.equal(f.revisions.length,2);
  const journal=()=>OperationJournal.load(f.storage(`out-${suffix}`));assert.equal((await (await journal()).pending()).length,1);
  await syncV2(f.options);assert.equal(f.revisions.length,2);assert.deepEqual(await (await journal()).pending(),[]);assert.equal(f.files.get("note.md"),"edited");
});
test("v2 refuses to upload when the server cursor is behind the local journal",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","second");await syncV2(f.options);
  assert.equal(f.revisions.length,2);f.transport.requireSyncCapabilities=async()=>{throw new NetworkError();};f.files.set("note.md","local after rollback");
  await assert.rejects(syncV2(f.options),/Network request failed/);f.revisions.pop();f.transport.requireSyncCapabilities=async()=>{};
  await assert.rejects(syncV2(f.options),/Server cursor is behind/);
  const pending=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();
  assert.equal(pending.length,1);assert.equal(pending[0].baseRevision,"2");assert.equal(f.revisions.length,1);assert.equal(f.files.get("note.md"),"local after rollback");
});
test("v2 detects a changed snapshot cut even after later revisions",async()=>{
  const f=await fixture(),content=await f.key(device,"content"),id=crypto.randomUUID();
  const initial=await sealPendingEnvelope(content,{vaultId:vault,fileId:id,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"note.md","content":"base"}'),{deviceId:device,payloadFormat:1});
  await f.transport.submit(initial);await syncV2(f.options);f.files.set("note.md","second");await syncV2(f.options);
  assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"2");
  f.files.set("note.md","offline edit");f.transport.requireSyncCapabilities=async()=>{throw new NetworkError();};await assert.rejects(syncV2(f.options),/Network request failed/);
  const before=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();assert.equal(before.length,1);
  f.revisions[0]={...f.revisions[0],operation_id:crypto.randomUUID()};f.transport.requireSyncCapabilities=async()=>{};
  await assert.rejects(syncV2(f.options),/differs from snapshot cut/);
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),before);assert.equal(f.revisions.length,2);assert.equal(f.files.get("note.md"),"offline edit");
});
test("v2 does not submit an unconditioned legacy operation",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","legacy edit");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const legacy=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true);assert.equal(legacy.protocolVersion,1);
  await assert.rejects(syncV2(f.options),/Legacy queued operation requires reconciliation/);
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[legacy]);assert.equal(f.revisions.length,1);assert.equal(f.files.get("note.md"),"legacy edit");
});
test("v2 explicitly migrates a legacy file while retaining its original encrypted operation and base",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","legacy edit");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const old=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true);let cancelled;
  f.transport.cancelOperation=async id=>{cancelled=id;};
  assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");assert.equal(cancelled,old.operationId);
  const archived=await OperationJournal.load(f.storage(`keep-${suffix}-${old.operationId.replaceAll("-","")}`));assert.deepEqual(await archived.pending(),[old]);
  const savedBase=new EncryptedIndex(f.storage(`base-${suffix}-${old.operationId.replaceAll("-","")}`),indexKey,vault,old.fileId);
  assert.equal((await savedBase.get()).content,"base");
  const [replacement]=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();assert.equal(replacement.protocolVersion,2);assert.notEqual(replacement.operationId,old.operationId);
  await syncV2(f.options);assert.equal(f.revisions.length,2);assert.equal(f.revisions[1].operation_id,replacement.operationId);assert.equal(f.files.get("note.md"),"legacy edit");
});
test("v2 migrates an attachment while retaining both binary versions",async()=>{
  const f=await fixture(),original=Uint8Array.of(0,1,127,255),edited=Uint8Array.of(255,0,2,128,3);
  f.files.set("file.bin",original);await syncV2(f.options);f.files.set("file.bin",edited);
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const old=await enqueueAttachment(f.options.binary.source,catalog,indexFor,journal,content,vault,"file.bin",true);
  assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");
  const archived=await OperationJournal.load(f.storage(`keep-${suffix}-${old.operationId.replaceAll("-","")}`));assert.deepEqual(await archived.pending(),[old]);
  const savedBase=new EncryptedIndex(f.storage(`base-${suffix}-${old.operationId.replaceAll("-","")}`),indexKey,vault,old.fileId);
  assert.equal((await savedBase.get()).content,btoa(String.fromCharCode(...original)));
  const copy=await preparePreservedOperation(f.options,old.operationId);assert.deepEqual(f.files.get(copy),edited);f.files.delete(copy);
  await syncV2(f.options);assert.deepEqual(f.files.get("file.bin"),edited);assert.equal(f.revisions[1].payload_format,2);
});
test("v2 does not cancel a legacy operation when ciphertext archival fails",async()=>{
  const f=await fixture();f.files.set("file.bin",Uint8Array.of(1,2));await syncV2(f.options);f.files.set("file.bin",Uint8Array.of(3,4));
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const old=await enqueueAttachment(f.options.binary.source,catalog,indexFor,journal,content,vault,"file.bin",true);let cancellations=0;
  f.transport.cancelOperation=async()=>{cancellations++;};const keep=f.storage(`keep-${suffix}-${old.operationId.replaceAll("-","")}`),replace=keep.replace.bind(keep);
  keep.replace=async()=>{throw new Error("synthetic archive full");};
  await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/synthetic archive full/);
  const reopened=await OperationJournal.load(f.storage(`out-${suffix}`));assert.deepEqual(await reopened.pendingForUpload(),[old]);assert.equal(await reopened.cancellation(),null);assert.equal(cancellations,0);
  keep.replace=replace;assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");assert.equal(cancellations,1);
});
test("v2 attachment migration recovers from failed replacement after cancellation",async()=>{
  const f=await fixture(),base=Uint8Array.of(0,1,255),edited=Uint8Array.of(255,1,0,2);
  f.files.set("file.bin",base);await syncV2(f.options);f.files.set("file.bin",edited);
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id),old=await enqueueAttachment(f.options.binary.source,catalog,indexFor,journal,content,vault,"file.bin",true);
  const out=f.storage(`out-${suffix}`),replace=out.replace.bind(out);let fail=true,cancellations=0;
  out.replace=async value=>{const state=JSON.parse(value);if(fail && state.cancelling===null && state.pending.some(op=>op.protocolVersion===2)){fail=false;throw new Error("synthetic replacement failure");}await replace(value);};
  f.transport.cancelOperation=async()=>{cancellations++;};
  await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/synthetic replacement failure/);
  const reopened=await OperationJournal.load(out);assert.deepEqual(await reopened.pending(),[old]);assert.equal((await reopened.cancellation()).confirmed,true);
  assert.deepEqual(await (await OperationJournal.load(f.storage(`keep-${suffix}-${old.operationId.replaceAll("-","")}`))).pending(),[old]);
  assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");assert.equal(cancellations,2);
  const copy=await preparePreservedOperation(f.options,old.operationId);assert.deepEqual(f.files.get(copy),edited);f.files.delete(copy);
  await syncV2(f.options);assert.deepEqual(f.files.get("file.bin"),edited);assert.equal(f.revisions[1].payload_format,2);
});
test("v2 file migration resumes after cancellation response is lost",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","legacy edit");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const old=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true);let calls=0;
  f.transport.cancelOperation=async()=>{if(++calls===1)throw new Error("lost cancellation response");};
  await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/lost cancellation response/);
  const pending=await OperationJournal.load(f.storage(`out-${suffix}`));assert.deepEqual(await pending.pending(),[old]);assert.equal((await pending.cancellation()).purpose,"migration");
  assert.deepEqual(await (await OperationJournal.load(f.storage(`keep-${suffix}-${old.operationId.replaceAll("-","")}`))).pending(),[old]);
  assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");assert.equal(calls,2);await syncV2(f.options);assert.equal(f.files.get("note.md"),"legacy edit");
});
test("v2 migration resumes committed legacy recovery after queue confirmation fails",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","legacy edit");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id),old=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true);
  await f.transport.submit(old);f.transport.cancelOperation=async()=>{throw new CancellationConflictError();};
  const out=f.storage(`out-${suffix}`),replace=out.replace.bind(out);let fail=true;
  out.replace=async value=>{const state=JSON.parse(value);if(fail && state.cancelling===null && state.confirmed[old.fileId]==="2"){fail=false;throw new Error("synthetic queue failure");}await replace(value);};
  await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/synthetic queue failure/);
  assert.equal((await (await indexFor(old.fileId)).get()).revision,"2");assert.deepEqual(await (await OperationJournal.load(out)).pending(),[old]);
  const archivedBase=f.storage(`base-${suffix}-${old.operationId.replaceAll("-","")}`),savedBase=archivedBase.data;archivedBase.data=null;
  await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/Authenticated migration base unavailable/);assert.deepEqual(await (await OperationJournal.load(out)).pending(),[old]);archivedBase.data=savedBase;
  assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"committed");
  assert.deepEqual(await (await OperationJournal.load(out)).pending(),[]);assert.equal(f.files.get("note.md"),"legacy edit");assert.equal(f.revisions.length,2);
});
test("v2 migration preserves deleted and moved file bases for recovery",async()=>{
  for(const kind of ["delete","move"]){
    const f=await fixture();f.files.set("old.md","synthetic base");await syncV2(f.options);f.files.delete("old.md");if(kind==="move")f.files.set("new.md","synthetic base");
    const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
    const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id),source={listPaths:async()=>[...f.files.keys()],readContent:async path=>f.files.get(path)};
    const old=await enqueuePathChange(source,catalog,indexFor,journal,content,vault,kind==="delete"?{type:"delete",path:"old.md"}:{type:"move",from:"old.md",to:"new.md"});
    assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");
    const copy=await preparePreservedOperation(f.options,old.operationId);assert.equal(f.files.get(copy),"synthetic base");
    const [replacement]=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();assert.equal(replacement.protocolVersion,2);assert.equal(replacement.payloadFormat,3);
    f.files.delete(copy);await syncV2(f.options);assert.equal(f.revisions.length,2);assert.equal(f.revisions[1].kind,kind==="delete"?"delete":"put");
  }
});
test("v2 migration retains the original when a path event arrives during cancellation",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","legacy edit");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),intentKey=await f.key(device,"intent"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id),old=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true);
  const observed=new ObservedPathJournal(f.storage(`observed-${suffix}`),intentKey,vault,device);let calls=0;
  f.transport.cancelOperation=async()=>{if(++calls===1)await observed.append({type:"delete",path:"other.md"});};
  f.options.deferredPaths=[{from:"other.md"}];await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/Observed path changes require reconciliation/);assert.equal(calls,0);f.options.deferredPaths=[];
  await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/Observed path changes require reconciliation/);
  const pending=await OperationJournal.load(f.storage(`out-${suffix}`));assert.deepEqual(await pending.pending(),[old]);assert.equal((await pending.cancellation()).confirmed,true);
  await observed.removeHead((await observed.snapshot()).events[0].id);assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");assert.equal(calls,2);
});
test("v2 migration retains the original when confirmed history changes during cancellation",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","legacy edit");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id),old=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true),original=f.revisions[0];
  f.transport.cancelOperation=async()=>{f.revisions[0]={...original,operation_id:crypto.randomUUID()};};
  await assert.rejects(migrateLegacyFileV2(f.options,old.operationId),/differs from confirmed/);
  const pending=await OperationJournal.load(f.storage(`out-${suffix}`));assert.deepEqual(await pending.pending(),[old]);assert.equal((await pending.cancellation()).confirmed,true);
  f.revisions[0]=original;f.transport.cancelOperation=async()=>{};assert.equal(await migrateLegacyFileV2(f.options,old.operationId),"migrated");
});
test("v2 recovers an already committed legacy operation using history without submitting it",async()=>{
  const f=await fixture();f.files.set("note.md","base");await syncV2(f.options);f.files.set("note.md","legacy edit");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const legacy=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true);await f.transport.submit(legacy);
  f.transport.changes=async()=>[];f.transport.submit=async()=>{throw new Error("must not submit");};
  await syncV2(f.options);assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);
  assert.equal((await (await indexFor(legacy.fileId)).get()).revision,"2");assert.equal(f.revisions.length,2);assert.equal(f.files.get("note.md"),"legacy edit");
});

test("v2 cycle stages a folder snapshot and resumes only after explicit review",async()=>{
  const f=await fixture(),folderId="40000000-0000-4000-8000-000000000001",content=await f.key(device,"content"),op=await sealFolderOperationV2(content,vault,device,folderId,"0",{version:4,type:"folder",action:"create",path:"empty"});
  await f.transport.submit(op);f.folders.add("empty");
  await assert.rejects(syncV2(f.options),FolderReviewRequired);
  const checkpoint=f.storage(`snap-${suffix}`),staged=snapshotInflightV2(checkpoint.data);
  assert.equal(staged.payload_format,4);assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"0");
  const indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),indexFor=async id=>new EncryptedFolderIndex(f.storage(`fidx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const material=await inspectFolderSnapshot(vault,staged,async id=>f.key(id,"content"),cursor=>f.transport.revision(cursor),()=>true);
  const applier=new FolderSnapshotApplier({vaultId:vault,source:f.folderSource,catalog,indexFor,keyFor:async id=>f.key(id,"content"),readRevision:cursor=>f.transport.revision(cursor),isActive:()=>true});
  await applier.applyReviewed(staged,material.proof);
  const intentKey=await f.key(device,"intent"),observed=new ObservedPathJournal(f.storage(`observed-${suffix}`),intentKey,vault,device);
  await observed.append({type:"delete",path:"empty/local.md"});
  await assert.rejects(syncV2(f.options),/Observed path conflicts/);assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"0");
  await observed.removeHead((await observed.snapshot()).events[0].id);
  await syncV2(f.options);assert.equal(snapshotPendingV2(checkpoint.data),false);assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"1");
  assert.equal((await catalog.list())[0].path,"empty");
});

test("v2 cycle does not create local journals when capability preflight fails",async()=>{
  const f=await fixture();f.transport.requireSyncCapabilities=async()=>{throw new Error("incompatible server");};
  await assert.rejects(syncV2(f.options),/incompatible server/);assert.equal(f.stores.size,0);
});
test("v2 cycle reads authenticated historical files and stages historical folders",async()=>{
  const f=await fixture(),key=await f.key(device,"content");
  const note=await sealPendingEnvelope(key,{vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"old.md","content":"synthetic"}'));
  await f.transport.submit(note);await syncV2(f.options);assert.equal(f.files.get("old.md"),"synthetic");
  const folder=await sealFolderOperation(key,vault,crypto.randomUUID(),"0",{version:4,type:"folder",action:"create",path:"old-folder"});
  await f.transport.submit(folder);await assert.rejects(syncV2(f.options),FolderReviewRequired);
  const state=(await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot();assert.equal(state.cursor,"1");assert.equal(state.inflight.operation_id,folder.operationId);
});

test("offline initial creation still checks server collisions after restart",async()=>{
  const f=await fixture();f.files.set("note.md","local");let calls=0;
  f.transport.requireSyncCapabilities=async()=>{if(++calls===2)throw new NetworkError();};
  await assert.rejects(syncV2(f.options),/Network request failed/);
  const downloads=await DownloadJournal.loadV2(f.storage(`in-${suffix}`)),queued=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();
  assert.equal(downloads.requiresInitialInventory(),true);assert.equal(queued.length,1);
  const content=await f.key(device,"content"),remote=await sealPendingEnvelope(content,{vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"note.md","content":"remote"}'),{deviceId:device,payloadFormat:1});
  await f.transport.submit(remote);f.transport.requireSyncCapabilities=async()=>{};
  await assert.rejects(syncV2(f.options),/colisión inicial/);
  assert.equal(f.revisions.length,1);assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),queued);
  assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).requiresInitialInventory(),true);assert.equal(f.files.get("note.md"),"local");
});

test("established v2 vault stages offline work and checks new paths again on reconnect",async()=>{
  const f=await fixture();await syncV2(f.options);f.files.set("note.md","local");
  f.transport.requireSyncCapabilities=async()=>{throw new NetworkError();};
  await assert.rejects(syncV2(f.options),/Network request failed/);
  const queued=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();assert.equal(queued.length,1);assert.equal(queued[0].protocolVersion,2);
  const content=await f.key(device,"content"),remote=await sealPendingEnvelope(content,{vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"note.md","content":"remote"}'),{deviceId:device,payloadFormat:1});
  await f.transport.submit(remote);f.transport.requireSyncCapabilities=async()=>{};
  await assert.rejects(syncV2(f.options),/colisión inicial/);
  assert.equal(f.revisions.length,1);assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),queued);assert.equal(f.files.get("note.md"),"local");
});

test("v2 keeps the queued creation when another device writes after its inventory",async()=>{
  const f=await fixture();await syncV2(f.options);f.files.set("note.md","local");
  const content=await f.key(device,"content"),remote=await sealPendingEnvelope(content,{vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"note.md","content":"remote"}'),{deviceId:device,payloadFormat:1});
  const conditional=f.transport.submitConditional;let cutSeen;
  f.transport.submitConditional=async(op,cut)=>{cutSeen=cut;await f.transport.submit(remote);return conditional(op,cut);};
  await assert.rejects(syncV2(f.options));
  assert.equal(cutSeen,"0");assert.equal(f.revisions.length,1);assert.equal(f.revisions[0].operation_id,remote.operationId);
  const pending=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();
  assert.equal(pending.length,1);assert.notEqual(pending[0].operationId,remote.operationId);assert.equal(f.files.get("note.md"),"local");
});

test("v2 retries a committed conditional creation after a lost acknowledgement",async()=>{
  const f=await fixture();await syncV2(f.options);f.files.set("note.md","local");
  const conditional=f.transport.submitConditional;let lost=true;
  f.transport.submitConditional=async(op,cut)=>{const cursor=await conditional(op,cut);if(lost){lost=false;throw new NetworkError();}return cursor;};
  await assert.rejects(syncV2(f.options),/Network request failed/);
  const pending=await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending();assert.equal(pending.length,1);assert.equal(f.revisions.length,1);
  await syncV2(f.options);assert.equal(f.revisions.length,1);assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);
  assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"1");assert.equal(f.files.get("note.md"),"local");
});

test("v2 preserves a queued move when a remote destination appears after inventory",async()=>{
  const f=await fixture();f.files.set("old.md","local");await syncV2(f.options);
  f.files.delete("old.md");f.files.set("new.md","local");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog");
  const catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const source={listPaths:async()=>[...f.files.keys()],readContent:async path=>f.files.get(path)};
  const move=await enqueuePathChange(source,catalog,indexFor,journal,content,vault,{type:"move",from:"old.md",to:"new.md"},".obsidian",{deviceId:device});
  const remote=await sealPendingEnvelope(content,{vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"new.md","content":"remote"}'),{deviceId:device,payloadFormat:1});
  const conditional=f.transport.submitConditional;let cutSeen;
  f.transport.submitConditional=async(op,cut)=>{cutSeen=cut;await f.transport.submit(remote);return conditional(op,cut);};
  await assert.rejects(syncV2(f.options));assert.equal(cutSeen,"1");
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[move]);
  assert.equal(f.files.get("new.md"),"local");assert.equal(f.revisions.length,2);assert.equal(f.revisions[1].operation_id,remote.operationId);
});

test("v2 submits an explicit deletion with a vault cursor precondition",async()=>{
  const f=await fixture();f.files.set("old.md","local");await syncV2(f.options);f.files.delete("old.md");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog");
  const catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  await enqueuePathChange({listPaths:async()=>[],readContent:async()=>{throw new Error("unexpected");}},catalog,indexFor,journal,content,vault,{type:"delete",path:"old.md"},".obsidian",{deviceId:device});
  const conditional=f.transport.submitConditional;let cutSeen;f.transport.submitConditional=async(op,cut)=>{cutSeen=cut;return conditional(op,cut);};
  await syncV2(f.options);assert.equal(cutSeen,"1");assert.equal(f.revisions[1].kind,"delete");
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[]);
});

test("offline work cannot establish v2 from an absent or legacy journal",async()=>{
  const f=await fixture();f.files.set("note.md","local");f.transport.requireSyncCapabilities=async()=>{throw new NetworkError();};
  await assert.rejects(syncV2(f.options),/Network request failed/);assert.equal(f.storage(`out-${suffix}`).data,null);assert.equal(f.storage(`in-${suffix}`).data,null);
  f.storage(`in-${suffix}`).data=JSON.stringify({version:1,cursor:"0",inflight:null});
  await assert.rejects(syncV2(f.options),/not established/);assert.equal(f.storage(`out-${suffix}`).data,null);
  assert.equal(JSON.parse(f.storage(`in-${suffix}`).data).version,1);
});

test("v2 cycle stages a remote folder until its path is explicitly reviewed",async()=>{
  const f=await fixture();await syncV2(f.options);
  const id="40000000-0000-4000-8000-000000000001",content=await f.key(device,"content"),op=await sealFolderOperationV2(content,vault,device,id,"0",{version:4,type:"folder",action:"create",path:"empty"});
  await f.transport.submit(op);await assert.rejects(syncV2(f.options),FolderReviewRequired);
  const downloads=await DownloadJournal.loadV2(f.storage(`in-${suffix}`)),revision=downloads.snapshot().inflight;assert.equal(downloads.snapshot().cursor,"0");
  f.folders.add("empty");const indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),intentKey=await f.key(device,"intent");
  const catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),indexFor=async fileId=>new EncryptedFolderIndex(f.storage(`fidx-${suffix}-${fileId.replaceAll("-","")}`),indexKey,vault,fileId);
  const applier=new FolderRevisionApplier(vault,f.folderSource,catalog,indexFor,async writer=>f.key(writer,"content"),()=>true),proof=(await previewFolderRevision(content,vault,revision)).proof;
  const pathState={observed:new ObservedPathJournal(f.storage(`observed-${suffix}`),intentKey,vault,device),locked:new LockedPathGuard(f.storage(`locked-${suffix}`))};
  await applyPendingFolderReview(downloads,await OperationJournal.load(f.storage(`out-${suffix}`)),applier,proof,()=>true,pathState,f.transport,f.storage(`snap-${suffix}`));
  await syncV2(f.options);assert.equal((await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot().cursor,"1");assert.equal((await catalog.list())[0].path,"empty");
});

test("v2 conflict stages the remote revision and retains the local queue",async()=>{
  const f=await fixture();await syncV2(f.options);f.files.set("note.md","local");
  const content=await f.key(device,"content"),indexKey=await f.key(device,"index"),catalogKey=await f.key(device,"catalog"),catalog=new EncryptedCatalog(f.storage(`cat-${suffix}`),catalogKey,vault,device,".obsidian",true),journal=await OperationJournal.load(f.storage(`out-${suffix}`));
  const indexFor=async id=>new EncryptedIndex(f.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vault,id);
  const local=await enqueueLocalMarkdown(f.options.source,catalog,indexFor,journal,content,vault,"note.md",true,".obsidian",{deviceId:device});
  const remote=await sealPendingEnvelope(content,{vaultId:vault,fileId:local.fileId,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"note.md","content":"remote"}'),{deviceId:device,payloadFormat:1});
  await f.transport.submit(remote);f.transport.submit=async()=>{throw new RevisionConflictError();};
  await assert.rejects(syncV2(f.options),/conflicts/);
  assert.deepEqual(await (await OperationJournal.load(f.storage(`out-${suffix}`))).pending(),[local]);
  const staged=(await DownloadJournal.loadV2(f.storage(`in-${suffix}`))).snapshot();assert.equal(staged.cursor,"0");assert.equal(staged.inflight.operation_id,remote.operationId);assert.equal(f.files.get("note.md"),"local");
});
