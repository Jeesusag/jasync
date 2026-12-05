import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapSnapshot,checkSnapshotCheckpoint,snapshotPending } from "../src/snapshot-bootstrap.ts";
import { DownloadJournal } from "../src/download.ts";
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

test("an empty snapshot completes after interrupted final checkpoint",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();snapshot.failAt=2;
  const empty={snapshot:async()=>({cut:"0",items:[],nextAfter:""})};
  await assert.rejects(bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),empty,{apply:async()=>{throw new Error("unexpected");}}),/disk full/);
  assert.equal(snapshotPending(snapshot.data),true);snapshot.failAt=0;
  await bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),empty,{apply:async()=>{throw new Error("unexpected");}});
  assert.equal(snapshotPending(snapshot.data),false);checkSnapshotCheckpoint(snapshot.data,"0",false);
  assert.throws(()=>checkSnapshotCheckpoint(snapshot.data,"0",true),/missing or rolled back/);
});
