import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { enqueueExplicitPathChange,recordObservedMove } from "../src/local-path-operation.ts";
import { DownloadJournal } from "../src/download.ts";
import { OperationJournal } from "../src/queue.ts";
import { CancellationConflictError,RevisionConflictError,Transport,TransportError } from "../src/transport.ts";
import { prepareSnapshotReview } from "../src/snapshot-review.ts";
import { preserveNonportableRemote } from "../src/review-nonportable.ts";
import { encodeAttachment,maxAttachmentBytes } from "../src/attachment-payload.ts";
import { prepareInitialQueuedReview } from "../src/initial-queue-review.ts";
import { prepareInitialCollisionReview } from "../src/initial-collision-review.ts";
import { resolveInitialCollision } from "../src/initial-collision-resolve.ts";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { ObservedPathWorker } from "../src/observed-path-worker.ts";
import { LockedPathGuard } from "../src/locked-path-guard.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";
import { recordSyntheticProbeProof,recoverLatestSyntheticProbeProof } from "../src/synthetic-probe-recognition.ts";

const vaultId="10000000-0000-4000-8000-000000000001",devices=["20000000-0000-4000-8000-000000000001","20000000-0000-4000-8000-000000000002"];
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
class Vault{
  files=new Map();allPaths(){return [...this.files.keys()];}
  async list(){return this.allPaths().filter(path=>path.endsWith(".md"));}
  async readText(path){const v=this.files.get(path);if(typeof v!=="string")throw new Error("missing");return v;}
  async createText(path,value){if(this.files.has(path))throw new Error("exists");this.files.set(path,value);}
  async processText(path,fn){this.files.set(path,fn(await this.readText(path)));}
  async readBinary(path){const v=this.files.get(path);if(!(v instanceof Uint8Array))throw new Error("missing");return v.slice();}
  async createBinary(path,value){if(this.files.has(path))throw new Error("exists");this.files.set(path,value.slice());}
  async processBinary(path,fn){this.files.set(path,fn(await this.readBinary(path)).slice());}
}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),revisions=[],cancelled=new Set();
  const clients=devices.map(deviceId=>{
    const vault=new Vault(),stores=new Map();
    const transport={requireSyncCapabilities:async()=>{},offline:false,snapshotHook:null,
      changes:async after=>{if(transport.offline)throw new TransportError(503);return revisions.filter(r=>BigInt(r.cursor)>BigInt(after)).slice(0,1);},
      revision:async cursor=>{const r=revisions.find(r=>r.cursor===cursor);if(!r)throw new Error("missing revision");return r;},
      history:async (id,before="0")=>revisions.filter(r=>r.file_id===id && (before==="0" || BigInt(r.cursor)<BigInt(before))).slice(-1),
      snapshot:async (cut,after)=>{
        if(transport.offline)throw new TransportError(503);
        if(transport.snapshotHook && cut!==undefined){const hook=transport.snapshotHook;transport.snapshotHook=null;await hook();}
        cut??=String(revisions.length);const latest=new Map();
        for(const r of revisions)if(BigInt(r.cursor)<=BigInt(cut))latest.set(r.file_id,r);
        const item=[...latest.values()].sort((a,b)=>a.file_id.localeCompare(b.file_id)).find(r=>!after || r.file_id>after);
        return {cut,items:item?[item]:[],nextAfter:item?.file_id??""};
      },
      submit:async op=>{
        if(transport.offline)throw new TransportError(503);
        if(cancelled.has(op.operationId))throw new RevisionConflictError();
        const prior=revisions.find(r=>r.operation_id===op.operationId);if(prior)return prior.cursor;
        const current=[...revisions].reverse().find(r=>r.file_id===op.fileId);if((current?.cursor??"0")!==op.baseRevision)throw new RevisionConflictError();
        const cursor=String(revisions.length+1);revisions.push({cursor,file_id:op.fileId,operation_id:op.operationId,device_id:deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});return cursor;
      },cancelOperation:async id=>{if(transport.offline)throw new TransportError(503);if(revisions.some(r=>r.operation_id===id))throw new CancellationConflictError();cancelled.add(id);}};
    transport.submitConditional=async(op,cut)=>{if(!revisions.some(item=>item.operation_id===op.operationId) && cut!==String(revisions.length))throw new RevisionConflictError();return transport.submit(op);};
    const binarySource={list:async()=>vault.allPaths(),readBinary:path=>vault.readBinary(path)};
    const options={vaultId,deviceId,configDir:".obsidian",vault,source:vault,binary:{source:binarySource,vault},storage:prefix=>{if(!stores.has(prefix))stores.set(prefix,new Storage());return stores.get(prefix);},transport,deviceKey:(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),isActive:()=>true,approveNew:true};
    return {vault,options,transport,stores};
  });
  return {clients,revisions};
}

test("a linked Bases file resumes initial download after attachments are enabled",async()=>{
  const {clients}=await setup(),[sender,receiver]=clients,content="![[Untitled.base]]\n",bytes=new TextEncoder().encode("views:\n  - type: table\n");
  sender.vault.files.set("dashboard.md",content);sender.vault.files.set("Untitled.base",bytes);
  await syncMarkdown(sender.options);
  const binary=receiver.options.binary;receiver.options.binary=undefined;
  await assert.rejects(syncMarkdown(receiver.options),/Attachment synchronization is disabled/);
  assert.equal(receiver.vault.files.has("Untitled.base"),false);
  receiver.options.binary=binary;await syncMarkdown(receiver.options);
  assert.equal(receiver.vault.files.get("dashboard.md"),content);
  assert.deepEqual(receiver.vault.files.get("Untitled.base"),bytes);
});

test("a missing attachment stops new note operations across retries",async()=>{
  const {clients,revisions}=await setup(),client=clients[0],suffix=devices[0].replaceAll("-","");
  client.vault.files.set("attachment.pdf",Uint8Array.of(1,2,3));
  await syncMarkdown(client.options);
  assert.equal(revisions.length,1);
  client.vault.files.delete("attachment.pdf");
  client.vault.files.set("new.md","synthetic note");
  for(let attempt=0;attempt<2;attempt++){
    await assert.rejects(syncMarkdown(client.options),error=>error.message==="Missing attachments require review" && error.issues[0].path==="attachment.pdf" && error.issues[0].reason==="missing");
    assert.equal(revisions.length,1);
    assert.equal((await (await OperationJournal.load(client.options.storage(`out-${suffix}`))).pending()).length,0);
    assert.equal(client.vault.files.get("new.md"),"synthetic note");
  }
  client.vault.files.set("attachment.pdf",Uint8Array.of(1,2,3));
  await syncMarkdown(client.options);
  assert.equal(revisions.length,2);
});

test("a deferred destination does not hide a collision with another tracked note",async()=>{
  const {clients,revisions}=await setup(),client=clients[0],suffix=devices[0].replaceAll("-","");
  client.vault.files.set("A.md","original");await syncMarkdown(client.options);
  client.vault.files.delete("A.md");client.vault.files.set("a.md","different local content");client.vault.files.set("new.md","another change");
  const options={...client.options,deferredPaths:[{from:"other.md",to:"a.md",folder:false}]};
  await assert.rejects(syncMarkdown(options),error=>error.name==="LocalScanReviewError" && error.issues.some(issue=>issue.path==="a.md" && issue.reason==="path-collision"));
  assert.equal(revisions.length,1);assert.deepEqual(await (await OperationJournal.load(client.options.storage(`out-${suffix}`))).pending(),[]);
  assert.equal(client.vault.files.get("a.md"),"different local content");assert.equal(client.vault.files.get("new.md"),"another change");
});

