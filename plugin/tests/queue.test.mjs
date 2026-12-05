import test from "node:test";
import assert from "node:assert/strict";
import { OperationJournal } from "../src/queue.ts";

const op = {operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class MemoryStorage {
  data = null;
  fail = false;
  async read() { return this.data; }
  async replace(value) { if (this.fail) throw new Error("disk full"); this.data = value; }
}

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
