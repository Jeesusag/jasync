import test from "node:test";
import assert from "node:assert/strict";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { ObservedPathWorker } from "../src/observed-path-worker.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage();return {storage,open:action=>new ObservedPathWorker(new ObservedPathJournal(storage,key,vault,device),action)};}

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
