import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { OperationJournal } from "../src/queue.ts";
import { enqueueFolderDelete,enqueueFolderMove,enqueuePathChange } from "../src/local-path-operation.ts";
import { openPathOperation } from "../src/path-operation.ts";
import { OutgoingIndexer } from "../src/outgoing-indexer.ts";
import { Uploader } from "../src/upload.ts";
import { IndexedPathApplier } from "../src/indexed-path-applier.ts";
import { seal } from "../src/crypto.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const [content,indexKey,catalogKey]=await Promise.all(["content","index","catalog"].map(p=>deriveDeviceKey(root,vault,device,p)));
  const store=new Storage(),catalogStorage=new Storage(),catalog=new EncryptedCatalog(catalogStorage,catalogKey,vault,device),entry=await catalog.reserve("old.md"),index=new EncryptedIndex(new Storage(),indexKey,vault,entry.fileId),journal=await OperationJournal.load(store);
  await index.put({fileId:entry.fileId,revision:"1",path:"old.md",content:"base"},null);await journal.advanceBase(entry.fileId,"1");
  const source={paths:["new.md"],content:"base",async listPaths(){return this.paths;},async readContent(){return this.content;}};
  const enqueue=change=>enqueuePathChange(source,catalog,async()=>index,journal,content,vault,change);
  return {entry,index,indexKey,store,catalog,catalogKey,catalogStorage,journal,source,content,enqueue};
}
const revision=op=>({cursor:"2",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext});
test("explicit move retains identity and encrypts its paths in the durable queue",async()=>{
  const s=await setup(),op=await s.enqueue({type:"move",from:"old.md",to:"new.md"});
  assert.equal(op.fileId,s.entry.fileId);assert.equal(op.baseRevision,"1");assert.equal(op.kind,"put");
  assert.ok(!s.store.data.includes("old.md") && !s.store.data.includes("new.md"));
  assert.deepEqual(await openPathOperation(s.content,vault,revision(op)),{version:3,type:"move",from:"old.md",path:"new.md",format:"markdown",content:"base"});
  assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[op]);
  assert.deepEqual(await s.catalog.list(),[s.entry]);
});
test("v2 observed move authenticates its sender and applies only the reviewed path",async()=>{
  const s=await setup(),op=await enqueuePathChange(s.source,s.catalog,async()=>s.index,s.journal,s.content,vault,{type:"move",from:"old.md",to:"new.md"},".obsidian",{deviceId:device});
  assert.equal(op.protocolVersion,2);assert.equal(op.payloadFormat,3);
  const r={...revision(op),protocol_version:2,payload_format:3},applier=new IndexedPathApplier(s.source,vault,async()=>s.content,async()=>s.index,s.catalog);
  await assert.rejects(applier.apply({...r,device_id:crypto.randomUUID()}));assert.equal((await s.index.get()).path,"old.md");
  s.source.content="local edit";await assert.rejects(applier.apply(r),/changed locally/);assert.equal((await s.index.get()).path,"old.md");
  s.source.content="base";await applier.apply(r);await applier.apply(r);assert.equal((await s.index.get()).path,"new.md");
  assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[op]);
});
test("v2 path preparation retains the selected device across asynchronous reads",async()=>{
  const s=await setup(),options={deviceId:device},change={type:"move",from:"old.md",to:"new.md"};s.source.readContent=async()=>{options.deviceId=crypto.randomUUID();change.to="elsewhere.md";return "base";};
  const op=await enqueuePathChange(s.source,s.catalog,async()=>s.index,s.journal,s.content,vault,change,".obsidian",options);
  assert.equal((await openPathOperation(s.content,vault,{...revision(op),protocol_version:2,payload_format:3})).path,"new.md");
});
test("v2 folder moves queue all authenticated descendants together",async()=>{
  const s=await setup(),indices=new Map();
  for(const path of ["folder/a.md","folder/sub/b.md"]){
    const entry=await s.catalog.reserve(path),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
    await index.put({fileId:entry.fileId,revision:"1",path,content:"base"},null);await s.journal.advanceBase(entry.fileId,"1");indices.set(entry.fileId,index);
  }
  s.source.paths=["renamed/a.md","renamed/sub/b.md"];
  assert.equal(await enqueueFolderMove(s.source,s.catalog,async id=>indices.get(id),s.journal,s.content,vault,"folder","renamed",".obsidian",{deviceId:device}),2);
  const pending=await (await OperationJournal.load(s.store)).pending();assert.equal(pending.length,2);
  for(const op of pending){
    assert.equal(op.protocolVersion,2);assert.equal(op.payloadFormat,3);
    const payload=await openPathOperation(s.content,vault,{...revision(op),protocol_version:2,payload_format:3});assert.equal(payload.type,"move");assert.ok(payload.path.startsWith("renamed/"));
  }
});
test("explicit delete requires an absent tracked file and never follows from a scan alone",async()=>{
  const s=await setup();s.source.paths=["old.md"];
  await assert.rejects(s.enqueue({type:"delete",path:"old.md"}),/still exists/);
  s.source.paths=[];const op=await s.enqueue({type:"delete",path:"old.md"});
  assert.equal(op.kind,"delete");assert.deepEqual(await openPathOperation(s.content,vault,revision(op)),{version:3,type:"delete",path:"old.md"});
  assert.equal((await s.index.get()).content,"base");
});
test("v2 deletion is explicit and cannot advance while a local path remains",async()=>{
  const s=await setup();s.source.paths=[];
  const op=await enqueuePathChange(s.source,s.catalog,async()=>s.index,s.journal,s.content,vault,{type:"delete",path:"old.md"},".obsidian",{deviceId:device});
  const r={...revision(op),protocol_version:2,payload_format:3},applier=new IndexedPathApplier(s.source,vault,async()=>s.content,async()=>s.index,s.catalog);
  s.source.paths=["old.md"];await assert.rejects(applier.apply(r),/requires review/);assert.equal((await s.index.get()).revision,"1");
  s.source.paths=[];await applier.apply(r);assert.equal((await s.index.get()).deleted,true);assert.deepEqual(await s.journal.pending(),[op]);
});
test("ambiguous and edited move destinations are rejected without enqueueing",async()=>{
  const s=await setup();s.source.content="human edit";
  await assert.rejects(s.enqueue({type:"move",from:"old.md",to:"new.md"}),/changed/);
  s.source.content="base";s.source.paths=["new.md","NEW.md"];
  await assert.rejects(s.enqueue({type:"move",from:"old.md",to:"new.md"}),/collision/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[s.entry]);
});
test("single path operations recheck paths and content before enqueueing",async()=>{
  for(const protocol of [1,2]){
    const moved=await setup();let reads=0;
    moved.source.readContent=async()=>++reads===1?"base":"later edit";
    const options=protocol===2?{deviceId:device}:undefined;
    await assert.rejects(enqueuePathChange(moved.source,moved.catalog,async()=>moved.index,moved.journal,moved.content,vault,{type:"move",from:"old.md",to:"new.md"},".obsidian",options),/changed/);
    assert.deepEqual(await moved.journal.pending(),[]);assert.deepEqual(await moved.catalog.list(),[moved.entry]);
    const deleted=await setup();let scans=0;
    deleted.source.listPaths=async()=>++scans===1?[]:["old.md"];
    await assert.rejects(enqueuePathChange(deleted.source,deleted.catalog,async()=>deleted.index,deleted.journal,deleted.content,vault,{type:"delete",path:"old.md"},".obsidian",options),/still exists/);
    assert.deepEqual(await deleted.journal.pending(),[]);assert.deepEqual(await deleted.catalog.list(),[deleted.entry]);
  }
});
test("excluded path changes stop before reading file contents or queuing operations",async()=>{
  const s=await setup();let reads=0,scans=0;
  s.source.readContent=async()=>{reads++;throw new Error("unexpected read");};
  s.source.listPaths=async()=>{scans++;return ["temporary.tmp/new.md"];};
  await assert.rejects(s.enqueue({type:"move",from:"old.md",to:"temporary.tmp/new.md"}),/Excluded path/);
  await assert.rejects(enqueueFolderMove(s.source,s.catalog,async()=>s.index,s.journal,s.content,vault,"folder","temporary.tmp"),/Excluded path/);
  await assert.rejects(enqueueFolderDelete(s.source,s.catalog,async()=>s.index,s.journal,s.content,vault,"temporary.tmp"),/Excluded path/);
  assert.equal(reads,0);assert.equal(scans,0);assert.deepEqual(await s.journal.pending(),[]);
});
test("case-only moves accept the exact destination but reject collisions and recover remotely",async()=>{
  const s=await setup();s.source.paths=["OLD.md","old.md"];
  await assert.rejects(s.enqueue({type:"move",from:"old.md",to:"OLD.md"}),/still exists|collision/);
  s.source.paths=["OLD.md"];
  const op=await s.enqueue({type:"move",from:"old.md",to:"OLD.md"});
  const applier=new IndexedPathApplier(s.source,vault,async()=>s.content,async()=>s.index,s.catalog);
  s.source.paths=["old.md"];await assert.rejects(applier.apply(revision(op)),/requires review/);
  s.source.paths=["OLD.md","old.md"];await assert.rejects(applier.apply(revision(op)),/requires review|collision/);
  s.source.paths=["OLD.md"];s.catalogStorage.fail=true;
  await assert.rejects(applier.apply(revision(op)),/disk full/);
  s.catalogStorage.fail=false;const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device);
  await new IndexedPathApplier(s.source,vault,async()=>s.content,async()=>s.index,catalog).apply(revision(op));
  assert.deepEqual(await catalog.list(),[{fileId:s.entry.fileId,path:"OLD.md"}]);
});
test("folder move queues every validated descendant together and leaves no prefix on failure",async()=>{
  const s=await setup(),indices=new Map();
  for(const path of ["folder/a.md","folder/sub/b.md"]){
    const entry=await s.catalog.reserve(path),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
    await index.put({fileId:entry.fileId,revision:"1",path,content:"base"},null);await s.journal.advanceBase(entry.fileId,"1");indices.set(entry.fileId,index);
  }
  s.source.paths=["renamed/a.md"];
  const run=()=>enqueueFolderMove(s.source,s.catalog,async id=>indices.get(id),s.journal,s.content,vault,"folder","renamed");
  await assert.rejects(run(),/destination unavailable/);assert.deepEqual(await s.journal.pending(),[]);
  s.source.paths.push("renamed/sub/b.md");s.store.fail=true;
  await assert.rejects(run(),/disk full/);s.store.fail=false;
  assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[]);
  const journal=await OperationJournal.load(s.store);
  assert.equal(await enqueueFolderMove(s.source,s.catalog,async id=>indices.get(id),journal,s.content,vault,"folder","renamed"),2);
  assert.equal((await (await OperationJournal.load(s.store)).pending()).length,2);
});
test("folder move detects later edits and changed bases before enqueueing",async()=>{
  const s=await setup(),indices=new Map();
  for(const [path,content] of [["folder/a.md","base"],["folder/b.bin","YmFzZQ=="]]){
    const entry=await s.catalog.reserve(path),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
    await index.put({fileId:entry.fileId,revision:"1",path,content},null);await s.journal.advanceBase(entry.fileId,"1");indices.set(entry.fileId,index);
  }
  const contents=new Map([["renamed/a.md","base"],["renamed/b.bin","YmFzZQ=="]]);s.source.paths=[...contents.keys()];
  let mutate=true;
  s.source.readContent=async path=>{if(path==="renamed/b.bin" && mutate){mutate=false;contents.set("renamed/a.md","later edit");}return contents.get(path);};
  const run=()=>enqueueFolderMove(s.source,s.catalog,async id=>indices.get(id),s.journal,s.content,vault,"folder","renamed");
  await assert.rejects(run(),/Moved file changed/);assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[]);
  assert.equal(contents.get("renamed/a.md"),"later edit");
  contents.set("renamed/a.md","base");mutate=true;
  const first=(await s.catalog.list()).find(entry=>entry.path==="folder/a.md"),firstIndex=indices.get(first.fileId);
  s.source.readContent=async path=>{if(path==="renamed/b.bin" && mutate){mutate=false;await firstIndex.put({fileId:first.fileId,revision:"2",path:first.path,content:"base"},"1");}return contents.get(path);};
  await assert.rejects(run(),/Folder operation base changed/);assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[]);
});
test("folder deletion refuses a base changed during the final path checks",async()=>{
  const s=await setup(),path="folder/a.md",entry=await s.catalog.reserve(path),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
  await index.put({fileId:entry.fileId,revision:"1",path,content:"base"},null);await s.journal.advanceBase(entry.fileId,"1");
  let scans=0;s.source.listPaths=async()=>{if(++scans===3)await index.put({fileId:entry.fileId,revision:"2",path,content:"new base"},"1");return [];};
  await assert.rejects(enqueueFolderDelete(s.source,s.catalog,async()=>index,s.journal,s.content,vault,"folder"),/Folder operation base changed/);
  assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[]);assert.equal((await index.get()).content,"new base");
});
test("folder batches reject a different base even if its revision number is unchanged",async()=>{
  for(const action of ["move","delete"]){
    const s=await setup(),path="folder/a.md",entry=await s.catalog.reserve(path),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
    await index.put({fileId:entry.fileId,revision:"1",path,content:"base"},null);await s.journal.advanceBase(entry.fileId,"1");
    const original=await index.get(),alternate={...original,content:"alternate"};let changed=false,scans=0;
    const indexFor=async()=>({get:async()=>changed?alternate:original});
    s.source.listPaths=async()=>{if(++scans===(action==="move"?2:3))changed=true;return action==="move"?["renamed/a.md"]:[];};
    s.source.readContent=async()=>changed?"alternate":"base";
    const run=()=>action==="move"?enqueueFolderMove(s.source,s.catalog,indexFor,s.journal,s.content,vault,"folder","renamed"):enqueueFolderDelete(s.source,s.catalog,indexFor,s.journal,s.content,vault,"folder");
    await assert.rejects(run(),/Folder operation base changed/);assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[]);
  }
});
test("folder deletion refuses a descendant that reappears during preparation",async()=>{
  const s=await setup(),path="folder/a.md",entry=await s.catalog.reserve(path);
  const index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
  await index.put({fileId:entry.fileId,revision:"1",path,content:"base"},null);
  await s.journal.advanceBase(entry.fileId,"1");
  let scans=0;
  s.source.listPaths=async()=>++scans<3?[]:["FOLDER/untracked.md"];
  const run=()=>enqueueFolderDelete(s.source,s.catalog,async()=>index,s.journal,s.content,vault,"folder");
  await assert.rejects(run(),/Vault paths changed|Folder still exists or collides/);
  assert.equal(scans,3);
  assert.deepEqual(await (await OperationJournal.load(s.store)).pending(),[]);
  s.source.listPaths=async()=>[];
  assert.equal(await run(),1);
  const [op]=await (await OperationJournal.load(s.store)).pending();
  assert.deepEqual(await openPathOperation(s.content,vault,revision(op)),{version:3,type:"delete",path});
});
test("large folder moves validate all descendants and persist them as one batch",async()=>{
  const s=await setup(),indices=new Map(),paths=[];
  for(let i=0;i<101;i++){
    const path=`folder/${i}.md`,entry=await s.catalog.reserve(path),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
    await index.put({fileId:entry.fileId,revision:"1",path,content:"base"},null);
    await s.journal.advanceBase(entry.fileId,"1");indices.set(entry.fileId,index);paths.push(`renamed/${i}.md`);
  }
  s.source.paths=paths;
  const run=journal=>enqueueFolderMove(s.source,s.catalog,async id=>indices.get(id),journal,s.content,vault,"folder","renamed");
  s.source.readContent=async path=>path==="renamed/100.md"?"changed":"base";
  await assert.rejects(run(s.journal),/changed/);assert.deepEqual(await s.journal.pending(),[]);
  s.source.readContent=async()=>"base";s.store.fail=true;
  await assert.rejects(run(s.journal),/disk full/);s.store.fail=false;
  const recovered=await OperationJournal.load(s.store);assert.deepEqual(await recovered.pending(),[]);
  assert.equal(await run(recovered),101);
  const pending=await (await OperationJournal.load(s.store)).pending();assert.equal(pending.length,101);
  assert.deepEqual(await openPathOperation(s.content,vault,revision(pending[100])),{version:3,type:"move",from:"folder/100.md",path:"renamed/100.md",format:"markdown",content:"base"});
});
test("large folder deletion persists every descendant together",async()=>{
  const s=await setup(),indices=new Map();
  for(let i=0;i<101;i++){
    const path=`folder/${i}.md`,entry=await s.catalog.reserve(path),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
    await index.put({fileId:entry.fileId,revision:"1",path,content:"base"},null);
    await s.journal.advanceBase(entry.fileId,"1");indices.set(entry.fileId,index);
  }
  s.source.paths=[];
  assert.equal(await enqueueFolderDelete(s.source,s.catalog,async id=>indices.get(id),s.journal,s.content,vault,"folder"),101);
  const pending=await (await OperationJournal.load(s.store)).pending();assert.equal(pending.length,101);
  assert.deepEqual(await openPathOperation(s.content,vault,revision(pending[100])),{version:3,type:"delete",path:"folder/100.md"});
});
test("folder preparation rejects changed vault paths and duplicate destinations",async()=>{
  const s=await setup(),entry=await s.catalog.reserve("folder/a.md"),index=new EncryptedIndex(new Storage(),s.indexKey,vault,entry.fileId);
  await index.put({fileId:entry.fileId,revision:"1",path:"folder/a.md",content:"base"},null);await s.journal.advanceBase(entry.fileId,"1");
  const run=()=>enqueueFolderMove(s.source,s.catalog,async()=>index,s.journal,s.content,vault,"folder","renamed");
  s.source.paths=["renamed/a.md","renamed/a.md"];await assert.rejects(run(),/ambiguous/);
  let scans=0;s.source.listPaths=async()=>++scans===1?["renamed/a.md"]:["renamed/a.md","other.md"];
  await assert.rejects(run(),/Vault paths changed/);assert.deepEqual(await s.journal.pending(),[]);
  s.source.listPaths=async()=>["renamed/a.md"];
  s.source.readContent=async()=>{await s.catalog.reserve("other.md");return "base";};
  await assert.rejects(run(),/Catalog changed/);assert.deepEqual(await s.journal.pending(),[]);
});
test("confirmed move recovers if catalog persistence fails after the index advances",async()=>{
  const s=await setup(),op=await s.enqueue({type:"move",from:"old.md",to:"new.md"});
  const committer=new OutgoingIndexer(vault,device,s.content,async()=>s.index,s.catalog);
  s.catalogStorage.fail=true;
  await assert.rejects(new Uploader(s.journal,{submit:async()=>"2"},committer).flush(),/disk full/);
  assert.equal((await s.index.get()).path,"new.md");assert.deepEqual(await s.journal.pending(),[op]);
  s.catalogStorage.fail=false;
  const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device);
  const recovered=new OutgoingIndexer(vault,device,s.content,async()=>s.index,catalog);
  await new Uploader(s.journal,{submit:async()=>"2"},recovered).flush();
  assert.deepEqual(await catalog.list(),[{fileId:s.entry.fileId,path:"new.md"}]);
  assert.deepEqual(await s.journal.pending(),[]);
});
test("confirmed delete retains the base content as an indexed tombstone",async()=>{
  const s=await setup();s.source.paths=[];
  await s.enqueue({type:"delete",path:"old.md"});
  const committer=new OutgoingIndexer(vault,device,s.content,async()=>s.index,s.catalog);
  await new Uploader(s.journal,{submit:async()=>"2"},committer).flush();
  assert.deepEqual(await s.index.get(),{fileId:s.entry.fileId,revision:"2",path:"old.md",content:"base",deleted:true});
  assert.deepEqual(await s.journal.pending(),[]);
});
test("ordinary put cannot silently resurrect a confirmed tombstone",async()=>{
  const s=await setup();s.source.paths=[];await s.enqueue({type:"delete",path:"old.md"});
  const committer=new OutgoingIndexer(vault,device,s.content,async()=>s.index,s.catalog);
  await new Uploader(s.journal,{submit:async()=>"2"},committer).flush();
  const operationId=crypto.randomUUID(),envelope=await seal(s.content,{vaultId:vault,fileId:s.entry.fileId,operationId,baseRevision:"2",kind:"put"},new TextEncoder().encode(JSON.stringify({version:1,path:"old.md",content:"unexpected"})));
  const b64=bytes=>btoa(Array.from(bytes,x=>String.fromCharCode(x)).join(""));
  await s.journal.enqueue({operationId,fileId:s.entry.fileId,baseRevision:"2",kind:"put",protocolVersion:1,nonce:b64(envelope.nonce),ciphertext:b64(envelope.ciphertext)});
  let sends=0;await assert.rejects(new Uploader(s.journal,{submit:async()=>{sends++;return "3";}},committer).flush(),/explicit restoration/);
  assert.equal(sends,0);assert.equal((await s.index.get()).deleted,true);
});
test("remote move waits for explicit local resolution and recovers after catalog failure",async()=>{
  const s=await setup(),op=await s.enqueue({type:"move",from:"old.md",to:"new.md"}),rev=revision(op);
  const applier=catalog=>new IndexedPathApplier(s.source,vault,async()=>s.content,async()=>s.index,catalog);
  s.source.paths=["old.md","new.md"];await assert.rejects(applier(s.catalog).apply(rev),/requires review/);
  assert.equal((await s.index.get()).path,"old.md");
  s.source.paths=["new.md"];s.source.content="human edit";
  await assert.rejects(applier(s.catalog).apply(rev),/changed locally/);assert.equal((await s.index.get()).path,"old.md");
  s.source.content="base";s.catalogStorage.fail=true;
  await assert.rejects(applier(s.catalog).apply(rev),/disk full/);assert.equal((await s.index.get()).path,"new.md");
  s.catalogStorage.fail=false;const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device);
  await applier(catalog).apply(rev);assert.deepEqual(await catalog.list(),[{fileId:s.entry.fileId,path:"new.md"}]);
  await s.index.put({fileId:s.entry.fileId,revision:"3",path:"new.md",content:"later edit"},"2");
  await applier(catalog).apply(rev);assert.equal((await s.index.get()).content,"later edit");
});
test("remote delete never removes a local file and only records a tombstone after review",async()=>{
  const s=await setup();s.source.paths=[];const op=await s.enqueue({type:"delete",path:"old.md"}),applier=new IndexedPathApplier(s.source,vault,async()=>s.content,async()=>s.index,s.catalog);
  s.source.paths=["old.md"];await assert.rejects(applier.apply(revision(op)),/requires review/);
  assert.equal((await s.index.get()).deleted,undefined);
  s.source.paths=[];await applier.apply(revision(op));await applier.apply(revision(op));
  assert.equal((await s.index.get()).deleted,true);assert.equal((await s.index.get()).content,"base");
  s.catalogStorage.data=null;
  await assert.rejects(applier.apply(revision(op)),/Catalog path changed/);
});
