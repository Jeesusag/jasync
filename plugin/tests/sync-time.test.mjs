import test from "node:test";
import assert from "node:assert/strict";
import { readSyncTime,recordSyncTime } from "../src/sync-time.ts";

test("sync time survives reopening and limits writes without affecting cursors",async()=>{
  let raw=null,writes=0;const storage={read:async()=>raw,replace:async value=>{raw=value;writes++;}};
  assert.equal(await readSyncTime(storage,"vault","device"),null);
  await recordSyncTime(storage,"vault","device",100000);assert.equal(writes,1);
  await recordSyncTime(storage,"vault","device",159999);assert.equal(writes,1);
  await recordSyncTime(storage,"vault","device",160000);assert.equal(writes,2);
  assert.equal(await readSyncTime(storage,"vault","device"),160000);
  await recordSyncTime(storage,"vault","device",120000);assert.equal(await readSyncTime(storage,"vault","device"),120000);
  await assert.rejects(readSyncTime(storage,"different","device"),/Invalid/);
  raw='{"version":1,"vaultId":"vault","deviceId":"device","time":1,"time":2}';
  await assert.rejects(readSyncTime(storage,"vault","device"),/Duplicate/);
});