test("a deferred attachment destination cannot hide another tracked identity",async()=>{
  const {clients,revisions}=await setup(),client=clients[0],suffix=devices[0].replaceAll("-","");
  client.vault.files.set("A.bin",Uint8Array.of(1));await syncMarkdown(client.options);
  client.vault.files.delete("A.bin");client.vault.files.set("a.bin",Uint8Array.of(2));client.vault.files.set("new.md","synthetic");
  await assert.rejects(syncMarkdown({...client.options,deferredPaths:[{from:"other.bin",to:"a.bin"}]}),error=>error.name==="LocalScanReviewError" && error.issues.some(issue=>issue.path==="A.bin" && issue.reason==="path-collision"));
  assert.equal(revisions.length,1);assert.deepEqual(await (await OperationJournal.load(client.options.storage(`out-${suffix}`))).pending(),[]);assert.deepEqual(client.vault.files.get("a.bin"),Uint8Array.of(2));
});

test("a deferred case-only rename lets an earlier queued edit commit and is then recorded",async()=>{
  const {clients,revisions}=await setup(),client=clients[0];
  client.vault.files.set("Note.md","base");await syncMarkdown(client.options);
  client.transport.offline=true;client.vault.files.set("Note.md","edited offline");await assert.rejects(syncMarkdown(client.options),TransportError);
  client.vault.files.delete("Note.md");client.vault.files.set("note.md","edited offline");
  client.transport.offline=false;await syncMarkdown({...client.options,deferredPaths:[{from:"Note.md",to:"note.md"}]});
  assert.equal(revisions.length,2);assert.equal(client.vault.files.get("note.md"),"edited offline");
  assert.equal(await recordObservedMove(client.options,"Note.md","note.md"),"recorded");await syncMarkdown(client.options);
  assert.equal(revisions.length,3);assert.equal(client.vault.files.get("note.md"),"edited offline");
});

test("a deferred case-only rename never hides a second local alias",async()=>{
  const {clients}=await setup(),client=clients[0];client.vault.files.set("Note.md","base");await syncMarkdown(client.options);
  client.vault.files.delete("Note.md");client.vault.files.set("note.md","one");client.vault.files.set("NOTE.md","two");
  await assert.rejects(syncMarkdown({...client.options,deferredPaths:[{from:"Note.md",to:"note.md"}]}),error=>error.name==="LocalScanReviewError" && error.issues.some(issue=>issue.reason==="path-collision"));
  assert.equal(client.vault.files.get("note.md"),"one");assert.equal(client.vault.files.get("NOTE.md"),"two");
});

test("a deferred case-only attachment rename retains the queued edit before recording the move",async()=>{
  const {clients,revisions}=await setup(),client=clients[0];
  client.vault.files.set("Photo.bin",Uint8Array.of(1));await syncMarkdown(client.options);
  client.transport.offline=true;client.vault.files.set("Photo.bin",Uint8Array.of(2,3));await assert.rejects(syncMarkdown(client.options),TransportError);
  client.vault.files.delete("Photo.bin");client.vault.files.set("photo.bin",Uint8Array.of(2,3));
  client.transport.offline=false;await syncMarkdown({...client.options,deferredPaths:[{from:"Photo.bin",to:"photo.bin"}]});
  assert.equal(revisions.length,2);assert.deepEqual(client.vault.files.get("photo.bin"),Uint8Array.of(2,3));
  assert.equal(await recordObservedMove(client.options,"Photo.bin","photo.bin"),"recorded");await syncMarkdown(client.options);
  assert.equal(revisions.length,3);assert.deepEqual(client.vault.files.get("photo.bin"),Uint8Array.of(2,3));
});

test("attachment aliases stop a sync with actionable review and resume after reconciliation",async()=>{
  const {clients,revisions}=await setup(),client=clients[0],suffix=devices[0].replaceAll("-","");
  await syncMarkdown(client.options);
  client.vault.files.set("a.bin",Uint8Array.of(1));client.vault.files.set("A.bin",Uint8Array.of(2));
  client.vault.files.set("new.md","synthetic note");
  await assert.rejects(syncMarkdown(client.options),error=>{
    assert.equal(error.name,"LocalScanReviewError");
    assert.deepEqual(error.issues,[{path:"a.bin",reason:"path-collision"},{path:"A.bin",reason:"path-collision"}]);
    return true;
  });
  assert.equal(revisions.length,0);
  assert.equal((await (await OperationJournal.load(client.options.storage(`out-${suffix}`))).pending()).length,0);
  assert.deepEqual(client.vault.files.get("a.bin"),Uint8Array.of(1));assert.deepEqual(client.vault.files.get("A.bin"),Uint8Array.of(2));
  client.vault.files.delete("A.bin");
  await syncMarkdown(client.options);
  assert.equal(revisions.length,2);assert.equal(client.vault.files.get("new.md"),"synthetic note");
});

test("an oversized new attachment remains reviewable while an already queued note survives",async()=>{
  const {clients,revisions}=await setup(),client=clients[0],suffix=devices[0].replaceAll("-","");
  await syncMarkdown(client.options);
  client.vault.files.set("note.md","synthetic note");client.vault.files.set("large.bin",new Uint8Array(maxAttachmentBytes+1));
  await assert.rejects(syncMarkdown(client.options),error=>error.name==="LocalScanReviewError" && error.issues[0].path==="large.bin" && error.issues[0].reason==="too-large");
  const pending=await (await OperationJournal.load(client.options.storage(`out-${suffix}`))).pending();
  assert.equal(pending.length,1);assert.equal(revisions.length,0);
  assert.equal(client.vault.files.get("note.md"),"synthetic note");assert.equal(client.vault.files.get("large.bin").byteLength,maxAttachmentBytes+1);
  client.vault.files.set("large.bin",Uint8Array.of(1,2,3));
  await syncMarkdown(client.options);
  assert.equal((await (await OperationJournal.load(client.options.storage(`out-${suffix}`))).pending()).length,0);
  assert.equal(revisions.length,2);assert.equal(client.vault.files.get("note.md"),"synthetic note");
});

test("size hints stop a new oversized attachment before any new operations are queued",async()=>{
  const {clients,revisions}=await setup(),client=clients[0],suffix=devices[0].replaceAll("-","");
  await syncMarkdown(client.options);
  client.vault.files.set("note.md","synthetic note");client.vault.files.set("large.bin",new Uint8Array(maxAttachmentBytes+1));
  let reads=0;client.options.binary.source.sizeHint=async path=>client.vault.files.get(path).byteLength;
  client.options.binary.source.readBinary=async path=>{reads++;return client.vault.readBinary(path);};
  await assert.rejects(syncMarkdown(client.options),error=>error.name==="LocalScanReviewError" && error.issues[0].path==="large.bin" && error.issues[0].reason==="too-large");
  assert.equal(reads,0);assert.equal(revisions.length,0);
  assert.equal((await (await OperationJournal.load(client.options.storage(`out-${suffix}`))).pending()).length,0);
  assert.equal(client.vault.files.get("note.md"),"synthetic note");
  client.vault.files.set("large.bin",Uint8Array.of(1,2,3));await syncMarkdown(client.options);
  assert.equal(revisions.length,2);
});

