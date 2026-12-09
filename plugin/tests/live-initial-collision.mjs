// Isolated HTTP/PostgreSQL integration fixture; all contents are synthetic.
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { seal } from "../src/crypto.ts";
import { Transport,TransportError,RevisionConflictError } from "../src/transport.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { OperationJournal } from "../src/queue.ts";
import { resolveInitialCollision } from "../src/initial-collision-resolve.ts";
import { enqueueExplicitPathChange,recordObservedMove,recordObservedDelete } from "../src/local-path-operation.ts";
import { inspectSnapshotRevision } from "../src/snapshot-applier.ts";
import { encodeAttachment } from "../src/attachment-payload.ts";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { ObservedPathWorker } from "../src/observed-path-worker.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { enqueueLocalMarkdown } from "../src/local-upload.ts";
import { enqueueAttachment } from "../src/local-attachment.ts";

const vaultId=process.env.JASYNC_LIVE_VAULT,remoteDeviceId=process.env.JASYNC_LIVE_DEVICE,deviceId=process.env.JASYNC_LIVE_DEVICE_2,freshDeviceId=process.env.JASYNC_LIVE_DEVICE_3;
const binary=process.env.JASYNC_LIVE_BINARY==="1",path=binary?"collision.bin":"collision.md",preserved=binary?"preserved.bin":"preserved.md";
const remoteValue=binary?Uint8Array.of(0,128,255):"remote fixture",queuedValue=binary?Uint8Array.of(1,2,3):"queued fixture",laterValue=binary?Uint8Array.of(4,5):"later fixture";
const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
const key=await deriveDeviceKey(root,vaultId,remoteDeviceId,"content");
const requester=async request=>{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});return {status:response.status,text:await response.text()};};
const remoteServer=new Transport(process.env.JASYNC_LIVE_URL,vaultId,process.env.JASYNC_LIVE_TOKEN,requester,true,remoteDeviceId);
const server=new Transport(process.env.JASYNC_LIVE_URL,vaultId,process.env.JASYNC_LIVE_TOKEN_2,requester,true,deviceId);
const freshServer=new Transport(process.env.JASYNC_LIVE_URL,vaultId,process.env.JASYNC_LIVE_TOKEN_3,requester,true,freshDeviceId);
const b64=bytes=>btoa(Array.from(bytes,byte=>String.fromCharCode(byte)).join(""));
const context={vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
const sealed=await seal(key,context,binary?encodeAttachment(path,remoteValue):new TextEncoder().encode(JSON.stringify({version:1,path,content:remoteValue})));
await remoteServer.submit({operationId:context.operationId,fileId:context.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)});
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("synthetic storage failure");this.data=value;}}
class Vault{
  files=new Map();allPaths(){return [...this.files.keys()];}
  async list(){return this.allPaths().filter(path=>path.endsWith(".md"));}
  async readText(path){if(!this.files.has(path))throw new Error("missing");return this.files.get(path);}
  async createText(path,value){if(this.files.has(path))throw new Error("exists");this.files.set(path,value);}
  async processText(path,fn){this.files.set(path,fn(await this.readText(path)));}
  async readBinary(path){const value=this.files.get(path);if(!(value instanceof Uint8Array))throw new Error("missing binary");return value.slice();}
  async createBinary(path,value){if(this.files.has(path))throw new Error("exists");this.files.set(path,value.slice());}
  async processBinary(path,fn){this.files.set(path,fn(await this.readBinary(path)).slice());}
}
let offline=true;
const transport={requireSyncCapabilities:()=>{if(offline)throw new TransportError(503);return server.requireSyncCapabilities();},snapshot:(...args)=>{if(offline)throw new TransportError(503);return server.snapshot(...args);},
  changes:(...args)=>{if(offline)throw new TransportError(503);return server.changes(...args);},
  submit:(...args)=>{if(offline)throw new TransportError(503);return server.submit(...args);},
  submitConditional:(...args)=>{if(offline)throw new TransportError(503);return server.submitConditional(...args);},
  revision:(...args)=>server.revision(...args),cancelOperation:(...args)=>server.cancelOperation(...args)};
