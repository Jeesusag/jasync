import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { seal } from "../src/crypto.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";
import { IndexedMarkdownApplier } from "../src/indexed-applier.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { EncryptedCatalog } from "../src/catalog.ts";

const vaultId="10000000-0000-4000-8000-000000000001",deviceId="20000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001";
const encode=b=>btoa(Array.from(b,x=>String.fromCharCode(x)).join(""));
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
class Vault{files=new Map();allPaths(){return [...this.files.keys()];}async createText(p,t){if(this.files.has(p))throw new Error("exists");this.files.set(p,t);}async processText(p,fn){if(!this.files.has(p))throw new Error("missing");this.files.set(p,fn(this.files.get(p)));}}
async function setup(){
  const master=crypto.getRandomValues(new Uint8Array(32)),root=await importVaultRoot(master);master.fill(0);
  const contentKey=await deriveDeviceKey(root,vaultId,deviceId,"content"),indexKey=await deriveDeviceKey(root,vaultId,deviceId,"index"),intentKey=await deriveDeviceKey(root,vaultId,deviceId,"intent"),catalogKey=await deriveDeviceKey(root,vaultId,deviceId,"catalog");
  const indexStorage=new Storage(),intentStorage=new Storage(),downloadStorage=new Storage(),catalogStorage=new Storage(),v=new Vault();
  const index=()=>new EncryptedIndex(indexStorage,indexKey,vaultId,fileId),intent=()=>new EncryptedApplyIntent(intentStorage,intentKey,vaultId,fileId);
  const catalog=()=>new EncryptedCatalog(catalogStorage,catalogKey,vaultId,deviceId);
  const applier=()=>new IndexedMarkdownApplier(v,vaultId,async()=>contentKey,async()=>index(),async()=>intent(),".obsidian",catalog());
  async function revision(cursor,base,content){const operationId=`30000000-0000-4000-8000-${cursor.padStart(12,"0")}`;const e=await seal(contentKey,{vaultId,fileId,operationId,baseRevision:base,kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content})));return {cursor,file_id:fileId,operation_id:operationId,device_id:deviceId,base_revision:base,kind:"put",protocol_version:1,nonce:encode(e.nonce),ciphertext:encode(e.ciphertext)};}
  return {v,contentKey,indexKey,indexStorage,intentStorage,downloadStorage,catalogStorage,index,intent,catalog,applier,revision};
}
test("markdown application captures its revision before asynchronous key lookup",async()=>{
  const s=await setup(),revision=await s.revision("1","0","remote");let release,started;
  const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
  const applier=new IndexedMarkdownApplier(s.v,vaultId,async()=>{started();await gate;return s.contentKey;},async()=>s.index(),async()=>s.intent(),".obsidian",s.catalog());
  const pending=applier.apply(revision);await entered;revision.operation_id=crypto.randomUUID();revision.cursor="2";release();await pending;
  assert.equal(s.v.files.get("synthetic.md"),"remote");assert.equal((await s.index().get()).revision,"1");
});
test("a source-owned replacement cannot substitute a different valid encrypted note after staging",async()=>{
  const s=await setup(),original=await s.revision("1","0","original"),replacement=await s.revision("1","0","other valid note");
  const returned={...original},journal=await DownloadJournal.load(s.downloadStorage);
  const source={changes:async cursor=>cursor==="0"?[returned]:[],revision:async()=>({...original}),verifyRevision:async item=>{
    assert.deepEqual(item,original);Object.assign(returned,replacement);
  }};
  assert.equal(await new Downloader(journal,source,s.applier()).drain(),1);
  assert.equal(s.v.files.get("synthetic.md"),"original");assert.equal((await s.index().get()).content,"original");
  assert.equal(journal.snapshot().cursor,"1");
});
test("encrypted index and apply intent capture inputs before asynchronous storage reads",async()=>{
  for(const mode of ["index","intent"])for(const moment of ["before-validation","during-read"]){
    const s=await setup(),storage=mode==="index"?s.indexStorage:s.intentStorage,originalRead=storage.read.bind(storage);
    let release,started;const entered=new Promise(resolve=>{started=resolve;}),gate=new Promise(resolve=>{release=resolve;});
    storage.read=async()=>{started();await gate;return originalRead();};
    const input=mode==="index"?{fileId,revision:"1",path:"synthetic.md",content:"original"}:{fileId,revision:"1",baseRevision:"0",path:"synthetic.md",expected:null,desired:"original"};
    const expected={...input},pending=mode==="index"?s.index().put(input,null):s.intent().begin(input);
    if(moment==="during-read")await entered;
    input.path="changed.md";if(mode==="index")input.content="changed";else input.desired="changed";
    if(moment==="before-validation")await entered;
    release();await pending;storage.read=originalRead;
    assert.deepEqual(mode==="index"?await s.index().get():await s.intent().get(),expected);
  }
});
test("replays a create safely after index write failure and commits only afterwards",async()=>{
  const s=await setup(),rev=await s.revision("1","0","remote");s.indexStorage.fail=true;
  const journal=await DownloadJournal.load(s.downloadStorage),source={changes:async after=>after==="0"?[rev]:[]};
  await assert.rejects(new Downloader(journal,source,s.applier()).drain());
  assert.equal(s.v.files.get("synthetic.md"),"remote");assert.equal(journal.snapshot().cursor,"0");
  assert.ok(!s.intentStorage.data.includes("synthetic.md"));assert.ok(!s.intentStorage.data.includes("remote"));
  s.indexStorage.fail=false;
  const reopened=await DownloadJournal.load(s.downloadStorage);assert.equal(await new Downloader(reopened,source,s.applier()).drain(),1);
  assert.equal((await s.index().get()).revision,"1");assert.equal(await s.intent().get(),null);assert.equal(reopened.snapshot().cursor,"1");
  s.v.files.set("synthetic.md","human edit");await s.applier().apply(rev);assert.equal(s.v.files.get("synthetic.md"),"human edit");
});
test("catalog write failure is recoverable without overwriting a later edit",async()=>{
  const s=await setup(),rev=await s.revision("1","0","remote");s.catalogStorage.fail=true;
  const journal=await DownloadJournal.load(s.downloadStorage),source={changes:async after=>after==="0"?[rev]:[]};
  await assert.rejects(new Downloader(journal,source,s.applier()).drain());
  assert.equal((await s.index().get()).revision,"1");assert.equal(journal.snapshot().cursor,"0");
  s.v.files.set("synthetic.md","human edit after write");s.catalogStorage.fail=false;
  const reopened=await DownloadJournal.load(s.downloadStorage);assert.equal(await new Downloader(reopened,source,s.applier()).drain(),1);
  assert.equal(s.v.files.get("synthetic.md"),"human edit after write");assert.equal((await s.catalog().list())[0].fileId,fileId);
});
test("existing local changes prevent remote overwrite and leave cursor unchanged",async()=>{
  const s=await setup(),one=await s.revision("1","0","base"),two=await s.revision("2","1","remote edit");
  const journal=await DownloadJournal.load(s.downloadStorage),source={changes:async after=>after==="0"?[one]:after==="1"?[two]:[]};
  assert.equal(await new Downloader(journal,source,s.applier()).drain(1),1);
  s.v.files.set("synthetic.md","offline edit");await assert.rejects(new Downloader(journal,source,s.applier()).drain());
  assert.equal(s.v.files.get("synthetic.md"),"offline edit");assert.equal(journal.snapshot().cursor,"1");assert.equal((await s.index().get()).revision,"1");assert.equal((await s.intent().get()).revision,"2");
});
test("an authenticated but ambiguous index blocks overwrite and preserves the staged revision",async()=>{
  const s=await setup(),one=await s.revision("1","0","base"),two=await s.revision("2","1","remote");
  const journal=await DownloadJournal.load(s.downloadStorage),source={changes:async after=>after==="0"?[one]:after==="1"?[two]:[]};
  assert.equal(await new Downloader(journal,source,s.applier()).drain(1),1);
  const text=`{"fileId":"${fileId}","revision":"1","path":"synthetic.md","content":"other","content":"base"}`;
  const nonce=crypto.getRandomValues(new Uint8Array(12)),aad=new TextEncoder().encode(JSON.stringify(["jasync-file-index",1,vaultId,fileId]));
  const cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:aad,tagLength:128},s.indexKey,new TextEncoder().encode(text)));
  s.indexStorage.data=JSON.stringify({version:1,nonce:encode(nonce),ciphertext:encode(cipher)});
  await assert.rejects(new Downloader(journal,source,s.applier()).drain(),/Duplicate JSON field/);
  assert.equal(s.v.files.get("synthetic.md"),"base");assert.equal(journal.snapshot().cursor,"1");assert.equal(journal.snapshot().inflight.cursor,"2");
});
test("new remote file never adopts a preexisting local file",async()=>{
  const s=await setup(),rev=await s.revision("1","0","remote");s.v.files.set("synthetic.md","local");
  await assert.rejects(s.applier().apply(rev));assert.equal(s.v.files.get("synthetic.md"),"local");assert.equal(await s.intent().get(),null);
});
test("historical revision after a move requires a matching current catalog entry",async()=>{
  const s=await setup(),rev=await s.revision("1","0","old");
  await s.index().put({fileId,revision:"2",path:"moved.md",content:"old"},null);
  await assert.rejects(s.applier().apply(rev),/Catalog path changed/);
  await s.catalog().adopt(fileId,"moved.md");s.v.files.set("moved.md","later edit");
  await s.applier().apply(rev);assert.equal(s.v.files.get("moved.md"),"later edit");assert.equal(s.v.files.has("synthetic.md"),false);
});
test("replaying an interrupted create detects a newly introduced path collision",async()=>{
  const s=await setup(),rev=await s.revision("1","0","remote");s.indexStorage.fail=true;
  await assert.rejects(s.applier().apply(rev));
  s.indexStorage.fail=false;s.v.files.set("SYNTHETIC.md","other local file");
  await assert.rejects(s.applier().apply(rev),/collision/);
  assert.equal(s.v.files.get("synthetic.md"),"remote");
  assert.equal(s.v.files.get("SYNTHETIC.md"),"other local file");
  assert.equal(await s.index().get(),null);assert.ok(await s.intent().get());
});
