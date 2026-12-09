import test from "node:test";
import assert from "node:assert/strict";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { encodeBase64 } from "../src/base64.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage();return {key,storage,open:()=>new ObservedPathJournal(storage,key,vault,device)};}

test("encrypted observed paths retain order and exact head across reconstruction",async()=>{
  const s=await setup(),journal=s.open(),move={type:"move",from:"private-old.md",to:"private-new.md"},deleted={type:"delete",path:"private-deleted.md"};
  assert.equal(await journal.append(move),true);assert.equal(await journal.append(deleted),true);
  assert.ok(!s.storage.data.includes("private-old.md"));assert.ok(!s.storage.data.includes("private-new.md"));
  let reopened=s.open(),state=await reopened.snapshot();assert.deepEqual(state.events.map(item=>item.event),[move,deleted]);
  await assert.rejects(reopened.removeHead(state.events[1].id),/head changed/);
  await reopened.markDeferred(state.events[0].id);reopened=s.open();state=await reopened.snapshot();assert.equal(state.events[0].event.deferred,true);
  await reopened.removeHead(state.events[0].id);assert.deepEqual((await s.open().snapshot()).events.map(item=>item.event),[deleted]);
});

test("failed journal writes retain prior durable state and require reopening",async()=>{
  const s=await setup(),journal=s.open();await journal.append({type:"delete",path:"one.md"});
  s.storage.fail=true;await assert.rejects(journal.append({type:"delete",path:"two.md"}),/disk full/);
  await assert.rejects(journal.snapshot(),/reopened/);s.storage.fail=false;
  const reopened=s.open(),state=await reopened.snapshot();assert.deepEqual(state.events.map(item=>item.event),[{type:"delete",path:"one.md"}]);
  s.storage.fail=true;await assert.rejects(reopened.removeHead(state.events[0].id),/disk full/);s.storage.fail=false;
  assert.deepEqual((await s.open().snapshot()).events.map(item=>item.event),[{type:"delete",path:"one.md"}]);
});
test("observed events retain their original paths across asynchronous storage reads",async()=>{
  for(const moment of ["before-validation","during-read"]){
    const s=await setup(),journal=s.open(),originalRead=s.storage.read.bind(s.storage);let release,started;
    const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;});
    s.storage.read=async()=>{started();await gate;return originalRead();};
    const event={type:"move",from:"old.md",to:"new.md"},pending=journal.append(event);
    if(moment==="during-read")await entered;
    event.from="other.md";event.to="different.md";
    if(moment==="before-validation")await entered;
    release();assert.equal(await pending,true);s.storage.read=originalRead;
    assert.deepEqual((await s.open().snapshot()).events.map(item=>item.event),[{type:"move",from:"old.md",to:"new.md"}]);
  }
});

test("journal rejects altered ciphertext, a different device and malformed events",async()=>{
  const s=await setup(),journal=s.open();await journal.append({type:"move",from:"one.md",to:"two.md"});
  await assert.rejects(journal.append({type:"delete",path:"bad\0path"}),/Invalid observed path event/);
  const other=new ObservedPathJournal(s.storage,s.key,vault,"20000000-0000-4000-8000-000000000002");await assert.rejects(other.snapshot());
  const envelope=JSON.parse(s.storage.data);envelope.ciphertext=(envelope.ciphertext[0]==="A"?"B":"A")+envelope.ciphertext.slice(1);s.storage.data=JSON.stringify(envelope);
  await assert.rejects(s.open().snapshot());
});
test("ambiguous encrypted event state and envelope are rejected without mutation",async()=>{
  const s=await setup(),aad=new TextEncoder().encode(JSON.stringify(["jasync-observed-paths",1,vault,device]));
  const id="30000000-0000-4000-8000-000000000001";
  const cases=['{"version":1,"overflowed":true,"overfl\\u006fwed":false,"events":[]}',`{"version":1,"overflowed":false,"events":[{"id":"${id}","event":{"type":"delete","path":"a.md","path":"b.md"}}]}`];
  for(const text of cases){
    const nonce=crypto.getRandomValues(new Uint8Array(12)),cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:aad,tagLength:128},s.key,new TextEncoder().encode(text)));
    s.storage.data=JSON.stringify({version:1,nonce:encodeBase64(nonce),ciphertext:encodeBase64(cipher)});
    const before=s.storage.data;await assert.rejects(s.open().snapshot(),/Duplicate JSON field/);assert.equal(s.storage.data,before);
  }
  s.storage.data=null;await s.open().append({type:"delete",path:"a.md"});
  const raw=s.storage.data.replace('"version":','"version":2,"ver\\u0073ion":');
  s.storage.data=raw;await assert.rejects(s.open().snapshot(),/Invalid observed path envelope/);assert.equal(s.storage.data,raw);
});

test("concurrent appends serialize and overflow is durable and fail-closed",async()=>{
  const s=await setup(),journal=s.open();
  await Promise.all(Array.from({length:1000},(_,i)=>journal.append({type:"delete",path:`synthetic-${i}.md`})));
  assert.equal(await journal.append({type:"delete",path:"overflow.md"}),false);
  let state=await s.open().snapshot();assert.equal(state.events.length,1000);assert.equal(state.overflowed,true);
  assert.equal(state.events[0].event.path,"synthetic-0.md");assert.equal(state.events[999].event.path,"synthetic-999.md");
  const reopened=s.open();await reopened.removeHead(state.events[0].id);
  assert.equal(await reopened.append({type:"delete",path:"after-overflow.md"}),false);
  state=await s.open().snapshot();assert.equal(state.overflowed,true);assert.equal(state.events.length,999);
});