function client(clientDeviceId=deviceId,clientTransport=transport){
  const vault=new Vault(),states=new Map();
  const options={vaultId,deviceId:clientDeviceId,configDir:".obsidian",source:vault,vault,storage:prefix=>{if(!states.has(prefix))states.set(prefix,new Storage());return states.get(prefix);},
    transport:clientTransport,deviceKey:(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),isActive:()=>true,approveNew:true,
    ...(binary?{binary:{vault,source:{list:async()=>vault.allPaths(),readBinary:path=>vault.readBinary(path)}}}:{})};
  return {vault,options};
}
const first=client();first.vault.files.set(path,queuedValue);
await assert.rejects(syncMarkdown(first.options),TransportError);offline=false;
const out=first.options.storage(`out-${deviceId.replaceAll("-","")}`),operation=(await (await OperationJournal.load(out)).pending())[0];
// Simulate the delayed upload winning the cancellation race.
await server.submit(operation);first.vault.files.set(preserved,laterValue);first.vault.files.delete(path);
const result=await resolveInitialCollision(first.options,path);assert.equal(result.outcome,"committed");
await enqueueExplicitPathChange(first.options,{type:"move",from:path,to:result.copy});
await syncMarkdown(first.options);
assert.deepEqual(first.vault.files.get(path),remoteValue);assert.deepEqual(first.vault.files.get(result.copy),queuedValue);assert.deepEqual(first.vault.files.get(preserved),laterValue);
// Recover an observed move if the operation was enqueued but clearing the
// encrypted event journal failed. New events remain in their durable order.
const moved=binary?"moved-queued.bin":"moved-queued.md",journalStore=first.options.storage(`observed-${deviceId.replaceAll("-","")}`),intentKey=await deriveDeviceKey(root,vaultId,deviceId,"intent");
const worker=action=>new ObservedPathWorker(new ObservedPathJournal(journalStore,intentKey,vaultId,deviceId),action);
first.vault.files.set(moved,first.vault.files.get(result.copy));first.vault.files.delete(result.copy);
const interrupted=worker(async event=>{const status=await recordObservedMove(first.options,event.from,event.to);journalStore.fail=true;return status;});
await interrupted.record({type:"move",from:result.copy,to:moved});await assert.rejects(interrupted.process(),/synthetic storage failure/);journalStore.fail=false;
const recovered=worker(event=>event.type==="move"?recordObservedMove(first.options,event.from,event.to):recordObservedDelete(first.options,event.path));
assert.equal((await recovered.snapshot()).events.length,1);assert.equal(await recovered.process(),"deferred");
await syncMarkdown(first.options);assert.equal(await recovered.process(),"untracked");assert.equal((await recovered.snapshot()).events.length,0);
assert.deepEqual(first.vault.files.get(moved),queuedValue);
// A distinct observed deletion is recorded and replayed as a tombstone.
const catalog=new EncryptedCatalog(first.options.storage(`cat-${deviceId.replaceAll("-","")}`),await deriveDeviceKey(root,vaultId,deviceId,"catalog"),vaultId,deviceId);
const preservedId=(await catalog.list()).find(entry=>entry.path===preserved)?.fileId;assert.ok(preservedId);
first.vault.files.delete(preserved);await recovered.record({type:"delete",path:preserved});assert.equal(await recovered.process(),"recorded");
await syncMarkdown(first.options);assert.equal((await recovered.snapshot()).events.length,0);
// A crash or failed storage write can leave a new operation durable before
// its catalog entry. Preserve the following move until the identity recovers.
const orphan=binary?"orphan.bin":"orphan.md",orphanMoved=binary?"orphan-moved.bin":"orphan-moved.md";
const orphanValue=binary?Uint8Array.of(17,0,255):"orphan fixture",suffix=deviceId.replaceAll("-","");
first.vault.files.set(orphan,orphanValue);
const catalogStorage=first.options.storage(`cat-${suffix}`),outgoing=await OperationJournal.load(out);
const catalogKey=await deriveDeviceKey(root,vaultId,deviceId,"catalog"),indexKey=await deriveDeviceKey(root,vaultId,deviceId,"index"),contentKey=await deriveDeviceKey(root,vaultId,deviceId,"content");
const orphanCatalog=new EncryptedCatalog(catalogStorage,catalogKey,vaultId,deviceId);
const indexFor=async id=>new EncryptedIndex(first.options.storage(`idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vaultId,id);
catalogStorage.fail=true;
try{
  const create=binary?()=>enqueueAttachment(first.options.binary.source,orphanCatalog,indexFor,outgoing,contentKey,vaultId,orphan,true):()=>enqueueLocalMarkdown(first.vault,orphanCatalog,indexFor,outgoing,contentKey,vaultId,orphan,true);
  await assert.rejects(create(),/synthetic storage failure/);
}finally{catalogStorage.fail=false;}
const orphanOperation=(await (await OperationJournal.load(out)).pending()).find(op=>op.baseRevision==="0");assert.ok(orphanOperation);
first.vault.files.delete(orphan);first.vault.files.set(orphanMoved,orphanValue);
await recovered.record({type:"move",from:orphan,to:orphanMoved});assert.equal(await recovered.process(),"deferred");
assert.equal((await recovered.snapshot()).events.length,1);await syncMarkdown(first.options);
assert.equal(await recovered.process(),"recorded");await syncMarkdown(first.options);
assert.equal((await recovered.snapshot()).events.length,0);
const fresh=client(freshDeviceId,freshServer);await syncMarkdown(fresh.options);
assert.deepEqual(fresh.vault.files.get(path),remoteValue);assert.deepEqual(fresh.vault.files.get(moved),queuedValue);assert.equal(fresh.vault.files.has(preserved),false);
assert.deepEqual(fresh.vault.files.get(orphanMoved),orphanValue);assert.equal(fresh.vault.files.has(orphan),false);
let cut,after;const pathsById=new Map(),deletedById=new Map();
for(;;){
  const page=await server.snapshot(cut,after);cut=page.cut;
  if(!page.items.length)break;
  const revision=page.items[0],material=await inspectSnapshotRevision(vaultId,".obsidian",id=>deriveDeviceKey(root,vaultId,id,"content"),cursor=>server.revision(cursor),binary,revision);
  pathsById.set(revision.file_id,material.path);deletedById.set(revision.file_id,material.deleted);after=page.nextAfter;
}
assert.equal(pathsById.get(context.fileId),path);assert.equal(pathsById.get(operation.fileId),moved);
assert.equal(pathsById.get(preservedId),preserved);assert.equal(deletedById.get(preservedId),true);
assert.equal(pathsById.get(orphanOperation.fileId),orphanMoved);assert.equal(deletedById.get(orphanOperation.fileId),false);

// A second device commits after this client's complete inventory but before
// its conditioned POST. The database must reject the stale cut.
const racePath=binary?"race.bin":"race.md",raceLocal=binary?Uint8Array.of(8,9):"local race",raceRemote=binary?Uint8Array.of(3,4):"remote race";
const raceContext={vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
const raceSeal=await seal(key,raceContext,binary?encodeAttachment(racePath,raceRemote):new TextEncoder().encode(JSON.stringify({version:1,path:racePath,content:raceRemote})));
const raceOp={operationId:raceContext.operationId,fileId:raceContext.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(raceSeal.nonce),ciphertext:b64(raceSeal.ciphertext)};
const guarded=transport.submitConditional;let rejectedStale=false;
transport.submitConditional=async(op,expected)=>{await remoteServer.submitConditional(raceOp,expected);try{return await guarded(op,expected);}catch(error){rejectedStale=error instanceof RevisionConflictError;throw error;}};
first.vault.files.set(racePath,raceLocal);await assert.rejects(syncMarkdown(first.options));
const remaining=await (await OperationJournal.load(out)).pending();
assert.equal(rejectedStale,true);assert.equal(remaining.length,1);assert.deepEqual(first.vault.files.get(racePath),raceLocal);
assert.notEqual(remaining[0].operationId,raceOp.operationId);
