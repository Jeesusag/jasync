import test from "node:test";
import assert from "node:assert/strict";
import { historicalMaterial } from "../src/historical-material.ts";

test("historical lookup refuses substituted cursors, identities and deletions before decryption",async()=>{
  const fileId="40000000-0000-4000-8000-000000000001",revision={cursor:"2",file_id:fileId,kind:"put"};
  let keyReads=0;const options={isActive:()=>true,vaultId:"10000000-0000-4000-8000-000000000001",configDir:".obsidian",transport:{revision:async()=>revision},deviceKey:async()=>{keyReads++;throw new Error("unexpected key");}};
  await assert.rejects(historicalMaterial(options,fileId,"1"),/does not belong/);
  revision.cursor="1";revision.file_id="40000000-0000-4000-8000-000000000002";
  await assert.rejects(historicalMaterial(options,fileId,"1"),/does not belong/);
  revision.file_id=fileId;revision.kind="delete";
  await assert.rejects(historicalMaterial(options,fileId,"1"),/not a live revision/);assert.equal(keyReads,0);
});
