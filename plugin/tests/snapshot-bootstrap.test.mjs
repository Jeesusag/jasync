import test from "node:test";
import assert from "node:assert/strict";
import { bootstrapSnapshot,bootstrapSnapshotV2,checkSnapshotCheckpoint,checkSnapshotCheckpointV2,snapshotPending,snapshotPendingV2,snapshotInflightV2 } from "../src/snapshot-bootstrap.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { OperationJournal } from "../src/queue.ts";

const revision={cursor:"3",file_id:"40000000-0000-4000-8000-000000000001",operation_id:"30000000-0000-4000-8000-000000000001",device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class Storage{data=null;writes=0;failAt=0;async read(){return this.data;}async replace(value){if(++this.writes===this.failAt)throw new Error("disk full");this.data=value;}}
const source={snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"3",items:[revision],nextAfter:revision.file_id}};
const v2={...revision,protocol_version:2,payload_format:4};

test("snapshot anchors the applied cut and rejects a different revision after restart",async()=>{
  for(const protocol of [1,2]){
    const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage(),item=protocol===1?revision:v2;
    const journal=protocol===1?await DownloadJournal.load(incoming):await DownloadJournal.loadV2(incoming),queue=await OperationJournal.load(outgoing);
    let changed=false;const current={snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"3",items:[item],nextAfter:item.file_id},revision:async()=>changed?{...item,operation_id:crypto.randomUUID()}:item};
    const run=protocol===1?bootstrapSnapshot:bootstrapSnapshotV2;
    await run(snapshot,journal,queue,current,{apply:async()=>{}});
    const reopened=protocol===1?await DownloadJournal.load(incoming):await DownloadJournal.loadV2(incoming);
    assert.equal(reopened.confirmedAnchor().cursor,"3");changed=true;let queried=false;
    await assert.rejects(new Downloader(reopened,{revision:current.revision,changes:async()=>{queried=true;return [];}},{apply:async()=>{}}).drain(),/differs from confirmed/);
    assert.equal(queried,false);assert.equal(reopened.snapshot().cursor,"3");
  }
});
test("finished snapshot rejects a missing or different download anchor at the same cursor",async()=>{
  for(const protocol of [1,2]){
    const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage(),item=protocol===1?revision:v2;
    const journal=protocol===1?await DownloadJournal.load(incoming):await DownloadJournal.loadV2(incoming),queue=await OperationJournal.load(outgoing);
    const current={snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"3",items:[item],nextAfter:item.file_id}};
    const run=protocol===1?bootstrapSnapshot:bootstrapSnapshotV2,check=protocol===1?checkSnapshotCheckpoint:checkSnapshotCheckpointV2;
    await run(snapshot,journal,queue,current,{apply:async()=>{}});check(snapshot.data,"3",false,journal.confirmedAnchor());
    for(const anchor of [null,{cursor:"3",digest:"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}])assert.throws(()=>check(snapshot.data,"3",false,anchor),/anchor differs/);
    const stored=JSON.parse(incoming.data);delete stored.anchor;incoming.data=JSON.stringify(stored);
    const reopened=protocol===1?await DownloadJournal.load(incoming):await DownloadJournal.loadV2(incoming);
    await assert.rejects(run(snapshot,reopened,queue,current,{apply:async()=>{throw new Error("unexpected");}}),/anchor differs/);
    assert.equal(reopened.snapshot().cursor,"3");
  }
});
test("snapshot does not confirm a cut revision omitted from the inventory",async()=>{
  const snapshot=new Storage(),journal=await DownloadJournal.load(new Storage()),queue=await OperationJournal.load(new Storage()),item={...revision,cursor:"2"};
  const incomplete={snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"3",items:[item],nextAfter:item.file_id}};
  await assert.rejects(bootstrapSnapshot(snapshot,journal,queue,incomplete,{apply:async()=>{}}),/cut revision missing/);
  assert.equal(journal.snapshot().cursor,"0");assert.equal(snapshotPending(snapshot.data),true);
});
test("snapshot retains its staged item if the server changes after application",async()=>{
  const snapshot=new Storage(),journal=await DownloadJournal.load(new Storage()),queue=await OperationJournal.load(new Storage());let changed=false,applications=0;
  const current={...source,revision:async()=>changed?{...revision,operation_id:crypto.randomUUID()}:revision};
  await assert.rejects(bootstrapSnapshot(snapshot,journal,queue,current,{apply:async()=>{applications++;changed=true;}}),/differs from staged snapshot/);
  assert.equal(journal.snapshot().cursor,"0");assert.deepEqual(JSON.parse(snapshot.data).inflight,revision);
  changed=false;await bootstrapSnapshot(snapshot,journal,queue,current,{apply:async()=>{applications++;}});
  assert.equal(journal.confirmedAnchor().cursor,"3");assert.equal(applications,2);
});

test("snapshot retains a staged item when the server returns different bytes",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();let changed=true,applied=0;
  const current={...source,revision:async()=>changed?{...revision,ciphertext:"AQAAAAAAAAAAAAAAAAAAAA=="}:revision,vaultCursor:async()=>"3"};
  const journal=await DownloadJournal.load(incoming),queue=await OperationJournal.load(outgoing);
  await assert.rejects(bootstrapSnapshot(snapshot,journal,queue,current,{apply:async()=>{applied++;}}),/differs from staged snapshot/);
  assert.equal(applied,0);assert.deepEqual(JSON.parse(snapshot.data).inflight,revision);assert.equal(journal.snapshot().cursor,"0");
  changed=false;await bootstrapSnapshot(snapshot,journal,queue,current,{apply:async()=>{applied++;}});assert.equal(applied,1);assert.equal(journal.snapshot().cursor,"3");
});
test("snapshot retains a non-cut page when history changes during application",async()=>{
  for(const protocol of [1,2])for(const compact of [false,true]){
    const snapshot=new Storage(),journal=protocol===1?await DownloadJournal.load(new Storage()):await DownloadJournal.loadV2(new Storage()),queue=await OperationJournal.load(new Storage());
    const first={...(protocol===1?revision:v2),cursor:"2"},last={...(protocol===1?revision:v2),file_id:"40000000-0000-4000-8000-000000000002",operation_id:"30000000-0000-4000-8000-000000000002"};
    let changed=false,applications=0;const run=protocol===1?bootstrapSnapshot:bootstrapSnapshotV2;
    const current={snapshot:async(cut,after)=>after===last.file_id?{cut,items:[],nextAfter:""}:after?{cut,items:[{...last}],nextAfter:last.file_id}:{cut:"3",items:[{...first}],nextAfter:first.file_id},revision:async cursor=>{const item=cursor==="2"?first:last;return changed && cursor==="2"?{...item,operation_id:crypto.randomUUID()}:item;}};
    if(compact)current.verifyRevision=async item=>{if(JSON.stringify(await current.revision(item.cursor))!==JSON.stringify(item))throw new Error("differs from staged snapshot");item.operation_id=crypto.randomUUID();};
    await assert.rejects(run(snapshot,journal,queue,current,{apply:async item=>{applications++;item.file_id=crypto.randomUUID();changed=true;}}),/differs from staged snapshot/);
    assert.equal(journal.snapshot().cursor,"0");assert.deepEqual(JSON.parse(snapshot.data).inflight,first);assert.equal(await queue.confirmedBase(first.file_id),"0");
    changed=false;await run(snapshot,journal,queue,current,{apply:async()=>{applications++;}});
    assert.equal(journal.snapshot().cursor,"3");assert.equal(applications,3);
  }
});
test("snapshot does not advance its cut after a server rollback",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();let currentCut="2",applied=0;
  const current={...source,revision:async()=>revision,vaultCursor:async()=>currentCut};
  const journal=await DownloadJournal.load(incoming),queue=await OperationJournal.load(outgoing);
  await assert.rejects(bootstrapSnapshot(snapshot,journal,queue,current,{apply:async()=>{applied++;}}),/behind snapshot/);
  assert.equal(journal.snapshot().cursor,"0");assert.equal(snapshotPending(snapshot.data),true);assert.equal(applied,1);
  currentCut="3";await bootstrapSnapshot(snapshot,journal,queue,current,{apply:async()=>{applied++;}});assert.equal(applied,1);assert.equal(journal.snapshot().cursor,"3");
});
test("snapshot final checkpoint remains pending if server rolls back after cursor commit",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();snapshot.failAt=4;let currentCut="3",applied=0;
  const current={...source,revision:async()=>revision,vaultCursor:async()=>currentCut},queue=await OperationJournal.load(outgoing);
  await assert.rejects(bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),queue,current,{apply:async()=>{applied++;}}),/disk full/);
  assert.equal((await DownloadJournal.load(incoming)).snapshot().cursor,"3");snapshot.failAt=0;currentCut="2";
  await assert.rejects(bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),queue,current,{apply:async()=>{applied++;}}),/behind snapshot/);
  assert.equal(snapshotPending(snapshot.data),true);assert.equal(applied,1);
  currentCut="3";await bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),queue,current,{apply:async()=>{applied++;}});
  assert.equal(applied,1);assert.equal(snapshotPending(snapshot.data),false);
});
test("v2 snapshot retains its item when compact verification fails",async()=>{
  const snapshot=new Storage(),journal=await DownloadJournal.loadV2(new Storage()),queue=await OperationJournal.load(new Storage());let applied=0;
  const current={snapshot:async()=>({cut:"3",items:[v2],nextAfter:v2.file_id}),verifyRevision:async()=>{throw new Error("different digest");}};
  await assert.rejects(bootstrapSnapshotV2(snapshot,journal,queue,current,{apply:async()=>{applied++;}}),/different digest/);
  assert.equal(applied,0);assert.deepEqual(snapshotInflightV2(snapshot.data),v2);assert.equal(journal.snapshot().cursor,"0");
});

