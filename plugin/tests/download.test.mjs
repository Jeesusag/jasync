import test from "node:test";
import assert from "node:assert/strict";
import { DownloadJournal,Downloader } from "../src/download.ts";

const revision={cursor:"1",file_id:"40000000-0000-4000-8000-000000000001",operation_id:"30000000-0000-4000-8000-000000000001",device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class Storage {data=null; writes=0; failAt=0;async read(){return this.data;}async replace(value){this.writes++;if(this.writes===this.failAt)throw new Error("disk full");this.data=value;}}
const source={changes:async cursor=>cursor==="0"?[revision]:[]};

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
