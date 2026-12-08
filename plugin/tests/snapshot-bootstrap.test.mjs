import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapSnapshot,checkSnapshotCheckpoint,snapshotPending } from "../src/snapshot-bootstrap.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { OperationJournal } from "../src/queue.ts";

const revision={cursor:"3",file_id:"40000000-0000-4000-8000-000000000001",operation_id:"30000000-0000-4000-8000-000000000001",device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class Storage{data=null;writes=0;failAt=0;async read(){return this.data;}async replace(value){if(++this.writes===this.failAt)throw new Error("disk full");this.data=value;}}
const source={snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"3",items:[revision],nextAfter:revision.file_id}};

test("snapshot resumes after the cursor commits but the final checkpoint fails",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();snapshot.failAt=4;
  let applications=0;const applier={apply:async()=>{applications++;}};
  await assert.rejects(bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),source,applier),/disk full/);
  assert.equal((await DownloadJournal.load(incoming)).snapshot().cursor,"3");assert.equal(snapshotPending(snapshot.data),true);
  snapshot.failAt=0;await bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),source,applier);
  assert.equal(applications,1);assert.equal(snapshotPending(snapshot.data),false);
  assert.throws(()=>checkSnapshotCheckpoint(snapshot.data,"0",true),/missing or rolled back/);
  assert.throws(()=>checkSnapshotCheckpoint(snapshot.data,"2",false),/missing or rolled back/);
  checkSnapshotCheckpoint(snapshot.data,"3",false);
});

test("snapshot rejects corrupted state and invalid initial pages without advancing",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage(),download=await DownloadJournal.load(incoming),journal=await OperationJournal.load(outgoing);
  await assert.rejects(bootstrapSnapshot(snapshot,download,journal,{snapshot:async()=>({cut:"3",items:[],nextAfter:""})},{apply:async()=>{}}),/Invalid snapshot page/);
  assert.equal(download.snapshot().cursor,"0");assert.equal(snapshot.data,null);
  snapshot.data=JSON.stringify({version:1,cut:"3",after:"",inflight:revision,done:true,finished:false});
  assert.throws(()=>snapshotPending(snapshot.data),/Invalid snapshot journal/);
});
test("snapshot journal rejects duplicate nested revision fields",()=>{
  const raw=JSON.stringify({version:1,cut:"3",after:"",inflight:revision,done:false,finished:false}).replace('"cursor":"3"','"cursor":"2","cursor":"3"');
  assert.throws(()=>snapshotPending(raw),/Duplicate JSON field/);
});

test("an empty snapshot completes after interrupted final checkpoint",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();snapshot.failAt=2;
  const empty={snapshot:async()=>({cut:"0",items:[],nextAfter:""})};
  await assert.rejects(bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),empty,{apply:async()=>{throw new Error("unexpected");}}),/disk full/);
  assert.equal(snapshotPending(snapshot.data),true);snapshot.failAt=0;
  await bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),empty,{apply:async()=>{throw new Error("unexpected");}});
  assert.equal(snapshotPending(snapshot.data),false);checkSnapshotCheckpoint(snapshot.data,"0",false);
  assert.throws(()=>checkSnapshotCheckpoint(snapshot.data,"0",true),/missing or rolled back/);
});

test("snapshot owns the download journal until it finishes, including errors",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();
  const download=await DownloadJournal.load(incoming),journal=await OperationJournal.load(outgoing);
  let unblock,started;
  const waiting=new Promise(resolve=>{unblock=resolve;}),entered=new Promise(resolve=>{started=resolve;});
  const heldSource={snapshot:async()=>{started();await waiting;throw new Error("offline");}};
  const run=bootstrapSnapshot(snapshot,download,journal,heldSource,{apply:async()=>{}});
  await entered;
  let queried=false;
  const downloader=new Downloader(download,{changes:async()=>{queried=true;return [];}},{apply:async()=>{}});
  await assert.rejects(downloader.drain(),/already in use/);
  await assert.rejects(bootstrapSnapshot(snapshot,download,journal,source,{apply:async()=>{}}),/already in use/);
  assert.equal(queried,false);assert.equal(download.snapshot().cursor,"0");
  unblock();await assert.rejects(run,/offline/);
  assert.equal(await downloader.drain(),0);assert.equal(queried,true);
});

test("snapshot cannot start while incremental download owns the journal",async()=>{
  const snapshot=new Storage(),download=await DownloadJournal.load(new Storage()),journal=await OperationJournal.load(new Storage());
  let unblock,started;
  const waiting=new Promise(resolve=>{unblock=resolve;}),entered=new Promise(resolve=>{started=resolve;});
  const downloader=new Downloader(download,{changes:async()=>{started();await waiting;return [];}},{apply:async()=>{}});
  const run=downloader.drain();await entered;
  await assert.rejects(bootstrapSnapshot(snapshot,download,journal,source,{apply:async()=>{}}),/already in use/);
  assert.equal(snapshot.data,null);unblock();assert.equal(await run,0);
});
