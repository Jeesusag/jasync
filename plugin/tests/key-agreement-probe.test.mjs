import test from "node:test";
import assert from "node:assert/strict";
import { probeKeyAgreement } from "../src/key-agreement-probe.ts";

test("key agreement probe exercises both native algorithms without network or persisted keys",async()=>{
  assert.deepEqual(await probeKeyAgreement(crypto.subtle),{x25519:true,p256:true});
  assert.deepEqual(await probeKeyAgreement(undefined),{x25519:false,p256:false});
});

test("an unavailable algorithm does not prevent probing the other",async()=>{
  const subtle={generateKey:(algorithm,...rest)=>algorithm.name==="X25519"?Promise.reject(new Error("unavailable")):crypto.subtle.generateKey(algorithm,...rest),deriveBits:crypto.subtle.deriveBits.bind(crypto.subtle)};
  assert.deepEqual(await probeKeyAgreement(subtle),{x25519:false,p256:true});
});