test("v2 snapshot retains its staged revision and rejects older readers",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();snapshot.failAt=2;
  const sourceV2={snapshot:async(cut,after)=>after?{cut,items:[],nextAfter:""}:{cut:"3",items:[v2],nextAfter:v2.file_id}};
  let applications=0;const applier={apply:async item=>{assert.deepEqual(item,v2);applications++;}};
  await assert.rejects(bootstrapSnapshotV2(snapshot,await DownloadJournal.loadV2(incoming),await OperationJournal.load(outgoing),sourceV2,applier),/disk full/);
  assert.equal(JSON.parse(snapshot.data).protocol,2);assert.throws(()=>snapshotPending(snapshot.data),/Invalid snapshot journal/);
  assert.deepEqual(snapshotInflightV2(snapshot.data),v2);assert.equal((await DownloadJournal.loadV2(incoming)).snapshot().cursor,"0");
  snapshot.failAt=0;await bootstrapSnapshotV2(snapshot,await DownloadJournal.loadV2(incoming),await OperationJournal.load(outgoing),sourceV2,applier);
  assert.equal(applications,2);assert.equal(snapshotPendingV2(snapshot.data),false);assert.equal((await DownloadJournal.loadV2(incoming)).snapshot().cursor,"3");
  const anchored=(await DownloadJournal.loadV2(incoming)).confirmedAnchor();
  assert.throws(()=>checkSnapshotCheckpointV2(snapshot.data,"2",false,anchored),/rolled back/);checkSnapshotCheckpointV2(snapshot.data,"3",false,anchored);
  await assert.rejects(bootstrapSnapshotV2(snapshot,await DownloadJournal.loadV2(new Storage()),await OperationJournal.load(outgoing),sourceV2,applier),/rolled back/);
});

