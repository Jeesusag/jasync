// Synthetic Node integration harness. No Obsidian vault or real data is used.
import assert from "node:assert/strict";
import { seal,open } from "../src/crypto.ts";
import { OperationJournal } from "../src/queue.ts";
import { Transport } from "../src/transport.ts";
import { Uploader } from "../src/upload.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { IndexedMarkdownApplier } from "../src/indexed-applier.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { createRecovery,recoverMasterKey } from "../src/recovery.ts";
import { LinkCoordinator } from "../src/link.ts";
import { prepareMarkdownRestore } from "../src/restore.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { enqueueLocalMarkdown } from "../src/local-upload.ts";
import { OutgoingIndexer } from "../src/outgoing-indexer.ts";
import { CoordinatedApplier } from "../src/coordinated-applier.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { preserveLocalConflict } from "../src/resolve-conflict.ts";
import { listNoteHistory,restoreLocalMarkdown } from "../src/restore-local.ts";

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
let lost=true;
const transport=new Transport(url,vault,token,async request=>{
  const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});
  const text=await response.text();
  if(request.method==="POST" && lost && response.ok){lost=false;throw new Error("simulated lost acknowledgement");}
  return {status:response.status,text};
},true);
await transport.storeRecovery(recovery.envelope);
const requester=async request=>{
  const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});
  return {status:response.status,text:await response.text()};
};
class SecretStore {values=new Map();getSecret(id){return this.values.get(id)??null;}setSecret(id,value){this.values.set(id,value);}}
class Settings {link=null;async get(){return this.link;}async save(value){this.link=value;}}
const secrets=new SecretStore(), settings=new Settings();
const link=await new LinkCoordinator(secrets,settings,requester).link(url,process.env.JASYNC_LIVE_CODE,true);
assert.equal(link.vaultId,vault);assert.ok(!JSON.stringify(settings.link).includes(process.env.JASYNC_LIVE_CODE));
const second=new Transport(url,vault,secrets.getSecret(link.secretId),requester,true);
const recoveredKey=await recoverMasterKey(recovery.code,await second.recovery(),vault);
assert.deepEqual(recoveredKey,recovery.masterKey);
const secondRoot=await importVaultRoot(recoveredKey),secondKey=await deriveDeviceKey(secondRoot,vault,writerId,"content");recoveredKey.fill(0);recovery.masterKey.fill(0);
await assert.rejects(new Uploader(journal,transport).flush());
assert.equal((await journal.pending()).length,1);
const reopened=await OperationJournal.load(storage);
assert.deepEqual(await new Uploader(reopened,transport).flush(),{sent:1,remaining:0});
const revisions=await transport.changes("0"); assert.equal(revisions.length,1);
const recovered=await open(key,context,{version:1,nonce:unb64(revisions[0].nonce),ciphertext:unb64(revisions[0].ciphertext)});
assert.deepEqual(recovered,plain);
assert.equal((await transport.changes(revisions[0].cursor)).length,0);
const editContext={...context,operationId:"54000000-0000-4000-8000-000000000002",baseRevision:"1"};
const edited=new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content:"edited"}));
const editedEnvelope=await seal(key,editContext,edited);
await reopened.enqueue({operationId:editContext.operationId,fileId:context.fileId,baseRevision:"1",kind:"put",protocolVersion:1,nonce:b64(editedEnvelope.nonce),ciphertext:b64(editedEnvelope.ciphertext)});
assert.deepEqual(await new Uploader(reopened,transport).flush(),{sent:1,remaining:0});
const recent=await second.history(context.fileId);assert.equal(recent[0].cursor,"2");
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
const copy=await preserveLocalConflict(syncOptions);
assert.equal(syncVault.files.get(copy),"local concurrent edit");assert.equal(syncVault.files.get("third-synthetic.md"),"remote concurrent edit");
await syncMarkdown(syncOptions);assert.equal(syncVault.files.get(copy),"local concurrent edit");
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
const offlineTransport={changes:async()=>{throw new TypeError("network unavailable");},submit:async()=>{throw new TypeError("network unavailable");}};
await assert.rejects(syncMarkdown({...syncOptions,transport:offlineTransport}),/network unavailable/);
const queueStore=stateFor(`out-${link.deviceId.replace(/-/g,"")}`);
let offlineQueue=await OperationJournal.load(queueStore);const [offlineOp]=await offlineQueue.pending();assert.ok(offlineOp);
assert.ok(!queueStore.data.includes("offline first edit"));assert.ok(!queueStore.data.includes("offline-synthetic.md"));
syncVault.files.set("offline-synthetic.md","offline later edit");
await assert.rejects(syncMarkdown({...syncOptions,transport:offlineTransport}),/network unavailable/);
offlineQueue=await OperationJournal.load(queueStore);assert.equal((await offlineQueue.pending()).length,1);
await syncMarkdown(syncOptions);assert.equal((await second.history(offlineOp.fileId))[0].cursor,"11");
assert.equal(syncVault.files.get("offline-synthetic.md"),"offline later edit");
// A pending offline edit and a newer server edit both survive reconciliation.
syncVault.files.set("offline-synthetic.md","queued conflict version");
await assert.rejects(syncMarkdown({...syncOptions,transport:offlineTransport}),/network unavailable/);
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
const preserved=(await preserveLocalConflict(syncOptions)).split(", ");
assert.equal(syncVault.files.get(preserved[0]),"queued conflict version");assert.equal(syncVault.files.get(preserved[1]),"newer unsent local version");
assert.equal(syncVault.files.get("offline-synthetic.md"),"remote offline conflict");await syncMarkdown(syncOptions);
console.log("Synthetic TypeScript client exchange passed.");
