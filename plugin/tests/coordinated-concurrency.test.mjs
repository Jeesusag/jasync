import test from "node:test";
import assert from "node:assert/strict";
import { OperationJournal } from "../src/queue.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { CoordinatedApplier } from "../src/coordinated-applier.ts";
import { Uploader } from "../src/upload.ts";

class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
const device="20000000-0000-4000-8000-000000000001",op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
const gate=()=>{let release,enter;return {waiting:new Promise(resolve=>{release=resolve;}),entered:new Promise(resolve=>{enter=resolve;}),release:()=>release(),enter:()=>enter()};};

test("coordinator retains the original identity across waits and an inner applier mutation",async()=>{
  const journal=await OperationJournal.load(new Storage()),hold=gate(),input={...revision};
  const cancellation=journal.cancellation.bind(journal);let first=true,received;
  journal.cancellation=async()=>{if(first){first=false;hold.enter();await hold.waiting;}return cancellation();};
  const applier=new CoordinatedApplier({apply:async item=>{received={...item};item.file_id="40000000-0000-4000-8000-000000000003";item.cursor="2";}},journal);
  const applying=applier.apply(input);await hold.entered;
  input.file_id="40000000-0000-4000-8000-000000000002";input.cursor="3";hold.release();await applying;
  assert.deepEqual(received,revision);assert.equal(await journal.confirmedBase(revision.file_id),"1");
  assert.equal(await journal.confirmedBase(input.file_id),"0");assert.equal(await journal.confirmedBase("40000000-0000-4000-8000-000000000003"),"0");
});

test("download stages its revision while an upload owns the queue and resumes after acknowledgement",async()=>{
  const journal=await OperationJournal.load(new Storage());await journal.enqueue(op);
  const incoming=await DownloadJournal.load(new Storage()),hold=gate();let applied=0,committed=0;
  const committer={commit:async()=>{committed++;}},source={changes:async cursor=>cursor==="0"?[revision]:[]};
  const downloader=new Downloader(incoming,source,new CoordinatedApplier({apply:async()=>{applied++;}},journal,committer,device));
  const sending=new Uploader(journal,{submit:async()=>{hold.enter();await hold.waiting;return "1";}},committer).flush();await hold.entered;
  await assert.rejects(downloader.drain(),/journal already in use/);
  assert.equal(incoming.snapshot().cursor,"0");assert.deepEqual(incoming.snapshot().inflight,revision);assert.deepEqual(await journal.pending(),[op]);
  hold.release();assert.deepEqual(await sending,{sent:1,remaining:0});
  assert.equal(await downloader.drain(),1);assert.equal(incoming.snapshot().cursor,"1");assert.equal(applied,1);assert.equal(committed,1);
});
test("upload waits for a matching remote revision to finish applying",async()=>{
  const journal=await OperationJournal.load(new Storage());await journal.enqueue(op);
  const incoming=await DownloadJournal.load(new Storage()),hold=gate();let sends=0;
  const applier=new CoordinatedApplier({apply:async()=>{hold.enter();await hold.waiting;}},journal,{commit:async()=>{}},device);
  const downloader=new Downloader(incoming,{changes:async cursor=>cursor==="0"?[revision]:[]},applier);
  const receiving=downloader.drain();await hold.entered;
  await assert.rejects(new Uploader(journal,{submit:async()=>{sends++;return "1";}}).flush(),/journal already in use/);
  assert.equal(sends,0);assert.equal(incoming.snapshot().cursor,"0");
  hold.release();assert.equal(await receiving,1);
  assert.deepEqual(await new Uploader(journal,{submit:async()=>{sends++;return "1";}}).flush(),{sent:0,remaining:0});assert.equal(sends,0);
});
test("a cancellation arriving during remote application keeps the revision staged",async()=>{
  const journal=await OperationJournal.load(new Storage());await journal.enqueue(op);
  const incoming=await DownloadJournal.load(new Storage()),hold=gate();let applied=0;
  const remote={...revision,file_id:"40000000-0000-4000-8000-000000000002",operation_id:"30000000-0000-4000-8000-000000000002"};
  const downloader=new Downloader(incoming,{changes:async cursor=>cursor==="0"?[remote]:[]},new CoordinatedApplier({apply:async()=>{applied++;hold.enter();await hold.waiting;}},journal));
  const receiving=downloader.drain();await hold.entered;await journal.beginCancellation(op.operationId);hold.release();
  await assert.rejects(receiving,/Cancellation recovery/);assert.equal(applied,1);assert.equal(incoming.snapshot().cursor,"0");assert.deepEqual(incoming.snapshot().inflight,remote);
  assert.equal(await journal.confirmedBase(remote.file_id),"0");assert.deepEqual(await journal.pending(),[op]);
});
