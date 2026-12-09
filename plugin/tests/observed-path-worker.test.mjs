import test from "node:test";
import assert from "node:assert/strict";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { ObservedPathWorker } from "../src/observed-path-worker.ts";
import { recordObservedMove,recordObservedDelete,recordObservedFolderChange } from "../src/local-path-operation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage();return {storage,open:(action,guard)=>new ObservedPathWorker(new ObservedPathJournal(storage,key,vault,device),action,guard)};}

test("only one processing attempt runs while concurrent events remain ordered",async()=>{
  const s=await setup();let release,started,calls=0;
  const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;});
  const worker=s.open(async()=>{calls++;started();await gate;return "recorded";});
  await worker.record({type:"delete",path:"one.md"});const first=worker.process(),same=worker.process();await entered;
  await worker.record({type:"delete",path:"two.md"});release();
  assert.equal(await first,"recorded");assert.equal(await same,"recorded");assert.equal(calls,1);
  assert.deepEqual((await worker.snapshot()).events.map(item=>item.event.path),["two.md"]);
});

test("failure or interruption after applying retains the durable head for replay",async()=>{
  const s=await setup(),worker=s.open(async()=>{s.storage.fail=true;return "recorded";});
  await worker.record({type:"move",from:"a.md",to:"b.md"});await assert.rejects(worker.process(),/disk full/);s.storage.fail=false;
  const recovered=s.open(async()=>"deferred");assert.equal((await recovered.snapshot()).events.length,1);
  assert.equal(await recovered.process(),"deferred");assert.equal((await recovered.snapshot()).events[0].event.deferred,true);
  const reopened=s.open(async()=>"untracked");assert.equal(await reopened.process(),"untracked");assert.equal((await reopened.snapshot()).events.length,0);
});

test("review and unexpected action errors never advance the durable head",async()=>{
  const s=await setup(),worker=s.open(async()=>"review");await worker.record({type:"delete",path:"one.md"});
  assert.equal(await worker.process(),"review");assert.equal((await worker.snapshot()).events.length,1);
  const broken=s.open(async()=>{throw new Error("cannot verify");});await assert.rejects(broken.process(),/cannot verify/);
  assert.equal((await s.open(async()=>"recorded").snapshot()).events.length,1);
});

test("session invalidation during catalog inspection preserves every kind of observed event",async()=>{
  const cases=[{type:"move",from:"old.md",to:"new.md"},{type:"delete",path:"old.md"},
    {type:"folder-move",from:"old",to:"new"},{type:"folder-delete",path:"old"}];
  for(const event of cases){
    const s=await setup(),key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);let active=true;
    let interrupt=true;
    const options={vaultId:vault,deviceId:device,configDir:".obsidian",isActive:()=>active,deviceKey:async()=>key,
      storage:prefix=>({read:async()=>{if(interrupt && prefix.startsWith("cat-"))active=false;return null;},replace:async()=>{throw new Error("unexpected write");}})};
    const worker=s.open(item=>item.type==="move"?recordObservedMove(options,item.from,item.to):item.type==="delete"?recordObservedDelete(options,item.path):recordObservedFolderChange(options,item));
    await worker.record(event);await assert.rejects(worker.process(),/Sync session closed/);
    assert.deepEqual((await worker.snapshot()).events.map(item=>item.event),[event]);
    active=true;interrupt=false;assert.equal(await worker.process(),"untracked");assert.equal((await worker.snapshot()).events.length,0);
  }
});

test("a change during journal reread prevents committing a stale processing result",async()=>{
  for(const result of ["untracked","recorded","deferred"]){
    const s=await setup();let generation=0,reads=0;
    const worker=s.open(async()=>result,()=>{const captured=generation;return ()=>{if(generation!==captured)throw new Error("session changed");};});
    const event={type:"delete",path:"first.md"};await worker.record(event);
    const read=s.storage.read.bind(s.storage);s.storage.read=async()=>{const value=await read();if(++reads===2)generation++;return value;};
    await assert.rejects(worker.process(),/session changed/);
    assert.deepEqual((await worker.snapshot()).events.map(item=>item.event),[event]);
    s.storage.read=read;assert.equal(await worker.process(),result);
    const remaining=(await worker.snapshot()).events;
    if(result==="deferred")assert.equal(remaining[0].event.deferred,true);else assert.equal(remaining.length,0);
  }
});
test("a change during journal replacement restores the original event for replay",async()=>{
  for(const result of ["untracked","recorded","deferred"]){
    const s=await setup();let generation=0,interrupt=true;
    const worker=s.open(async()=>result,()=>{const captured=generation;return ()=>{if(generation!==captured)throw new Error("session changed");};});
    const event={type:"delete",path:"synthetic.md"};await worker.record(event);
    const replace=s.storage.replace.bind(s.storage);s.storage.replace=async value=>{await replace(value);if(interrupt){interrupt=false;generation++;}};
    await assert.rejects(worker.process(),/session changed/);
    assert.deepEqual((await s.open(async()=>result).snapshot()).events.map(item=>item.event),[event]);
    assert.equal(await worker.process(),result);
    const remaining=(await worker.snapshot()).events;
    if(result==="deferred")assert.equal(remaining[0].event.deferred,true);else assert.equal(remaining.length,0);
  }
});
