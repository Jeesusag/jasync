import test from "node:test";
import assert from "node:assert/strict";
import { createRecovery, recoverMasterKey } from "../src/recovery.ts";

test("recovery wraps a random master key and rejects a wrong code or context",async()=>{
  const vault="10000000-0000-4000-8000-000000000001";
  const created=await createRecovery(vault);
  assert.equal(created.code.length,43); assert.equal(created.masterKey.length,32);
  assert.deepEqual(await recoverMasterKey(created.code,created.envelope,vault),created.masterKey);
  const wrong=(created.code[0]==="A"?"B":"A")+created.code.slice(1);
  await assert.rejects(recoverMasterKey(wrong,created.envelope,vault));
  await assert.rejects(recoverMasterKey(created.code,created.envelope,"10000000-0000-4000-8000-000000000002"));
  const altered={...created.envelope,nonce:(created.envelope.nonce[0]==="A"?"B":"A")+created.envelope.nonce.slice(1)};
  await assert.rejects(recoverMasterKey(created.code,altered,vault));
  await assert.rejects(recoverMasterKey(created.code,{...created.envelope,kdf:"unsupported"},vault));
});