test("initial sync recognizes only an unchanged, authenticated completed synthetic probe",async()=>{
  for(const mode of ["valid","edited","missing-proof","different-anchor"]){
    const {clients,revisions}=await setup(),client=clients[0],device=devices[0],suffix=device.replaceAll("-","");
    const id=crypto.randomUUID(),operationId=crypto.randomUUID(),path=`jasync-test-${id}.md`,content="Nota sintética de prueba de Jasync.\n",key=await client.options.deviceKey(device,"content");
    const op=await sealPendingEnvelope(key,{vaultId,fileId:id,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path,content})));
    await client.transport.submit(op);const revision=revisions[0];client.vault.files.set(path,mode==="edited"?"human edit":content);
    if(mode!=="missing-proof"){
      const indexKey=await client.options.deviceKey(device,"index"),catalogKey=await client.options.deviceKey(device,"catalog"),storage=client.options.storage;
      const index=new EncryptedIndex(storage(`syn-idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vaultId,id),catalog=new EncryptedCatalog(storage(`syn-cat-${suffix}`),catalogKey,vaultId,device);
      await index.put({fileId:id,revision:"1",path,content},null);await catalog.adopt(id,path);
      const incoming=await DownloadJournal.load(storage(`syn-in-${suffix}`));await incoming.stage(mode==="different-anchor"?{...revision,operation_id:crypto.randomUUID()}:revision);await incoming.commit("1");
    }
    if(mode==="valid"){
      await syncMarkdown(client.options);assert.equal(client.vault.files.get(path),content);assert.equal(revisions.length,1);
      assert.equal((await DownloadJournal.load(client.options.storage(`in-${suffix}`))).snapshot().cursor,"1");
    }else{
      await assert.rejects(syncMarkdown(client.options),/ruta inicial|Synthetic probe changed/);
      assert.equal(client.vault.files.get(path),mode==="edited"?"human edit":content);assert.equal(revisions.length,1);
    }
  }
});

test("repeated completed synthetic probes retain independent authenticated evidence",async()=>{
  for(const mode of ["valid","edited","tampered-proof"]){
    const {clients,revisions}=await setup(),client=clients[0],device=devices[0],suffix=device.replaceAll("-","");
    const indexKey=await client.options.deviceKey(device,"index"),catalogKey=await client.options.deviceKey(device,"catalog"),storage=client.options.storage;
    const context={vaultId,deviceId:device,configDir:".obsidian",indexKey,catalogKey,storage,check:()=>{}};
    const catalog=new EncryptedCatalog(storage(`syn-cat-${suffix}`),catalogKey,vaultId,device),incoming=await DownloadJournal.load(storage(`syn-in-${suffix}`)),paths=[];
    for(let n=0;n<2;n++){
      const id=crypto.randomUUID(),path=`jasync-test-${id}.md`,content="Nota sintética de prueba de Jasync.\n",operationId=crypto.randomUUID();
      const key=await client.options.deviceKey(device,"content"),op=await sealPendingEnvelope(key,{vaultId,fileId:id,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path,content})));
      await client.transport.submit(op);const revision=revisions[n];client.vault.files.set(path,content);paths.push(path);
      const index=new EncryptedIndex(storage(`syn-idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vaultId,id);
      await index.put({fileId:id,revision:revision.cursor,path,content},null);await catalog.adopt(id,path);
      await incoming.stage(revision);await incoming.commit(revision.cursor);
      await recordSyntheticProbeProof(context,revision,{path,content,format:"markdown",deleted:false});
    }
    if(mode==="edited")client.vault.files.set(paths[0],"human edit");
    if(mode==="tampered-proof")storage(`syn-proof-${suffix}-${revisions[0].file_id.replaceAll("-","")}`).data="{}";
    if(mode==="valid"){
      await syncMarkdown(client.options);assert.equal((await DownloadJournal.load(storage(`in-${suffix}`))).snapshot().cursor,"2");
    }else await assert.rejects(syncMarkdown(client.options));
    assert.equal(client.vault.files.get(paths[0]),mode==="edited"?"human edit":"Nota sintética de prueba de Jasync.\n");
    assert.equal(client.vault.files.get(paths[1]),"Nota sintética de prueba de Jasync.\n");assert.equal(revisions.length,2);
  }
});

test("interrupted probe evidence can be recovered before advancing its anchor",async()=>{
  const {clients,revisions}=await setup(),client=clients[0],device=devices[0],suffix=device.replaceAll("-",""),id=crypto.randomUUID();
  const path=`jasync-test-${id}.md`,content="Nota sintética de prueba de Jasync.\n",key=await client.options.deviceKey(device,"content"),storage=client.options.storage;
  const op=await sealPendingEnvelope(key,{vaultId,fileId:id,operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path,content})));
  await client.transport.submit(op);const revision=revisions[0],material={path,content,format:"markdown",deleted:false};
  const indexKey=await client.options.deviceKey(device,"index"),catalogKey=await client.options.deviceKey(device,"catalog"),context={vaultId,deviceId:device,configDir:".obsidian",indexKey,catalogKey,storage,check:()=>{}};
  await new EncryptedIndex(storage(`syn-idx-${suffix}-${id.replaceAll("-","")}`),indexKey,vaultId,id).put({fileId:id,revision:"1",path,content},null);
  await new EncryptedCatalog(storage(`syn-cat-${suffix}`),catalogKey,vaultId,device).adopt(id,path);
  const incoming=await DownloadJournal.load(storage(`syn-in-${suffix}`));await incoming.stage(revision);await incoming.commit("1");
  const proof=storage(`syn-proof-${suffix}-${id.replaceAll("-","")}`);proof.fail=true;
  await assert.rejects(recordSyntheticProbeProof(context,revision,material),/disk full/);proof.fail=false;
  const read=cursor=>client.transport.revision(cursor),keyFor=id=>client.options.deviceKey(id,"content");
  await assert.rejects(recoverLatestSyntheticProbeProof(context,async()=>({...revision,operation_id:crypto.randomUUID()}),keyFor));
  assert.equal(proof.data,null);
  await recoverLatestSyntheticProbeProof(context,read,keyFor);assert.ok(proof.data);
  await recoverLatestSyntheticProbeProof(context,read,keyFor);
});

test("incompatible servers cannot exchange revisions; offline changes still queue",async()=>{
  const {clients,revisions}=await setup(),client=clients[0];
  client.vault.files.set("local.md","synthetic local edit");
  client.transport.requireSyncCapabilities=async()=>{throw new Error("Server does not advertise compatible synchronization");};
  await assert.rejects(syncMarkdown(client.options),/compatible synchronization/);
  assert.equal(revisions.length,0);assert.equal(client.vault.files.get("local.md"),"synthetic local edit");
  const storage=client.options.storage(`out-${devices[0].replaceAll("-","")}`);
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[]);
  let downloads=0;const changes=client.transport.changes;client.transport.changes=async(...args)=>{downloads++;return changes(...args);};
  const incompatible=new Transport("https://example.test",vaultId,"A".repeat(43),async()=>({status:409,text:"conflict"}));
  client.transport.requireSyncCapabilities=()=>incompatible.requireSyncCapabilities();
  await assert.rejects(syncMarkdown(client.options),error=>error instanceof TransportError && error.status===409);
  assert.equal(downloads,0);assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[]);assert.equal(revisions.length,0);
  client.transport.requireSyncCapabilities=async()=>{throw new TransportError(503);};
  await assert.rejects(syncMarkdown(client.options),TransportError);
  assert.equal((await (await OperationJournal.load(storage)).pending()).length,1);assert.equal(revisions.length,0);
  client.transport.requireSyncCapabilities=async()=>{};await syncMarkdown(client.options);
  assert.equal((await (await OperationJournal.load(storage)).pending()).length,0);assert.equal(revisions.length,1);
});

