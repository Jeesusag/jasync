import test from "node:test";
import assert from "node:assert/strict";
import { decodeBase64,encodeBase64,isCanonicalBase64 } from "../src/base64.ts";
import { OperationJournal } from "../src/queue.ts";

test("validates canonical standard base64 without accepting invalid padding bits",()=>{
  for(const value of ["AAAA","AA==","AAA=","/w==","//8=","////"])assert.equal(isCanonicalBase64(value),true,value);
  for(const value of ["","A","A===","AB==","AAB=","AA=A","AAA-","AAAA=","=AAA"])assert.equal(isCanonicalBase64(value),false,value);
});
test("encoding matches standard base64 across chunk and padding boundaries",()=>{
  for(const length of [0,1,2,3,24575,24576,24577,49153]){
    const bytes=Uint8Array.from({length},(_,i)=>i%256);
    assert.equal(encodeBase64(bytes),Buffer.from(bytes).toString("base64"));
    assert.deepEqual(decodeBase64(encodeBase64(bytes),length,true),bytes);
  }
});
test("decoding rejects noncanonical, oversized and disallowed empty inputs",()=>{
  assert.throws(()=>decodeBase64("AB==",1));assert.throws(()=>decodeBase64("AAAA",2));
  assert.throws(()=>decodeBase64("",0));assert.deepEqual(decodeBase64("",0,true),new Uint8Array());
});
test("journal validates and reloads an attachment-sized encrypted operation",async()=>{
  const storage={data:null,async read(){return this.data;},async replace(value){this.data=value;}};
  const ciphertext="A".repeat(22369624),journal=await OperationJournal.load(storage);
  const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext};
  await journal.enqueue(op);
  const [restored]=await (await OperationJournal.load(storage)).pending();
  assert.equal(restored.ciphertext.length,ciphertext.length);assert.equal(restored.ciphertext,ciphertext);
  assert.equal(isCanonicalBase64(ciphertext.slice(0,-1)+"!"),false);
});
