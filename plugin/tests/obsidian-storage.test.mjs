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
