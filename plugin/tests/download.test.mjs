import test from "node:test";
import assert from "node:assert/strict";
import { DownloadJournal,Downloader,assertRemoteCutNotBehind,verifyStagedRevision,verifyConfirmedRevision } from "../src/download.ts";

const revision={cursor:"1",file_id:"40000000-0000-4000-8000-000000000001",operation_id:"30000000-0000-4000-8000-000000000001",device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class Storage {data=null; writes=0; failAt=0;async read(){return this.data;}async replace(value){this.writes++;if(this.writes===this.failAt)throw new Error("disk full");this.data=value;}}
const source={changes:async cursor=>cursor==="0"?[revision]:[]};
const v2={...revision,protocol_version:2,payload_format:4};

test("application uses the durable revision even if the source mutates its returned object",async()=>{
  const storage=new Storage(),journal=await DownloadJournal.load(storage),returned={...revision};let applied;
  const remote={changes:async cursor=>cursor==="0"?[returned]:[],revision:async()=>({...revision}),verifyRevision:async item=>{
    assert.deepEqual(item,revision);returned.operation_id="30000000-0000-4000-8000-000000000002";
  }};
  assert.equal(await new Downloader(journal,remote,{apply:async item=>{applied={...item};}}).drain(),1);
  assert.deepEqual(applied,revision);assert.equal(journal.snapshot().cursor,"1");
});

test("confirmed revision anchor survives restart and rejects a divergent server",async()=>{
  for(const protocol of [1,2]){
    const storage=new Storage(),journal=protocol===1?await DownloadJournal.load(storage):await DownloadJournal.loadV2(storage),item=protocol===1?revision:v2;
    await journal.stage(item);await journal.commit("1");
    const reopened=protocol===1?await DownloadJournal.load(storage):await DownloadJournal.loadV2(storage);
    assert.equal(reopened.confirmedAnchor().cursor,"1");
    await verifyConfirmedRevision(reopened,{revision:async()=>item});
    let requested=false;
    await assert.rejects(new Downloader(reopened,{revision:async()=>({...item,operation_id:crypto.randomUUID()}),changes:async()=>{requested=true;return [];}},{apply:async()=>{throw new Error("unexpected");}}).drain(),/differs from confirmed/);
    assert.equal(requested,false);assert.equal(reopened.snapshot().cursor,"1");
    const saved=storage.data;storage.data=JSON.stringify({...JSON.parse(saved),anchor:"invalid"});
    await assert.rejects(protocol===1?DownloadJournal.load(storage):DownloadJournal.loadV2(storage),/Invalid download journal/);storage.data=saved;
  }
});

test("a server cut cannot precede committed or staged download progress",async()=>{
  const storage=new Storage(),journal=await DownloadJournal.load(storage);
  assert.doesNotThrow(()=>assertRemoteCutNotBehind(journal,"0"));
  await journal.stage(revision);assert.throws(()=>assertRemoteCutNotBehind(journal,"0"),/behind/);
  assert.doesNotThrow(()=>assertRemoteCutNotBehind(journal,"1"));
  await journal.commit("1");assert.throws(()=>assertRemoteCutNotBehind(journal,"0"),/behind/);
  assert.throws(()=>assertRemoteCutNotBehind(journal,"01"),/Invalid remote cursor/);
  assert.doesNotThrow(()=>assertRemoteCutNotBehind(journal,"2"));
});
test("a changed staged revision blocks application and remains available for recovery",async()=>{
  const storage=new Storage(),journal=await DownloadJournal.load(storage);let altered=true,applied=0;
  const remote={changes:async cursor=>cursor==="0"?[revision]:[],revision:async()=>altered?{...revision,ciphertext:"AQAAAAAAAAAAAAAAAAAAAA=="}:revision};
  await assert.rejects(new Downloader(journal,remote,{apply:async()=>{applied++;}}).drain(),/differs from staged/);
  assert.equal(applied,0);assert.deepEqual((await DownloadJournal.load(storage)).snapshot().inflight,revision);
  await assert.rejects(verifyStagedRevision(journal,{revision:async()=>({...revision,device_id:"20000000-0000-4000-8000-000000000002"})}),/differs from staged/);
  altered=false;assert.equal(await new Downloader(journal,remote,{apply:async()=>{applied++;}}).drain(),1);assert.equal(applied,1);assert.equal(journal.snapshot().cursor,"1");
});
test("v2 staged revision verification rejects a changed authenticated format",async()=>{
  const journal=await DownloadJournal.loadV2(new Storage());await journal.stage(v2);
  await assert.rejects(verifyStagedRevision(journal,{revision:async()=>({...v2,payload_format:3})}),/differs from staged/);
  assert.deepEqual(journal.snapshot().inflight,v2);
});

test("history changes during application leave the old cursor and staged revision recoverable",async()=>{
  for(const protocol of [1,2])for(const changed of ["confirmed","staged"])for(const compact of [false,true]){
    const storage=new Storage(),journal=protocol===1?await DownloadJournal.load(storage):await DownloadJournal.loadV2(storage);
    const first=protocol===1?revision:v2,second={...first,cursor:"2",base_revision:"1",operation_id:"30000000-0000-4000-8000-000000000002"};
    await journal.stage(first);await journal.commit("1");let divergent=false,applied=0;
    const remote={changes:async cursor=>cursor==="1"?[second]:[],revision:async cursor=>{
      const item=cursor==="1"?first:second;
      return divergent && ((changed==="confirmed" && cursor==="1") || (changed==="staged" && cursor==="2"))?{...item,operation_id:crypto.randomUUID()}:item;
    }};
    if(compact)remote.verifyRevision=async item=>{if(JSON.stringify(await remote.revision(item.cursor))!==JSON.stringify(item))throw new Error(`differs from ${item.cursor==="1"?"confirmed":"staged"}`);};
    await assert.rejects(new Downloader(journal,remote,{apply:async()=>{applied++;divergent=true;}}).drain(),/differs from (confirmed|staged)/);
    const reopened=protocol===1?await DownloadJournal.load(storage):await DownloadJournal.loadV2(storage);
    assert.equal(reopened.snapshot().cursor,"1");assert.deepEqual(reopened.snapshot().inflight,second);
    divergent=false;assert.equal(await new Downloader(reopened,remote,{apply:async()=>{applied++;}}).drain(),1);
    assert.equal(reopened.snapshot().cursor,"2");assert.equal(applied,2);
  }
});

test("one verified confirmed revision is reused with compact checks through a batch",async()=>{
  const storage=new Storage(),journal=await DownloadJournal.load(storage);
  const first=revision,second={...first,cursor:"2",base_revision:"1",operation_id:"30000000-0000-4000-8000-000000000002"},third={...second,cursor:"3",base_revision:"2",operation_id:"30000000-0000-4000-8000-000000000003"};
  await journal.stage(first);await journal.commit("1");const all=new Map([first,second,third].map(item=>[item.cursor,item])),full=[],compact=[];
  const remote={revision:async cursor=>{full.push(cursor);return all.get(cursor);},changes:async cursor=>cursor==="1"?[{...second}]:cursor==="2"?[{...third}]:[],verifyRevision:async item=>{compact.push(item.cursor);assert.deepEqual(item,all.get(item.cursor));}};
  assert.equal(await new Downloader(journal,remote,{apply:async item=>{item.operation_id=crypto.randomUUID();}}).drain(),2);
  assert.deepEqual(full,["1"]);assert.deepEqual(compact,["2","1","2","3","2","3"]);assert.equal(journal.snapshot().cursor,"3");
});

test("v2 download journal fences downgrade and retries staged work after a crash",async()=>{
  const storage=new Storage(),journal=await DownloadJournal.loadV2(storage);
  assert.equal(JSON.parse(storage.data).protocol,2);
  await assert.rejects(DownloadJournal.load(storage),/Invalid download journal/);
  let calls=0;const applier={apply:async item=>{assert.deepEqual(item,v2);calls++;}};
  storage.failAt=3;
  await assert.rejects(new Downloader(journal,{changes:async cursor=>cursor==="0"?[v2]:[]},applier).drain(),/disk full/);
  storage.failAt=0;
  const reopened=await DownloadJournal.loadV2(storage);assert.equal(reopened.snapshot().cursor,"0");assert.deepEqual(reopened.snapshot().inflight,v2);
  assert.equal(await new Downloader(reopened,{changes:async()=>[]},applier).drain(),1);
  assert.equal(calls,2);assert.equal(reopened.snapshot().cursor,"1");await assert.rejects(DownloadJournal.load(storage));
});

test("v2 journal migration preserves legacy inflight data and fails safely",async()=>{
  const storage=new Storage();storage.data=JSON.stringify({version:1,cursor:"0",inflight:revision});const original=storage.data;
  storage.failAt=1;await assert.rejects(DownloadJournal.loadV2(storage),/disk full/);assert.equal(storage.data,original);
  storage.failAt=0;const migrated=await DownloadJournal.loadV2(storage);assert.deepEqual(migrated.snapshot().inflight,revision);
  assert.equal(JSON.parse(storage.data).protocol,2);await assert.rejects(DownloadJournal.load(storage));
  const invalid=new Storage();invalid.data=JSON.stringify({version:1,cursor:"0",inflight:v2});await assert.rejects(DownloadJournal.loadV2(invalid));
});
test("initial inventory obligation survives restarts and failed writes",async()=>{
  const storage=new Storage(),journal=await DownloadJournal.loadV2(storage);assert.equal(journal.requiresInitialInventory(),true);
  let reopened=await DownloadJournal.loadV2(storage);assert.equal(reopened.requiresInitialInventory(),true);
  storage.failAt=storage.writes+1;await assert.rejects(reopened.completeInitialInventory(),/disk full/);storage.failAt=0;
  reopened=await DownloadJournal.loadV2(storage);assert.equal(reopened.requiresInitialInventory(),true);
  await reopened.completeInitialInventory();assert.equal((await DownloadJournal.loadV2(storage)).requiresInitialInventory(),false);
  const old=new Storage();old.data=JSON.stringify({version:2,protocol:2,cursor:"0",inflight:null});
  assert.equal((await DownloadJournal.loadV2(old)).requiresInitialInventory(),true);assert.equal(JSON.parse(old.data).initial_inventory_pending,true);
  const corrupt=new Storage();corrupt.data=JSON.stringify({version:2,protocol:2,cursor:"0",inflight:null,initial_inventory_pending:null});await assert.rejects(DownloadJournal.loadV2(corrupt));
});

test("legacy downloader refuses a v2 revision before applying it",async()=>{
  const storage=new Storage(),journal=await DownloadJournal.load(storage);let applied=false;
  await assert.rejects(new Downloader(journal,{changes:async()=>[v2]},{apply:async()=>{applied=true;}}).drain(),/Invalid or out-of-order/);
  assert.equal(applied,false);assert.equal(storage.data,null);assert.equal(journal.snapshot().cursor,"0");
});

test("failed application leaves the staged change and cursor intact",async()=>{
  const storage=new Storage(), journal=await DownloadJournal.load(storage);
  await assert.rejects(new Downloader(journal,source,{apply:async()=>{throw new Error("local conflict");}}).drain());
  let reopened=await DownloadJournal.load(storage); assert.equal(reopened.snapshot().cursor,"0");assert.deepEqual(reopened.snapshot().inflight,revision);
  let applied=0;assert.equal(await new Downloader(reopened,source,{apply:async()=>{applied++;}}).drain(),1);
  reopened=await DownloadJournal.load(storage);assert.equal(reopened.snapshot().cursor,"1");assert.equal(reopened.snapshot().inflight,null);assert.equal(applied,1);
});
test("a crash after applying but before cursor commit retries staged work",async()=>{
  const storage=new Storage();storage.failAt=2;let applied=false,calls=0;
  const applier={apply:async()=>{calls++;if(!applied)applied=true;}};
  const journal=await DownloadJournal.load(storage);await assert.rejects(new Downloader(journal,source,applier).drain());
  const reopened=await DownloadJournal.load(storage);assert.equal(reopened.snapshot().cursor,"0");
  storage.failAt=0;assert.equal(await new Downloader(reopened,source,applier).drain(),1);assert.equal(calls,2);assert.equal(reopened.snapshot().cursor,"1");
});
test("gaps and tampered journals never advance the cursor",async()=>{
  const storage=new Storage(), journal=await DownloadJournal.load(storage);
  await assert.rejects(new Downloader(journal,{changes:async()=>[{...revision,cursor:"2"}]},{apply:async()=>{throw new Error("must not run");}}).drain());
  assert.equal(journal.snapshot().cursor,"0");assert.equal(storage.data,null);
  storage.data=JSON.stringify({version:1,cursor:"0",inflight:{...revision,cursor:"2"}});await assert.rejects(DownloadJournal.load(storage));
});
test("download journal rejects duplicate cursor fields even when nested",async()=>{
  const storage=new Storage();
  for(const raw of ['{"version":1,"cursor":"0","cur\\u0073or":"1","inflight":null}',JSON.stringify({version:1,cursor:"0",inflight:revision}).replace('"cursor":"1"','"cursor":"2","cursor":"1"')]){
    storage.data=raw;await assert.rejects(DownloadJournal.load(storage),/Duplicate JSON field/);assert.equal(storage.data,raw);
  }
});
test("separate downloaders cannot use one journal simultaneously",async()=>{
  const storage=new Storage(), journal=await DownloadJournal.load(storage);let release;
  const gate=new Promise(resolve=>{release=resolve;});const applier={apply:async()=>gate};
  const first=new Downloader(journal,source,applier).drain();
  await assert.rejects(new Downloader(journal,source,applier).drain(),/already in use/);
  release();assert.equal(await first,1);
});
