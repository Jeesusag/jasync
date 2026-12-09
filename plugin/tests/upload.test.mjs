import test from "node:test";
import assert from "node:assert/strict";
import { OperationJournal } from "../src/queue.ts";
import { Transport } from "../src/transport.ts";
import { Uploader } from "../src/upload.ts";

const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
const vault="10000000-0000-4000-8000-000000000001", token="A".repeat(43);
class Storage { data=null; fail=false; async read(){return this.data;} async replace(s){if(this.fail)throw new Error("storage failed");this.data=s;} }

test("legacy transport leaves version 2 operation durable without sending it",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage),next={...op,protocolVersion:2,payloadFormat:4};
  await journal.enqueue(next);
  let requests=0;
  const transport=new Transport("https://example.test",vault,token,async()=>{requests++;throw new Error("unexpected request");});
  await assert.rejects(new Uploader(journal,transport).flush(),/updated synchronization engine/);
  assert.equal(requests,0);
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[next]);
});

test("lost acknowledgement retries identical bytes after restart",async()=>{
  const storage=new Storage(), journal=await OperationJournal.load(storage); await journal.enqueue(op);
  let lost=true, writes=0; const committed=new Map(); const calls=[];
  const transport=new Transport("https://example.test",vault,token,async req=>{
    if(req.method==="GET")return {status:200,text:JSON.stringify({cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext})};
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
test("upload stages each receive the original operation even when callbacks mutate their inputs",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);await journal.enqueue(op);
  let submitted,committed;
  const uploader=new Uploader(journal,{submit:async item=>{submitted={...item};item.operationId=crypto.randomUUID();return "1";}},
    {prepare:async item=>{item.fileId=crypto.randomUUID();item.ciphertext="AQAAAAAAAAAAAAAAAAAAAA==";},commit:async item=>{committed={...item};item.operationId=crypto.randomUUID();}});
  assert.deepEqual(await uploader.flush(),{sent:1,remaining:0});assert.deepEqual(submitted,op);assert.deepEqual(committed,op);
  assert.equal(await journal.confirmedBase(op.fileId),"1");assert.deepEqual(await journal.pending(),[]);
});

test("concurrent flush calls do not submit twice",async()=>{
  const storage=new Storage(), journal=await OperationJournal.load(storage); await journal.enqueue(op);
  let count=0, release; const gate=new Promise(resolve=>{release=resolve;});
  const uploader=new Uploader(journal,{submit:async()=>{count++;await gate;return "1";}});
  const first=uploader.flush(), second=uploader.flush(); release();
  assert.deepEqual(await first,{sent:1,remaining:0}); assert.deepEqual(await second,{sent:1,remaining:0}); assert.equal(count,1);
});
test("separate uploaders cannot submit from the same journal concurrently",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);await journal.enqueue(op);
  let started,release;const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  let count=0;const transport={submit:async()=>{count++;started();await gate;throw new Error("lost acknowledgement");}};
  const sending=new Uploader(journal,transport).flush();await entered;
  await assert.rejects(new Uploader(journal,transport).flush(),/already in use/);assert.equal(count,1);
  release();await assert.rejects(sending,/lost acknowledgement/);assert.deepEqual(await journal.pending(),[op]);
  assert.deepEqual(await new Uploader(journal,{submit:async()=>"1"}).flush(),{sent:1,remaining:0});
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

test("a cancellation for another operation preserves an in-flight acknowledgement",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage),other={...op,operationId:"30000000-0000-4000-8000-000000000002",fileId:"40000000-0000-4000-8000-000000000002"};
  await journal.enqueueBatch([op,other]);let started,release;const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const sending=new Uploader(journal,{submit:async()=>{started();await gate;return "1";}}).flush();
  await entered;await journal.beginCancellation(other.operationId);release();await assert.rejects(sending,/Cancellation recovery/);
  const reopened=await OperationJournal.load(storage);assert.deepEqual(await reopened.pending(),[op,other]);assert.equal((await reopened.cancellation()).operation.operationId,other.operationId);
});

test("large queue resumes exact remaining operations after a lost acknowledgement",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);
  const operations=Array.from({length:150},()=>({...op,operationId:crypto.randomUUID(),fileId:crypto.randomUUID()}));
  await journal.enqueueBatch(operations);
  const received=[];let interrupted=false;
  const transport={submit:async operation=>{
    received.push({...operation});
    if(received.length===31 && !interrupted){interrupted=true;throw new Error("lost acknowledgement");}
    return "1";
  }};
  await assert.rejects(new Uploader(journal,transport).flush(100),/lost acknowledgement/);
  let recovered=await OperationJournal.load(storage);
  assert.deepEqual(await recovered.pending(),operations.slice(30));
  const uploader=new Uploader(recovered,transport);
  assert.deepEqual(await uploader.flush(10),{sent:10,remaining:110});
  assert.deepEqual(received[30],received[31]);
  recovered=await OperationJournal.load(storage);
  assert.deepEqual(await recovered.pending(),operations.slice(40));
  assert.deepEqual(await new Uploader(recovered,transport).flush(1000),{sent:110,remaining:0});
  assert.deepEqual(await (await OperationJournal.load(storage)).pending(),[]);
});
test("the maximum upload group retains the next operation across restart",async()=>{
  const storage=new Storage(),journal=await OperationJournal.load(storage);
  const operations=Array.from({length:1001},()=>({...op,operationId:crypto.randomUUID(),fileId:crypto.randomUUID()}));
  await journal.enqueueBatch(operations);const submitted=[];
  const transport={submit:async item=>{submitted.push(item.operationId);return "1";}};
  assert.deepEqual(await new Uploader(journal,transport).flush(1000),{sent:1000,remaining:1});
  const reopened=await OperationJournal.load(storage);assert.deepEqual(await reopened.pending(),operations.slice(1000));
  assert.deepEqual(await new Uploader(reopened,transport).flush(1000),{sent:1,remaining:0});
  assert.deepEqual(submitted,operations.map(item=>item.operationId));assert.deepEqual(await reopened.pending(),[]);
});