test("session invalidation during legacy revision routing is not treated as a different format",async()=>{
  const {clients,revisions}=await setup(),[writer,reader]=clients;await syncMarkdown(writer.options);await syncMarkdown(reader.options);
  writer.vault.files.set("synthetic.md","synthetic remote content");await syncMarkdown(writer.options);assert.equal(revisions.length,1);
  let active=true,remoteRequests=0;reader.options.isActive=()=>active;
  const original=reader.options.deviceKey;
  reader.options.deviceKey=async(id,purpose)=>{if(id===devices[0] && purpose==="content"){remoteRequests++;active=false;throw new Error("key session replaced");}return original(id,purpose);};
  await assert.rejects(syncMarkdown(reader.options),/Sync session closed/);
  assert.equal(remoteRequests,1);assert.equal(reader.vault.files.has("synthetic.md"),false);
  const journal=await DownloadJournal.load(reader.options.storage(`in-${devices[1].replaceAll("-","")}`));
  assert.equal(journal.snapshot().cursor,"0");assert.equal(journal.snapshot().inflight?.cursor,"1");
  active=true;reader.options.deviceKey=original;await syncMarkdown(reader.options);
  assert.equal(reader.vault.files.get("synthetic.md"),"synthetic remote content");
});
test("legacy revision routing preserves key provider errors for retry",async()=>{
  const {clients}=await setup(),[writer,reader]=clients;await syncMarkdown(writer.options);await syncMarkdown(reader.options);
  writer.vault.files.set("synthetic.md","synthetic remote content");await syncMarkdown(writer.options);
  const original=reader.options.deviceKey;let attempts=0;
  reader.options.deviceKey=async(id,purpose)=>{if(id===devices[0] && purpose==="content"){attempts++;throw new Error("synthetic key provider unavailable");}return original(id,purpose);};
  await assert.rejects(syncMarkdown(reader.options),/synthetic key provider unavailable/);assert.equal(attempts,1);
  const journal=await DownloadJournal.load(reader.options.storage(`in-${devices[1].replaceAll("-","")}`));
  assert.equal(journal.snapshot().cursor,"0");assert.equal(journal.snapshot().inflight?.cursor,"1");assert.equal(reader.vault.files.has("synthetic.md"),false);
  reader.options.deviceKey=original;await syncMarkdown(reader.options);assert.equal(reader.vault.files.get("synthetic.md"),"synthetic remote content");
});

test("an established offline client checks queued creations before reconnecting",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  await syncMarkdown(a.options);await syncMarkdown(b.options);
  b.transport.offline=true;b.vault.files.set("same.md","local offline");
  await assert.rejects(syncMarkdown(b.options),TransportError);
  const out=b.options.storage(`out-${devices[1].replaceAll("-","")}`),pending=await (await OperationJournal.load(out)).pending();
  assert.equal(pending.length,1);assert.equal(pending[0].baseRevision,"0");
  b.transport.offline=false;const snapshot=b.transport.snapshot;b.transport.snapshot=undefined;
  await assert.rejects(syncMarkdown(b.options),/Initial inventory is unavailable/);
  assert.deepEqual(await (await OperationJournal.load(out)).pending(),pending);b.transport.snapshot=snapshot;
  a.vault.files.set("same.md","remote offline");await syncMarkdown(a.options);
  await assert.rejects(syncMarkdown(b.options),/colisión inicial/);
  assert.deepEqual(await (await OperationJournal.load(out)).pending(),pending);assert.equal(revisions.length,1);assert.equal(b.vault.files.get("same.md"),"local offline");
});

test("a competing creation after inventory preserves the local queued creation",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;await syncMarkdown(a.options);await syncMarkdown(b.options);
  b.vault.files.set("race.md","local race");a.vault.files.set("race.md","remote race");
  const conditional=b.transport.submitConditional;let attemptedCut;
  b.transport.submitConditional=async(op,cut)=>{attemptedCut=cut;await syncMarkdown(a.options);return conditional(op,cut);};
  await assert.rejects(syncMarkdown(b.options));assert.equal(attemptedCut,"0");assert.equal(revisions.length,1);
  const out=b.options.storage(`out-${devices[1].replaceAll("-","")}`),pending=await (await OperationJournal.load(out)).pending();
  assert.equal(pending.length,1);assert.equal(b.vault.files.get("race.md"),"local race");assert.notEqual(pending[0].operationId,revisions[0].operation_id);
});

test("a competing creation at a move destination preserves the queued move",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("old.md","original");await syncMarkdown(a.options);await syncMarkdown(b.options);
  b.vault.files.delete("old.md");b.vault.files.set("new.md","original");
  await enqueueExplicitPathChange(b.options,{type:"move",from:"old.md",to:"new.md"});
  const out=b.options.storage(`out-${devices[1].replaceAll("-","")}`),pending=await (await OperationJournal.load(out)).pending();assert.equal(pending.length,1);
  const conditional=b.transport.submitConditional;let attemptedCut;
  b.transport.submitConditional=async(op,cut)=>{attemptedCut=cut;a.vault.files.set("new.md","competing");await syncMarkdown(a.options);return conditional(op,cut);};
  await assert.rejects(syncMarkdown(b.options));assert.equal(attemptedCut,"1");assert.equal(revisions.length,2);
  assert.deepEqual(await (await OperationJournal.load(out)).pending(),pending);assert.equal(b.vault.files.get("new.md"),"original");
});

test("content edits use a vault cursor and recover a lost acknowledgement",async()=>{
  const {clients,revisions}=await setup(),[a]=clients;a.vault.files.set("note.md","base");await syncMarkdown(a.options);
  a.vault.files.set("note.md","edited");const submit=a.transport.submitConditional;let lost=true,cutSeen;
  a.transport.submitConditional=async(op,cut)=>{cutSeen=cut;const cursor=await submit(op,cut);if(lost){lost=false;throw new TransportError(503);}return cursor;};
  await assert.rejects(syncMarkdown(a.options),TransportError);assert.equal(cutSeen,"1");assert.equal(revisions.length,2);
  const out=a.options.storage(`out-${devices[0].replaceAll("-","")}`);assert.equal((await (await OperationJournal.load(out)).pending()).length,1);
  await syncMarkdown(a.options);assert.equal(revisions.length,2);assert.deepEqual(await (await OperationJournal.load(out)).pending(),[]);assert.equal(a.vault.files.get("note.md"),"edited");
});

test("a rolled-back server cursor cannot receive a queued content edit",async()=>{
  const {clients,revisions}=await setup(),[a]=clients;a.vault.files.set("note.md","base");await syncMarkdown(a.options);
  a.vault.files.set("note.md","second");await syncMarkdown(a.options);assert.equal(revisions.length,2);
  a.transport.offline=true;a.vault.files.set("note.md","local after rollback");await assert.rejects(syncMarkdown(a.options),TransportError);
  revisions.pop();a.transport.offline=false;
  await assert.rejects(syncMarkdown(a.options),/Server cursor is behind/);
  const out=a.options.storage(`out-${devices[0].replaceAll("-","")}`),pending=await (await OperationJournal.load(out)).pending();
  assert.equal(pending.length,1);assert.equal(pending[0].baseRevision,"2");assert.equal(revisions.length,1);assert.equal(a.vault.files.get("note.md"),"local after rollback");
});
test("changed staged server revision blocks upload and keeps both journals",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("base.md","base");await syncMarkdown(a.options);await syncMarkdown(b.options);
  b.transport.offline=true;b.vault.files.set("base.md","local edit");await assert.rejects(syncMarkdown(b.options),TransportError);
  a.vault.files.set("other.md","remote");await syncMarkdown(a.options);assert.equal(revisions.length,2);
  const suffix=devices[1].replaceAll("-",""),out=b.options.storage(`out-${suffix}`),input=b.options.storage(`in-${suffix}`);
  const pending=await (await OperationJournal.load(out)).pending(),incoming=await DownloadJournal.load(input),staged={...revisions[1]};
  await incoming.stage(staged);revisions[1]={...staged,ciphertext:(staged.ciphertext[0]==="A"?"B":"A")+staged.ciphertext.slice(1)};
  b.transport.offline=false;await assert.rejects(syncMarkdown(b.options),/differs from staged/);
  assert.deepEqual(await (await OperationJournal.load(out)).pending(),pending);assert.deepEqual((await DownloadJournal.load(input)).snapshot().inflight,staged);
  assert.equal(revisions.length,2);assert.equal(b.vault.files.get("base.md"),"local edit");
});

