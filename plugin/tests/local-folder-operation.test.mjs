import test from "node:test";
import assert from "node:assert/strict";
import { enqueueReviewedFolderOperation,recoverPendingFolderCreation } from "../src/local-folder-operation.ts";
import { FolderRevisionApplier,previewFolderRevision } from "../src/folder-revision-applier.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { OperationJournal } from "../src/queue.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { FolderOutgoingCommitter } from "../src/folder-outgoing-committer.ts";
import { Uploader } from "../src/upload.ts";
import { MixedOutgoingCommitter } from "../src/mixed-outgoing-committer.ts";
import { OutgoingIndexer } from "../src/outgoing-indexer.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { enqueueLocalMarkdown } from "../src/local-upload.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),keys={};
  for(const purpose of ["content","index","catalog"])keys[purpose]=await deriveDeviceKey(root,vault,device,purpose);
  const catStorage=new Storage(),queueStorage=new Storage(),indexes=new Map(),source={entries:[],async listEntries(){return this.entries.map(item=>({...item}));}};let active=true;
  const catalog=()=>new EncryptedCatalog(catStorage,keys.catalog,vault,device,".obsidian",true);
  const indexFor=async id=>{if(!indexes.has(id))indexes.set(id,new Storage());return new EncryptedFolderIndex(indexes.get(id),keys.index,vault,id);};
  const journal=await OperationJournal.load(queueStorage);
  const options=()=>({vaultId:vault,deviceId:device,source,catalog:catalog(),indexFor,journal,contentKey:keys.content,isActive:()=>active});
  return {keys,source,catStorage,queueStorage,catalog,indexFor,journal,options,close:()=>{active=false;}};
}
const folder=path=>({path,kind:"folder"});
const rev=(op,cursor)=>({cursor,file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});
test("reviewed local empty-folder operations retain identity through the encrypted queue",async()=>{
  const s=await setup();let id,base="0";
  const actions=[{version:4,type:"folder",action:"create",path:"a"},{version:4,type:"folder",action:"move",from:"a",path:"b"},{version:4,type:"folder",action:"delete",path:"b"},{version:4,type:"folder",action:"restore",path:"b"}];
  for(let i=0;i<actions.length;i++){
    const action=actions[i];s.source.entries=action.action==="delete"?[]:[folder(action.path)];
    const op=await enqueueReviewedFolderOperation(s.options(),action);id??=op.fileId;
    assert.equal(op.fileId,id);assert.equal(op.baseRevision,base);assert.deepEqual(await s.journal.pending(),[op]);
    const stored=rev(op,String(i+1)),applier=new FolderRevisionApplier(vault,s.source,s.catalog(),s.indexFor,async()=>s.keys.content,()=>true),preview=await previewFolderRevision(s.keys.content,vault,stored);
    await applier.applyReviewed(stored,preview.proof);await s.journal.confirm(op.operationId,stored.cursor);base=stored.cursor;
  }
  assert.deepEqual(await s.journal.pending(),[]);assert.equal((await (await s.indexFor(id)).get()).revision,"4");
});
test("failed creation catalog write retains ciphertext and reconstructs its folder identity",async()=>{
  const s=await setup();s.source.entries=[folder("a")];s.catStorage.fail=true;
  await assert.rejects(enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"}),/disk full/);s.catStorage.fail=false;
  const [op]=await s.journal.pending();assert.ok(op);assert.deepEqual(await s.catalog().list(),[]);
  await assert.rejects(recoverPendingFolderCreation(s.options(),{...op,ciphertext:"A".repeat(op.ciphertext.length)}),/unavailable/);
  await recoverPendingFolderCreation(s.options(),op);await recoverPendingFolderCreation(s.options(),op);
  assert.deepEqual(await s.catalog().list(),[{fileId:op.fileId,path:"a",kind:"folder"}]);assert.deepEqual(await s.journal.pending(),[op]);
});
test("a lost queue-write acknowledgement can recover the same folder creation",async()=>{
  const s=await setup();s.source.entries=[folder("a")];
  const replace=s.queueStorage.replace.bind(s.queueStorage);s.queueStorage.replace=async value=>{await replace(value);throw new Error("response lost");};
  await assert.rejects(enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"}),/response lost/);s.queueStorage.replace=replace;
  const reopened=await OperationJournal.load(s.queueStorage),[op]=await reopened.pending();assert.ok(op);assert.deepEqual(await s.catalog().list(),[]);
  await recoverPendingFolderCreation({...s.options(),journal:reopened},op);
  assert.deepEqual(await s.catalog().list(),[{fileId:op.fileId,path:"a",kind:"folder"}]);assert.deepEqual(await reopened.pending(),[op]);
});
test("local folder enqueue blocks nonempty, untracked and closed sessions",async()=>{
  const s=await setup(),create={version:4,type:"folder",action:"create",path:"a"};
  s.source.entries=[folder("a"),{path:"a/private.tmp",kind:"file"}];await assert.rejects(enqueueReviewedFolderOperation(s.options(),create),/contents require review/);
  s.source.entries=[];await assert.rejects(enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"delete",path:"a"}),/Tracked folder unavailable/);
  s.source.listEntries=async()=>{s.close();return [folder("a")];};await assert.rejects(enqueueReviewedFolderOperation(s.options(),create),/session closed/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog().list(),[]);
});
test("a cancellation fence blocks new folder work and catalog recovery",async()=>{
  const s=await setup();s.source.entries=[folder("a")];
  const op=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"});await s.journal.beginCancellation(op.operationId);
  await assert.rejects(recoverPendingFolderCreation(s.options(),op),/Cancellation recovery/);
  s.source.entries=[folder("a"),folder("b")];await assert.rejects(enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"b"}),/Cancellation recovery/);
  assert.deepEqual(await s.journal.pending(),[op]);assert.equal((await s.journal.cancellation()).operation.operationId,op.operationId);
});
test("folder uploader retries identical ciphertext after a lost server acknowledgement",async()=>{
  const s=await setup();s.source.entries=[folder("a")];const op=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"});
  let calls=0,stored;const transport={submit:async input=>{calls++;if(stored)assert.deepEqual(input,stored);else stored={...input};if(calls===1)throw new Error("response lost");return "1";}};
  await assert.rejects(new Uploader(s.journal,transport,new FolderOutgoingCommitter(s.options())).flush(),/response lost/);
  assert.deepEqual(await s.journal.pending(),[op]);await new Uploader(s.journal,transport,new FolderOutgoingCommitter(s.options())).flush();
  assert.equal(calls,2);assert.deepEqual(await s.journal.pending(),[]);assert.equal((await (await s.indexFor(op.fileId)).get()).revision,"1");
});
test("v2 folder uploader retains its operation across a lost acknowledgement",async()=>{
  const s=await setup();s.source.entries=[folder("a")];const op=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"},2);
  assert.equal(op.protocolVersion,2);assert.equal(op.payloadFormat,4);
  const folders=new FolderOutgoingCommitter(s.options()),files={prepare:async()=>{throw new Error("wrong delegate");},commit:async()=>{throw new Error("wrong delegate");}};
  await assert.rejects(new MixedOutgoingCommitter(s.keys.content,vault,files,folders).prepare(op),/Device identity required/);
  const mixed=new MixedOutgoingCommitter(s.keys.content,vault,files,folders,device);let calls=0;
  const transport={submit:async input=>{assert.deepEqual(input,op);if(++calls===1)throw new Error("lost response");return "1";}};
  await assert.rejects(new Uploader(s.journal,transport,mixed).flush(),/lost response/);
  assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),[op]);
  await new Uploader(s.journal,transport,mixed).flush();
  assert.equal((await (await s.indexFor(op.fileId)).get()).revision,"1");assert.deepEqual(await s.journal.pending(),[]);
});
test("v2 folder enqueue captures device identity before filesystem inspection",async()=>{
  const s=await setup(),options=s.options();s.source.listEntries=async()=>{options.deviceId=crypto.randomUUID();return [folder("a")];};
  const op=await enqueueReviewedFolderOperation(options,{version:4,type:"folder",action:"create",path:"a"},2);
  const r={...rev(op,"1"),protocol_version:2,payload_format:4};
  assert.equal((await previewFolderRevision(s.keys.content,vault,r)).operation.path,"a");
});
test("v2 folder creation recovers after catalog persistence fails",async()=>{
  const s=await setup();s.source.entries=[folder("a")];s.catStorage.fail=true;
  await assert.rejects(enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"},2),/disk full/);
  s.catStorage.fail=false;const [op]=await (await OperationJournal.load(s.queueStorage)).pending();assert.equal(op.protocolVersion,2);
  await recoverPendingFolderCreation(s.options(),op);assert.equal((await s.catalog().list())[0].fileId,op.fileId);
  await new Uploader(s.journal,{submit:async()=>"1"},new FolderOutgoingCommitter(s.options())).flush();
  assert.equal((await (await s.indexFor(op.fileId)).get()).revision,"1");
});
test("v2 reviewed folder operations retain identity through move, delete and restore",async()=>{
  const s=await setup();let id;
  const actions=[{version:4,type:"folder",action:"create",path:"a"},{version:4,type:"folder",action:"move",from:"a",path:"b"},{version:4,type:"folder",action:"delete",path:"b"},{version:4,type:"folder",action:"restore",path:"b"}];
  for(let i=0;i<actions.length;i++){
    const action=actions[i];s.source.entries=action.action==="delete"?[]:[folder(action.path)];
    const op=await enqueueReviewedFolderOperation(s.options(),action,2);id??=op.fileId;
    assert.equal(op.fileId,id);assert.equal(op.baseRevision,String(i));assert.equal(op.payloadFormat,4);
    await new Uploader(s.journal,{submit:async()=>String(i+1)},new FolderOutgoingCommitter(s.options())).flush();
    const state=await (await s.indexFor(id)).get();assert.equal(state.revision,String(i+1));assert.equal(!!state.deleted,action.action==="delete");
  }
  assert.deepEqual(await s.journal.pending(),[]);
});
test("folder uploader recovers a move after index commit and catalog failure",async()=>{
  const s=await setup();s.source.entries=[folder("a")];const first=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"});
  await new Uploader(s.journal,{submit:async()=>"1"},new FolderOutgoingCommitter(s.options())).flush();
  s.source.entries=[folder("b")];const moved=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"move",from:"a",path:"b"});let calls=0;
  const transport={submit:async input=>{assert.deepEqual(input,moved);calls++;if(calls===1)s.catStorage.fail=true;return "2";}};
  await assert.rejects(new Uploader(s.journal,transport,new FolderOutgoingCommitter(s.options())).flush(),/disk full/);s.catStorage.fail=false;
  assert.deepEqual(await s.journal.pending(),[moved]);assert.equal((await (await s.indexFor(first.fileId)).get()).revision,"2");assert.equal((await s.catalog().list())[0].path,"a");
  await new Uploader(s.journal,transport,new FolderOutgoingCommitter(s.options())).flush();
  assert.equal(calls,2);assert.equal((await s.catalog().list())[0].path,"b");assert.deepEqual(await s.journal.pending(),[]);
});
test("folder uploader reconstructs an orphaned creation before submission",async()=>{
  const s=await setup();s.source.entries=[folder("a")];s.catStorage.fail=true;
  await assert.rejects(enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"}),/disk full/);
  s.catStorage.fail=false;const [op]=await s.journal.pending();let calls=0;
  await new Uploader(s.journal,{submit:async input=>{calls++;assert.deepEqual(input,op);assert.deepEqual(await s.catalog().list(),[{fileId:op.fileId,path:"a",kind:"folder"}]);return "1";}},new FolderOutgoingCommitter(s.options())).flush();
  assert.equal(calls,1);assert.deepEqual(await s.journal.pending(),[]);assert.equal((await (await s.indexFor(op.fileId)).get()).revision,"1");
});
test("folder committer rejects changed or cancelled queued operations",async()=>{
  const s=await setup();s.source.entries=[folder("a")];const op=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"});
  const committer=new FolderOutgoingCommitter(s.options());
  await assert.rejects(committer.commit({...op,ciphertext:"A".repeat(op.ciphertext.length)},"1"),/Queued folder operation unavailable/);
  await s.journal.beginCancellation(op.operationId);
  await assert.rejects(committer.prepare(op),/Cancellation recovery/);await assert.rejects(committer.commit(op,"1"),/Cancellation recovery/);
  assert.equal(await (await s.indexFor(op.fileId)).get(),null);assert.deepEqual(await s.journal.pending(),[op]);
});
test("mixed uploader authenticates and routes a note and an empty folder",async()=>{
  const s=await setup(),fileStores=new Map(),fileIndex=async id=>{if(!fileStores.has(id))fileStores.set(id,new Storage());return new EncryptedIndex(fileStores.get(id),s.keys.index,vault,id);};
  const note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic"},s.catalog(),fileIndex,s.journal,s.keys.content,vault,"note.md",true);
  s.source.entries=[folder("a"),{path:"note.md",kind:"file"}];const dir=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"});
  const mixed=new MixedOutgoingCommitter(s.keys.content,vault,new OutgoingIndexer(vault,device,s.keys.content,fileIndex,s.catalog()),new FolderOutgoingCommitter(s.options()));
  let cursor=0;await new Uploader(s.journal,{submit:async()=>String(++cursor)},mixed).flush();
  assert.equal((await (await fileIndex(note.fileId)).get()).content,"synthetic");assert.equal((await (await s.indexFor(dir.fileId)).get()).revision,"2");assert.deepEqual(await s.journal.pending(),[]);
});
test("mixed preparation groups legacy notes without reordering a folder operation",async()=>{
  const s=await setup(),fileStores=new Map(),fileIndex=async id=>{if(!fileStores.has(id))fileStores.set(id,new Storage());return new EncryptedIndex(fileStores.get(id),s.keys.index,vault,id);};
  const note=path=>enqueueLocalMarkdown({list:async()=>[path],readText:async()=>"synthetic"},s.catalog(),fileIndex,s.journal,s.keys.content,vault,path,true);
  const first=await note("a.md"),second=await note("b.md");
  s.source.entries=[folder("empty"),{path:"a.md",kind:"file"},{path:"b.md",kind:"file"}];
  const dir=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"empty"});
  const third=await note("c.md");s.source.entries.push({path:"c.md",kind:"file"});
  const files=new OutgoingIndexer(vault,device,s.keys.content,fileIndex,s.catalog()),folders=new FolderOutgoingCommitter(s.options()),calls=[];
  const group=files.prepareAll.bind(files),single=folders.prepare.bind(folders);
  files.prepareAll=async(items,check)=>{calls.push(items.map(item=>item.operationId));await group(items,check);};
  folders.prepare=async item=>{calls.push([item.operationId]);await single(item);};
  const mixed=new MixedOutgoingCommitter(s.keys.content,vault,files,folders,device),pending=await s.journal.pending();
  await mixed.prepareAll(pending);assert.deepEqual(calls,[[first.operationId,second.operationId],[dir.operationId],[third.operationId]]);
  assert.deepEqual(await s.journal.pending(),pending);
  await assert.rejects(mixed.prepareAll([{...first,fileId:crypto.randomUUID()}]));assert.deepEqual(await s.journal.pending(),pending);
});
test("mixed uploader rejects unauthenticated and unknown versions before submission",async()=>{
  const s=await setup();s.source.entries=[folder("a")];const op=await enqueueReviewedFolderOperation(s.options(),{version:4,type:"folder",action:"create",path:"a"});
  const delegate={prepare:async()=>{},commit:async()=>{}},mixed=new MixedOutgoingCommitter(s.keys.content,vault,delegate,delegate);
  await assert.rejects(mixed.prepare({...op,fileId:"30000000-0000-4000-8000-000000000001"}));
  const {seal}=await import("../src/crypto.ts"),{encodeBase64}=await import("../src/base64.ts");
  const envelope=await seal(s.keys.content,{vaultId:vault,fileId:op.fileId,operationId:op.operationId,baseRevision:op.baseRevision,kind:op.kind},new TextEncoder().encode('{"version":99}'));
  await assert.rejects(mixed.prepare({...op,nonce:encodeBase64(envelope.nonce),ciphertext:encodeBase64(envelope.ciphertext)}),/Unsupported encrypted operation/);
  const ambiguous=await seal(s.keys.content,{vaultId:vault,fileId:op.fileId,operationId:op.operationId,baseRevision:op.baseRevision,kind:op.kind},new TextEncoder().encode('{"version":1,"ver\\u0073ion":4}'));
  await assert.rejects(mixed.prepare({...op,nonce:encodeBase64(ambiguous.nonce),ciphertext:encodeBase64(ambiguous.ciphertext)}),/Duplicate/);
  assert.deepEqual(await s.journal.pending(),[op]);assert.equal(await (await s.indexFor(op.fileId)).get(),null);
});
