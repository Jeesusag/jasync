import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { OperationJournal } from "../src/queue.ts";
import { enqueueLocalMarkdown,enqueueNewMarkdownBatch } from "../src/local-upload.ts";
import { OutgoingIndexer } from "../src/outgoing-indexer.ts";
import { CoordinatedApplier } from "../src/coordinated-applier.ts";
import { Uploader } from "../src/upload.ts";
import { recordObservedMove,recordObservedDelete,recordObservedFolderChange,enqueuePathChange } from "../src/local-path-operation.ts";
import { ObservedPathJournal } from "../src/observed-path-journal.ts";
import { ObservedPathWorker } from "../src/observed-path-worker.ts";
import { openPathOperation } from "../src/path-operation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage { data=null; fail=false; async read(){return this.data;} async replace(v){if(this.fail)throw new Error("disk full");this.data=v;} }
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const [content,indexKey,catalogKey]=await Promise.all(["content","index","catalog"].map(p=>deriveDeviceKey(root,vault,device,p)));
  const queueStorage=new Storage(),catalogStorage=new Storage(),indexes=new Map();
  const indexFor=async id=>{if(!indexes.has(id))indexes.set(id,new Storage());return new EncryptedIndex(indexes.get(id),indexKey,vault,id);};
  const catalog=new EncryptedCatalog(catalogStorage,catalogKey,vault,device),journal=await OperationJournal.load(queueStorage);
  const source={text:"private content",async list(){return ["private.md"];},async readText(){return this.text;}};
  const add=approve=>enqueueLocalMarkdown(source,catalog,indexFor,journal,content,vault,"private.md",approve);
  return {content,indexKey,indexFor,indexes,catalog,catalogKey,catalogStorage,queueStorage,journal,source,add,committer:new OutgoingIndexer(vault,device,content,indexFor,catalog)};
}
test("a note batch persists together and recovers catalog failure from encrypted operations",async()=>{
  const s=await setup(),paths=["a.md","b.md","c.md"];s.source.list=async()=>paths;s.source.readText=async path=>`synthetic ${path}`;
  s.catalogStorage.fail=true;
  await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/disk full/);
  const reopened=await OperationJournal.load(s.queueStorage),pending=await reopened.pending();assert.equal(pending.length,3);
  s.catalogStorage.fail=false;const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device);
  const committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog);
  let cursor=0;await new Uploader(reopened,{submit:async()=>String(++cursor)},committer).flush();
  assert.deepEqual((await catalog.list()).map(entry=>entry.path).sort(),paths);assert.deepEqual(await reopened.pending(),[]);
  for(const operation of pending)assert.ok((await (await s.indexFor(operation.fileId)).get()).content.startsWith("synthetic "));
});
test("a full 64-note batch survives a catalog failure and reconstructs all identities",async()=>{
  const s=await setup(),paths=Array.from({length:64},(_,i)=>`synthetic-${i}.md`);s.source.list=async()=>paths;s.source.readText=async path=>`content ${path}`;
  s.catalogStorage.fail=true;await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/disk full/);
  const reopened=await OperationJournal.load(s.queueStorage),pending=await reopened.pending();assert.equal(pending.length,64);s.catalogStorage.fail=false;
  const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device),committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog);
  let cursor=0;await new Uploader(reopened,{submit:async()=>String(++cursor)},committer).flush();
  assert.deepEqual((await catalog.list()).map(item=>item.path).sort(),[...paths].sort());assert.deepEqual(await reopened.pending(),[]);
  for(const operation of pending){const entry=await (await s.indexFor(operation.fileId)).get();assert.equal(entry.content,`content ${entry.path}`);}
});
test("grouped queue preparation recovers orphaned creations and preserves them when interrupted",async()=>{
  const s=await setup(),paths=Array.from({length:64},(_,i)=>`synthetic-${i}.md`);s.source.list=async()=>paths;s.source.readText=async path=>`content ${path}`;
  s.catalogStorage.fail=true;await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/disk full/);s.catalogStorage.fail=false;
  const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device),committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog),pending=await (await OperationJournal.load(s.queueStorage)).pending();
  let checks=0;await assert.rejects(committer.prepareAll(pending,()=>{if(++checks===30)throw new Error("session closed");}),/session closed/);
  assert.deepEqual(await catalog.list(),[]);assert.equal((await (await OperationJournal.load(s.queueStorage)).pending()).length,64);
  await committer.prepareAll(pending);assert.deepEqual((await catalog.list()).map(entry=>entry.path).sort(),[...paths].sort());
  assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),pending);
});
test("grouped queue preparation refuses a catalog collision without partially adopting creations",async()=>{
  const s=await setup(),paths=["one.md","two.md","three.md"];s.source.list=async()=>paths;s.source.readText=async()=>"synthetic";
  s.catalogStorage.fail=true;await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/disk full/);s.catalogStorage.fail=false;
  const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device),other={fileId:crypto.randomUUID(),path:"two.md"};await catalog.adopt(other.fileId,other.path);
  const pending=await (await OperationJournal.load(s.queueStorage)).pending(),committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog);
  await assert.rejects(committer.prepareAll(pending),/collision/);assert.deepEqual(await catalog.list(),[other]);assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),pending);
});
test("a session closing during grouped adoption leaves the durable queue recoverable",async()=>{
  const s=await setup(),paths=["one.md","two.md","three.md"];s.source.list=async()=>paths;s.source.readText=async()=>"synthetic";
  s.catalogStorage.fail=true;await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/disk full/);s.catalogStorage.fail=false;
  const pending=await (await OperationJournal.load(s.queueStorage)).pending(),catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device),committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog);
  const replace=s.catalogStorage.replace.bind(s.catalogStorage);let active=true;
  s.catalogStorage.replace=async value=>{await replace(value);active=false;};
  await assert.rejects(committer.prepareAll(pending,()=>{if(!active)throw new Error("session closed");}),/session closed/);
  assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),pending);
  assert.deepEqual((await new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device).list()).map(entry=>entry.path).sort(),[...paths].sort());
});
test("a batch larger than the bounded limit is rejected before reading or queueing",async()=>{
  const s=await setup(),paths=Array.from({length:65},(_,i)=>`synthetic-${i}.md`);let reads=0;
  s.source.readText=async()=>{reads++;return "synthetic";};
  await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/Invalid note batch/);
  assert.equal(reads,0);assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("a lost catalog write acknowledgement replays the entire durable batch",async()=>{
  const s=await setup(),paths=["a.md","b.md","c.md"];s.source.list=async()=>paths;s.source.readText=async path=>`synthetic ${path}`;
  const replace=s.catalogStorage.replace.bind(s.catalogStorage);
  s.catalogStorage.replace=async value=>{await replace(value);throw new Error("lost acknowledgement");};
  await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/lost acknowledgement/);
  s.catalogStorage.replace=replace;
  const reopened=await OperationJournal.load(s.queueStorage),pending=await reopened.pending(),catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device);
  assert.equal(pending.length,3);assert.deepEqual((await catalog.list()).map(item=>item.path).sort(),paths);
  let cursor=0;await new Uploader(reopened,{submit:async()=>String(++cursor)},new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog)).flush();
  assert.equal((await catalog.list()).length,3);assert.deepEqual(await reopened.pending(),[]);
});
test("a lost queue write acknowledgement retains the encrypted batch for recovery",async()=>{
  const s=await setup(),paths=["a.md","b.md","c.md"];s.source.list=async()=>paths;s.source.readText=async path=>`original ${path}`;
  const replace=s.queueStorage.replace.bind(s.queueStorage);
  s.queueStorage.replace=async value=>{await replace(value);throw new Error("lost queue acknowledgement");};
  await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/lost queue acknowledgement/);
  s.queueStorage.replace=replace;s.source.readText=async()=>"later edit";
  const reopened=await OperationJournal.load(s.queueStorage),pending=await reopened.pending();
  assert.equal(pending.length,3);assert.deepEqual(await s.catalog.list(),[]);
  let cursor=0;await new Uploader(reopened,{submit:async()=>String(++cursor)},s.committer).flush();
  assert.deepEqual((await s.catalog.list()).map(item=>item.path).sort(),paths);
  for(const operation of pending){const entry=await (await s.indexFor(operation.fileId)).get();assert.equal(entry.content,`original ${entry.path}`);}
  assert.deepEqual(await reopened.pending(),[]);
});
test("failure during batch preparation leaves every note out of the queue",async()=>{
  const s=await setup(),paths=["a.md","b.md"];s.source.list=async()=>paths;
  s.source.readText=async path=>{if(path==="b.md")throw new Error("synthetic read failure");return "synthetic";};
  await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/read failure/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("a note growing after scanning is rejected before reading and keeps the batch unqueued",async()=>{
  const s=await setup(),paths=["a.md","b.md"],reads=[];s.source.list=async()=>paths;
  s.source.textSizeHint=async path=>path==="b.md"?25*1024*1024+1:1;
  s.source.readText=async path=>{reads.push(path);return "synthetic";};
  await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),error=>error.issues?.[0]?.reason==="too-large" && error.issues[0].path==="b.md");
  assert.deepEqual(reads,["a.md"]);assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("a path removed or colliding during batch preparation prevents the group from being queued",async()=>{
  for(const change of ["removed","collision"]){
    const s=await setup();let paths=["a.md","b.md"],reads=0,listings=0;
    s.source.list=async()=>{listings++;return [...paths];};
    s.source.readText=async()=>{if(++reads===1)paths=change==="removed"?["b.md"]:[...paths,"A.md"];return "synthetic";};
    await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,["a.md","b.md"],true),/unavailable or ambiguous/);
    assert.equal(listings,2);assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
  }
});
test("a catalog identity created during batch preparation blocks the whole group",async()=>{
  const s=await setup(),paths=["a.md","b.md"],other=crypto.randomUUID();s.source.list=async()=>paths;
  let inserted=false;s.source.readText=async()=>{if(!inserted){inserted=true;await s.catalog.adopt(other,"a.md");}return "synthetic";};
  await assert.rejects(enqueueNewMarkdownBatch(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,paths,true),/collision/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[{fileId:other,path:"a.md"}]);
});
test("new oversized notes and move destinations do not enter the journal",async()=>{
  const s=await setup(),path="界".repeat(85)+".md";s.source.list=async()=>[path];
  await assert.rejects(enqueueLocalMarkdown(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,path,true),/UTF-8 byte limit/);
  await assert.rejects(enqueuePathChange({listPaths:async()=>[path]},s.catalog,s.indexFor,s.journal,s.content,vault,{type:"move",from:"old.md",to:path}),/UTF-8 byte limit/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("new malformed Unicode names and move destinations do not enter the journal",async()=>{
  const s=await setup(),path="bad-\ud800.md";s.source.list=async()=>[path];
  await assert.rejects(enqueueLocalMarkdown(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,path,true),/unpaired surrogate/);
  await assert.rejects(enqueuePathChange({listPaths:async()=>[path]},s.catalog,s.indexFor,s.journal,s.content,vault,{type:"move",from:"old.md",to:path}),/unpaired surrogate/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("a previously cataloged oversized note remains editable and can be moved to a portable path",async()=>{
  const s=await setup(),path="界".repeat(85)+".md",id=crypto.randomUUID();
  await s.catalog.adopt(id,path);await (await s.indexFor(id)).put({fileId:id,revision:"1",path,content:"base"},null);await s.journal.advanceBase(id,"1");
  s.source.list=async()=>[path];s.source.readText=async()=>"edited";
  const edit=await enqueueLocalMarkdown(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,path,false);
  assert.equal(edit.baseRevision,"1");assert.deepEqual(await s.journal.pending(),[edit]);
  const other=await setup(),otherId=crypto.randomUUID();await other.catalog.adopt(otherId,path);
  await (await other.indexFor(otherId)).put({fileId:otherId,revision:"1",path,content:"base"},null);await other.journal.advanceBase(otherId,"1");
  const move=await enqueuePathChange({listPaths:async()=>["portable.md"],readContent:async()=>"base"},other.catalog,other.indexFor,other.journal,other.content,vault,{type:"move",from:path,to:"portable.md"});
  assert.deepEqual(await other.journal.pending(),[move]);
});
test("a historical malformed name can still be edited and moved to a safe name",async()=>{
  const s=await setup(),path="legacy-\ud800.md",id=crypto.randomUUID();
  await s.catalog.adopt(id,path);await (await s.indexFor(id)).put({fileId:id,revision:"1",path,content:"base"},null);await s.journal.advanceBase(id,"1");
  s.source.list=async()=>[path];s.source.readText=async()=>"edited";
  const edit=await enqueueLocalMarkdown(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,path,false);
  assert.equal(edit.baseRevision,"1");assert.deepEqual(await s.journal.pending(),[edit]);
  const other=await setup(),otherId=crypto.randomUUID();await other.catalog.adopt(otherId,path);
  await (await other.indexFor(otherId)).put({fileId:otherId,revision:"1",path,content:"base"},null);await other.journal.advanceBase(otherId,"1");
  const move=await enqueuePathChange({listPaths:async()=>["portable.md"],readContent:async()=>"base"},other.catalog,other.indexFor,other.journal,other.content,vault,{type:"move",from:path,to:"portable.md"});
  assert.deepEqual(await other.journal.pending(),[move]);
});
test("outgoing note rejects a decomposed Unicode collision",async()=>{
  const s=await setup();
  s.source.list=async()=>["caf\u00e9.md","cafe\u0301.md"];
  await assert.rejects(enqueueLocalMarkdown(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,"caf\u00e9.md",true),/collision/);
  assert.deepEqual(await s.journal.pending(),[]);
});
test("a substituted note base stops before reading or enqueueing content",async()=>{
  const s=await setup(),id=crypto.randomUUID();await s.catalog.adopt(id,"private.md");let reads=0;
  s.source.readText=async()=>{reads++;return "synthetic";};
  const wrong=async()=>({get:async()=>({fileId:crypto.randomUUID(),revision:"1",path:"private.md",content:"synthetic"})});
  await assert.rejects(enqueueLocalMarkdown(s.source,s.catalog,wrong,s.journal,s.content,vault,"private.md",false),/base unavailable/);
  assert.equal(reads,0);assert.deepEqual(await s.journal.pending(),[]);
});
test("a new note never adopts an unexpected preexisting index",async()=>{
  const s=await setup();let reads=0;s.source.readText=async()=>{reads++;return "synthetic";};
  const unexpected=async id=>({get:async()=>({fileId:id,revision:"1",path:"private.md",content:"synthetic"})});
  await assert.rejects(enqueueLocalMarkdown(s.source,s.catalog,unexpected,s.journal,s.content,vault,"private.md",true),/Unexpected existing index/);
  assert.equal(reads,0);assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("new notes require approval and encrypted pending work survives a lost acknowledgement",async()=>{
  const s=await setup();await assert.rejects(s.add(false),/confirmation/);const op=await s.add(true);
  assert.ok(!s.queueStorage.data.includes("private"));assert.ok(!s.catalogStorage.data.includes("private"));
  let calls=0;const uploader=new Uploader(s.journal,{submit:async()=>{if(++calls===1)throw new Error("lost ACK");return "1";}},s.committer);
  await assert.rejects(uploader.flush());assert.deepEqual(await s.journal.pending(),[op]);
  assert.equal((await uploader.flush()).sent,1);assert.equal((await s.indexFor(op.fileId)).get instanceof Function,true);
  assert.equal((await (await s.indexFor(op.fileId)).get()).content,"private content");assert.deepEqual(await s.journal.pending(),[]);
  s.source.text="later edit";const next=await s.add(false);assert.equal(next.baseRevision,"1");
});
test("index persistence failure retains the acknowledged operation for safe retry",async()=>{
  const s=await setup(),op=await s.add(true);await s.indexFor(op.fileId);s.indexes.get(op.fileId).fail=true;
  const uploader=new Uploader(s.journal,{submit:async()=>"1"},s.committer);await assert.rejects(uploader.flush());
  assert.deepEqual(await s.journal.pending(),[op]);s.indexes.get(op.fileId).fail=false;
  await uploader.flush();assert.equal((await (await s.indexFor(op.fileId)).get()).revision,"1");assert.deepEqual(await s.journal.pending(),[]);
});
test("missing or changed base blocks an outgoing edit before the network",async()=>{
  for(const failure of ["missing","changed"]){
    const s=await setup(),first=await s.add(true);await new Uploader(s.journal,{submit:async()=>"1"},s.committer).flush();
    s.source.text="queued edit";const edit=await s.add(false),index=await s.indexFor(first.fileId);
    if(failure==="missing")s.indexes.get(first.fileId).data=null;
    else await index.put({fileId:first.fileId,revision:"2",path:"private.md",content:"different edit"},"1");
    let sent=0;const uploader=new Uploader(s.journal,{submit:async()=>{sent++;return "3";}},s.committer);
    await assert.rejects(uploader.flush(),/Local base/);assert.equal(sent,0);
    assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),[edit]);
  }
});
test("prepare permits recovery after the local index was committed before queue confirmation",async()=>{
  const s=await setup(),op=await s.add(true);
  await s.committer.commit(op,"1");await s.committer.prepare(op);
  assert.deepEqual(await s.journal.pending(),[op]);
  await new Uploader(s.journal,{submit:async()=>"1"},s.committer).flush();assert.deepEqual(await s.journal.pending(),[]);
});
test("a catalog write failure after enqueue can be recovered before upload",async()=>{
  const s=await setup();s.catalogStorage.fail=true;await assert.rejects(s.add(true));
  const [op]=await s.journal.pending();assert.ok(op);s.catalogStorage.fail=false;
  const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device);
  const committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog);
  await new Uploader(await OperationJournal.load(s.queueStorage),{submit:async()=>"1"},committer).flush();
  assert.deepEqual(await catalog.list(),[{fileId:op.fileId,path:"private.md"}]);
  assert.equal((await (await s.indexFor(op.fileId)).get()).revision,"1");
});
test("preparing a queued creation reads catalog once and still rejects an occupied path",async()=>{
  const s=await setup(),operation=await s.add(true);let reads=0;
  const read=s.catalogStorage.read.bind(s.catalogStorage);s.catalogStorage.read=async()=>{reads++;return read();};
  await s.committer.prepare(operation);assert.equal(reads,1);
  const otherStorage=new Storage(),otherCatalog=new EncryptedCatalog(otherStorage,s.catalogKey,vault,device);
  await otherCatalog.adopt(crypto.randomUUID(),"private.md");
  const otherCommitter=new OutgoingIndexer(vault,device,s.content,s.indexFor,otherCatalog);
  await assert.rejects(otherCommitter.prepare(operation),/collision/);
  assert.deepEqual(await s.journal.pending(),[operation]);assert.equal((await otherCatalog.list()).length,1);
});
test("observed path events wait for an orphaned queued creation to recover its identity",async()=>{
  const s=await setup();s.catalogStorage.fail=true;await assert.rejects(s.add(true));s.catalogStorage.fail=false;
  const [op]=await s.journal.pending(),empty=new Storage();
  const options={vaultId:vault,deviceId:device,configDir:".obsidian",isActive:()=>true,deviceKey:async(_id,purpose)=>({catalog:s.catalogKey,index:s.indexKey,content:s.content})[purpose],
    source:s.source,vault:{allPaths:()=>["renamed.md"]},storage:prefix=>prefix.startsWith("cat-")?s.catalogStorage:prefix.startsWith("out-")?s.queueStorage:prefix.startsWith("idx-")?(s.indexes.get(op.fileId)??empty):empty};
  const observedStorage=new Storage(),worker=new ObservedPathWorker(new ObservedPathJournal(observedStorage,s.catalogKey,vault,device),event=>recordObservedMove(options,event.from,event.to));
  await worker.record({type:"move",from:"private.md",to:"renamed.md"});assert.equal(await worker.process(),"deferred");
  assert.equal((await worker.snapshot()).events[0].event.deferred,true);
  assert.equal(await recordObservedDelete(options,"private.md"),"deferred");
  assert.equal(await recordObservedFolderChange(options,{type:"folder-move",from:"folder",to:"new-folder"}),"deferred");
  assert.equal(await recordObservedFolderChange(options,{type:"folder-delete",path:"folder"}),"deferred");
  const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device),committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog);
  await committer.prepare(op);assert.deepEqual(await catalog.list(),[{fileId:op.fileId,path:"private.md"}]);
  assert.equal(await recordObservedMove(options,"private.md","renamed.md"),"deferred");
  assert.equal((await worker.snapshot()).events.length,1);
  assert.equal(await recordObservedDelete(options,"unrelated.md"),"untracked");
  assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),[op]);
  await new Uploader(await OperationJournal.load(s.queueStorage),{submit:async()=>"1"},committer).flush();
  assert.equal(await worker.process(),"recorded");assert.equal((await worker.snapshot()).events.length,0);
  const [move]=await (await OperationJournal.load(s.queueStorage)).pending();assert.equal(move.fileId,op.fileId);assert.equal(move.baseRevision,"1");
  const revision={cursor:"2",file_id:move.fileId,operation_id:move.operationId,device_id:device,base_revision:move.baseRevision,kind:move.kind,protocol_version:move.protocolVersion,nonce:move.nonce,ciphertext:move.ciphertext};
  const decoded=await openPathOperation(s.content,vault,revision);assert.equal(decoded.from,"private.md");assert.equal(decoded.path,"renamed.md");assert.equal(decoded.content,"private content");
});
test("remote application blocks pending local operations and advances the queue base",async()=>{
  const s=await setup(),op=await s.add(true);let applied=0;const applier=new CoordinatedApplier({apply:async()=>{applied++;}},s.journal);
  const revision={file_id:op.fileId,cursor:"2"};await assert.rejects(applier.apply(revision));assert.equal(applied,0);
  await new Uploader(s.journal,{submit:async()=>"1"},s.committer).flush();await applier.apply(revision);assert.equal(applied,1);
  const pending={...op,operationId:crypto.randomUUID(),baseRevision:"2"};await s.journal.enqueue(pending);assert.equal((await s.journal.pending())[0].baseRevision,"2");
});
test("a matching server revision recovers a lost acknowledgement without dropping different work",async()=>{
  const s=await setup(),op=await s.add(true);let applied=0;
  const applier=new CoordinatedApplier({apply:async()=>{applied++;}},s.journal,s.committer,device);
  const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
  await assert.rejects(applier.apply({...revision,device_id:crypto.randomUUID()}));assert.deepEqual(await s.journal.pending(),[op]);
  await applier.apply(revision);assert.equal(applied,1);assert.deepEqual(await s.journal.pending(),[]);
  assert.equal((await (await s.indexFor(op.fileId)).get()).revision,"1");
});