test("snapshot reconstructs latest files, moves and tombstones, resumes failures and catches concurrent changes",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("old.md","old");a.vault.files.set("deleted.md","preserve base");a.vault.files.set("binary.bin",Uint8Array.of(0,128,255));
  await syncMarkdown(a.options);
  a.vault.files.set("new.md","old");a.vault.files.delete("old.md");
  await enqueueExplicitPathChange(a.options,{type:"move",from:"old.md",to:"new.md"});
  a.vault.files.delete("deleted.md");await enqueueExplicitPathChange(a.options,{type:"delete",path:"deleted.md"});await syncMarkdown(a.options);
  const cut=String(revisions.length),first=[...new Set(revisions.map(r=>r.file_id))].sort()[0],suffix=devices[1].replaceAll("-","");
  const indexStore=b.options.storage(`idx-${suffix}-${first.replaceAll("-","")}`);indexStore.fail=true;
  await assert.rejects(syncMarkdown(b.options),/disk full/);
  assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"0");
  indexStore.fail=false;
  b.transport.snapshotHook=async()=>{a.vault.files.set("new.md","changed after cut");await syncMarkdown(a.options);};
  await syncMarkdown(b.options);
  assert.equal(b.vault.files.get("new.md"),"changed after cut");
  assert.deepEqual(b.vault.files.get("binary.bin"),Uint8Array.of(0,128,255));
  assert.equal(b.vault.files.has("old.md"),false);assert.equal(b.vault.files.has("deleted.md"),false);
  const journal=await DownloadJournal.load(b.options.storage(`in-${suffix}`));
  assert.ok(BigInt(journal.snapshot().cursor)>BigInt(cut));assert.equal(journal.snapshot().cursor,String(revisions.length));
  assert.equal((await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending()).length,0);
  await syncMarkdown(b.options);
});

test("snapshot does not replace a pre-existing local file and resumes after explicit review",async()=>{
  const {clients}=await setup(),[a,b]=clients;
  a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.vault.files.set("same.md","local");
  await assert.rejects(syncMarkdown(b.options),/ya existe/);
  assert.equal(b.vault.files.get("same.md"),"local");
  const review=await prepareSnapshotReview(b.options);assert.equal(review.path,"same.md");assert.equal(review.deleted,false);assert.equal(b.vault.files.get(review.copy),"remote");
  assert.deepEqual(await prepareSnapshotReview(b.options),review);
  b.vault.files.set(review.copy,"changed copy");await assert.rejects(prepareSnapshotReview(b.options),/verification failed/);
  b.vault.files.set(review.copy,"remote");
  b.vault.files.set("preserved.md","local");b.vault.files.delete("same.md");
  await syncMarkdown(b.options);assert.equal(b.vault.files.get("same.md"),"remote");assert.equal(b.vault.files.get("preserved.md"),"local");
});

test("initial snapshot preserves a legacy oversized name and exports an authenticated copy",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients,path="界".repeat(85)+".md",content="synthetic legacy content";
  const key=await a.options.deviceKey(devices[0],"content");
  const op=await sealPendingEnvelope(key,{vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path,content})));
  await a.transport.submit(op);const suffix=devices[1].replaceAll("-","");
  await assert.rejects(syncMarkdown(b.options),/nombre remoto puede ser incompatible/);
  assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"0");
  assert.equal(b.vault.files.has(path),false);assert.equal(revisions.length,1);
  const review=await prepareSnapshotReview(b.options);
  assert.equal(review.portable,false);assert.equal(review.path,path);assert.equal(b.vault.files.get(review.copy),content);
  assert.deepEqual(await prepareSnapshotReview(b.options),review);
  await assert.rejects(syncMarkdown(b.options),/nombre remoto puede ser incompatible/);
  assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"0");
});

test("incremental legacy creations with nonportable names remain staged and can be copied",async()=>{
  for(const binary of [false,true])for(const stem of ["界".repeat(85),"legacy-\ud800",Array(18).fill("界".repeat(80)).join("/")+"/legacy"]){
    const {clients}=await setup(),[a,b]=clients;await syncMarkdown(b.options);
    const path=stem+(binary?".bin":".md"),content=binary?Uint8Array.of(1,0,255):"synthetic remote";
    const key=await a.options.deviceKey(devices[0],"content"),plain=binary?encodeAttachment(path,content):new TextEncoder().encode(JSON.stringify({version:1,path,content}));
    const op=await sealPendingEnvelope(key,{vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},plain);
    await a.transport.submit(op);const suffix=devices[1].replaceAll("-","");
    await assert.rejects(syncMarkdown(b.options),/Nombre remoto incompatible/);
    const journal=await DownloadJournal.load(b.options.storage(`in-${suffix}`));assert.equal(journal.snapshot().cursor,"0");assert.ok(journal.snapshot().inflight);
    const review=await preserveNonportableRemote(b.options);assert.equal(review.path,path);assert.deepEqual(b.vault.files.get(review.copy),content);
    assert.deepEqual(await preserveNonportableRemote(b.options),review);
    const changed=binary?Uint8Array.of(8):"local edit";b.vault.files.set(review.copy,changed);
    await assert.rejects(preserveNonportableRemote(b.options),/verification failed/);
    assert.deepEqual(b.vault.files.get(review.copy),changed);b.vault.files.set(review.copy,content);
    assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"0");
    assert.equal(b.vault.files.has(path),false);
  }
});

test("incremental recovery rejects changed server history after creating a copy",async()=>{
  const {clients}=await setup(),[a,b]=clients;await syncMarkdown(b.options);
  const path="界".repeat(85)+".md",content="synthetic revision",key=await a.options.deviceKey(devices[0],"content");
  const op=await sealPendingEnvelope(key,{vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path,content})));
  await a.transport.submit(op);await assert.rejects(syncMarkdown(b.options),/Nombre remoto incompatible/);
  const originalRevision=b.transport.revision,originalCreate=b.vault.createText.bind(b.vault);
  b.vault.createText=async(name,value)=>{await originalCreate(name,value);b.transport.revision=async cursor=>({...await originalRevision(cursor),operation_id:crypto.randomUUID()});};
  await assert.rejects(preserveNonportableRemote(b.options),/differs/);
  const copy=`jasync-remote-${op.operationId}.md`;assert.equal(b.vault.files.get(copy),content);
  const suffix=devices[1].replaceAll("-",""),journal=await DownloadJournal.load(b.options.storage(`in-${suffix}`));
  assert.equal(journal.snapshot().cursor,"0");assert.ok(journal.snapshot().inflight);
  b.transport.revision=originalRevision;assert.equal((await preserveNonportableRemote(b.options)).copy,copy);
});

test("initial snapshot review exports the authenticated deleted binary base",async()=>{
  const {clients}=await setup(),[a,b]=clients;
  a.vault.files.set("image.bin",Uint8Array.of(7,0,255));await syncMarkdown(a.options);
  a.vault.files.delete("image.bin");await enqueueExplicitPathChange(a.options,{type:"delete",path:"image.bin"});await syncMarkdown(a.options);
  b.vault.files.set("image.bin",Uint8Array.of(9));await assert.rejects(syncMarkdown(b.options),/ya existe/);
  const review=await prepareSnapshotReview(b.options);assert.equal(review.deleted,true);assert.equal(review.path,"image.bin");
  assert.deepEqual(b.vault.files.get(review.copy),Uint8Array.of(7,0,255));assert.deepEqual(b.vault.files.get("image.bin"),Uint8Array.of(9));
  b.vault.files.set("preserved.bin",b.vault.files.get("image.bin"));b.vault.files.delete("image.bin");
  await syncMarkdown(b.options);assert.deepEqual(b.vault.files.get("preserved.bin"),Uint8Array.of(9));assert.equal(b.vault.files.has("image.bin"),false);
});

