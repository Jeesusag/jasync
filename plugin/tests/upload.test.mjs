import test from "node:test";
import assert from "node:assert/strict";
import { OperationJournal } from "../src/queue.ts";
import { Transport } from "../src/transport.ts";
import { Uploader } from "../src/upload.ts";

const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
const vault="10000000-0000-4000-8000-000000000001", token="A".repeat(43);
class Storage { data=null; fail=false; async read(){return this.data;} async replace(s){if(this.fail)throw new Error("storage failed");this.data=s;} }

test("lost acknowledgement retries identical bytes after restart",async()=>{
  const storage=new Storage(), journal=await OperationJournal.load(storage); await journal.enqueue(op);
  let lost=true, writes=0; const committed=new Map(); const calls=[];
  const transport=new Transport("https://example.test",vault,token,async req=>{
    calls.push(req.body); const body=JSON.parse(req.body);
    if(!committed.has(body.operation_id)){committed.set(body.operation_id,req.body);writes++;}
    else assert.equal(committed.get(body.operation_id),req.body);
    if(lost){lost=false;throw new Error("connection lost after commit");}
    return {status:200,text:'{"cursor":"1"}'};
  });
  await assert.rejects(new Uploader(journal,transport).flush());
  assert.deepEqual(await journal.pending(),[op]);
  const reopened=await OperationJournal.load(storage);
  assert.deepEqual(await new Uploader(reopened,transport).flush(),{sent:1,remaining:0});
  assert.equal(writes,1); assert.equal(calls[0],calls[1]);
});

test("conflict or failed local confirmation keeps operation available",async()=>{
  const storage=new Storage(), journal=await OperationJournal.load(storage); await journal.enqueue(op);
  const conflict=new Transport("https://example.test",vault,token,async()=>({status:409,text:"conflict"}));
  await assert.rejects(new Uploader(journal,conflict).flush()); assert.equal((await journal.pending()).length,1);
  storage.fail=true;
  await assert.rejects(new Uploader(journal,{submit:async()=>"1"}).flush());
  storage.fail=false; assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[op]);
});

test("concurrent flush calls do not submit twice",async()=>{
  const storage=new Storage(), journal=await OperationJournal.load(storage); await journal.enqueue(op);
  let count=0, release; const gate=new Promise(resolve=>{release=resolve;});
  const uploader=new Uploader(journal,{submit:async()=>{count++;await gate;return "1";}});
  const first=uploader.flush(), second=uploader.flush(); release();
  assert.deepEqual(await first,{sent:1,remaining:0}); assert.deepEqual(await second,{sent:1,remaining:0}); assert.equal(count,1);
});

test("an interrupted cancellation fences uploads after restart",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);await journal.enqueue(op);
  await journal.beginCancellation(op.operationId);
  const reopened=await OperationJournal.load(storage);let calls=0;
  await assert.rejects(new Uploader(reopened,{submit:async()=>{calls++;return "1";}}).flush(),/Cancellation recovery/);
  assert.equal(calls,0);assert.deepEqual(await reopened.pending(),[op]);
});

test("an upload already in flight cannot clear an operation after the fence is stored",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);await journal.enqueue(op);
  let started,release;const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const uploader=new Uploader(journal,{submit:async()=>{started();await gate;return "1";}});
  const sending=uploader.flush();await entered;await journal.beginCancellation(op.operationId);release();
  await assert.rejects(sending,/Cancellation recovery/);
  const reopened=await OperationJournal.load(storage);assert.deepEqual(await reopened.pending(),[op]);
  await assert.rejects(reopened.pendingForUpload(),/Cancellation recovery/);
});
