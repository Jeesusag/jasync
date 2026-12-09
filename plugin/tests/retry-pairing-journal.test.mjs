import test from "node:test";
import assert from "node:assert/strict";
import { RetryPairingJournal, pairingPendingSecretId, retryPairingView } from "../src/retry-pairing-journal.ts";

const code="B".repeat(42)+"A",vault="10000000-0000-4000-8000-000000000001";
class Secrets{values=new Map();getSecret(id){return this.values.get(id)??null;}setSecret(id,value){this.values.set(id,value);}}

test("retry journal persists identity and credential before request and survives reopen",()=>{
  const secrets=new Secrets(),journal=new RetryPairingJournal(secrets);
  const created=journal.prepare("https://example.test/",code);
  assert.equal(created.serverUrl,"https://example.test");assert.equal(created.vaultId,null);
  assert.match(created.token,/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
  const reopened=new RetryPairingJournal(secrets),read=reopened.read();assert.deepEqual(read,created);
  const view=retryPairingView(read);assert.ok(!JSON.stringify(view).includes(code));assert.ok(!JSON.stringify(view).includes(read.token));
  assert.throws(()=>journal.prepare("https://example.test",code),/requires recovery/);
  const confirmed=reopened.confirm(read,vault);assert.equal(confirmed.vaultId,vault);
  assert.deepEqual(new RetryPairingJournal(secrets).read(),confirmed);
  assert.throws(()=>reopened.confirm(read,vault),/changed/);
  assert.throws(()=>reopened.confirm(confirmed,"10000000-0000-4000-8000-000000000002"),/destination changed/);
});

test("retry journal refuses overwrites, unsafe inputs and failed storage writes",()=>{
  const secrets=new Secrets(),journal=new RetryPairingJournal(secrets);
  assert.throws(()=>journal.prepare("http://example.test",code),/configuration/);
  assert.throws(()=>journal.prepare("https://example.test","B".repeat(43)),/pairing code/);
  secrets.setSecret(pairingPendingSecretId,JSON.stringify({version:1}));
  assert.throws(()=>journal.prepare("https://example.test",code),/requires recovery/);
  assert.throws(()=>journal.read(),/Invalid pending/);
  secrets.setSecret(pairingPendingSecretId,"");
  secrets.setSecret=()=>{throw new Error(code);};
  assert.throws(()=>journal.prepare("https://example.test",code),error=>!error.message.includes(code) && /secure pairing/.test(error.message));
  const mismatch=new Secrets();mismatch.setSecret=()=>{};
  assert.throws(()=>new RetryPairingJournal(mismatch).prepare("https://example.test",code),/verify pending/);
});
test("cancellation intent survives reopening and cannot be silently confirmed",()=>{
  const secrets=new Secrets(),journal=new RetryPairingJournal(secrets),pending=journal.prepare("https://example.test",code);
  const marked=journal.startCancellation(pending);assert.equal(marked.version,3);assert.equal(retryPairingView(marked).cancelPending,true);
  const reopened=new RetryPairingJournal(secrets);assert.deepEqual(reopened.read(),marked);
  assert.throws(()=>reopened.confirm(marked,vault),/cancellation is pending/);
  const recovered=reopened.recoverCancelledAttempt(marked,vault);assert.equal(recovered.version,2);assert.equal(recovered.vaultId,vault);
  assert.throws(()=>reopened.startCancellation(recovered),/already confirmed/);
});

test("scoped cancellation survives restart and only recovers the expected vault",()=>{
  const secrets=new Secrets(),journal=new RetryPairingJournal(secrets),pending=journal.prepare("https://example.test",code,false,vault);
  const marked=journal.startCancellation(pending);assert.equal(marked.version,5);
  const reopened=new RetryPairingJournal(secrets),read=reopened.read();
  assert.equal(retryPairingView(read).expectedVaultId,vault);assert.equal(retryPairingView(read).cancelPending,true);
  assert.throws(()=>reopened.recoverCancelledAttempt(read,"10000000-0000-4000-8000-000000000002"),/destination changed/);
  const recovered=reopened.recoverCancelledAttempt(read,vault);assert.equal(recovered.version,4);assert.equal(recovered.vaultId,vault);
  assert.deepEqual(new RetryPairingJournal(secrets).read(),recovered);
});

test("failed credential encoding clears the temporary bytes and stores no pending record",()=>{
  const secrets=new Secrets(),originalRandom=crypto.getRandomValues,native=Object.getOwnPropertyDescriptor(Uint8Array.prototype,"toBase64");let allocated;
  try{
    crypto.getRandomValues=function(bytes){allocated=bytes;bytes.fill(0xa5);return bytes;};
    Object.defineProperty(Uint8Array.prototype,"toBase64",{value(){throw new Error("synthetic encoding failure");},configurable:true});
    assert.throws(()=>new RetryPairingJournal(secrets).prepare("https://example.test",code),/synthetic encoding failure/);
    assert.ok(allocated);assert.ok(allocated.every(value=>value===0));assert.equal(secrets.getSecret(pairingPendingSecretId),null);
  }finally{
    crypto.getRandomValues=originalRandom;if(native)Object.defineProperty(Uint8Array.prototype,"toBase64",native);else delete Uint8Array.prototype.toBase64;
  }
});