test("snapshot recovers after the index commits but the catalog write fails",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("file.md","server version");await syncMarkdown(a.options);
  const suffix=devices[1].replaceAll("-",""),catalog=b.options.storage(`cat-${suffix}`);catalog.fail=true;
  await assert.rejects(syncMarkdown(b.options),/disk full/);assert.equal(b.vault.files.get("file.md"),"server version");
  b.vault.files.set("file.md","local after failure");catalog.fail=false;
  await syncMarkdown(b.options);await syncMarkdown(a.options);
  assert.equal(a.vault.files.get("file.md"),"local after failure");
});

test("sync protects durable observed paths before their event has been processed",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;a.vault.files.set("before.md","content");await syncMarkdown(a.options);await syncMarkdown(b.options);
  b.vault.files.set("after.md","content");b.vault.files.delete("before.md");
  const suffix=devices[1].replaceAll("-",""),journal=new ObservedPathJournal(b.options.storage(`observed-${suffix}`),await b.options.deviceKey(devices[1],"intent"),vaultId,devices[1]);
  await journal.append({type:"move",from:"before.md",to:"after.md"});
  const before=revisions.length;await syncMarkdown(b.options);
  assert.equal(revisions.length,before);assert.equal(b.vault.files.get("after.md"),"content");
  assert.equal((await journal.snapshot()).events.length,1);
});

test("sync stops before reading or writing server data when locked path changes need review",async()=>{
  const {clients,revisions}=await setup(),b=clients[1],suffix=devices[1].replaceAll("-","");
  b.vault.files.set("synthetic.md","local");const guard=new LockedPathGuard(b.options.storage(`locked-${suffix}`));await guard.observe();
  await assert.rejects(syncMarkdown(b.options),/Cambios de ruta requieren revisión/);assert.equal(revisions.length,0);
  assert.equal(b.vault.files.get("synthetic.md"),"local");assert.equal(await b.options.storage(`out-${suffix}`).read(),null);
  await guard.acknowledge((await guard.snapshot()).generation);await syncMarkdown(b.options);assert.equal(revisions.length,1);
});

test("a persisted observed move survives failure after enqueue and replays after upload",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("before.md","content");await syncMarkdown(a.options);await syncMarkdown(b.options);
  b.vault.files.set("after.md","content");b.vault.files.delete("before.md");
  const suffix=devices[1].replaceAll("-",""),storage=b.options.storage(`observed-${suffix}`),key=await b.options.deviceKey(devices[1],"intent");
  const open=action=>new ObservedPathWorker(new ObservedPathJournal(storage,key,vaultId,devices[1]),action);
  const first=open(async event=>{const result=await recordObservedMove(b.options,event.from,event.to);storage.fail=true;return result;});
  await first.record({type:"move",from:"before.md",to:"after.md"});await assert.rejects(first.process(),/disk full/);storage.fail=false;
  let pending=await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending();assert.equal(pending.length,1);
  const recovered=open(event=>recordObservedMove(b.options,event.from,event.to));assert.equal((await recovered.snapshot()).events.length,1);
  assert.equal(await recovered.process(),"deferred");await syncMarkdown(b.options);
  assert.equal(await recovered.process(),"untracked");assert.equal((await recovered.snapshot()).events.length,0);
  pending=await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending();assert.equal(pending.length,0);
  assert.equal(b.vault.files.get("after.md"),"content");assert.equal(b.vault.files.has("before.md"),false);
});

test("offline first use queues local work instead of claiming a snapshot",async()=>{
  const {clients}=await setup(),a=clients[0];a.transport.offline=true;a.vault.files.set("offline.md","local");
  await assert.rejects(syncMarkdown(a.options),TransportError);
  const suffix=devices[0].replaceAll("-","");assert.equal((await (await OperationJournal.load(a.options.storage(`out-${suffix}`))).pending()).length,1);
  assert.equal(await a.options.storage(`snap-${suffix}`).read(),null);
  a.transport.offline=false;await syncMarkdown(a.options);
});

test("initial queued review preserves authenticated text and later local edits",async()=>{
  const {clients}=await setup(),b=clients[1];b.transport.offline=true;b.vault.files.set("offline.md","queued version");
  await assert.rejects(syncMarkdown(b.options),TransportError);b.vault.files.set("offline.md","later edit");
  const suffix=devices[1].replaceAll("-","");const before=await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending();
  const copy=await prepareInitialQueuedReview(b.options,"offline.md");
  assert.equal(b.vault.files.get(copy),"queued version");assert.equal(b.vault.files.get("offline.md"),"later edit");
  assert.equal(await prepareInitialQueuedReview(b.options,"offline.md"),copy);
  b.vault.files.set(copy,"altered");await assert.rejects(prepareInitialQueuedReview(b.options,"offline.md"),/verification failed/);
  assert.deepEqual(await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending(),before);
});

test("initial queued review preserves exact binary bytes without touching the original",async()=>{
  const {clients}=await setup(),b=clients[1];b.transport.offline=true;b.vault.files.set("offline.bin",Uint8Array.of(0,128,255));
  await assert.rejects(syncMarkdown(b.options),TransportError);b.vault.files.set("offline.bin",Uint8Array.of(4));
  await assert.rejects(prepareInitialQueuedReview({...b.options,binary:undefined},"offline.bin"),/disabled/);
  const copy=await prepareInitialQueuedReview(b.options,"offline.bin");
  assert.deepEqual(b.vault.files.get(copy),Uint8Array.of(0,128,255));assert.deepEqual(b.vault.files.get("offline.bin"),Uint8Array.of(4));
  b.vault.files.set(copy,Uint8Array.of(1));await assert.rejects(prepareInitialQueuedReview(b.options,"offline.bin"),/verification failed/);
});

test("first-use offline creation is not uploaded over a colliding server path",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","local offline");await assert.rejects(syncMarkdown(b.options),TransportError);
  const suffix=devices[1].replaceAll("-","");const pending=await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending();assert.equal(pending.length,1);
  const before=revisions.length;b.transport.offline=false;
  await assert.rejects(syncMarkdown(b.options),/ya existe en el servidor/);
  assert.equal(revisions.length,before);assert.equal(b.vault.files.get("same.md"),"local offline");
  assert.deepEqual(await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending(),pending);
});

test("initial collision review exports both authenticated versions and keeps later edits and queue",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("Same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);
  b.vault.files.set("same.md","later edit");b.transport.offline=false;
  const suffix=devices[1].replaceAll("-",""),storage=b.options.storage(`out-${suffix}`),pending=await (await OperationJournal.load(storage)).pending();
  const review=await prepareInitialCollisionReview(b.options,"same.md");
  assert.equal(review.remotePath,"Same.md");assert.equal(review.deleted,false);
  assert.equal(b.vault.files.get(review.queuedCopy),"queued");assert.equal(b.vault.files.get(review.remoteCopy),"remote");
  assert.equal(b.vault.files.get("same.md"),"later edit");assert.equal(revisions.length,1);
  assert.deepEqual(await prepareInitialCollisionReview(b.options,"same.md"),review);
  b.vault.files.set(review.remoteCopy,"tampered");await assert.rejects(prepareInitialCollisionReview(b.options,"same.md"),/verification failed/);
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(),pending);
});

test("initial collision review authenticates the historical base of a deleted attachment",async()=>{
  const {clients}=await setup(),[a,b]=clients;
  a.vault.files.set("file.bin",Uint8Array.of(0,255));await syncMarkdown(a.options);
  a.vault.files.delete("file.bin");await enqueueExplicitPathChange(a.options,{type:"delete",path:"file.bin"});await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("file.bin",Uint8Array.of(4));await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  const review=await prepareInitialCollisionReview(b.options,"file.bin");assert.equal(review.deleted,true);
  assert.deepEqual(b.vault.files.get(review.remoteCopy),Uint8Array.of(0,255));assert.deepEqual(b.vault.files.get(review.queuedCopy),Uint8Array.of(4));
});

