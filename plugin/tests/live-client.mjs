import { NetworkError } from "../src/retry.ts";
import { strictRequester } from "../src/network-request.ts";
// Synthetic Node integration harness. No Obsidian vault or real data is used.
import assert from "node:assert/strict";
import { seal,open } from "../src/crypto.ts";
import { OperationJournal } from "../src/queue.ts";
import { Transport,TransportError } from "../src/transport.ts";
import { Uploader } from "../src/upload.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { IndexedMarkdownApplier } from "../src/indexed-applier.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { createRecovery,recoverMasterKey } from "../src/recovery.ts";
import { LinkCoordinator } from "../src/link.ts";
import { probeNotifications } from "../src/notification-probe.ts";
import { LiveNotifications } from "../src/live-notifications.ts";
import { prepareMarkdownRestore } from "../src/restore.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { enqueueLocalMarkdown,enqueueNewMarkdownBatch } from "../src/local-upload.ts";
import { OutgoingIndexer } from "../src/outgoing-indexer.ts";
import { CoordinatedApplier } from "../src/coordinated-applier.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { bootstrapSnapshot } from "../src/snapshot-bootstrap.ts";
import { decryptMarkdownRevision } from "../src/apply-revision.ts";
import { preserveLocalConflict } from "../src/resolve-conflict.ts";
import { syncWithConflictCopies } from "../src/sync-conflict-cycle.ts";
import { listNoteHistory,restoreLocalMarkdown } from "../src/restore-local.ts";
import { enqueueExplicitPathChange } from "../src/local-path-operation.ts";
import { preparePathReview } from "../src/review-path-operation.ts";
import { enqueueDeletedRestore,prepareDeletedRestore } from "../src/restore-deleted.ts";
import { encodeAttachment } from "../src/attachment-payload.ts";
import { sealPathOperation } from "../src/path-operation.ts";
import { resolveInitialCollision } from "../src/initial-collision-resolve.ts";
import { sealFolderOperation,openFolderOperation } from "../src/folder-operation.ts";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { FolderRevisionApplier,previewFolderRevision } from "../src/folder-revision-applier.ts";
import { enqueueReviewedFolderOperation } from "../src/local-folder-operation.ts";
import { FolderOutgoingCommitter } from "../src/folder-outgoing-committer.ts";
import { MixedOutgoingCommitter } from "../src/mixed-outgoing-committer.ts";
import { applyPendingFolderReview } from "../src/review-pending-folder.ts";
import { findCommittedLegacy } from "../src/legacy-committed.ts";
import { inspectFolderSnapshot } from "../src/folder-snapshot-history.ts";
import { FolderSnapshotApplier } from "../src/folder-snapshot-applier.ts";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { LockedPathGuard } from "../src/locked-path-guard.ts";
import { AttachmentReviewPrepared,GuardedBinaryVault } from "../src/guarded-binary-vault.ts";

