import test from "node:test";
import assert from "node:assert/strict";
import { seal, open, sealV2, openV2 } from "../src/crypto.ts";

const context = {vaultId:"10000000-0000-4000-8000-000000000001", fileId:"20000000-0000-4000-8000-000000000001", operationId:"30000000-0000-4000-8000-000000000001", baseRevision:"0", kind:"put"};
const makeKey = () => crypto.subtle.generateKey({name:"AES-GCM",length:256}, false, ["encrypt","decrypt"]);

test("encrypted envelope binds context and rejects tampering", async () => {
  const key = await makeKey();
  const plain = new TextEncoder().encode("synthetic path and bytes");
  const envelope = await seal(key, context, plain);
  assert.deepEqual(await open(key, context, envelope), plain);
  const second = await seal(key, context, plain);
  assert.notDeepEqual(envelope.nonce, second.nonce);
  await assert.rejects(open(await makeKey(), context, envelope));
  await assert.rejects(open(key, {...context, baseRevision:"1"}, envelope));
  await assert.rejects(open(key, {...context, kind:"delete"}, envelope));
  const modified = {...envelope, ciphertext: envelope.ciphertext.slice()};
  modified.ciphertext[0] ^= 1;
  await assert.rejects(open(key, context, modified));
  const nonce = {...envelope, nonce: envelope.nonce.slice()};
  nonce.nonce[0] ^= 1;
  await assert.rejects(open(key, context, nonce));
  await assert.rejects(open(key, context, {...envelope, version:2}));
  await assert.rejects(seal(key, {...context, baseRevision:"01"}, plain));
});

test("v2 envelope authenticates protocol, format, writer and revision context",async()=>{
  const key=await makeKey(),plain=new TextEncoder().encode('{"version":4,"type":"folder"}');
  const v2={...context,deviceId:"40000000-0000-4000-8000-000000000001",payloadFormat:4};
  const envelope=await sealV2(key,v2,plain);assert.deepEqual(await openV2(key,v2,envelope),plain);
  const second=await sealV2(key,v2,plain);assert.notDeepEqual(envelope.nonce,second.nonce);
  for(const change of [
    {vaultId:"10000000-0000-4000-8000-000000000002"},
    {deviceId:"40000000-0000-4000-8000-000000000002"},
    {fileId:"20000000-0000-4000-8000-000000000002"},
    {operationId:"30000000-0000-4000-8000-000000000002"},
    {baseRevision:"1"},{kind:"delete"},{payloadFormat:1},
  ])await assert.rejects(openV2(key,{...v2,...change},envelope));
  await assert.rejects(openV2(await makeKey(),v2,envelope));
  const modified={...envelope,ciphertext:envelope.ciphertext.slice()};modified.ciphertext[0]^=1;await assert.rejects(openV2(key,v2,modified));
  const nonce={...envelope,nonce:envelope.nonce.slice()};nonce.nonce[0]^=1;await assert.rejects(openV2(key,v2,nonce));
  await assert.rejects(openV2(key,v2,{...envelope,version:1}));
  await assert.rejects(open(key,context,{...envelope,version:1}));
  const old=await seal(key,context,plain);await assert.rejects(openV2(key,v2,{...old,version:2}));
  for(const change of [{deviceId:"bad"},{payloadFormat:0},{payloadFormat:5},{payloadFormat:"4"},{baseRevision:"01"}])await assert.rejects(sealV2(key,{...v2,...change},plain));
});

test("v2 accepts the documented fixed-order UTF-8 context",async()=>{
  const key=await crypto.subtle.importKey("raw",new Uint8Array(32).fill(7),"AES-GCM",false,["encrypt","decrypt"]);
  const v2={...context,deviceId:"40000000-0000-4000-8000-000000000001",payloadFormat:4},nonce=new Uint8Array(12).fill(3),plain=new TextEncoder().encode("synthetic");
  const aad=new TextEncoder().encode(JSON.stringify(["jasync-envelope",2,v2.vaultId,v2.deviceId,v2.fileId,v2.operationId,v2.baseRevision,v2.kind,4]));
  const ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:aad,tagLength:128},key,plain));
  assert.deepEqual(await openV2(key,v2,{version:2,nonce,ciphertext}),plain);
});
