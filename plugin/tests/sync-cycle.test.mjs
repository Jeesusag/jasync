import test from "node:test";
import assert from "node:assert/strict";
import { SyncCycle } from "../src/sync-cycle.ts";

test("sync cycles serialize and apply downloads before and after upload",async()=>{
  const calls=[];let release;const gate=new Promise(resolve=>{release=resolve;});
  const cycle=new SyncCycle({download:async()=>{calls.push("download");},queueLocal:async()=>{calls.push("queue");},upload:async()=>{calls.push("upload");if(calls.length===1)await gate;}});
  const first=cycle.run(),second=cycle.run();assert.equal(first,second);release();await first;
  assert.deepEqual(calls,["upload","download","queue","upload","download"]);await cycle.run();assert.equal(calls.length,10);
});
test("download conflict stops local changes and allows a later retry",async()=>{
  let fail=true;const calls=[];const cycle=new SyncCycle({download:async()=>{calls.push("download");if(fail)throw new Error("conflict");},queueLocal:async()=>{calls.push("queue");},upload:async()=>{calls.push("upload");}});
  await assert.rejects(cycle.run(),/conflict/);assert.deepEqual(calls,["upload","download"]);fail=false;await cycle.run();assert.deepEqual(calls,["upload","download","upload","download","queue","upload","download"]);
});
