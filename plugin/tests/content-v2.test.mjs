import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { OperationJournal } from "../src/queue.ts";
import { enqueueLocalMarkdown } from "../src/local-upload.ts";
import { enqueueAttachment } from "../src/local-attachment.ts";
import { decryptMarkdownRevision } from "../src/apply-revision.ts";
import { decryptAttachment } from "../src/attachment-payload.ts";
import { sealPathOperation,openPathOperation } from "../src/path-operation.ts";
import { OutgoingIndexer } from "../src/outgoing-indexer.ts";
import { MixedOutgoingCommitter } from "../src/mixed-outgoing-committer.ts";
import { CoordinatedApplier } from "../src/coordinated-applier.ts";
import { Uploader } from "../src/upload.ts";
import { sealV2 } from "../src/crypto.ts";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";
import { IndexedMarkdownApplier } from "../src/indexed-applier.ts";
import { IndexedAttachmentApplier } from "../src/indexed-attachment-applier.ts";
import { inspectSnapshotRevision } from "../src/snapshot-applier.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),keys={};
  for(const purpose of ["content","index","catalog"])keys[purpose]=await deriveDeviceKey(root,vault,device,purpose);
  const stores=new Map(),indexFor=async id=>{if(!stores.has(id))stores.set(id,new Storage());return new EncryptedIndex(stores.get(id),keys.index,vault,id);};
  const catalog=new EncryptedCatalog(new Storage(),keys.catalog,vault,device),journal=await OperationJournal.load(new Storage());
  return {keys,indexFor,catalog,journal};
}
const revision=(op,cursor)=>({cursor,file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,payload_format:op.payloadFormat,nonce:op.nonce,ciphertext:op.ciphertext});