test("v2 snapshot migrates an unfinished legacy checkpoint without losing its item",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();
  snapshot.data=JSON.stringify({version:1,cut:"3",after:"",inflight:revision,done:false,finished:false});
  const journal=await DownloadJournal.loadV2(incoming);let calls=0;
  await assert.rejects(bootstrapSnapshotV2(snapshot,journal,await OperationJournal.load(outgoing),source,{apply:async item=>{assert.deepEqual(item,revision);calls++;throw new Error("retry");}}),/retry/);
  assert.equal(JSON.parse(snapshot.data).protocol,2);assert.deepEqual(snapshotInflightV2(snapshot.data),revision);
  await bootstrapSnapshotV2(snapshot,await DownloadJournal.loadV2(incoming),await OperationJournal.load(outgoing),source,{apply:async item=>{assert.deepEqual(item,revision);calls++;}});
  assert.equal(calls,2);assert.equal((await DownloadJournal.loadV2(incoming)).snapshot().cursor,"3");
});

test("snapshot refuses a mismatched download protocol before querying",async()=>{
  const snapshot=new Storage(),outgoing=await OperationJournal.load(new Storage()),legacy=await DownloadJournal.load(new Storage());let called=false;
  await assert.rejects(bootstrapSnapshotV2(snapshot,legacy,outgoing,{snapshot:async()=>{called=true;return {cut:"0",items:[],nextAfter:""};}},{apply:async()=>{}}),/protocol differs/);
  assert.equal(called,false);assert.equal(snapshot.data,null);
});

