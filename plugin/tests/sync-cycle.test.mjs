import { NetworkError,OfflineStagingError,retryableSyncError,syncFailureStatus } from "../src/retry.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { SyncCycle } from "../src/sync-cycle.ts";
import { RevisionConflictError,TransportError } from "../src/transport.ts";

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
test("offline changes are queued before reporting the network failure",async()=>{
  const calls=[];const cycle=new SyncCycle({upload:async()=>{calls.push("upload");},download:async()=>{calls.push("download");throw new NetworkError();},queueLocal:async()=>{calls.push("queue");}});
  await assert.rejects(cycle.run(),/Network request failed/);assert.deepEqual(calls,["upload","download","queue"]);
});
test("offline staging failure preserves both causes and is not retried automatically",async()=>{
  const network=new NetworkError(),local=new Error("synthetic private path"),calls=[];
  const cycle=new SyncCycle({upload:async()=>{calls.push("upload");throw network;},download:async()=>{calls.push("download");},queueLocal:async()=>{calls.push("queue");throw local;}});
  await assert.rejects(cycle.run(),error=>{
    assert.ok(error instanceof OfflineStagingError);assert.equal(error.networkError,network);assert.equal(error.localError,local);
    assert.equal(retryableSyncError(error),false);assert.match(syncFailureStatus(error),/cambios locales requieren revisión/);
    assert.doesNotMatch(error.message,/synthetic private path/);return true;
  });
  assert.deepEqual(calls,["upload","queue"]);
});
test("a local TypeError never triggers offline staging",async()=>{
  const calls=[],cycle=new SyncCycle({upload:async()=>{calls.push("upload");throw new TypeError("bad local state");},download:async()=>{calls.push("download");},queueLocal:async()=>{calls.push("queue");}});
  await assert.rejects(cycle.run(),/bad local state/);assert.deepEqual(calls,["upload"]);
});
test("a conflict on the newly queued upload stages the remote revision",async()=>{
  const calls=[];let uploads=0;const cycle=new SyncCycle({upload:async()=>{calls.push("upload");if(++uploads===2)throw new RevisionConflictError();},download:async()=>{calls.push("download");},queueLocal:async()=>{calls.push("queue");}});
  await assert.rejects(cycle.run(),error=>error.status===409);assert.deepEqual(calls,["upload","download","queue","upload","download"]);
});
test("an unrelated 409 never starts a conflict download",async()=>{
  const calls=[],cycle=new SyncCycle({upload:async()=>{calls.push("upload");throw new TransportError(409);},download:async()=>{calls.push("download");},queueLocal:async()=>{calls.push("queue");}});
  await assert.rejects(cycle.run(),error=>error instanceof TransportError && error.status===409);
  assert.deepEqual(calls,["upload"]);
});
