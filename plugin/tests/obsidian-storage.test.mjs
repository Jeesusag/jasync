import test from "node:test";
import assert from "node:assert/strict";
import { ObsidianJournalStorage } from "../src/obsidian-storage.ts";
import { OperationJournal } from "../src/queue.ts";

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
  await storage.replace(payload);
  assert.equal(firstWriteSawTimer,true);
  assert.equal(await new ObsidianJournalStorage(adapter,".obsidian/plugins/jasync").read(),payload);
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
