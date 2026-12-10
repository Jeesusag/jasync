import test from "node:test";
import assert from "node:assert/strict";
import { seal } from "../src/crypto.ts";
import { MarkdownRevisionApplier,decryptMarkdownRevision } from "../src/apply-revision.ts";
import { Downloader,DownloadJournal } from "../src/download.ts";

const context={vaultId:"10000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",operationId:"30000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put"};
const b64=b=>btoa(Array.from(b,x=>String.fromCharCode(x)).join(""));
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
class Vault{files=new Map();allPaths(){return [...this.files.keys()];}async createText(p,t){if(this.files.has(p))throw new Error("exists");this.files.set(p,t);}async processText(p,fn){this.files.set(p,fn(this.files.get(p)));}}
async function makeRevision(key,payload){
  const e=await seal(key,context,new TextEncoder().encode(JSON.stringify(payload)));
  return {cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:b64(e.nonce),ciphertext:b64(e.ciphertext)};
}
test("large downloaded notes retain their captured context while decoding yields",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),content="x".repeat(2*1024*1024);
  const envelope=await seal(key,context,new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content})));
  const revision={cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:Buffer.from(envelope.nonce).toString("base64"),ciphertext:Buffer.from(envelope.ciphertext).toString("base64")};
  let yielded=false;setTimeout(()=>{yielded=true;revision.file_id=crypto.randomUUID();revision.ciphertext="invalid";},0);
  assert.deepEqual(await decryptMarkdownRevision(key,context.vaultId,revision),{path:"synthetic.md",content});assert.equal(yielded,true);
});
test("authenticates revision before creating a Markdown file and committing cursor",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const revision=await makeRevision(key,{version:1,path:"synthetic.md",content:"synthetic content"});
  const vault=new Vault(), storage=new Storage(), journal=await DownloadJournal.load(storage);
  const applier=new MarkdownRevisionApplier(vault,{get:async()=>null},async()=>key,context.vaultId);
  assert.equal(await new Downloader(journal,{changes:async cursor=>cursor==="0"?[revision]:[]},applier).drain(),1);
  assert.equal(vault.files.get("synthetic.md"),"synthetic content");assert.equal(journal.snapshot().cursor,"1");
});
test("tampering or conflict keeps local data and cursor unchanged",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const revision=await makeRevision(key,{version:1,path:"synthetic.md",content:"remote"});
  const vault=new Vault();vault.files.set("synthetic.md","local edit");
  const storage=new Storage(), journal=await DownloadJournal.load(storage);
  const applier=new MarkdownRevisionApplier(vault,{get:async()=>null},async()=>key,context.vaultId);
  await assert.rejects(new Downloader(journal,{changes:async()=>[revision]},applier).drain());
  assert.equal(vault.files.get("synthetic.md"),"local edit");assert.equal(journal.snapshot().cursor,"0");
  const corrupted={...revision,ciphertext:(revision.ciphertext[0]==="A"?"B":"A")+revision.ciphertext.slice(1)};
  const storage2=new Storage(), journal2=await DownloadJournal.load(storage2);
  await assert.rejects(new Downloader(journal2,{changes:async()=>[corrupted]},applier).drain());
  assert.equal(vault.files.get("synthetic.md"),"local edit");assert.equal(journal2.snapshot().cursor,"0");
});
test("ambiguous authenticated Markdown preserves the download cursor",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const e=await seal(key,context,new TextEncoder().encode('{"version":1,"path":"first.md","path":"second.md","content":"synthetic"}'));
  const revision={cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:b64(e.nonce),ciphertext:b64(e.ciphertext)};
  const vault=new Vault(),journal=await DownloadJournal.load(new Storage()),applier=new MarkdownRevisionApplier(vault,{get:async()=>null},async()=>key,context.vaultId);
  await assert.rejects(new Downloader(journal,{changes:async()=>[revision]},applier).drain(),/Duplicate/);
  assert.equal(vault.files.size,0);assert.equal(journal.snapshot().cursor,"0");assert.deepEqual(journal.snapshot().inflight,revision);
});
test("valid historical Markdown JSON can use whitespace, alternate escapes and field order",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const e=await seal(key,context,new TextEncoder().encode(' { "content" : "synthetic", "pa\\u0074h" : "note.md", "version" : 1 } '));
  const revision={cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:b64(e.nonce),ciphertext:b64(e.ciphertext)};
  const vault=new Vault(),journal=await DownloadJournal.load(new Storage()),applier=new MarkdownRevisionApplier(vault,{get:async()=>null},async()=>key,context.vaultId);
  await new Downloader(journal,{changes:async cursor=>cursor==="0"?[revision]:[]},applier).drain();assert.equal(vault.files.get("note.md"),"synthetic");assert.equal(journal.snapshot().cursor,"1");
});
