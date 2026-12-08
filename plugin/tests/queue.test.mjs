import test from "node:test";
import assert from "node:assert/strict";
import { OperationJournal } from "../src/queue.ts";
import { sealFolderOperationV2 } from "../src/folder-operation.ts";

const op = {operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class MemoryStorage {
  data = null;
  fail = false;
  async read() { return this.data; }
  async replace(value) { if (this.fail) throw new Error("disk full"); this.data = value; }
}

test("version 2 metadata survives restart and is part of retry identity",async()=>{
  const storage=new MemoryStorage(),q=await OperationJournal.load(storage);
  const next={...op,protocolVersion:2,payloadFormat:4};
  await q.enqueue(next);
  const reopened=await OperationJournal.load(storage);
  assert.deepEqual(await reopened.pending(),[next]);
  await reopened.enqueue({...next});
  await assert.rejects(reopened.enqueue({...next,payloadFormat:3}),/reused/);
  const original=storage.data;
  for(const invalid of [{...next,payloadFormat:0},{...next,payloadFormat:5},{...next,payloadFormat:null},{...op,payloadFormat:4}]){
    const bad=new MemoryStorage();bad.data=JSON.stringify({version:2,pending:[invalid],confirmed:{},cancelling:null});
    await assert.rejects(OperationJournal.load(bad));
  }
  assert.equal(storage.data,original);
});

test("an encrypted folder operation remains unchanged after a failed journal write",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const next=await sealFolderOperationV2(key,"10000000-0000-4000-8000-000000000001","20000000-0000-4000-8000-000000000001",op.fileId,"0",{version:4,type:"folder",action:"create",path:"synthetic"});
  const storage=new MemoryStorage(),q=await OperationJournal.load(storage);await q.enqueue(next);
  storage.fail=true;await assert.rejects(q.confirm(next.operationId,"1"),/disk full/);
  storage.fail=false;assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[next]);
});

test("journal persists encrypted retry bytes and confirmation across restart", async () => {
  const storage = new MemoryStorage(); const q = await OperationJournal.load(storage);
  await q.enqueue(op); await q.enqueue({...op});
  let reloaded = await OperationJournal.load(storage);
  assert.deepEqual(await reloaded.pending(), [op]);
  await assert.rejects(reloaded.enqueue({...op,ciphertext:"AQAAAAAAAAAAAAAAAAAAAA=="}));
  await assert.rejects(reloaded.enqueue({...op,operationId:"30000000-0000-4000-8000-000000000002"}));
  await reloaded.confirm(op.operationId,"3");
  reloaded = await OperationJournal.load(storage);
  assert.deepEqual(await reloaded.pending(), []);
  await assert.rejects(reloaded.enqueue({...op,operationId:"30000000-0000-4000-8000-000000000002"}));
  await reloaded.enqueue({...op,operationId:"30000000-0000-4000-8000-000000000002",baseRevision:"3"});
});

test("failed persistence leaves prior data recoverable and requires reload", async () => {
  const storage = new MemoryStorage(); const q = await OperationJournal.load(storage);
  await q.enqueue(op); storage.fail = true;
  await assert.rejects(q.confirm(op.operationId,"1"));
  await assert.rejects(q.pending());
  storage.fail = false;
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(), [op]);
  storage.data = "{broken"; await assert.rejects(OperationJournal.load(storage));
});

test("concurrent changes serialize without discarding entries", async () => {
  const storage = new MemoryStorage(); const q = await OperationJournal.load(storage);
  const other = {...op,operationId:"30000000-0000-4000-8000-000000000002",fileId:"40000000-0000-4000-8000-000000000002"};
  await Promise.all([q.enqueue(op),q.enqueue(other)]);
  assert.equal((await (await OperationJournal.load(storage)).pending()).length,2);
});

test("batch validates every operation before persistence and recovers from failed writes",async()=>{
  const storage=new MemoryStorage(),q=await OperationJournal.load(storage);
  const other={...op,operationId:"30000000-0000-4000-8000-000000000002",fileId:"40000000-0000-4000-8000-000000000002"};
  await assert.rejects(q.enqueueBatch([op,{...other,baseRevision:"1"}]),/stale/);
  assert.deepEqual(await q.pending(),[]);assert.equal(storage.data,null);
  storage.fail=true;await assert.rejects(q.enqueueBatch([op,other]),/disk full/);
  storage.fail=false;const recovered=await OperationJournal.load(storage);assert.deepEqual(await recovered.pending(),[]);
  await recovered.enqueueBatch([op,other]);await recovered.enqueueBatch([op,other]);
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[op,other]);
});

test("cancellation fence survives restart and never discards the encrypted operation",async()=>{
  const storage=new MemoryStorage();storage.data=JSON.stringify({version:1,pending:[op],confirmed:{}});
  const q=await OperationJournal.load(storage);
  await q.beginCancellation(op.operationId);await q.beginCancellation(op.operationId);
  const reopened=await OperationJournal.load(storage);
  assert.deepEqual(await reopened.pending(),[op]);
  assert.deepEqual(await reopened.cancellation(),{operation:op,confirmed:false});
  await assert.rejects(reopened.pendingForUpload(),/Cancellation recovery/);
  await assert.rejects(reopened.confirm(op.operationId,"1"),/Cancellation recovery/);
  await assert.rejects(reopened.discardPreservedConflict(op.operationId,op.fileId,"0"),/Cancellation recovery/);
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[op]);
  const corrupt=JSON.parse(storage.data);corrupt.cancelling="30000000-0000-4000-8000-000000000002";storage.data=JSON.stringify(corrupt);
  await assert.rejects(OperationJournal.load(storage),/Invalid cancellation intent/);
});

test("a failed cancellation fence write retains the original retryable queue",async()=>{
  const storage=new MemoryStorage(),q=await OperationJournal.load(storage);await q.enqueue(op);
  storage.fail=true;await assert.rejects(q.beginCancellation(op.operationId),/disk full/);
  await assert.rejects(q.pending(),/reloaded/);storage.fail=false;
  assert.deepEqual(await (await OperationJournal.load(storage)).pendingForUpload(),[op]);
});
test("queue rejects duplicate top-level and nested fields without changing storage",async()=>{
  const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
  const base=JSON.stringify({version:2,pending:[op],confirmed:{},cancelling:null});
  for(const raw of [base.replace('"pending":','"pending":[],"pend\\u0069ng":'),base.replace('"operationId":','"operationId":"30000000-0000-4000-8000-000000000002","operationId":')]){
    const storage={data:raw,read:async()=>raw,replace:async()=>{throw new Error("must not write");}};
    await assert.rejects(OperationJournal.load(storage),/Duplicate JSON field/);assert.equal(storage.data,raw);
  }
});