const vault=process.env.JASYNC_LIVE_VAULT, token=process.env.JASYNC_LIVE_TOKEN, url=process.env.JASYNC_LIVE_URL;
const context={vaultId:vault,fileId:"53000000-0000-4000-8000-000000000001",operationId:"54000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put"};
const recovery=await createRecovery(vault);
const root=await importVaultRoot(recovery.masterKey);
const writerId="52000000-0000-4000-8000-000000000001";
const key=await deriveDeviceKey(root,vault,writerId,"content");
const plain=new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content:"synthetic fixture"}));
const sealed=await seal(key,context,plain);
const b64=bytes=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""));
const unb64=text=>Uint8Array.from(atob(text),c=>c.charCodeAt(0));
const operation={operationId:context.operationId,fileId:context.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)};
class MemoryStorage { data=null; async read(){return this.data;} async replace(value){this.data=value;} }
const storage=new MemoryStorage(), journal=await OperationJournal.load(storage); await journal.enqueue(operation);
let lost=true,digestRequests=0,capabilityReadbacks=0;
const transport=new Transport(url,vault,token,async request=>{
  if(request.url.endsWith("/digest"))digestRequests++;
  if(request.url.endsWith("/device-capabilities/self"))capabilityReadbacks++;
  if(request.method==="POST" && request.url.endsWith("/operations") && lost){
    lost=false;const original=globalThis.fetch;let release,received=false;
    globalThis.fetch=async(...args)=>{const response=await original(...args);if(response.ok){received=true;await new Promise(resolve=>{release=resolve;});}return response;};
    try{
      await assert.rejects(strictRequester({...request,timeoutMs:1000}),NetworkError);
      assert.equal(received,true,"server must commit before the simulated timeout");
      throw new NetworkError();
    }finally{globalThis.fetch=original;release?.();}
  }
  const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});
  const text=await response.text();
  return {status:response.status,text};
},true,writerId);
await transport.storeRecovery(recovery.envelope);
const requester=async request=>{
  if(request.url.endsWith("/digest"))digestRequests++;
  const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});
  return {status:response.status,text:await response.text()};
};
// An old positive declaration is retracted by the current client before sync.
const declarationURL=`${url}/v1/vaults/${vault}/device-capabilities`,authHeaders={Authorization:`Bearer ${token}`,"Content-Type":"application/json"};
const declared=await requester({url:declarationURL,method:"PUT",headers:authHeaders,body:'{"folder_v4":true}'});assert.equal(declared.status,204);
await transport.requireSyncCapabilities();assert.equal(await transport.folderV4Mode(),false);const inventory=await transport.deviceCapabilityInventory();
assert.equal(inventory.find(item=>item.deviceId===writerId).folderV4,false);assert.equal(capabilityReadbacks,1);
class SecretStore {values=new Map();getSecret(id){return this.values.get(id)??null;}setSecret(id,value){this.values.set(id,value);}}
class Settings {link=null;fail=true;async get(){return this.link;}async save(value){if(this.fail){this.fail=false;throw new Error("simulated settings failure");}this.link=value;}}
const cancelSecrets=new SecretStore(),cancelSettings=new Settings();let loseCancel=true;
const cancelCoordinator=new LinkCoordinator(cancelSecrets,cancelSettings,async r=>{
  if(r.url.endsWith("/redeem-retryable"))throw new Error("simulated offline before send");
  const result=await requester(r);if(loseCancel){loseCancel=false;throw new Error("simulated lost cancellation response");}return result;
});
await assert.rejects(cancelCoordinator.link(url,process.env.JASYNC_LIVE_CANCEL_CODE,true));
await assert.rejects(cancelCoordinator.cancelPending(cancelCoordinator.pendingLink()),/result is unknown/);
assert.equal(cancelCoordinator.pendingLink().cancelPending,true);
await new LinkCoordinator(cancelSecrets,cancelSettings,requester).cancelPending(cancelCoordinator.pendingLink());
assert.equal(cancelCoordinator.pendingLink(),null);assert.equal(cancelSettings.link,null);
const secrets=new SecretStore(), settings=new Settings();
let losePairingResponse=true;
const firstLink=new LinkCoordinator(secrets,settings,async r=>{const result=await requester(r);if(losePairingResponse && r.url.endsWith("/redeem-retryable")){losePairingResponse=false;throw new Error("simulated lost response after commit");}return result;});
await assert.rejects(firstLink.link(url,process.env.JASYNC_LIVE_CODE,true),/result is unknown/);
const uncertainLink=firstLink.pendingLink();assert.ok(uncertainLink);assert.equal(uncertainLink.vaultId,null);
assert.equal(await firstLink.recoverPending(uncertainLink),null);
const pendingLink=firstLink.pendingLink();assert.ok(pendingLink);assert.equal(pendingLink.vaultId,vault);
await assert.rejects(firstLink.recoverPending(pendingLink),/pending pairing/);
const link=await new LinkCoordinator(secrets,settings,async()=>{throw new Error("unexpected second redemption");}).recoverPending(pendingLink);
assert.equal(link.vaultId,vault);assert.ok(!JSON.stringify(settings.link).includes(process.env.JASYNC_LIVE_CODE));
const second=new Transport(url,vault,secrets.getSecret(link.secretId),requester,true,link.deviceId);
await probeNotifications(second,address=>new WebSocket(address),()=>true);
let readyResolve,reconnectedResolve,changedResolve,retryScheduledResolve,retryCall,hints=0;const sockets=[],heldTimer={};
const ready=new Promise(resolve=>{readyResolve=resolve;}),reconnected=new Promise(resolve=>{reconnectedResolve=resolve;}),changed=new Promise(resolve=>{changedResolve=resolve;});
const retryScheduled=new Promise(resolve=>{retryScheduledResolve=resolve;});
const setTimer=(fn,delay)=>{if(delay===1000 && !retryCall){retryCall=fn;retryScheduledResolve();return heldTimer;}return setTimeout(fn,delay);};
const clearTimer=timer=>{if(timer!==heldTimer)clearTimeout(timer);};
const notifications=new LiveNotifications(second,address=>{assert.ok(!address.includes(secrets.getSecret(link.secretId)));const socket=new WebSocket(address);sockets.push(socket);return socket;},()=>{if(++hints===1)readyResolve();else if(hints===2)reconnectedResolve();else changedResolve();},()=>assert.fail("unexpected notification authorization failure"),setTimer,clearTimer,()=>0.5);
notifications.start();
const deadline=async(promise,label)=>{let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`${label} timeout`)),5000);})]);}finally{clearTimeout(timer);}};
await deadline(ready,"WebSocket ready");
sockets[0].close();await deadline(retryScheduled,"WebSocket retry scheduled");
// The server commits while notifications are disconnected; lose the ACK as well.
await assert.rejects(new Uploader(journal,transport).flush(),NetworkError);assert.equal((await journal.pending()).length,1);
retryCall();await deadline(reconnected,"WebSocket reconnect");assert.equal(sockets.length,2);
const missed=await second.changes("0");assert.equal(missed.length,1);assert.equal(missed[0].operation_id,operation.operationId);
assert.deepEqual(await decryptMarkdownRevision(key,vault,missed[0]),{path:"synthetic.md",content:"synthetic fixture"});
const recoveredKey=await recoverMasterKey(recovery.code,await second.recovery(),vault);
assert.deepEqual(recoveredKey,recovery.masterKey);
const secondRoot=await importVaultRoot(recoveredKey),secondKey=await deriveDeviceKey(secondRoot,vault,writerId,"content");recoveredKey.fill(0);recovery.masterKey.fill(0);
const reopened=await OperationJournal.load(storage);
assert.deepEqual(await new Uploader(reopened,transport).flush(),{sent:1,remaining:0});
await deadline(changed,"WebSocket change");notifications.stop();
const revisions=await transport.changes("0"); assert.equal(revisions.length,1);
// Exercise the active v1 downloader against a real digest endpoint. This
// simulates a divergent response in the client; PostgreSQL is not modified.
const divergenceStorage=new MemoryStorage(),divergenceJournal=await DownloadJournal.load(divergenceStorage);let divergent=false,divergenceApplications=0;
const divergenceVerifier=item=>transport.verifyRevision(divergent?{...item,operation_id:crypto.randomUUID()}:item);
const divergenceSource={changes:cursor=>transport.changes(cursor),revision:cursor=>transport.revision(cursor),verifyRevision:divergenceVerifier};
const divergenceApplier={apply:async item=>{assert.deepEqual(await decryptMarkdownRevision(key,vault,item),{path:"synthetic.md",content:"synthetic fixture"});divergenceApplications++;divergent=true;}};
await assert.rejects(new Downloader(divergenceJournal,divergenceSource,divergenceApplier).drain(),/differs from staged/);
let divergenceReopened=await DownloadJournal.load(divergenceStorage);assert.equal(divergenceReopened.snapshot().cursor,"0");assert.deepEqual(divergenceReopened.snapshot().inflight,revisions[0]);
divergent=false;await new Downloader(divergenceReopened,divergenceSource,{apply:async item=>{assert.deepEqual(await decryptMarkdownRevision(key,vault,item),{path:"synthetic.md",content:"synthetic fixture"});divergenceApplications++;}}).drain();
assert.equal(divergenceReopened.snapshot().cursor,"1");assert.equal(divergenceApplications,2);
const divergenceSnapshot=new MemoryStorage(),snapshotDownload=await DownloadJournal.load(new MemoryStorage()),snapshotQueue=await OperationJournal.load(new MemoryStorage());divergent=false;divergenceApplications=0;
const snapshotSource={snapshot:(...args)=>transport.snapshot(...args),revision:cursor=>transport.revision(cursor),vaultCursor:()=>transport.vaultCursor(),verifyRevision:divergenceVerifier};
await assert.rejects(bootstrapSnapshot(divergenceSnapshot,snapshotDownload,snapshotQueue,snapshotSource,divergenceApplier),/differs from staged/);
assert.equal(snapshotDownload.snapshot().cursor,"0");assert.deepEqual(JSON.parse(divergenceSnapshot.data).inflight,revisions[0]);assert.equal(await snapshotQueue.confirmedBase(revisions[0].file_id),"0");
divergent=false;await bootstrapSnapshot(divergenceSnapshot,snapshotDownload,snapshotQueue,snapshotSource,{apply:async item=>{assert.deepEqual(await decryptMarkdownRevision(key,vault,item),{path:"synthetic.md",content:"synthetic fixture"});divergenceApplications++;}});
assert.equal(snapshotDownload.snapshot().cursor,"1");assert.equal(divergenceApplications,2);
const recovered=await open(key,context,{version:1,nonce:unb64(revisions[0].nonce),ciphertext:unb64(revisions[0].ciphertext)});
assert.deepEqual(recovered,plain);
assert.equal((await transport.changes(revisions[0].cursor)).length,0);
const editContext={...context,operationId:"54000000-0000-4000-8000-000000000002",baseRevision:"1"};
const edited=new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content:"edited"}));
const editedEnvelope=await seal(key,editContext,edited);
await reopened.enqueue({operationId:editContext.operationId,fileId:context.fileId,baseRevision:"1",kind:"put",protocolVersion:1,nonce:b64(editedEnvelope.nonce),ciphertext:b64(editedEnvelope.ciphertext)});
assert.deepEqual(await new Uploader(reopened,transport).flush(),{sent:1,remaining:0});
const recent=await second.history(context.fileId);assert.equal(recent[0].cursor,"2");
const legacyEdit={operationId:editContext.operationId,fileId:context.fileId,baseRevision:"1",kind:"put",protocolVersion:1,nonce:b64(editedEnvelope.nonce),ciphertext:b64(editedEnvelope.ciphertext)};
assert.equal(await findCommittedLegacy(legacyEdit,writerId,second,()=>{}),"2");
await assert.rejects(findCommittedLegacy({...legacyEdit,operationId:crypto.randomUUID()},writerId,second,()=>{}),/requires reconciliation/);
const older=await second.history(context.fileId,"2");assert.equal(older[0].cursor,"1");
const restored=await prepareMarkdownRestore(secondKey,key,vault,await second.revision("1"),"2");
await reopened.enqueue(restored);assert.deepEqual(await new Uploader(reopened,transport).flush(),{sent:1,remaining:0});
assert.equal((await second.revision("3")).operation_id,restored.operationId);
class MemoryVault {
  files=new Map();allPaths(){return [...this.files.keys()];}
  async createText(path,content){if(this.files.has(path))throw new Error("exists");this.files.set(path,content);}
  async processText(path,fn){this.files.set(path,fn(this.files.get(path)));}
}
const dest=new MemoryVault(), incoming=await DownloadJournal.load(new MemoryStorage());
const indexKey=await deriveDeviceKey(secondRoot,vault,link.deviceId,"index"),intentKey=await deriveDeviceKey(secondRoot,vault,link.deviceId,"intent");
const catalogKey=await deriveDeviceKey(secondRoot,vault,link.deviceId,"catalog");
const indexStorage=new MemoryStorage(),intentStorage=new MemoryStorage(),catalogStorage=new MemoryStorage();
const catalog=new EncryptedCatalog(catalogStorage,catalogKey,vault,link.deviceId);
const applier=new IndexedMarkdownApplier(dest,vault,async id=>deriveDeviceKey(secondRoot,vault,id,"content"),async id=>new EncryptedIndex(indexStorage,indexKey,vault,id),async id=>new EncryptedApplyIntent(intentStorage,intentKey,vault,id),".obsidian",catalog);
assert.equal(await new Downloader(incoming,second,applier).drain(),3);
assert.equal(dest.files.get("synthetic.md"),"synthetic fixture");assert.equal(incoming.snapshot().cursor,"3");
assert.equal((await new EncryptedIndex(indexStorage,indexKey,vault,context.fileId).get()).revision,"3");
assert.ok(!indexStorage.data.includes("synthetic.md"));assert.ok(!indexStorage.data.includes("synthetic fixture"));
assert.deepEqual(await catalog.list(),[{fileId:context.fileId,path:"synthetic.md"}]);assert.ok(!catalogStorage.data.includes("synthetic.md"));
const conflicting=new MemoryVault();conflicting.files.set("synthetic.md","offline local edit");
const blocked=await DownloadJournal.load(new MemoryStorage());
const conflictIndex=new MemoryStorage(),conflictIntent=new MemoryStorage();
const conflictApplier=new IndexedMarkdownApplier(conflicting,vault,async id=>deriveDeviceKey(secondRoot,vault,id,"content"),async id=>new EncryptedIndex(conflictIndex,indexKey,vault,id),async id=>new EncryptedApplyIntent(conflictIntent,intentKey,vault,id));
await assert.rejects(new Downloader(blocked,second,conflictApplier).drain());
assert.equal(conflicting.files.get("synthetic.md"),"offline local edit");assert.equal(blocked.snapshot().cursor,"0");
// Exercise the local scanner's upload path against the actual API and database.
const writerCatalogKey=await deriveDeviceKey(root,vault,writerId,"catalog"),writerIndexKey=await deriveDeviceKey(root,vault,writerId,"index");
const writerCatalog=new EncryptedCatalog(new MemoryStorage(),writerCatalogKey,vault,writerId),writerIndexes=new Map();
const writerIndex=async id=>{if(!writerIndexes.has(id))writerIndexes.set(id,new MemoryStorage());return new EncryptedIndex(writerIndexes.get(id),writerIndexKey,vault,id);};
const localJournal=await OperationJournal.load(new MemoryStorage());
const localSource={list:async()=>["second-synthetic.md"],readText:async()=>"second synthetic content"};
const localOp=await enqueueLocalMarkdown(localSource,writerCatalog,writerIndex,localJournal,key,vault,"second-synthetic.md",true);
await new Uploader(localJournal,transport,new OutgoingIndexer(vault,writerId,key,writerIndex,writerCatalog)).flush();
assert.equal((await (await writerIndex(localOp.fileId)).get()).revision,"4");
const newIndexStorage=new MemoryStorage(),newIntentStorage=new MemoryStorage();
const secondApplier=new IndexedMarkdownApplier(dest,vault,async id=>deriveDeviceKey(secondRoot,vault,id,"content"),async id=>new EncryptedIndex(newIndexStorage,indexKey,vault,id),async id=>new EncryptedApplyIntent(newIntentStorage,intentKey,vault,id),".obsidian",catalog);
const recipientJournal=await OperationJournal.load(new MemoryStorage());
assert.equal(await new Downloader(incoming,second,new CoordinatedApplier(secondApplier,recipientJournal)).drain(),1);
assert.equal(dest.files.get("second-synthetic.md"),"second synthetic content");assert.equal(incoming.snapshot().cursor,"4");
assert.ok(!newIndexStorage.data.includes("second-synthetic"));
// A fresh device runs the assembled cycle against the same real API.
const syncVault=new MemoryVault();syncVault.files.set("third-synthetic.md","third synthetic content");
const states=new Map(),stateFor=prefix=>{if(!states.has(prefix))states.set(prefix,new MemoryStorage());return states.get(prefix);};
const syncOptions={vaultId:vault,deviceId:link.deviceId,configDir:".obsidian",source:{list:async()=>[...syncVault.files.keys()],readText:async path=>{if(!syncVault.files.has(path))throw new Error("missing");return syncVault.files.get(path);}},vault:syncVault,storage:stateFor,transport:second,deviceKey:(id,purpose)=>deriveDeviceKey(secondRoot,vault,id,purpose),isActive:()=>true,approveNew:true};
await syncMarkdown(syncOptions);
assert.equal(syncVault.files.get("synthetic.md"),"synthetic fixture");
assert.equal(syncVault.files.get("second-synthetic.md"),"second synthetic content");
assert.equal((await transport.changes("4")).length,1);
for(const state of states.values())assert.ok(!state.data?.includes("third synthetic content"));
// Concurrent local and remote edits are retained instead of overwriting either.
const third=await transport.revision("5"),conflictContext={vaultId:vault,fileId:third.file_id,operationId:crypto.randomUUID(),baseRevision:"5",kind:"put"};
const conflictBytes=new TextEncoder().encode(JSON.stringify({version:1,path:"third-synthetic.md",content:"remote concurrent edit"}));
const conflictEnvelope=await seal(key,conflictContext,conflictBytes);
await transport.submit({operationId:conflictContext.operationId,fileId:third.file_id,baseRevision:"5",kind:"put",protocolVersion:1,nonce:b64(conflictEnvelope.nonce),ciphertext:b64(conflictEnvelope.ciphertext)});
syncVault.files.set("third-synthetic.md","local concurrent edit");
await assert.rejects(syncMarkdown(syncOptions));assert.equal(syncVault.files.get("third-synthetic.md"),"local concurrent edit");
const unableToCopy={allPaths:()=>syncVault.allPaths(),createText:async()=>{throw new Error("disk full");},processText:(path,fn)=>syncVault.processText(path,fn)};
await assert.rejects(syncWithConflictCopies({...syncOptions,vault:unableToCopy},()=>assert.fail("unexpected preservation")),/disk full/);
assert.equal(syncVault.files.get("third-synthetic.md"),"local concurrent edit");
const copies=[];await syncWithConflictCopies(syncOptions,copy=>copies.push(copy));
assert.equal(copies.length,1);const copy=copies[0];
assert.equal(syncVault.files.get(copy),"local concurrent edit");assert.equal(syncVault.files.get("third-synthetic.md"),"remote concurrent edit");
assert.equal(syncVault.files.get(copy),"local concurrent edit");
assert.deepEqual(await listNoteHistory(syncOptions,"third-synthetic.md"),["6","5"]);
syncVault.files.set("third-synthetic.md","unsynchronized human edit");
await assert.rejects(restoreLocalMarkdown(syncOptions,"third-synthetic.md","5"),/unsynchronized/);
assert.equal(syncVault.files.get("third-synthetic.md"),"unsynchronized human edit");
syncVault.files.set("third-synthetic.md","remote concurrent edit");
const backup=await restoreLocalMarkdown(syncOptions,"third-synthetic.md","5");
assert.equal(syncVault.files.get(backup),"remote concurrent edit");assert.equal(syncVault.files.get("third-synthetic.md"),"third synthetic content");
await syncMarkdown(syncOptions);assert.equal((await second.history(third.file_id))[0].cursor,"9");
// Offline work survives reconstruction and preserves later edits to the same note.
syncVault.files.set("offline-synthetic.md","offline first edit");
const offlineTransport={requireSyncCapabilities:async()=>{throw new NetworkError();},changes:async()=>{throw new NetworkError();},submit:async()=>{throw new NetworkError();}};
await assert.rejects(syncMarkdown({...syncOptions,transport:offlineTransport}),/Network request failed/);
const queueStore=stateFor(`out-${link.deviceId.replace(/-/g,"")}`);
let offlineQueue=await OperationJournal.load(queueStore);const [offlineOp]=await offlineQueue.pending();assert.ok(offlineOp);
assert.ok(!queueStore.data.includes("offline first edit"));assert.ok(!queueStore.data.includes("offline-synthetic.md"));
syncVault.files.set("offline-synthetic.md","offline later edit");
await assert.rejects(syncMarkdown({...syncOptions,transport:offlineTransport}),/Network request failed/);
offlineQueue=await OperationJournal.load(queueStore);assert.equal((await offlineQueue.pending()).length,1);
await syncMarkdown(syncOptions);assert.equal((await second.history(offlineOp.fileId))[0].cursor,"11");
assert.equal(syncVault.files.get("offline-synthetic.md"),"offline later edit");
// A pending offline edit and a newer server edit both survive reconciliation.
syncVault.files.set("offline-synthetic.md","queued conflict version");
await assert.rejects(syncMarkdown({...syncOptions,transport:offlineTransport}),/Network request failed/);
syncVault.files.set("offline-synthetic.md","newer unsent local version");
const offlineConflict={vaultId:vault,fileId:offlineOp.fileId,operationId:crypto.randomUUID(),baseRevision:"11",kind:"put"};
const remoteOffline=await seal(key,offlineConflict,new TextEncoder().encode(JSON.stringify({version:1,path:"offline-synthetic.md",content:"remote offline conflict"})));
await transport.submit({operationId:offlineConflict.operationId,fileId:offlineOp.fileId,baseRevision:"11",kind:"put",protocolVersion:1,nonce:b64(remoteOffline.nonce),ciphertext:b64(remoteOffline.ciphertext)});
await assert.rejects(syncMarkdown(syncOptions));assert.equal(syncVault.files.get("offline-synthetic.md"),"newer unsent local version");
const failVault={allPaths:()=>syncVault.allPaths(),createText:async()=>{throw new Error("disk full");},processText:(path,fn)=>syncVault.processText(path,fn)};
await assert.rejects(preserveLocalConflict({...syncOptions,vault:failVault}),/disk full/);
assert.equal((await (await OperationJournal.load(queueStore)).pending()).length,1);
assert.equal(syncVault.files.get("offline-synthetic.md"),"newer unsent local version");
// Simulate interruption after the queue is removed but before the remote write.
const crashStates=new Map([...states].map(([name,state])=>{const clone=new MemoryStorage();clone.data=state.data;return [name,clone];}));
const crashStorage=prefix=>{if(!crashStates.has(prefix))crashStates.set(prefix,new MemoryStorage());return crashStates.get(prefix);};
const crashVault=new MemoryVault();crashVault.files=new Map(syncVault.files);
const crashSource={list:async()=>[...crashVault.files.keys()],readText:async path=>crashVault.files.get(path)};
const crashOptions={...syncOptions,vault:crashVault,source:crashSource,storage:crashStorage};
const originalProcess=crashVault.processText.bind(crashVault);crashVault.processText=async()=>{throw new Error("interrupted write");};
await assert.rejects(preserveLocalConflict(crashOptions),/interrupted write/);
assert.equal((await (await OperationJournal.load(crashStorage(`out-${link.deviceId.replace(/-/g,"")}`))).pending()).length,0);
assert.equal(crashVault.files.get("offline-synthetic.md"),"newer unsent local version");
assert.ok([...crashVault.files.values()].includes("queued conflict version"));
crashVault.processText=originalProcess;await preserveLocalConflict(crashOptions);
assert.equal(crashVault.files.get("offline-synthetic.md"),"remote offline conflict");
const markdownWithAttachments={...syncOptions,binary:{reviewOnly:true,source:{list:async()=>[],readBinary:async()=>{throw new Error("unexpected binary read");}},vault:{allPaths:()=>syncVault.allPaths(),createBinary:async()=>{throw new Error("unexpected binary creation");},processBinary:async()=>{throw new Error("unexpected binary write");}}}};
const preserved=[];await syncWithConflictCopies(markdownWithAttachments,copies=>preserved.push(...copies.split(", ")));
assert.equal(preserved.length,2);assert.equal(syncVault.files.get(preserved[0]),"queued conflict version");assert.equal(syncVault.files.get(preserved[1]),"newer unsent local version");
assert.equal(syncVault.files.get("offline-synthetic.md"),"remote offline conflict");await syncMarkdown(syncOptions);
// Exercise path-operation encoding, server transactions, and recovery through
// the actual HTTP API and PostgreSQL using two synthetic client vaults.
syncVault.files.set("live-path-old.md","live path fixture");await syncMarkdown(syncOptions);
syncVault.files.delete("live-path-old.md");syncVault.files.set("live-path-new.md","live path fixture");
await enqueueExplicitPathChange(syncOptions,{type:"move",from:"live-path-old.md",to:"live-path-new.md"});await syncMarkdown(syncOptions);
const [moveCursor]=await listNoteHistory(syncOptions,"live-path-new.md");
syncVault.files.delete("live-path-new.md");await enqueueExplicitPathChange(syncOptions,{type:"delete",path:"live-path-new.md"});await syncMarkdown(syncOptions);
const historicalCopy=await prepareDeletedRestore(syncOptions,"live-path-new.md",moveCursor);
assert.equal(syncVault.files.get(historicalCopy),"live path fixture");syncVault.files.set("live-path-new.md","live path fixture");
await enqueueDeletedRestore(syncOptions,"live-path-new.md",moveCursor);await syncMarkdown(syncOptions);
const freshVault=new MemoryVault(),freshStates=new Map();
const incrementalTransport={requireSyncCapabilities:()=>transport.requireSyncCapabilities(),snapshot:(cut,after)=>transport.snapshot(cut,after),changes:after=>transport.changes(after),submit:op=>transport.submit(op),submitConditional:(op,cut)=>transport.submitConditional(op,cut),revision:cursor=>transport.revision(cursor),history:(id,before)=>transport.history(id,before)};
const freshOptions={vaultId:vault,deviceId:writerId,configDir:".obsidian",source:{list:async()=>[...freshVault.files.keys()],readText:async path=>{if(!freshVault.files.has(path))throw new Error("missing");return freshVault.files.get(path);}},vault:freshVault,storage:prefix=>{if(!freshStates.has(prefix))freshStates.set(prefix,new MemoryStorage());return freshStates.get(prefix);},transport:incrementalTransport,deviceKey:(id,purpose)=>deriveDeviceKey(root,vault,id,purpose),isActive:()=>true,approveNew:true};
await freshOptions.storage(`in-${writerId.replaceAll("-","")}`).replace(JSON.stringify({version:1,cursor:"0",inflight:null}));
await assert.rejects(syncMarkdown(freshOptions),/requires review/);
const moveReview=await preparePathReview(freshOptions);assert.equal(moveReview.type,"move");
freshVault.files.delete("live-path-old.md");freshVault.files.set("live-path-new.md",freshVault.files.get(moveReview.copy));
await assert.rejects(syncMarkdown(freshOptions),/requires review/);
const deleteReview=await preparePathReview(freshOptions);assert.equal(deleteReview.type,"delete");
freshVault.files.set("live-before-delete.md",freshVault.files.get("live-path-new.md"));freshVault.files.delete("live-path-new.md");
await assert.rejects(syncMarkdown(freshOptions),/requires review/);
const restoreReview=await preparePathReview(freshOptions);assert.equal(restoreReview.type,"restore");
freshVault.files.set("live-path-new.md",freshVault.files.get(restoreReview.copy));await syncMarkdown(freshOptions);
assert.equal(freshVault.files.get("live-path-new.md"),"live path fixture");assert.equal(freshVault.files.get("live-before-delete.md"),"live path fixture");
// A newly linked client takes the latest snapshot instead of replaying every
// historical move, delete and restore. It uses independent local stores.
const snapshotVault=new MemoryVault(),snapshotStates=new Map();
const snapshotOptions={...freshOptions,vault:snapshotVault,source:{list:async()=>[...snapshotVault.files.keys()],readText:async path=>{if(!snapshotVault.files.has(path))throw new Error("missing");return snapshotVault.files.get(path);}},storage:prefix=>{if(!snapshotStates.has(prefix))snapshotStates.set(prefix,new MemoryStorage());return snapshotStates.get(prefix);},transport};
await syncMarkdown(snapshotOptions);assert.equal(snapshotVault.files.get("live-path-new.md"),"live path fixture");assert.equal(snapshotVault.files.has("live-path-old.md"),false);
const addAttachment=async(path,bytes)=>{
  const fileId=crypto.randomUUID(),operationId=crypto.randomUUID(),context={vaultId:vault,fileId,operationId,baseRevision:"0",kind:"put"};
  const envelope=await seal(key,context,encodeAttachment(path,bytes));
  const cursor=await transport.submit({operationId,fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(envelope.nonce),ciphertext:b64(envelope.ciphertext)});
  return {fileId,cursor};
};
const liveAttachment=await addAttachment("snapshot-live.bin",Uint8Array.of(0,128,255));
const deletedAttachment=await addAttachment("snapshot-deleted.bin",Uint8Array.of(3,2,1));
await transport.submit(await sealPathOperation(key,vault,deletedAttachment.fileId,deletedAttachment.cursor,{version:3,type:"delete",path:"snapshot-deleted.bin"}));
const binaryVault=new MemoryVault(),binaryStates=new Map();
const binaryAdapter={allPaths:()=>binaryVault.allPaths(),createBinary:async(path,bytes)=>{if(binaryVault.files.has(path))throw new Error("exists");binaryVault.files.set(path,bytes.slice());},processBinary:async(path,fn)=>{const bytes=binaryVault.files.get(path);if(!(bytes instanceof Uint8Array))throw new Error("missing");binaryVault.files.set(path,fn(bytes.slice()).slice());}};
const binaryOptions={...freshOptions,vault:binaryVault,source:{list:async()=>[...binaryVault.files.keys()].filter(path=>path.endsWith(".md")),readText:async path=>binaryVault.files.get(path)},binary:{vault:binaryAdapter,source:{list:async()=>[...binaryVault.files.keys()],readBinary:async path=>binaryVault.files.get(path).slice()}},storage:prefix=>{if(!binaryStates.has(prefix))binaryStates.set(prefix,new MemoryStorage());return binaryStates.get(prefix);},transport};
await syncMarkdown(binaryOptions);
assert.deepEqual(binaryVault.files.get("snapshot-live.bin"),Uint8Array.of(0,128,255));assert.equal(binaryVault.files.has("snapshot-deleted.bin"),false);
const deletedIndex=new EncryptedIndex(binaryOptions.storage(`idx-${writerId.replaceAll("-","")}-${deletedAttachment.fileId.replaceAll("-","")}`),await deriveDeviceKey(root,vault,writerId,"index"),vault,deletedAttachment.fileId);
assert.equal((await deletedIndex.get()).deleted,true);assert.equal((await deletedIndex.get()).content,b64(Uint8Array.of(3,2,1)));
// Exercise the portable review path against real revision and digest endpoints.
const updateContext={vaultId:vault,fileId:liveAttachment.fileId,operationId:crypto.randomUUID(),baseRevision:liveAttachment.cursor,kind:"put"};
const updateEnvelope=await seal(key,updateContext,encodeAttachment("snapshot-live.bin",Uint8Array.of(7,8,9)));
const updateCursor=await transport.submit({operationId:updateContext.operationId,fileId:updateContext.fileId,baseRevision:updateContext.baseRevision,kind:"put",protocolVersion:1,nonce:b64(updateEnvelope.nonce),ciphertext:b64(updateEnvelope.ciphertext)});
binaryOptions.binary.vault=new GuardedBinaryVault(binaryOptions.binary.source,binaryAdapter);binaryOptions.binary.reviewOnly=true;
let preparedBinary;
await assert.rejects(syncWithConflictCopies(binaryOptions,()=>assert.fail("unexpected Markdown conflict")),error=>{preparedBinary=error;return error instanceof AttachmentReviewPrepared;});
assert.deepEqual(binaryVault.files.get("snapshot-live.bin"),Uint8Array.of(0,128,255));
assert.deepEqual(binaryVault.files.get(preparedBinary.copy),Uint8Array.of(7,8,9));
binaryVault.files.set("snapshot-live.bin",Uint8Array.of(7,8,9));await syncMarkdown(binaryOptions);
binaryVault.files.set("snapshot-live.bin",Uint8Array.of(10));
await assert.rejects(syncMarkdown({...binaryOptions,transport:offlineTransport}),/Network request failed/);
binaryVault.files.set("snapshot-live.bin",Uint8Array.of(11));
const queuedBinaryStorage=binaryOptions.storage(`out-${writerId.replaceAll("-","")}`);
const beforeQueued=await queuedBinaryStorage.read();
const concurrentContext={vaultId:vault,fileId:liveAttachment.fileId,operationId:crypto.randomUUID(),baseRevision:updateCursor,kind:"put"};
const concurrentEnvelope=await seal(key,concurrentContext,encodeAttachment("snapshot-live.bin",Uint8Array.of(12)));
await transport.submit({operationId:concurrentContext.operationId,fileId:concurrentContext.fileId,baseRevision:concurrentContext.baseRevision,kind:"put",protocolVersion:1,nonce:b64(concurrentEnvelope.nonce),ciphertext:b64(concurrentEnvelope.ciphertext)});
let queuedBinaryReview;
await assert.rejects(syncWithConflictCopies(binaryOptions,()=>assert.fail("unexpected Markdown conflict")),error=>{queuedBinaryReview=error;return error instanceof AttachmentReviewPrepared && !!error.queuedCopy;});
assert.deepEqual(binaryVault.files.get(queuedBinaryReview.queuedCopy),Uint8Array.of(10));
assert.deepEqual(binaryVault.files.get(queuedBinaryReview.copy),Uint8Array.of(12));
assert.deepEqual(binaryVault.files.get("snapshot-live.bin"),Uint8Array.of(11));
assert.equal(await queuedBinaryStorage.read(),beforeQueued);
let snapshot=await second.snapshot(),snapshotCut=snapshot.cut;const seen=new Set();
while(snapshot.items.length){
  assert.equal(snapshot.cut,snapshotCut);assert.ok(!seen.has(snapshot.items[0].file_id));seen.add(snapshot.items[0].file_id);
  snapshot=await second.snapshot(snapshotCut,snapshot.nextAfter);
}
assert.ok(seen.size>=4);assert.equal(snapshot.cut,snapshotCut);
// Resolve a first-use offline path collision against the real API and DB.
const initialConflictContext={vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
const conflictPlain=new TextEncoder().encode(JSON.stringify({version:1,path:"initial-collision.md",content:"remote fixture"}));
const conflictSeal=await seal(key,initialConflictContext,conflictPlain);
await transport.submit({operationId:initialConflictContext.operationId,fileId:initialConflictContext.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(conflictSeal.nonce),ciphertext:b64(conflictSeal.ciphertext)});
const collisionVault=new MemoryVault(),collisionStates=new Map();let offline=true;
const collisionTransport={requireSyncCapabilities:()=>{if(offline)throw new TransportError(503);return second.requireSyncCapabilities();},snapshot:(...args)=>{if(offline)throw new TransportError(503);return second.snapshot(...args);},
  changes:(...args)=>{if(offline)throw new TransportError(503);return second.changes(...args);},
  submit:(...args)=>{if(offline)throw new TransportError(503);return second.submit(...args);},
  submitConditional:(...args)=>{if(offline)throw new TransportError(503);return second.submitConditional(...args);},
  revision:(...args)=>second.revision(...args),cancelOperation:(...args)=>second.cancelOperation(...args)};
const collisionOptions={...freshOptions,deviceId:link.deviceId,vault:collisionVault,
  source:{list:async()=>[...collisionVault.files.keys()],readText:async path=>{if(!collisionVault.files.has(path))throw new Error("missing");return collisionVault.files.get(path);}},
  storage:prefix=>{if(!collisionStates.has(prefix))collisionStates.set(prefix,new MemoryStorage());return collisionStates.get(prefix);},transport:collisionTransport};
collisionVault.files.set("initial-collision.md","queued fixture");
await assert.rejects(syncMarkdown(collisionOptions),TransportError);offline=false;
const collisionOut=collisionOptions.storage(`out-${link.deviceId.replaceAll("-","")}`),collisionOp=(await (await OperationJournal.load(collisionOut)).pending())[0];
collisionVault.files.set("preserved-initial.md","later fixture");collisionVault.files.delete("initial-collision.md");
const {copy:collisionCopy,outcome:collisionOutcome}=await resolveInitialCollision(collisionOptions,"initial-collision.md");assert.equal(collisionOutcome,"cancelled");
assert.equal(collisionVault.files.get(collisionCopy),"queued fixture");assert.equal(collisionVault.files.get("preserved-initial.md"),"later fixture");
assert.equal((await (await OperationJournal.load(collisionOut)).pending()).length,0);
await assert.rejects(second.submit(collisionOp),error=>error instanceof TransportError && error.status===409);
await second.cancelOperation(collisionOp.operationId); // Server retry is idempotent.
// A delayed request that committed first cannot be cancelled or discarded.
const committedContext={vaultId:vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
const committedEnvelope=await seal(key,committedContext,new TextEncoder().encode(JSON.stringify({version:1,path:"committed-collision.md",content:"remote fixture"})));
await transport.submit({operationId:committedContext.operationId,fileId:committedContext.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(committedEnvelope.nonce),ciphertext:b64(committedEnvelope.ciphertext)});
const committedVault=new MemoryVault(),committedStates=new Map();
const committedOptions={...collisionOptions,vault:committedVault,
  source:{list:async()=>[...committedVault.files.keys()],readText:async path=>{if(!committedVault.files.has(path))throw new Error("missing");return committedVault.files.get(path);}},
  storage:prefix=>{if(!committedStates.has(prefix))committedStates.set(prefix,new MemoryStorage());return committedStates.get(prefix);}};
offline=true;committedVault.files.set("committed-collision.md","queued fixture");await assert.rejects(syncMarkdown(committedOptions),TransportError);offline=false;
const committedOut=committedOptions.storage(`out-${link.deviceId.replaceAll("-","")}`),committedOp=(await (await OperationJournal.load(committedOut)).pending())[0];
await second.submit(committedOp);committedVault.files.set("preserved-committed.md","later fixture");committedVault.files.delete("committed-collision.md");
const committedResult=await resolveInitialCollision(committedOptions,"committed-collision.md");assert.equal(committedResult.outcome,"committed");
const committedArchive=await OperationJournal.load(committedOptions.storage(`keep-${link.deviceId.replaceAll("-","")}-${committedOp.operationId.replaceAll("-","")}`));
assert.deepEqual(await committedArchive.pending(),[committedOp]);
const committedJournal=await OperationJournal.load(committedOut);
assert.deepEqual(await committedJournal.pending(),[]);assert.equal(await committedJournal.cancellation(),null);
assert.equal(committedVault.files.get("preserved-committed.md"),"later fixture");
assert.equal(committedVault.files.get(`jasync-initial-queued-${committedOp.operationId}.md`),"queued fixture");
// Persist a group before a catalog failure, then replay through the real API.
const batchPaths=["batch-a.md","batch-b.md","batch-c.md"],batchQueueStore=new MemoryStorage(),batchCatalogStore=new MemoryStorage(),batchIndexStores=new Map();
const batchIndexKey=await deriveDeviceKey(root,vault,writerId,"index"),batchCatalogKey=await deriveDeviceKey(root,vault,writerId,"catalog");
const batchIndexFor=async id=>{if(!batchIndexStores.has(id))batchIndexStores.set(id,new MemoryStorage());return new EncryptedIndex(batchIndexStores.get(id),batchIndexKey,vault,id);};
const batchJournal=await OperationJournal.load(batchQueueStore),batchCatalog=new EncryptedCatalog(batchCatalogStore,batchCatalogKey,vault,writerId);
const batchSource={list:async()=>batchPaths,readText:async path=>`synthetic ${path}`};
const batchWrite=batchCatalogStore.replace.bind(batchCatalogStore);batchCatalogStore.replace=async()=>{throw new Error("synthetic catalog failure");};
await assert.rejects(enqueueNewMarkdownBatch(batchSource,batchCatalog,batchIndexFor,batchJournal,key,vault,batchPaths,true),/synthetic catalog failure/);
batchCatalogStore.replace=batchWrite;batchSource.readText=async()=>"later local edit";
const batchReopened=await OperationJournal.load(batchQueueStore),batchPending=await batchReopened.pending();assert.equal(batchPending.length,3);
const batchRecoveredCatalog=new EncryptedCatalog(batchCatalogStore,batchCatalogKey,vault,writerId),batchIndexer=new OutgoingIndexer(vault,writerId,key,batchIndexFor,batchRecoveredCatalog);
let batchLost=true,batchFirst;
const batchTransport={submit:async op=>{if(!batchFirst)batchFirst={...op};else if(op.operationId===batchFirst.operationId)assert.deepEqual(op,batchFirst);const cursor=await transport.submit(op);if(batchLost){batchLost=false;throw new Error("synthetic acknowledgement lost");}return cursor;}};
await assert.rejects(new Uploader(batchReopened,batchTransport,batchIndexer).flush(),/acknowledgement lost/);
assert.deepEqual(await batchReopened.pending(),batchPending);
await new Uploader(batchReopened,batchTransport,batchIndexer).flush();assert.deepEqual(await batchReopened.pending(),[]);
assert.deepEqual((await batchRecoveredCatalog.list()).map(item=>item.path).sort(),batchPaths);
for(const op of batchPending){const entry=await (await batchIndexFor(op.fileId)).get(),remote=await transport.revision(entry.revision);assert.equal(remote.operation_id,op.operationId);assert.equal((await decryptMarkdownRevision(key,vault,remote)).content,`synthetic ${entry.path}`);}
// The experimental folder format is only tested as opaque server data; no
// existing sync engine is enabled to apply it in this fixture.
const folderId=crypto.randomUUID(),folderIndexKey=await deriveDeviceKey(root,vault,writerId,"index"),folderIndex=new EncryptedFolderIndex(new MemoryStorage(),folderIndexKey,vault,folderId);
const folderCatalogKey=await deriveDeviceKey(root,vault,writerId,"catalog"),folderCatalog=new EncryptedCatalog(new MemoryStorage(),folderCatalogKey,vault,writerId,".obsidian",true),folderView={entries:[],async listEntries(){return this.entries;}};
const folderApplier=new FolderRevisionApplier(vault,folderView,folderCatalog,async()=>folderIndex,async()=>key,()=>true);let folderBase="0";
for(const value of [
  {version:4,type:"folder",action:"create",path:"empty"},
  {version:4,type:"folder",action:"move",from:"empty",path:"renamed-empty"},
  {version:4,type:"folder",action:"delete",path:"renamed-empty"},
  {version:4,type:"folder",action:"restore",path:"renamed-empty"},
]){
  const operation=await sealFolderOperation(key,vault,folderId,folderBase,value);
  const cursor=await transport.submit(operation),stored=await transport.revision(cursor);
  assert.equal(stored.file_id,folderId);assert.equal(stored.base_revision,folderBase);
  assert.deepEqual(await openFolderOperation(key,vault,stored),{...value});
  folderView.entries=value.action==="delete"?[]:[{path:value.path,kind:"folder"}];
  const review=await previewFolderRevision(key,vault,stored);await folderApplier.applyReviewed(stored,review.proof);await folderApplier.applyReviewed(stored,review.proof);
  const state=await folderIndex.get();assert.equal(state.revision,cursor);assert.equal(state.path,value.path);assert.equal(!!state.deleted,value.action==="delete");folderBase=cursor;
}
let folderPage=await transport.snapshot(),latestFolder;
for(let pages=0;pages<1000 && folderPage.items.length;pages++){
  if(folderPage.items[0].file_id===folderId){latestFolder=folderPage.items[0];break;}
  folderPage=await transport.snapshot(folderPage.cut,folderPage.nextAfter);
}
assert.ok(latestFolder,"folder missing from server snapshot");
const snapshotFolder=await inspectFolderSnapshot(vault,latestFolder,async id=>{if(id!==writerId)throw new Error("unexpected writer");return key;},cursor=>transport.revision(cursor),()=>true);
assert.equal(snapshotFolder.folderId,folderId);assert.equal(snapshotFolder.path,"renamed-empty");assert.equal(snapshotFolder.deleted,false);assert.equal(snapshotFolder.revision,folderBase);
const recoveredFolderIndex=new EncryptedFolderIndex(new MemoryStorage(),folderIndexKey,vault,folderId);
const recoveredFolderCatalog=new EncryptedCatalog(new MemoryStorage(),folderCatalogKey,vault,writerId,".obsidian",true);
const recoveredFolderView={async listEntries(){return [{path:"renamed-empty",kind:"folder"}];}};
const recoveredFolder=new FolderSnapshotApplier({vaultId:vault,source:recoveredFolderView,catalog:recoveredFolderCatalog,indexFor:async()=>recoveredFolderIndex,keyFor:async id=>{if(id!==writerId)throw new Error("unexpected writer");return key;},readRevision:cursor=>transport.revision(cursor),isActive:()=>true});
await recoveredFolder.applyReviewed(latestFolder,snapshotFolder.proof);
await recoveredFolder.applyReviewed(latestFolder,snapshotFolder.proof);
assert.equal((await recoveredFolderIndex.get()).revision,folderBase);
assert.deepEqual(await recoveredFolderCatalog.list(),[{fileId:folderId,path:"renamed-empty",kind:"folder"}]);
// Exercise the experimental local queue and catalog with server
// revisions. The folder view remains synthetic and no real paths are touched.
const localFolderCatalogStorage=new MemoryStorage(),localFolderCatalog=new EncryptedCatalog(localFolderCatalogStorage,folderCatalogKey,vault,writerId,".obsidian",true);
const localFolderQueueStorage=new MemoryStorage(),localFolderJournal=await OperationJournal.load(localFolderQueueStorage),localFolderIndexes=new Map(),localFolderView={entries:[],async listEntries(){return this.entries;}};
const localFolderIndexFor=async id=>{if(!localFolderIndexes.has(id))localFolderIndexes.set(id,new MemoryStorage());return new EncryptedFolderIndex(localFolderIndexes.get(id),folderIndexKey,vault,id);};
const localFolderOptions={vaultId:vault,deviceId:writerId,source:localFolderView,catalog:localFolderCatalog,indexFor:localFolderIndexFor,journal:localFolderJournal,contentKey:key,isActive:()=>true};
const localFolderActions=[{version:4,type:"folder",action:"create",path:"queued-empty"},{version:4,type:"folder",action:"move",from:"queued-empty",path:"queued-moved"},{version:4,type:"folder",action:"delete",path:"queued-moved"},{version:4,type:"folder",action:"restore",path:"queued-moved"}];
let localFolderId,localFolderBase="0";
for(let i=0;i<localFolderActions.length;i++){
  const action=localFolderActions[i];localFolderView.entries=action.action==="delete"?[]:[{path:action.path,kind:"folder"}];
  const operation=await enqueueReviewedFolderOperation(localFolderOptions,action);localFolderId??=operation.fileId;
  assert.equal(operation.fileId,localFolderId);assert.equal(operation.baseRevision,localFolderBase);
  await new Uploader(localFolderJournal,transport,new FolderOutgoingCommitter(localFolderOptions)).flush();
  const state=await (await localFolderIndexFor(localFolderId)).get();assert.ok(state);localFolderBase=state.revision;
}
assert.deepEqual(await localFolderJournal.pending(),[]);assert.equal((await (await localFolderIndexFor(localFolderId)).get()).revision,localFolderBase);
// A mixed queue keeps its folder ciphertext when the server committed it but
// the acknowledgement was lost. The retried operation must be identical.
const mixedFileStores=new Map(),mixedFileIndexFor=async id=>{if(!mixedFileStores.has(id))mixedFileStores.set(id,new MemoryStorage());return new EncryptedIndex(mixedFileStores.get(id),folderIndexKey,vault,id);};
const mixedNote=await enqueueLocalMarkdown({list:async()=>["mixed-note.md"],readText:async()=>"synthetic mixed note"},localFolderCatalog,mixedFileIndexFor,localFolderJournal,key,vault,"mixed-note.md",true);
localFolderView.entries=[{path:"queued-moved",kind:"folder"},{path:"mixed-empty",kind:"folder"},{path:"mixed-note.md",kind:"file"}];
const mixedFolder=await enqueueReviewedFolderOperation(localFolderOptions,{version:4,type:"folder",action:"create",path:"mixed-empty"});
const mixedCommitter=new MixedOutgoingCommitter(key,vault,new OutgoingIndexer(vault,writerId,key,mixedFileIndexFor,localFolderCatalog),new FolderOutgoingCommitter(localFolderOptions));
let lostMixed=true,firstMixedFolder;
const mixedTransport={submit:async op=>{if(op.operationId===mixedFolder.operationId){if(firstMixedFolder)assert.deepEqual(op,firstMixedFolder);else firstMixedFolder={...op};const cursor=await transport.submit(op);if(lostMixed){lostMixed=false;throw new Error("mixed acknowledgement lost");}return cursor;}return transport.submit(op);}};
await assert.rejects(new Uploader(localFolderJournal,mixedTransport,mixedCommitter).flush(),/mixed acknowledgement lost/);
assert.deepEqual(await localFolderJournal.pending(),[mixedFolder]);assert.equal((await (await mixedFileIndexFor(mixedNote.fileId)).get()).content,"synthetic mixed note");
const reopenedMixedJournal=await OperationJournal.load(localFolderQueueStorage),reopenedMixedOptions={...localFolderOptions,journal:reopenedMixedJournal};
const reopenedMixedCommitter=new MixedOutgoingCommitter(key,vault,new OutgoingIndexer(vault,writerId,key,mixedFileIndexFor,localFolderCatalog),new FolderOutgoingCommitter(reopenedMixedOptions));
await new Uploader(reopenedMixedJournal,mixedTransport,reopenedMixedCommitter).flush();
assert.deepEqual(await reopenedMixedJournal.pending(),[]);const mixedFolderState=await (await localFolderIndexFor(mixedFolder.fileId)).get();assert.ok(mixedFolderState);
const receivedFolder=await transport.revision(mixedFolderState.revision);assert.equal(receivedFolder.operation_id,mixedFolder.operationId);
// A separate synthetic state reviews the server's staged folder revision.
const receivedStorage=new MemoryStorage();receivedStorage.data=JSON.stringify({version:1,cursor:(BigInt(receivedFolder.cursor)-1n).toString(),inflight:null});
const receivedJournal=await DownloadJournal.load(receivedStorage);await receivedJournal.stage(receivedFolder);
const receivedOutgoing=await OperationJournal.load(new MemoryStorage()),receivedCat=new EncryptedCatalog(new MemoryStorage(),folderCatalogKey,vault,writerId,".obsidian",true),receivedIndex=new EncryptedFolderIndex(new MemoryStorage(),folderIndexKey,vault,mixedFolder.fileId);
const receivedView={async listEntries(){return [{path:"mixed-empty",kind:"folder"}];}},receivedApplier=new FolderRevisionApplier(vault,receivedView,receivedCat,async()=>receivedIndex,async()=>key,()=>true);
const independentFolder=await sealFolderOperation(key,vault,crypto.randomUUID(),"0",{version:4,type:"folder",action:"create",path:"independent-empty"});await receivedOutgoing.enqueue(independentFolder);
const receivedProof=(await previewFolderRevision(key,vault,receivedFolder)).proof,guard={vaultId:vault,deviceId:writerId,contentKey:key,keyFor:async()=>key,isActive:()=>true};
const receivedIntent=await deriveDeviceKey(root,vault,writerId,"intent"),receivedPathState={observed:new ObservedPathJournal(new MemoryStorage(),receivedIntent,vault,writerId),locked:new LockedPathGuard(new MemoryStorage())};
await receivedPathState.observed.append({type:"move",from:"unrelated-old.md",to:"unrelated-new.md"});
await applyPendingFolderReview(receivedJournal,receivedOutgoing,receivedApplier,receivedProof,()=>true,receivedPathState,transport,new MemoryStorage(),guard);
assert.equal(receivedJournal.snapshot().cursor,receivedFolder.cursor);assert.equal((await receivedIndex.get()).path,"mixed-empty");assert.deepEqual(await receivedOutgoing.pending(),[independentFolder]);assert.equal((await receivedPathState.observed.snapshot()).events.length,1);
assert.ok(digestRequests>0,"compact revision verification was not exercised");
console.log("Synthetic TypeScript client exchange passed.");
