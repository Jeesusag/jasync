import test from "node:test";
import assert from "node:assert/strict";
import { ObsidianJournalStorage } from "../src/obsidian-storage.ts";
import { OperationJournal } from "../src/queue.ts";
import { DownloadJournal,Downloader } from "../src/download.ts";
import { Uploader } from "../src/upload.ts";

const op = {operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext:"AAAAAAAAAAAAAAAAAAAAAA=="};
class Adapter {
  files = new Map();
  fail = false;
  async exists(path) { return this.files.has(path); }
  async read(path) { if (!this.files.has(path)) throw new Error("missing"); return this.files.get(path); }
  async write(path, value) { if (this.fail) { this.files.set(path, value.slice(0, 8)); throw new Error("interrupted"); } this.files.set(path, value); }
}
test("incremental checksums match legacy Web Crypto JSON encoding",async()=>{
  const payloads=["",'quotes \" slash \\ newline\n nul\0',"a".repeat(65535)+"😀"+"b".repeat(65536),"\ud800x\udc00", "é漢字"];
  for(const payload of payloads){
    const adapter=new Adapter(),storage=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
    await storage.read();
    await storage.replace(payload);
    for(const text of adapter.files.values()){
      const record=JSON.parse(text),bytes=new TextEncoder().encode(JSON.stringify(["jasync-journal",1,record.sequence,payload]));
      const expected=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
      assert.equal(record.checksum,expected);
    }
    assert.equal(await new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync").read(),payload);
  }
});
test("hashing a large journal yields to other tasks before writing",async()=>{
  const adapter=new Adapter(),storage=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  let timerRan=false,firstWriteSawTimer=false;
  setTimeout(()=>{timerRan=true;},0);
  const write=adapter.write.bind(adapter);
  adapter.write=async(path,value)=>{if(!adapter.files.size)firstWriteSawTimer=timerRan;await write(path,value);};
  const payload="A".repeat(3*1024*1024);
  await storage.read();
  await storage.replace(payload);
  assert.equal(firstWriteSawTimer,true);
  assert.equal(await new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync").read(),payload);
});
test("stale independent queue instances cannot overwrite a committed operation",async()=>{
  const adapter=new Adapter(),storage=()=>new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const first=await OperationJournal.load(storage()),second=await OperationJournal.load(storage());
  await first.enqueue(op);
  const other={...op,operationId:"30000000-0000-4000-8000-000000000002",fileId:"40000000-0000-4000-8000-000000000002"};
  await assert.rejects(second.enqueue(other),/changed since it was read/);
  assert.deepEqual(await (await OperationJournal.load(storage())).pending(),[op]);
});
test("concurrent first writes are serialized and the stale writer fails",async()=>{
  const adapter=new Adapter(),first=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync"),second=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  assert.equal(await first.read(),null);assert.equal(await second.read(),null);
  const results=await Promise.allSettled([first.replace("one"),second.replace("two")]);
  assert.equal(results.filter(result=>result.status==="fulfilled").length,1);
  assert.match(results.find(result=>result.status==="rejected").reason.message,/changed since it was read/);
  assert.equal(await new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync").read(),"one");
});
test("storage rejects a blind write and remains usable after reading",async()=>{
  const adapter=new Adapter(),storage=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  await assert.rejects(storage.replace("value"),/read before writing/);assert.equal(adapter.files.size,0);
  assert.equal(await storage.read(),null);await storage.replace("value");assert.equal(await storage.read(),"value");
});
test("ambiguous completed write poisons the instance and reopening discovers the committed payload",async()=>{
  const adapter=new Adapter(),storage=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  await storage.read();await storage.replace("old");
  const write=adapter.write.bind(adapter);
  adapter.write=async(path,value)=>{await write(path,value);throw new Error("lost acknowledgement");};
  await assert.rejects(storage.replace("new"),/lost acknowledgement/);
  await assert.rejects(storage.read(),/must be reopened/);
  await assert.rejects(storage.replace("old"),/must be reopened/);
  adapter.write=write;
  const reopened=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  assert.equal(await reopened.read(),"new");
});
test("a competing change to the other valid slot prevents a write acknowledgement",async()=>{
  const adapter=new Adapter(),storage=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  await storage.read();await storage.replace("old");const write=adapter.write.bind(adapter);
  adapter.write=async(path,value)=>{
    await write(path,value);
    const other=[...adapter.files.keys()].find(candidate=>candidate!==path),record=JSON.parse(adapter.files.get(other));
    record.payload="other writer";
    const bytes=new TextEncoder().encode(JSON.stringify(["jasync-journal",1,record.sequence,record.payload]));
    record.checksum=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
    adapter.files.set(other,JSON.stringify(record));
  };
  await assert.rejects(storage.replace("new"),/slots changed/);await assert.rejects(storage.read(),/must be reopened/);
  assert.equal([...adapter.files.values()].some(text=>JSON.parse(text).payload==="other writer"),true);
  assert.equal([...adapter.files.values()].some(text=>JSON.parse(text).payload==="new"),true);
});
test("waiting readers observe complete slots after the writer releases the lock",async()=>{
  const adapter=new Adapter(),first=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync"),second=new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  await first.read();let release,entered;const waiting=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
  const write=adapter.write.bind(adapter);let writes=0;
  adapter.write=async(path,value)=>{await write(path,value);if(++writes===1){entered();await waiting;}};
  const writing=first.replace("value");await started;let readFinished=false;
  const reading=second.read().then(value=>{readFinished=true;return value;});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(readFinished,false);
  release();await writing;assert.equal(await reading,"value");
});
test("queue reopening after ambiguous local confirmation keeps the committed base",async()=>{
  const adapter=new Adapter(),storage=()=>new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const journal=await OperationJournal.load(storage());await journal.enqueue(op);
  const write=adapter.write.bind(adapter);adapter.write=async(path,value)=>{await write(path,value);throw new Error("lost local acknowledgement");};
  let sent=0,committed=0;
  await assert.rejects(new Uploader(journal,{submit:async()=>{sent++;return "1";}},{commit:async()=>{committed++;}}).flush(),/lost local acknowledgement/);
  adapter.write=write;const reopened=await OperationJournal.load(storage());
  assert.deepEqual(await reopened.pending(),[]);assert.equal(await reopened.confirmedBase(op.fileId),"1");assert.equal(sent,1);assert.equal(committed,1);
});
test("download reopening after ambiguous cursor commit does not reapply the change",async()=>{
  const adapter=new Adapter(),storage=()=>new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const journal=await DownloadJournal.load(storage()),revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};
  const write=adapter.write.bind(adapter);let writes=0,applied=0;
  adapter.write=async(path,value)=>{await write(path,value);if(++writes===3)throw new Error("lost local acknowledgement");};
  const source={changes:async cursor=>cursor==="0"?[revision]:[]},applier={apply:async()=>{applied++;}};
  await assert.rejects(new Downloader(journal,source,applier).drain(),/lost local acknowledgement/);
  adapter.write=write;const reopened=await DownloadJournal.load(storage());
  assert.equal(reopened.snapshot().cursor,"1");assert.equal(reopened.snapshot().inflight,null);
  assert.equal(await new Downloader(reopened,source,applier).drain(),0);assert.equal(applied,1);
});
test("journal survives adapter reconstruction and stores no plaintext paths", async () => {
  const adapter = new Adapter(); const storage = () => new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const queue = await OperationJournal.load(storage()); await queue.enqueue(op);
  assert.deepEqual(await (await OperationJournal.load(storage())).pending(), [op]);
  await queue.confirm(op.operationId,"1");
  assert.deepEqual(await (await OperationJournal.load(storage())).pending(), []);
  for (const value of adapter.files.values()) assert.equal(value.includes("synthetic.md"),false);
});
test("torn slot stops recovery instead of silently rolling back", async () => {
  const adapter = new Adapter(); const storage = () => new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const queue = await OperationJournal.load(storage()); await queue.enqueue(op);
  adapter.fail = true; await assert.rejects(queue.confirm(op.operationId,"1"));
  adapter.fail = false; await assert.rejects(OperationJournal.load(storage()), /damaged/);
});
test("ambiguous duplicate slot fields stop recovery",async()=>{
  const adapter=new Adapter(),storage=()=>new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const queue=await OperationJournal.load(storage());await queue.enqueue(op);
  const [path,text]=adapter.files.entries().next().value;
  adapter.files.set(path,text.replace('"payload":','"payload":"misleading","payl\\u006fad":'));
  await assert.rejects(OperationJournal.load(storage()),/damaged/);
});
test("missing slot after a later commit fails closed instead of restoring an old queue",async()=>{
  const adapter=new Adapter(),storage=()=>new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const queue=await OperationJournal.load(storage());await queue.enqueue(op);await queue.confirm(op.operationId,"1");
  const records=[...adapter.files.entries()].map(([path,text])=>({path,sequence:JSON.parse(text).sequence})).sort((a,b)=>b.sequence-a.sequence);
  adapter.files.delete(records[0].path);
  await assert.rejects(OperationJournal.load(storage()),/missing/);
});
test("losing one initial mirror retains the same queued operation",async()=>{
  const adapter=new Adapter(),storage=()=>new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync");
  const queue=await OperationJournal.load(storage());await queue.enqueue(op);
  const records=[...adapter.files.entries()].map(([path,text])=>({path,sequence:JSON.parse(text).sequence})).sort((a,b)=>b.sequence-a.sequence);
  adapter.files.delete(records[0].path);
  const reopened=await OperationJournal.load(storage());assert.deepEqual(await reopened.pending(),[op]);
  await reopened.confirm(op.operationId,"1");assert.deepEqual(await (await OperationJournal.load(storage())).pending(),[]);
});
