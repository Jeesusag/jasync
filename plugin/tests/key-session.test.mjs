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
test("publication retains the pending recovery material until exact server readback",async()=>{
  const session=new KeySession(),code=await session.prepare(vault);let stored=null,mode="missing",writes=0;
  assert.equal(session.pendingMayBePublished,false);assert.equal(session.isBusy,false);
  const server={
    storeRecovery:async envelope=>{writes++;if(mode==="mutated")envelope.nonce="A".repeat(16);stored={...envelope};},
    recovery:async()=>{
      if(mode==="missing")throw new Error("readback unavailable");
      if(mode==="different")return {...stored,ciphertext:"A".repeat(64)};
      if(mode==="extra")return {...stored,extra:true};
      return {...stored};
    }
  };
  for(const value of ["missing","different","extra","mutated"]){
    mode=value;await assert.rejects(session.publish(code,server));
    assert.equal(session.pendingCode,code);assert.equal(session.isUnlocked,false);assert.equal(session.pendingMayBePublished,true);
  }
  mode="valid";await session.publish(code,server);assert.equal(writes,5);
  assert.equal(session.pendingCode,null);assert.equal(session.isUnlocked,true);assert.equal(session.pendingMayBePublished,false);
  const restored=new KeySession();await restored.unlock(code,vault,server);
  assert.equal(restored.isUnlocked,true);restored.lock();session.lock();
});
test("locking while recovery readback is pending never unlocks the old session",async()=>{
  const session=new KeySession(),code=await session.prepare(vault);let saved,enter,release;
  const entered=new Promise(resolve=>{enter=resolve;}),waiting=new Promise(resolve=>{release=resolve;});
  const server={storeRecovery:async envelope=>{saved=envelope;},recovery:async()=>{enter();await waiting;return saved;}};
  const publishing=session.publish(code,server);await entered;session.lock();release();
  await assert.rejects(publishing,/session closed/);assert.equal(session.isUnlocked,false);assert.equal(session.pendingCode,null);
});
test("session guard stays invalid after lock and unlock even for the same vault",async()=>{
  const server=new Server(),session=new KeySession(),code=await session.prepare(vault);server.fail=false;await session.publish(code,server);
  const active=session.activeFor(vault),wrongVault=session.activeFor("10000000-0000-4000-8000-000000000002");
  assert.equal(active(),true);assert.equal(wrongVault(),false);
  session.lock();assert.equal(active(),false);await session.unlock(code,vault,server);
  assert.equal(active(),false);assert.equal(session.activeFor(vault)(),true);session.lock();
});
test("derived keys are reused only within the same unlocked session",async()=>{
  const server=new Server(),session=new KeySession(),code=await session.prepare(vault);server.fail=false;await session.publish(code,server);
  const device="20000000-0000-4000-8000-000000000001";
  const [first,concurrent]=await Promise.all([session.deviceKey(device,"content"),session.deviceKey(device,"content")]);
  assert.equal(first,concurrent);assert.equal(await session.deviceKey(device,"content"),first);
  assert.notEqual(await session.deviceKey(device,"index"),first);
  for(let i=1;i<=64;i++)await session.deviceKey(`20000000-0000-4000-8000-${String(i+10).padStart(12,"0")}`,"content");
  assert.notEqual(await session.deviceKey(device,"content"),first);
  const interrupted=session.deviceKey("20000000-0000-4000-8000-000000000002","content");session.lock();
  await assert.rejects(interrupted,/session closed/);
  await session.unlock(code,vault,server);assert.notEqual(await session.deviceKey(device,"content"),first);session.lock();
});
test("closing a key session stops reporting progress from the old derivation",async()=>{
  const session=new KeySession(),values=[];
  const pending=session.prepare(vault,percent=>{values.push(percent);session.lock();});
  await assert.rejects(pending,/session closed/);assert.equal(values.length,1);assert.equal(session.pendingCode,null);assert.equal(session.isUnlocked,false);
});