test("initial collision review refuses tampered server bytes before creating copies",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","local");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  revisions[0]={...revisions[0],ciphertext:revisions[0].ciphertext.slice(0,-4)+"AAAA"};
  await assert.rejects(prepareInitialCollisionReview(b.options,"same.md"));
  assert.deepEqual(b.vault.allPaths(),["same.md"]);assert.equal(b.vault.files.get("same.md"),"local");
});

test("initial collision resolves only after preserving current file and canceling its queued creation",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  b.vault.files.set("same.md","later edit");
  await assert.rejects(resolveInitialCollision(b.options,"same.md"),/deja libre/);
  b.vault.files.set("preserved.md",b.vault.files.get("same.md"));b.vault.files.delete("same.md");
  const suffix=devices[1].replaceAll("-",""),out=b.options.storage(`out-${suffix}`),op=(await (await OperationJournal.load(out)).pending())[0];
  const archive=b.options.storage(`keep-${suffix}-${op.operationId.replaceAll("-","")}`),cancel=b.transport.cancelOperation;let cancellationCalls=0;
  b.transport.cancelOperation=async id=>{cancellationCalls++;return cancel(id);};
  archive.fail=true;await assert.rejects(resolveInitialCollision(b.options,"same.md"),/disk full/);archive.fail=false;
  assert.equal(cancellationCalls,0);assert.equal(await (await OperationJournal.load(out)).cancellation(),null);
  assert.deepEqual(await (await OperationJournal.load(out)).pending(),[op]);
  const {copy,outcome}=await resolveInitialCollision(b.options,"same.md");assert.equal(outcome,"cancelled");
  assert.equal(b.vault.files.get(copy),"queued");assert.equal(b.vault.files.get("preserved.md"),"later edit");
  assert.equal((await (await OperationJournal.load(out)).pending()).length,0);await assert.rejects(b.transport.submit(op),TransportError);
  await syncMarkdown(b.options);assert.equal(b.vault.files.get("same.md"),"remote");assert.equal(b.vault.files.get("preserved.md"),"later edit");
  assert.ok(revisions.length>=2);
});

test("initial collision resumes after catalog and journal writes fail without losing queued data",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  b.vault.files.set("preserved.md","later");b.vault.files.delete("same.md");
  const suffix=devices[1].replaceAll("-",""),cat=b.options.storage(`cat-${suffix}`),out=b.options.storage(`out-${suffix}`);
  cat.fail=true;await assert.rejects(resolveInitialCollision(b.options,"same.md"),/disk full/);cat.fail=false;
  assert.equal((await (await OperationJournal.load(out)).cancellation()).confirmed,true);
  out.fail=true;await assert.rejects(resolveInitialCollision(b.options,"same.md"),/disk full/);out.fail=false;
  assert.equal((await (await OperationJournal.load(out)).pending()).length,1);
  const {copy}=await resolveInitialCollision(b.options,"same.md");assert.equal(b.vault.files.get(copy),"queued");
  assert.equal(b.vault.files.get("preserved.md"),"later");assert.equal((await (await OperationJournal.load(out)).pending()).length,0);
  await syncMarkdown(b.options);assert.equal(b.vault.files.get("same.md"),"remote");
});

test("initial collision recovery retries a lost cancellation response and rejects a changed copy",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  b.vault.files.set("preserved.md","current");b.vault.files.delete("same.md");
  const cancel=b.transport.cancelOperation;let calls=0;b.transport.cancelOperation=async id=>{await cancel(id);if(++calls===1)throw new Error("lost response");};
  await assert.rejects(resolveInitialCollision(b.options,"same.md"),/lost response/);
  const suffix=devices[1].replaceAll("-",""),out=b.options.storage(`out-${suffix}`),journal=await OperationJournal.load(out),intent=await journal.cancellation();
  assert.equal(intent.confirmed,false);const copy=`jasync-initial-queued-${intent.operation.operationId}.md`;
  b.vault.files.set(copy,"modified");await assert.rejects(resolveInitialCollision(b.options,"same.md"),/verification failed/);
  assert.equal(calls,1);assert.equal((await (await OperationJournal.load(out)).pending()).length,1);
  b.vault.files.set(copy,"queued");await resolveInitialCollision(b.options,"same.md");assert.equal(calls,2);
  assert.equal(b.vault.files.get("preserved.md"),"current");await syncMarkdown(b.options);assert.equal(b.vault.files.get("same.md"),"remote");
});

test("a cancellation conflict leaves the operation and both copies intact",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  b.vault.files.set("preserved.md","current");b.vault.files.delete("same.md");b.transport.cancelOperation=async()=>{throw new CancellationConflictError();};b.transport.submit=async()=>{throw new RevisionConflictError();};
  await assert.rejects(resolveInitialCollision(b.options,"same.md"),error=>error instanceof TransportError && error.status===409);
  const suffix=devices[1].replaceAll("-",""),journal=await OperationJournal.load(b.options.storage(`out-${suffix}`));
  const intent=await journal.cancellation();assert.equal(intent.confirmed,false);assert.equal((await journal.pending()).length,1);
  assert.equal(b.vault.files.get(`jasync-initial-queued-${intent.operation.operationId}.md`),"queued");assert.equal(b.vault.files.get("preserved.md"),"current");
});

test("a confirmed cancellation that conflicts with server history is never resubmitted",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  b.vault.files.set("preserved.md","current");b.vault.files.delete("same.md");
  const suffix=devices[1].replaceAll("-",""),out=b.options.storage(`out-${suffix}`),journal=await OperationJournal.load(out),pending=(await journal.pending())[0];
  await journal.beginCancellation(pending.operationId);await journal.confirmCancellation(pending.operationId);
  let submissions=0;b.transport.cancelOperation=async()=>{throw new CancellationConflictError();};b.transport.submit=async()=>{submissions++;return "99";};
  await assert.rejects(resolveInitialCollision(b.options,"same.md"),/Confirmed cancellation conflicts/);
  const reopened=await OperationJournal.load(out);assert.equal((await reopened.cancellation()).confirmed,true);
  assert.deepEqual(await reopened.pending(),[pending]);assert.equal(submissions,0);assert.equal(b.vault.files.get("preserved.md"),"current");
});

test("a capability preflight conflict never resubmits an uncommitted creation",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  b.vault.files.set("preserved.md","current");b.vault.files.delete("same.md");
  let submissions=0,requests=0;
  const incompatible=new Transport("https://example.test",vaultId,"A".repeat(43),async()=>{requests++;return {status:409,text:"conflict"};});
  b.transport.cancelOperation=id=>incompatible.cancelOperation(id);b.transport.submit=async()=>{submissions++;return "99";};
  const before=revisions.length;
  await assert.rejects(resolveInitialCollision(b.options,"same.md"),error=>error instanceof TransportError && error.status===409);
  const suffix=devices[1].replaceAll("-",""),journal=await OperationJournal.load(b.options.storage(`out-${suffix}`)),intent=await journal.cancellation();
  assert.equal(requests,1);assert.equal(submissions,0);assert.equal(revisions.length,before);assert.equal(intent.confirmed,false);assert.equal((await journal.pending()).length,1);
  assert.equal(b.vault.files.get(`jasync-initial-queued-${intent.operation.operationId}.md`),"queued");assert.equal(b.vault.files.get("preserved.md"),"current");
});

