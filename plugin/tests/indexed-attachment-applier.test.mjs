import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { seal } from "../src/crypto.ts";
import { encodeAttachment } from "../src/attachment-payload.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { IndexedAttachmentApplier } from "../src/indexed-attachment-applier.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";

const vaultId="10000000-0000-4000-8000-000000000001",deviceId="20000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001";
const b64=b=>btoa(Array.from(b,x=>String.fromCharCode(x)).join(""));
class Storage{data=null;fail=false;async read(){return this.data;}async replace(v){if(this.fail)throw new Error("disk full");this.data=v;}}
class Vault{files=new Map();allPaths(){return [...this.files.keys()];}async createBinary(p,b){if(this.files.has(p))throw new Error("exists");this.files.set(p,b.slice());}async processBinary(p,fn){if(!this.files.has(p))throw new Error("missing");this.files.set(p,fn(this.files.get(p).slice()).slice());}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const [content,indexKey,intentKey,catalogKey]=await Promise.all(["content","index","intent","catalog"].map(p=>deriveDeviceKey(root,vaultId,deviceId,p)));
  const store=new Storage(),intentStore=new Storage(),catStore=new Storage(),vault=new Vault();
  const index=()=>new EncryptedIndex(store,indexKey,vaultId,fileId),intent=()=>new EncryptedApplyIntent(intentStore,intentKey,vaultId,fileId),catalog=()=>new EncryptedCatalog(catStore,catalogKey,vaultId,deviceId);
  const applier=()=>new IndexedAttachmentApplier(vault,vaultId,async()=>content,async()=>index(),async()=>intent(),catalog());
  async function revision(cursor,base,bytes,path="a.pdf"){const operationId=`30000000-0000-4000-8000-${cursor.padStart(12,"0")}`,e=await seal(content,{vaultId,fileId,operationId,baseRevision:base,kind:"put"},encodeAttachment(path,bytes));return {cursor,file_id:fileId,operation_id:operationId,device_id:deviceId,base_revision:base,kind:"put",protocol_version:1,nonce:b64(e.nonce),ciphertext:b64(e.ciphertext)};}
  return {store,vault,index,intent,catalog,applier,revision};
}
test("binary creation refuses a lossy Unicode alias and preserves local bytes",async()=>{
  const s=await setup(),legacy="bad\ud800.bin",rev=await s.revision("1","0",Uint8Array.of(1),"bad\ufffd.bin");
  s.vault.files.set(legacy,Uint8Array.of(9));
  await assert.rejects(s.applier().apply(rev),/collision/);
  assert.deepEqual(s.vault.files.get(legacy),Uint8Array.of(9));assert.equal(s.vault.files.has("bad\ufffd.bin"),false);
  assert.equal(await s.index().get(),null);assert.equal(await s.intent().get(),null);
});
test("historical attachment after a move requires the current catalog entry",async()=>{
  const s=await setup(),rev=await s.revision("1","0",Uint8Array.of(0,255));
  await s.index().put({fileId,revision:"2",path:"moved.pdf",content:b64(Uint8Array.of(0,255))},null);
  await assert.rejects(s.applier().apply(rev),/Catalog path changed/);
  await s.catalog().adopt(fileId,"moved.pdf");s.vault.files.set("moved.pdf",Uint8Array.of(9));
  await s.applier().apply(rev);assert.deepEqual(s.vault.files.get("moved.pdf"),Uint8Array.of(9));assert.equal(s.vault.files.has("a.pdf"),false);
});
test("replays interrupted binary create and commits exact bytes",async()=>{
  const s=await setup(),bytes=Uint8Array.of(0,128,255),rev=await s.revision("1","0",bytes);s.store.fail=true;
  await assert.rejects(s.applier().apply(rev));assert.deepEqual(s.vault.files.get("a.pdf"),bytes);assert.ok(await s.intent().get());
  s.store.fail=false;await s.applier().apply(rev);assert.equal((await s.index().get()).revision,"1");assert.equal(await s.intent().get(),null);
});
test("concurrent local binary edit blocks update and preserves both versions",async()=>{
  const s=await setup(),first=await s.revision("1","0",Uint8Array.of(1)),second=await s.revision("2","1",Uint8Array.of(2));
  await s.applier().apply(first);s.vault.files.set("a.pdf",Uint8Array.of(3));
  await assert.rejects(s.applier().apply(second),/changed locally/);
  assert.deepEqual(s.vault.files.get("a.pdf"),Uint8Array.of(3));assert.equal((await s.index().get()).revision,"1");assert.equal((await s.intent().get()).revision,"2");
});
test("download cursor stays before an unresolved attachment conflict",async()=>{
  const s=await setup(),first=await s.revision("1","0",Uint8Array.of(1)),second=await s.revision("2","1",Uint8Array.of(2));
  const storage=new Storage(),journal=await DownloadJournal.load(storage);
  const source={changes:async after=>after==="0"?[first]:after==="1"?[second]:[]};
  assert.equal(await new Downloader(journal,source,s.applier()).drain(1),1);
  s.vault.files.set("a.pdf",Uint8Array.of(3));
  await assert.rejects(new Downloader(journal,source,s.applier()).drain(),/changed locally/);
  const reopened=await DownloadJournal.load(storage);
  assert.equal(reopened.snapshot().cursor,"1");assert.equal(reopened.snapshot().inflight.cursor,"2");
  assert.deepEqual(s.vault.files.get("a.pdf"),Uint8Array.of(3));
});
