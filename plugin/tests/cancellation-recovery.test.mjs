import test from "node:test";
import assert from "node:assert/strict";
import { OperationJournal } from "../src/queue.ts";
import { recoverCancellation } from "../src/cancellation-recovery.ts";
import { Transport } from "../src/transport.ts";

const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
const check=()=>{};

test("lost server response is retried; confirmed cancellation retains the original operation",async()=>{
  const storage=new Storage(),q=await OperationJournal.load(storage);await q.enqueue(op);await q.beginCancellation(op.operationId);
  let requests=0;const cancelled=new Set();const server={cancelOperation:async id=>{requests++;cancelled.add(id);if(requests===1)throw new Error("response lost");}};
  await assert.rejects(recoverCancellation(q,server,check),/response lost/);
  let reopened=await OperationJournal.load(storage);assert.equal((await reopened.cancellation()).confirmed,false);
  assert.deepEqual(await recoverCancellation(reopened,server,check),op);assert.equal(requests,2);assert.equal(cancelled.size,1);
  reopened=await OperationJournal.load(storage);assert.deepEqual(await reopened.cancellation(),{operation:op,confirmed:true});
  assert.deepEqual(await recoverCancellation(reopened,server,check),op);assert.equal(requests,3);
  assert.deepEqual(await reopened.pending(),[op]);await assert.rejects(reopened.pendingForUpload(),/Cancellation recovery/);
});

test("local acknowledgement failure retries cancellation; conflict never clears the operation",async()=>{
  const storage=new Storage(),q=await OperationJournal.load(storage);await q.enqueue(op);await q.beginCancellation(op.operationId);
  await assert.rejects(recoverCancellation(q,{cancelOperation:async()=>{storage.fail=true;}},check),/disk full/);
  storage.fail=false;let reopened=await OperationJournal.load(storage);assert.equal((await reopened.cancellation()).confirmed,false);
  await assert.rejects(recoverCancellation(reopened,{cancelOperation:async()=>{throw new Error("409 committed");}},check),/409 committed/);
  reopened=await OperationJournal.load(storage);assert.deepEqual(await reopened.pending(),[op]);assert.equal((await reopened.cancellation()).confirmed,false);
  assert.deepEqual(await recoverCancellation(reopened,{cancelOperation:async()=>{}},check),op);
});

test("legacy cancellation intents remain unconfirmed and closed sessions cannot persist an acknowledgement",async()=>{
  const storage=new Storage(),q=await OperationJournal.load(storage);await q.enqueue(op);await q.beginCancellation(op.operationId);
  const state=JSON.parse(storage.data);state.cancelling=op.operationId;storage.data=JSON.stringify(state);
  const reopened=await OperationJournal.load(storage);assert.equal((await reopened.cancellation()).confirmed,false);
  let active=true;await assert.rejects(recoverCancellation(reopened,{cancelOperation:async()=>{active=false;}},()=>{if(!active)throw new Error("closed");}),/closed/);
  assert.equal((await (await OperationJournal.load(storage)).cancellation()).confirmed,false);
});
test("older server leaves the cancellation fence and encrypted operation intact",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);await journal.enqueue(op);await journal.beginCancellation(op.operationId);
  const calls=[],transport=new Transport("https://example.test","10000000-0000-4000-8000-000000000001","A".repeat(43),async request=>{calls.push(request);return {status:404,text:"not found"};});
  await assert.rejects(recoverCancellation(journal,transport,check),/HTTP 404/);
  const recovered=await OperationJournal.load(storage);
  assert.deepEqual(await recovered.pending(),[op]);assert.equal((await recovered.cancellation()).confirmed,false);
  await assert.rejects(recovered.pendingForUpload(),/Cancellation recovery/);
  assert.deepEqual(calls.map(request=>request.method),["GET"]);
});
test("failed cancellation readback retains the unconfirmed intent and exact operation",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);await journal.enqueue(op);await journal.beginCancellation(op.operationId);
  let status=404;
  const transport=new Transport("https://example.test","10000000-0000-4000-8000-000000000001","A".repeat(43),async request=>{
    if(request.url.endsWith("capabilities"))return {status:200,text:'{"version":1,"operation_cancellation":1,"cancellation_readback":1}'};
    return request.method==="POST"?{status:204,text:""}:{status,text:""};
  });
  for(const failure of [404,409,503,200]){
    status=failure;await assert.rejects(recoverCancellation(journal,transport,check));
    const recovered=await OperationJournal.load(storage);assert.deepEqual(await recovered.pending(),[op]);assert.equal((await recovered.cancellation()).confirmed,false);
  }
  status=204;await recoverCancellation(journal,transport,check);assert.equal((await journal.cancellation()).confirmed,true);
  status=404;await assert.rejects(recoverCancellation(journal,transport,check));
  assert.deepEqual(await journal.pending(),[op]);assert.equal((await journal.cancellation()).confirmed,true);
});