test("v2 notes and attachments authenticate and commit their own formats",async()=>{
  const s=await setup(),note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic note"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",{deviceId:device});
  const attachment=await enqueueAttachment({list:async()=>["fixture.bin"],readBinary:async()=>Uint8Array.of(0,1,255)},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"fixture.bin",true,".obsidian",{deviceId:device});
  assert.equal(note.payloadFormat,1);assert.equal(attachment.payloadFormat,2);
  const n=revision(note,"1"),a=revision(attachment,"2");
  assert.deepEqual(await decryptMarkdownRevision(s.keys.content,vault,n),{path:"note.md",content:"synthetic note"});
  assert.deepEqual((await decryptAttachment(s.keys.content,vault,a)).bytes,Uint8Array.of(0,1,255));
  await assert.rejects(decryptAttachment(s.keys.content,vault,n));await assert.rejects(decryptMarkdownRevision(s.keys.content,vault,a));
  await assert.rejects(decryptMarkdownRevision(s.keys.content,vault,{...n,device_id:crypto.randomUUID()}));
  await assert.rejects(decryptAttachment(s.keys.content,vault,{...a,payload_format:1}));
  const files=new OutgoingIndexer(vault,device,s.keys.content,s.indexFor,s.catalog),folders={prepare:async()=>{throw new Error("wrong delegate");},commit:async()=>{throw new Error("wrong delegate");}};
  const mixed=new MixedOutgoingCommitter(s.keys.content,vault,files,folders,device);let cursor=0;
  await new Uploader(s.journal,{submit:async()=>String(++cursor)},mixed).flush();
  assert.equal((await (await s.indexFor(note.fileId)).get()).content,"synthetic note");
  assert.equal((await (await s.indexFor(attachment.fileId)).get()).content,"AAH/");
});
test("v2 grouped preparation authenticates each file before adopting the group",async()=>{
  const s=await setup(),note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",{deviceId:device});
  const attachment=await enqueueAttachment({list:async()=>["file.bin"],readBinary:async()=>Uint8Array.of(1,2)},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"file.bin",true,".obsidian",{deviceId:device});
  const storage=new Storage(),catalog=new EncryptedCatalog(storage,s.keys.catalog,vault,device),files=new OutgoingIndexer(vault,device,s.keys.content,s.indexFor,catalog),folders={prepare:async()=>{throw new Error("wrong delegate");},commit:async()=>{throw new Error("wrong delegate");}};
  const mixed=new MixedOutgoingCommitter(s.keys.content,vault,files,folders,device),pending=await s.journal.pending();
  await assert.rejects(mixed.prepareAll([note,{...attachment,payloadFormat:1}]));assert.deepEqual(await catalog.list(),[]);assert.deepEqual(await s.journal.pending(),pending);
  let reads=0;const read=storage.read.bind(storage);storage.read=async()=>{reads++;return read();};
  await mixed.prepareAll(pending);assert.equal(reads,1);assert.deepEqual((await catalog.list()).map(item=>item.path).sort(),["file.bin","note.md"]);
  assert.deepEqual(await s.journal.pending(),pending);
  const wrong=new MixedOutgoingCommitter(s.keys.content,vault,files,folders,crypto.randomUUID());await assert.rejects(wrong.prepareAll(pending));
});
test("v2 downloaded file context is captured before large ciphertext decoding yields",async()=>{
  const s=await setup(),text="x".repeat(2*1024*1024),bytes=new Uint8Array(2*1024*1024).fill(7);
  const note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>text},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",{deviceId:device});
  const attachment=await enqueueAttachment({list:async()=>["file.bin"],readBinary:async()=>bytes},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"file.bin",true,".obsidian",{deviceId:device});
  for(const op of [note,attachment]){
    const current=revision(op,"1");let yielded=false;setTimeout(()=>{yielded=true;current.device_id=crypto.randomUUID();current.ciphertext="invalid";},0);
    const result=op===note?await decryptMarkdownRevision(s.keys.content,vault,current):await decryptAttachment(s.keys.content,vault,current);
    assert.equal(yielded,true);if(op===note)assert.deepEqual(result,{path:"note.md",content:text});else assert.deepEqual(result,{path:"file.bin",bytes});
  }
});
test("v2 file decryption rejects malformed Base64 after structural validation",async()=>{
  const s=await setup(),note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",{deviceId:device});
  const attachment=await enqueueAttachment({list:async()=>["file.bin"],readBinary:async()=>Uint8Array.of(1)},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"file.bin",true,".obsidian",{deviceId:device});
  for(const op of [note,attachment]){
    const current=revision(op,"1");current.ciphertext=current.ciphertext.slice(0,-1)+"!";
    await assert.rejects(op===note?decryptMarkdownRevision(s.keys.content,vault,current):decryptAttachment(s.keys.content,vault,current),/Invalid encrypted payload/);
  }
});
test("v2 writers capture device identity before asynchronous reads and never downgrade",async()=>{
  const s=await setup(),other=crypto.randomUUID(),noteOptions={deviceId:device},attachmentOptions={deviceId:device};
  const note=await enqueueLocalMarkdown({list:async()=>{noteOptions.deviceId=other;return ["note.md"];},readText:async()=>"synthetic"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",noteOptions);
  const attachment=await enqueueAttachment({list:async()=>{attachmentOptions.deviceId=other;return ["fixture.bin"];},readBinary:async()=>Uint8Array.of(1)},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"fixture.bin",true,".obsidian",attachmentOptions);
  assert.equal(note.protocolVersion,2);assert.equal(attachment.protocolVersion,2);
  assert.equal((await decryptMarkdownRevision(s.keys.content,vault,revision(note,"1"))).content,"synthetic");
  assert.deepEqual((await decryptAttachment(s.keys.content,vault,revision(attachment,"2"))).bytes,Uint8Array.of(1));
  const before=await s.journal.pending();
  await assert.rejects(enqueueLocalMarkdown({list:async()=>["other.md"],readText:async()=>"synthetic"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"other.md",true,".obsidian",{}));
  assert.deepEqual(await s.journal.pending(),before);
});

test("v2 path operations keep sender and format bound to validated content",async()=>{
  const s=await setup(),fileId=crypto.randomUUID(),payload={version:3,type:"move",from:"a.md",path:"b.md",format:"markdown",content:"synthetic"};
  const op=await sealPathOperation(s.keys.content,vault,fileId,"1",payload,".obsidian",{deviceId:device}),r=revision(op,"2");
  assert.equal(op.payloadFormat,3);assert.deepEqual(await openPathOperation(s.keys.content,vault,r),payload);
  await assert.rejects(openPathOperation(s.keys.content,vault,{...r,payload_format:4}));
  const invalid=await sealV2(s.keys.content,{vaultId:vault,deviceId:device,fileId,operationId:op.operationId,baseRevision:"1",kind:"put",payloadFormat:3},new TextEncoder().encode('{"version":4,"type":"folder","action":"create","path":"a"}'));
  await assert.rejects(openPathOperation(s.keys.content,vault,{...r,nonce:Buffer.from(invalid.nonce).toString("base64"),ciphertext:Buffer.from(invalid.ciphertext).toString("base64")}));
});

test("v2 note and attachment application replay safely after an index failure",async()=>{
  const s=await setup(),note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic note"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",{deviceId:device});
  const attachment=await enqueueAttachment({list:async()=>["fixture.bin"],readBinary:async()=>Uint8Array.of(1,2,255)},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"fixture.bin",true,".obsidian",{deviceId:device});
  const files=new Map(),receiver={allPaths:()=>[...files.keys()],async createText(path,value){if(files.has(path))throw new Error("exists");files.set(path,value);},async processText(path,fn){files.set(path,fn(files.get(path)));},async createBinary(path,value){if(files.has(path))throw new Error("exists");files.set(path,value.slice());},async processBinary(path,fn){files.set(path,fn(files.get(path).slice()));}};
  const stores=new Map(),intents=new Map(),indexKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),intentKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),catalogKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const indexStore=id=>{if(!stores.has(id)){const storage=new Storage();storage.fail=true;const replace=storage.replace.bind(storage);storage.replace=async value=>{if(storage.fail)throw new Error("disk full");await replace(value);};stores.set(id,storage);}return stores.get(id);};
  const indexFor=async id=>new EncryptedIndex(indexStore(id),indexKey,vault,id),intentFor=async id=>{if(!intents.has(id))intents.set(id,new Storage());return new EncryptedApplyIntent(intents.get(id),intentKey,vault,id);};
  const catalog=()=>new EncryptedCatalog(catalogStore,catalogKey,vault,device),catalogStore=new Storage();
  const noteApplier=()=>new IndexedMarkdownApplier(receiver,vault,async()=>s.keys.content,indexFor,intentFor,".obsidian",catalog());
  const attachmentApplier=()=>new IndexedAttachmentApplier(receiver,vault,async()=>s.keys.content,indexFor,intentFor,catalog());
  const n=revision(note,"1"),a=revision(attachment,"2");
  await assert.rejects(noteApplier().apply(n),/disk full/);assert.equal(files.get("note.md"),"synthetic note");indexStore(note.fileId).fail=false;
  await noteApplier().apply(n);assert.equal((await (await indexFor(note.fileId)).get()).revision,"1");
  await assert.rejects(attachmentApplier().apply(a),/disk full/);assert.deepEqual(files.get("fixture.bin"),Uint8Array.of(1,2,255));indexStore(attachment.fileId).fail=false;
  await attachmentApplier().apply(a);assert.equal((await (await indexFor(attachment.fileId)).get()).revision,"2");
  assert.equal(await (await intentFor(note.fileId)).get(),null);assert.equal(await (await intentFor(attachment.fileId)).get(),null);
});

