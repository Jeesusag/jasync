import test from "node:test";
import assert from "node:assert/strict";
import { OperationJournal } from "../src/queue.ts";
import { DownloadJournal } from "../src/download.ts";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";
import { inspectPendingPayload } from "../src/pending-operation-version.ts";
import { migrateLegacyOperation } from "../src/legacy-migration.ts";
import { CancellationConflictError } from "../src/transport.ts";
import { sealFolderOperation } from "../src/folder-operation.ts";

const vaultId="10000000-0000-4000-8000-000000000001",deviceId="20000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001",operationId="30000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
test("legacy migration retries lost cancellation and preserves authenticated contents",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage(),snapshot=new Storage();
  const text='{"version":1,"path":"synthetic.md","content":"synthetic"}',old=await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode(text));
  let journal=await OperationJournal.load(storage);await journal.enqueue(old);const download=await DownloadJournal.loadV2(new Storage());
  let lost=true,cancels=0,archived=[];
  const source={vaultCursor:async()=>"0",requireSyncCapabilities:async()=>{},revision:async()=>{throw new Error("unexpected");},history:async()=>[],cancelOperation:async id=>{assert.equal(id,operationId);cancels++;if(lost){lost=false;throw new Error("lost response");}}};
  const committer={prepare:async op=>{const value=await inspectPendingPayload(key,vaultId,op,(_,plain)=>new TextDecoder().decode(plain),deviceId);assert.equal(value,text);},commit:async()=>{throw new Error("unexpected");}};
  const args=()=>({journal,download,snapshot,source,committer,guard:async()=>{},archive:async op=>{archived.push({...op});},key,vaultId,deviceId,operationId,isActive:()=>true});
  await assert.rejects(migrateLegacyOperation(args()),/lost response/);assert.deepEqual(await journal.pending(),[old]);
  assert.equal((await journal.cancellation()).purpose,"migration");journal=await OperationJournal.load(storage);
  assert.equal(await migrateLegacyOperation(args()),"migrated");const [replacement]=await journal.pending();
  assert.equal(cancels,2);assert.deepEqual(archived,[old,old]);assert.equal(replacement.protocolVersion,2);assert.notEqual(replacement.operationId,operationId);assert.equal(replacement.fileId,fileId);
  assert.equal(await inspectPendingPayload(key,vaultId,replacement,(_,plain)=>new TextDecoder().decode(plain),deviceId),text);assert.equal(await journal.cancellation(),null);
  assert.ok(!storage.data.includes("synthetic.md"));
});
test("legacy migration reconciles an already committed operation without replacement",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage(),snapshot=new Storage();
  const old=await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"synthetic.md","content":"x"}'));
  const journal=await OperationJournal.load(storage);await journal.enqueue(old);const download=await DownloadJournal.loadV2(new Storage());
  const revision={cursor:"1",file_id:fileId,operation_id:operationId,device_id:deviceId,base_revision:"0",kind:"put",protocol_version:1,nonce:old.nonce,ciphertext:old.ciphertext};let committed=0;
  const source={vaultCursor:async()=>"0",requireSyncCapabilities:async()=>{},revision:async()=>revision,history:async()=>[revision],cancelOperation:async()=>{throw new CancellationConflictError();}};
  const args={journal,download,snapshot,source,committer:{prepare:async()=>{},commit:async(op,cursor)=>{assert.deepEqual(op,old);assert.equal(cursor,"1");committed++;}},guard:async()=>{},archive:async()=>{},key,vaultId,deviceId,operationId,isActive:()=>true};
  assert.equal(await migrateLegacyOperation(args),"committed");assert.equal(committed,1);assert.deepEqual(await journal.pending(),[]);assert.equal(await journal.confirmedBase(fileId),"1");
});
test("archive failure leaves the original operation uploadable and never contacts cancellation",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage(),journal=await OperationJournal.load(storage),download=await DownloadJournal.loadV2(new Storage());
  const old=await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"synthetic.md","content":"x"}'));await journal.enqueue(old);let cancellations=0;
  const source={vaultCursor:async()=>"0",requireSyncCapabilities:async()=>{},revision:async()=>{throw new Error("unexpected");},history:async()=>[],cancelOperation:async()=>{cancellations++;}};
  await assert.rejects(migrateLegacyOperation({journal,download,snapshot:new Storage(),source,committer:{prepare:async()=>{},commit:async()=>{}},guard:async()=>{},archive:async()=>{throw new Error("archive full");},key,vaultId,deviceId,operationId,isActive:()=>true}),/archive full/);
  assert.equal(cancellations,0);assert.deepEqual(await journal.pendingForUpload(),[old]);assert.equal(await journal.cancellation(),null);
});
test("session loss after server cancellation retains the legacy operation for an idempotent retry",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage();let journal=await OperationJournal.load(storage);
  const download=await DownloadJournal.loadV2(new Storage()),old=await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision:"0",kind:"put"},new TextEncoder().encode('{"version":1,"path":"synthetic.md","content":"recoverable"}'));
  await journal.enqueue(old);let active=true,cancels=0,archived=[];
  const source={vaultCursor:async()=>"0",requireSyncCapabilities:async()=>{},revision:async()=>{throw new Error("unexpected");},history:async()=>[],cancelOperation:async()=>{cancels++;if(cancels===1)active=false;}};
  const args=()=>({journal,download,snapshot:new Storage(),source,committer:{prepare:async()=>{},commit:async()=>{}},guard:async()=>{},archive:async op=>{archived.push({...op});},key,vaultId,deviceId,operationId,isActive:()=>active});
  await assert.rejects(migrateLegacyOperation(args()),/Sync session closed/);assert.deepEqual(await journal.pending(),[old]);
  assert.equal((await journal.cancellation()).confirmed,false);journal=await OperationJournal.load(storage);active=true;
  assert.equal(await migrateLegacyOperation(args()),"migrated");const [replacement]=await journal.pending();
  assert.equal(cancels,2);assert.deepEqual(archived,[old,old]);assert.equal(replacement.protocolVersion,2);assert.equal(await journal.cancellation(),null);
  assert.match(await inspectPendingPayload(key,vaultId,replacement,(_,plain)=>new TextDecoder().decode(plain),deviceId),/recoverable/);
});
test("legacy folder migration stops before archival or server cancellation",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage(),journal=await OperationJournal.load(storage),download=await DownloadJournal.loadV2(new Storage());
  const old=await sealFolderOperation(key,vaultId,fileId,"0",{version:4,type:"folder",action:"create",path:"synthetic"});await journal.enqueue(old);let sideEffects=0;
  const source={vaultCursor:async()=>"0",requireSyncCapabilities:async()=>{},revision:async()=>{throw new Error("unexpected");},history:async()=>[],cancelOperation:async()=>{sideEffects++;}};
  await assert.rejects(migrateLegacyOperation({journal,download,snapshot:new Storage(),source,committer:{prepare:async()=>{},commit:async()=>{}},guard:async()=>{},archive:async()=>{sideEffects++;},key,vaultId,deviceId,operationId:old.operationId,isActive:()=>true}),/folder migration requires separate recovery/);
  assert.equal(sideEffects,0);assert.deepEqual(await journal.pendingForUpload(),[old]);
});
test("migration never cancels when the remote cursor is behind its queued base",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),journal=await OperationJournal.load(new Storage()),download=await DownloadJournal.loadV2(new Storage());
  const old=await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision:"7",kind:"put"},new TextEncoder().encode('{"version":1,"path":"synthetic.md","content":"x"}'));await journal.advanceBase(fileId,"7");await journal.enqueue(old);
  let cut="6",cancellations=0,archives=0;
  const source={vaultCursor:async()=>cut,requireSyncCapabilities:async()=>{},revision:async()=>{throw new Error("unexpected");},history:async()=>[],cancelOperation:async()=>{cancellations++;}};
  const args={journal,download,snapshot:new Storage(),source,committer:{prepare:async()=>{},commit:async()=>{}},guard:async()=>{},archive:async()=>{archives++;cut="6";},key,vaultId,deviceId,operationId,isActive:()=>true};
  await assert.rejects(migrateLegacyOperation(args),/behind the queued operation base/);assert.equal(archives,0);
  cut="7";await assert.rejects(migrateLegacyOperation(args),/behind the queued operation base/);
  assert.equal(archives,1);assert.equal(cancellations,0);assert.deepEqual(await journal.pendingForUpload(),[old]);assert.equal(await journal.cancellation(),null);
  cut="7";args.archive=async()=>{};source.cancelOperation=async()=>{cancellations++;cut="6";};
  await assert.rejects(migrateLegacyOperation(args),/behind the queued operation base/);
  assert.deepEqual(await journal.pending(),[old]);assert.equal((await journal.cancellation()).confirmed,true);
  cut="7";source.cancelOperation=async()=>{cancellations++;};assert.equal(await migrateLegacyOperation(args),"migrated");
});
