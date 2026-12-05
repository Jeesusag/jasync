import test from "node:test";
import assert from "node:assert/strict";
import { seal, open } from "../src/crypto.ts";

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