test("coordinator refuses to confirm a v2 operation with a different format",async()=>{
  const s=await setup(),op=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",{deviceId:device});
  let committed=false,applied=false;const coordinator=new CoordinatedApplier({apply:async()=>{applied=true;}},s.journal,{commit:async()=>{committed=true;}},device);
  await assert.rejects(coordinator.apply({...revision(op,"1"),payload_format:2}),/conflicts/);
  assert.equal(committed,false);assert.equal(applied,false);assert.deepEqual(await s.journal.pending(),[op]);
});

test("readers reject unsupported outer versions even for valid legacy ciphertext",async()=>{
  const s=await setup(),note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true);
  const r={...revision(note,"1"),protocol_version:3};delete r.payload_format;
  await assert.rejects(decryptMarkdownRevision(s.keys.content,vault,r),/Unsupported/);
});

test("outgoing attachment validation honors the configured excluded directory",async()=>{
  const s=await setup(),fileId=crypto.randomUUID(),operationId=crypto.randomUUID(),plain=new TextEncoder().encode(JSON.stringify({version:2,type:"attachment",path:".custom/private.bin",content:"AA=="}));
  for(const mode of [undefined,{deviceId:device,payloadFormat:2}]){
    const op=await sealPendingEnvelope(s.keys.content,{vaultId:vault,fileId,operationId,baseRevision:"0",kind:"put"},plain,mode);
    const committer=new OutgoingIndexer(vault,device,s.keys.content,s.indexFor,s.catalog,".custom");
    await assert.rejects(committer.prepare(op));
  }
  assert.deepEqual(await s.catalog.list(),[]);
});

test("snapshot reconstructs v2 deletions and rejects protocol regression",async()=>{
  const s=await setup(),note=await enqueueLocalMarkdown({list:async()=>["note.md"],readText:async()=>"synthetic"},s.catalog,s.indexFor,s.journal,s.keys.content,vault,"note.md",true,".obsidian",{deviceId:device});
  const base=revision(note,"1"),payload={version:3,type:"delete",path:"note.md"};
  const deleted=await sealPathOperation(s.keys.content,vault,note.fileId,"1",payload,".obsidian",{deviceId:device}),read=async()=>base;
  assert.deepEqual(await inspectSnapshotRevision(vault,".obsidian",async()=>s.keys.content,read,false,revision(deleted,"2")),{path:"note.md",content:"synthetic",format:"markdown",deleted:true});
  const legacy=await sealPathOperation(s.keys.content,vault,note.fileId,"1",payload),regressed={...revision(legacy,"2"),protocol_version:1};delete regressed.payload_format;
  await assert.rejects(inspectSnapshotRevision(vault,".obsidian",async()=>s.keys.content,read,false,regressed),/protocol regressed/);
});
