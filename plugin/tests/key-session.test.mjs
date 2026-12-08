import test from "node:test";
import assert from "node:assert/strict";
import { KeySession } from "../src/key-session.ts";
import { seal,open } from "../src/crypto.ts";

const vault="10000000-0000-4000-8000-000000000001";
class Server {envelope=null;writes=0;fail=true;async storeRecovery(envelope){this.writes++;if(this.fail){this.fail=false;throw new Error("lost ACK");}this.envelope=envelope;}async recovery(){return this.envelope;}}
test("key session requires confirmation, retries and unlocks without storing recovery code",async()=>{
  const server=new Server(),first=new KeySession();const code=await first.prepare(vault);
  await assert.rejects(first.publish("incorrect",server));assert.equal(server.writes,0);
  await assert.rejects(first.publish(code,server));assert.equal(first.pendingCode,code);
  await first.publish(code,server);assert.equal(first.pendingCode,null);assert.equal(first.isUnlocked,true);
  assert.ok(!JSON.stringify(server.envelope).includes(code));
  const context={vaultId:vault,fileId:"40000000-0000-4000-8000-000000000001",operationId:"30000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put"};
  const device="20000000-0000-4000-8000-000000000001";
  const payload=new TextEncoder().encode("synthetic"),contentKey=await first.deviceKey(device,"content");assert.equal(contentKey.extractable,false);const encrypted=await seal(contentKey,context,payload);
  let recoveryCalls=0;
  await assert.rejects(first.unlock("invalid",vault,{recovery:async()=>{recoveryCalls++;throw new Error("must not be called");}}),/already unlocked/);
  assert.equal(recoveryCalls,0);assert.deepEqual(await open(await first.deviceKey(device,"content"),context,encrypted),payload);
  const indexKey=await first.deviceKey(device,"index");await assert.rejects(open(indexKey,context,encrypted));
  first.lock();await assert.rejects(first.deviceKey(device,"content"));
  const second=new KeySession();await second.unlock(code,vault,server);assert.deepEqual(await open(await second.deviceKey(device,"content"),context,encrypted),payload);second.lock();
});
