import test from "node:test";
import assert from "node:assert/strict";
import { probeKeyAgreement,probeSignatures } from "../src/key-agreement-probe.ts";

test("key agreement probe exercises both native algorithms without network or persisted keys",async()=>{
  assert.deepEqual(await probeKeyAgreement(crypto.subtle),{x25519:true,p256:true});
  assert.deepEqual(await probeKeyAgreement(undefined),{x25519:false,p256:false});
});

test("signature probe exports public keys, verifies signatures and rejects altered messages",async()=>{
  assert.deepEqual(await probeSignatures(crypto.subtle),{ed25519:true,ecdsaP256:true});
  assert.deepEqual(await probeSignatures(undefined),{ed25519:false,ecdsaP256:false});
  const subtle={generateKey:crypto.subtle.generateKey.bind(crypto.subtle),exportKey:crypto.subtle.exportKey.bind(crypto.subtle),importKey:crypto.subtle.importKey.bind(crypto.subtle),sign:crypto.subtle.sign.bind(crypto.subtle),verify:async()=>true};
  assert.deepEqual(await probeSignatures(subtle),{ed25519:false,ecdsaP256:false});
});

test("an unavailable algorithm does not prevent probing the other",async()=>{
  const subtle={generateKey:(algorithm,...rest)=>algorithm.name==="X25519"?Promise.reject(new Error("unavailable")):crypto.subtle.generateKey(algorithm,...rest),deriveBits:crypto.subtle.deriveBits.bind(crypto.subtle)};
  assert.deepEqual(await probeKeyAgreement(subtle),{x25519:false,p256:true});
});