test("snapshot resumes after the cursor commits but the final checkpoint fails",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();snapshot.failAt=4;
  let applications=0;const applier={apply:async()=>{applications++;}};
  await assert.rejects(bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),source,applier),/disk full/);
  assert.equal((await DownloadJournal.load(incoming)).snapshot().cursor,"3");assert.equal(snapshotPending(snapshot.data),true);
  snapshot.failAt=0;await bootstrapSnapshot(snapshot,await DownloadJournal.load(incoming),await OperationJournal.load(outgoing),source,applier);
  assert.equal(applications,1);assert.equal(snapshotPending(snapshot.data),false);
  const anchored=(await DownloadJournal.load(incoming)).confirmedAnchor();
  assert.throws(()=>checkSnapshotCheckpoint(snapshot.data,"0",true,anchored),/missing or rolled back/);
  assert.throws(()=>checkSnapshotCheckpoint(snapshot.data,"2",false,anchored),/missing or rolled back/);
  checkSnapshotCheckpoint(snapshot.data,"3",false,anchored);
});

test("snapshot rejects corrupted state and invalid initial pages without advancing",async()=>{
  const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage(),download=await DownloadJournal.load(incoming),journal=await OperationJournal.load(outgoing);
  await assert.rejects(bootstrapSnapshot(snapshot,download,journal,{snapshot:async()=>({cut:"3",items:[],nextAfter:""})},{apply:async()=>{}}),/Invalid snapshot page/);
  assert.equal(download.snapshot().cursor,"0");assert.equal(snapshot.data,null);
  snapshot.data=JSON.stringify({version:1,cut:"3",after:"",inflight:revision,done:true,finished:false});
  assert.throws(()=>snapshotPending(snapshot.data),/Invalid snapshot journal/);
});
test("snapshot rejects impossible empty checkpoints without advancing either journal",async()=>{
  for(const [version,protocol] of [[1,undefined],[2,2]])for(const invalid of [
    {cut:"3",after:"",inflight:null,done:true,finished:false},
    {cut:"3",after:"",inflight:null,done:false,finished:false},
    {cut:"0",after:revision.file_id,inflight:null,done:true,finished:false},
    {cut:"0",after:"",inflight:null,done:false,finished:false},
  ]){
    const snapshot=new Storage(),incoming=new Storage(),outgoing=new Storage();
    snapshot.data=JSON.stringify({version,...(protocol?{protocol}:{}),...invalid});const before=snapshot.data;
    const download=protocol?await DownloadJournal.loadV2(incoming):await DownloadJournal.load(incoming),queue=await OperationJournal.load(outgoing);let applied=0;
    const run=protocol?bootstrapSnapshotV2:bootstrapSnapshot;
    await assert.rejects(run(snapshot,download,queue,source,{apply:async()=>{applied++;}}),/Invalid snapshot journal/);
    assert.equal(snapshot.data,before);assert.equal(download.snapshot().cursor,"0");assert.deepEqual(await queue.pending(),[]);assert.equal(applied,0);
  }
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
  assert.equal(snapshotPending(snapshot.data),false);checkSnapshotCheckpoint(snapshot.data,"0",false,null);
  assert.throws(()=>checkSnapshotCheckpoint(snapshot.data,"0",true,null),/missing or rolled back/);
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