test("already committed creation is authenticated and recovered after interrupted local confirmation",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","queued");await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  const suffix=devices[1].replaceAll("-",""),out=b.options.storage(`out-${suffix}`),pending=(await (await OperationJournal.load(out)).pending())[0];
  await b.transport.submit(pending);b.vault.files.set("preserved.md","later");b.vault.files.delete("same.md");
  const fetchRevision=b.transport.revision;b.transport.revision=async cursor=>({...await fetchRevision(cursor),device_id:devices[0]});
  await assert.rejects(resolveInitialCollision(b.options,"same.md"),/differs from queued bytes/);
  assert.equal((await (await OperationJournal.load(out)).pending()).length,1);
  b.transport.revision=fetchRevision;
  const submit=b.transport.submit;b.transport.submit=async op=>{const cursor=await submit(op);out.fail=true;return cursor;};
  await assert.rejects(resolveInitialCollision(b.options,"same.md"),/disk full/);out.fail=false;b.transport.submit=submit;
  assert.equal((await (await OperationJournal.load(out)).pending()).length,1);
  const result=await resolveInitialCollision(b.options,"same.md");assert.equal(result.outcome,"committed");assert.equal(b.vault.files.get(result.copy),"queued");
  assert.equal(b.vault.files.get("preserved.md"),"later");const recovered=await OperationJournal.load(out);
  assert.equal(await recovered.cancellation(),null);assert.equal((await recovered.pending()).length,0);
  const retained=await OperationJournal.load(b.options.storage(`keep-${suffix}-${pending.operationId.replaceAll("-","")}`));
  assert.deepEqual(await retained.pending(),[pending]);
  // Preserve the committed identity by moving it to its authenticated copy.
  // Incremental replay must tolerate the older path after that move commits.
  await enqueueExplicitPathChange(b.options,{type:"move",from:"same.md",to:result.copy});
  await syncMarkdown(b.options);
  assert.equal(b.vault.files.get("same.md"),"remote");assert.equal(b.vault.files.get(result.copy),"queued");
  assert.equal(b.vault.files.get("preserved.md"),"later");
});

test("initial binary collision preserves both byte sequences through cancellation and download",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("same.bin",Uint8Array.of(0,255));await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.bin",Uint8Array.of(7,8));await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  b.vault.files.set("preserved.bin",Uint8Array.of(9));b.vault.files.delete("same.bin");
  const {copy}=await resolveInitialCollision(b.options,"same.bin");assert.deepEqual(b.vault.files.get(copy),Uint8Array.of(7,8));
  await syncMarkdown(b.options);assert.deepEqual(b.vault.files.get("same.bin"),Uint8Array.of(0,255));assert.deepEqual(b.vault.files.get("preserved.bin"),Uint8Array.of(9));
});

test("a committed binary creation can be moved to its authenticated copy before replay",async()=>{
  const {clients}=await setup(),[a,b]=clients;a.vault.files.set("same.bin",Uint8Array.of(0,255));await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.bin",Uint8Array.of(7,8));await assert.rejects(syncMarkdown(b.options),TransportError);b.transport.offline=false;
  const suffix=devices[1].replaceAll("-",""),out=b.options.storage(`out-${suffix}`),pending=(await (await OperationJournal.load(out)).pending())[0];
  await b.transport.submit(pending);b.vault.files.set("preserved.bin",Uint8Array.of(9));b.vault.files.delete("same.bin");
  const result=await resolveInitialCollision(b.options,"same.bin");assert.equal(result.outcome,"committed");
  await enqueueExplicitPathChange(b.options,{type:"move",from:"same.bin",to:result.copy});await syncMarkdown(b.options);
  assert.deepEqual(b.vault.files.get("same.bin"),Uint8Array.of(0,255));assert.deepEqual(b.vault.files.get(result.copy),Uint8Array.of(7,8));
  assert.deepEqual(b.vault.files.get("preserved.bin"),Uint8Array.of(9));
});

test("sync recovers a cancellation before touching snapshot, files or queued operations",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("same.md","remote");await syncMarkdown(a.options);
  b.transport.offline=true;b.vault.files.set("same.md","offline");await assert.rejects(syncMarkdown(b.options),TransportError);
  const suffix=devices[1].replaceAll("-","");const out=b.options.storage(`out-${suffix}`),journal=await OperationJournal.load(out),pending=await journal.pending();
  await journal.beginCancellation(pending[0].operationId);b.transport.offline=false;
  let calls=0;b.transport.cancelOperation=async id=>{calls++;assert.equal(id,pending[0].operationId);};
  await assert.rejects(syncMarkdown(b.options),/local reconciliation requires review/);
  assert.equal(calls,1);assert.equal(revisions.length,1);assert.equal(b.vault.files.get("same.md"),"offline");
  assert.deepEqual(await (await OperationJournal.load(out)).pending(),pending);
  assert.equal((await (await OperationJournal.load(out)).cancellation()).confirmed,true);
  await assert.rejects(syncMarkdown(b.options),/local reconciliation requires review/);assert.equal(calls,2);
});

test("outage during snapshot keeps the original retryable error and resumes without overwriting local edits",async()=>{
  const {clients}=await setup(),[a,b]=clients;
  a.vault.files.set("a.md","remote a");a.vault.files.set("b.md","remote b");await syncMarkdown(a.options);
  const source=b.transport.snapshot;let calls=0;
  b.transport.snapshot=async(...args)=>{if(++calls===2)throw new TransportError(503);return source(...args);};
  await assert.rejects(syncMarkdown(b.options),TransportError);
  const present=b.vault.allPaths();assert.equal(present.length,1);b.vault.files.set(present[0],"local during outage");
  const suffix=devices[1].replaceAll("-","");
  assert.equal((await (await OperationJournal.load(b.options.storage(`out-${suffix}`))).pending()).length,0);
  b.transport.snapshot=source;await syncMarkdown(b.options);await syncMarkdown(a.options);
  assert.equal(a.vault.files.get(present[0]),"local during outage");
});

test("a corrupted snapshot revision leaves the cursor and local files untouched",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("remote.md","authenticated");await syncMarkdown(a.options);
  const original=revisions[0];revisions[0]={...original,ciphertext:original.ciphertext.slice(0,-4)+"AAAA"};
  await assert.rejects(syncMarkdown(b.options));assert.equal(b.vault.allPaths().length,0);
  const suffix=devices[1].replaceAll("-","");assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"0");
  // The staged bytes stay fixed after authentication fails; replacing server
  // data alone cannot silently substitute a different revision on retry.
  revisions[0]=original;await assert.rejects(syncMarkdown(b.options));assert.equal(b.vault.allPaths().length,0);
});

test("snapshot refuses a deletion whose historical base cannot be authenticated",async()=>{
  const {clients,revisions}=await setup(),[a,b]=clients;
  a.vault.files.set("deleted.md","historic base");await syncMarkdown(a.options);
  a.vault.files.delete("deleted.md");await enqueueExplicitPathChange(a.options,{type:"delete",path:"deleted.md"});await syncMarkdown(a.options);
  const original=revisions[0];revisions[0]={...original,ciphertext:original.ciphertext.slice(0,-4)+"AAAA"};
  await assert.rejects(syncMarkdown(b.options));assert.equal(b.vault.files.has("deleted.md"),false);
  const suffix=devices[1].replaceAll("-","");assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"0");
  revisions[0]=original;await syncMarkdown(b.options);
  assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"2");
});

test("disabled attachments halt the initial snapshot until explicitly enabled",async()=>{
  const {clients}=await setup(),[a,b]=clients;
  a.vault.files.set("image.bin",Uint8Array.of(0,255));await syncMarkdown(a.options);
  await assert.rejects(syncMarkdown({...b.options,binary:undefined}),/Attachment synchronization is disabled/);
  const suffix=devices[1].replaceAll("-","");assert.equal((await DownloadJournal.load(b.options.storage(`in-${suffix}`))).snapshot().cursor,"0");
  assert.equal(b.vault.files.has("image.bin"),false);await syncMarkdown(b.options);
  assert.deepEqual(b.vault.files.get("image.bin"),Uint8Array.of(0,255));
});
