import test from "node:test";
import assert from "node:assert/strict";
import { importVaultRoot, deriveDeviceKey } from "../src/key-derivation.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedCatalog } from "../src/catalog.ts";
import { OperationJournal } from "../src/queue.ts";
import { enqueueAttachment,enqueueNewAttachment } from "../src/local-attachment.ts";
import { decryptAttachment,maxAttachmentBytes } from "../src/attachment-payload.ts";
import { OutgoingIndexer } from "../src/outgoing-indexer.ts";
import { Uploader } from "../src/upload.ts";
import { LocalScanReviewError } from "../src/local-scan-review.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  const [content,indexKey,catalogKey]=await Promise.all(["content","index","catalog"].map(p=>deriveDeviceKey(root,vault,device,p)));
  const queueStorage=new Storage(),catalogStorage=new Storage(),indexes=new Map();
  const indexFor=async id=>{if(!indexes.has(id))indexes.set(id,new Storage());return new EncryptedIndex(indexes.get(id),indexKey,vault,id);};
  const catalog=new EncryptedCatalog(catalogStorage,catalogKey,vault,device),journal=await OperationJournal.load(queueStorage);
  const source={list:async()=>["synthetic.pdf"],readBinary:async()=>Uint8Array.of(0,1,128,255)};
  const add=approved=>enqueueNewAttachment(source,catalog,indexFor,journal,content,vault,"synthetic.pdf",approved);
  return {content,indexFor,catalogKey,queueStorage,catalogStorage,catalog,journal,source,add};
}
test("new oversized attachment path does not enter the journal",async()=>{
  const s=await setup(),path="界".repeat(85)+".bin";s.source.list=async()=>[path];
  await assert.rejects(enqueueAttachment(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,path,true),/UTF-8 byte limit/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("new malformed Unicode attachment path does not enter the journal",async()=>{
  const s=await setup(),path="bad-\udc00.bin";s.source.list=async()=>[path];
  await assert.rejects(enqueueAttachment(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,path,true),/unpaired surrogate/);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("new oversized attachment is identified for review before enqueue",async()=>{
  const s=await setup();s.source.readBinary=async()=>new Uint8Array(maxAttachmentBytes+1);
  await assert.rejects(s.add(true),error=>error instanceof LocalScanReviewError && error.issues.length===1 && error.issues[0].path==="synthetic.pdf" && error.issues[0].reason==="too-large" && !error.message.includes("synthetic.pdf"));
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("size hints avoid unnecessary reads but never replace the post-read limit",async()=>{
  const s=await setup();let reads=0,size=maxAttachmentBytes+1;
  s.source.sizeHint=async()=>size;s.source.readBinary=async()=>{reads++;return new Uint8Array(maxAttachmentBytes+1);};
  const review=error=>error instanceof LocalScanReviewError && error.issues[0].reason==="too-large";
  await assert.rejects(s.add(true),review);assert.equal(reads,0);
  size=1;await assert.rejects(s.add(true),review);assert.equal(reads,1);
  assert.deepEqual(await s.journal.pending(),[]);assert.deepEqual(await s.catalog.list(),[]);
});
test("new attachment is encrypted and durable before its path is adopted",async()=>{
  const s=await setup();await assert.rejects(s.add(false),/confirmation/);
  const op=await s.add(true);
  assert.ok(!s.queueStorage.data.includes("synthetic.pdf"));assert.ok(!s.catalogStorage.data.includes("synthetic.pdf"));
  const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
  assert.deepEqual((await decryptAttachment(s.content,vault,revision)).bytes,Uint8Array.of(0,1,128,255));
  assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),[op]);
  await assert.rejects(s.add(true),/reconciliation/);
});
test("a substituted attachment base stops before reading or enqueueing content",async()=>{
  const s=await setup(),id=crypto.randomUUID();await s.catalog.adopt(id,"synthetic.pdf");let reads=0;
  s.source.readBinary=async()=>{reads++;return Uint8Array.of(1);};
  const wrong=async()=>({get:async()=>({fileId:crypto.randomUUID(),revision:"1",path:"synthetic.pdf",content:"AQ=="})});
  await assert.rejects(enqueueAttachment(s.source,s.catalog,wrong,s.journal,s.content,vault,"synthetic.pdf",false),/base unavailable/);
  assert.equal(reads,0);assert.deepEqual(await s.journal.pending(),[]);
});
test("catalog failure leaves encrypted attachment in the journal",async()=>{
  const s=await setup();s.catalogStorage.fail=true;await assert.rejects(s.add(true));
  const journal=await OperationJournal.load(s.queueStorage),[op]=await journal.pending();assert.ok(op);
  s.catalogStorage.fail=false;
  const catalog=new EncryptedCatalog(s.catalogStorage,s.catalogKey,vault,device);
  const committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,catalog);
  await committer.prepare(op);
  await new Uploader(journal,{submit:async()=>"1"},committer).flush();
  assert.deepEqual(await journal.pending(),[]);
  assert.deepEqual(await catalog.list(),[{fileId:op.fileId,path:"synthetic.pdf"}]);
  assert.equal((await (await s.indexFor(op.fileId)).get()).content,"AAGA/w==");
});
test("an edited attachment uses its confirmed base and survives a lost acknowledgement",async()=>{
  const s=await setup(),first=await s.add(true),committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,s.catalog);
  await new Uploader(s.journal,{submit:async()=>"1"},committer).flush();
  const enqueue=()=>enqueueAttachment(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,"synthetic.pdf",false);
  assert.equal(await enqueue(),null);
  s.source.readBinary=async()=>Uint8Array.of(9,8,7);
  const edited=await enqueue();assert.equal(edited.fileId,first.fileId);assert.equal(edited.baseRevision,"1");
  let attempts=0;const uploader=new Uploader(s.journal,{submit:async()=>{if(++attempts===1)throw new Error("lost acknowledgement");return "2";}},committer);
  await assert.rejects(uploader.flush());assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),[edited]);
  await uploader.flush();assert.equal((await (await s.indexFor(first.fileId)).get()).content,"CQgH");
});
test("an attachment with a missing confirmed base remains queued without a submission",async()=>{
  const s=await setup(),first=await s.add(true),committer=new OutgoingIndexer(vault,device,s.content,s.indexFor,s.catalog);
  await new Uploader(s.journal,{submit:async()=>"1"},committer).flush();
  s.source.readBinary=async()=>Uint8Array.of(9,8,7);
  const edit=await enqueueAttachment(s.source,s.catalog,s.indexFor,s.journal,s.content,vault,"synthetic.pdf",false);
  const index=await s.indexFor(first.fileId);
  const missingBase={get:async()=>null};
  const reopened=new OutgoingIndexer(vault,device,s.content,async()=>missingBase,s.catalog);
  let sent=0;await assert.rejects(new Uploader(s.journal,{submit:async()=>{sent++;return "2";}},reopened).flush(),/Local base unavailable/);
  assert.equal(sent,0);assert.deepEqual(await (await OperationJournal.load(s.queueStorage)).pending(),[edit]);assert.equal((await index.get()).revision,"1");
});
test("maximum-size synthetic attachment is enqueued and recovered byte for byte",{timeout:60000},async t=>{
  const before=process.memoryUsage().rss,start=performance.now(),s=await setup();
  const bytes=new Uint8Array(maxAttachmentBytes);bytes[0]=1;bytes[Math.floor(bytes.length/2)]=128;bytes[bytes.length-1]=255;
  s.source.readBinary=async()=>bytes;
  const op=await s.add(true),reloaded=await OperationJournal.load(s.queueStorage);
  assert.equal((await reloaded.pending())[0].ciphertext,op.ciphertext);
  const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:device,base_revision:op.baseRevision,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
  const restored=await decryptAttachment(s.content,vault,revision);
  assert.equal(Buffer.compare(restored.bytes,bytes),0);
  t.diagnostic(`16 MiB synthetic fixture: ${Math.round(performance.now()-start)} ms, end RSS delta ${Math.round((process.memoryUsage().rss-before)/1024/1024)} MiB (Node only; not peak or mobile)`);
});
