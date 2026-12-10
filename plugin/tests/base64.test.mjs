import test from "node:test";
import assert from "node:assert/strict";
import { decodeBase64,decodeBase64Async,encodeBase64,equalsBase64,isCanonicalBase64,isCanonicalBase64Async } from "../src/base64.ts";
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
test("chunked byte comparison matches canonical base64 at boundaries and rejects any difference",()=>{
  for(const length of [0,1,2,3,24575,24576,24577,49151,49152,49153,1048576]){
    const bytes=Uint8Array.from({length},(_,i)=>(i*73+19)%256),encoded=Buffer.from(bytes).toString("base64");
    assert.equal(equalsBase64(bytes,encoded),true,`length ${length}`);
    assert.equal(equalsBase64(bytes,encoded+"A"),false);
    if(encoded.length){
      for(const position of new Set([0,Math.floor(encoded.length/2),encoded.length-1])){
        const changed=encoded.slice(0,position)+(encoded[position]==="A"?"B":"A")+encoded.slice(position+1);
        assert.equal(equalsBase64(bytes,changed),false,`length ${length}, offset ${position}`);
      }
    }
  }
  assert.equal(equalsBase64(Uint8Array.of(0),"AB=="),false);
});
test("decoding rejects noncanonical, oversized and disallowed empty inputs",()=>{
  assert.throws(()=>decodeBase64("AB==",1));assert.throws(()=>decodeBase64("AAAA",2));
  assert.throws(()=>decodeBase64("",0));assert.deepEqual(decodeBase64("",0,true),new Uint8Array());
});
test("asynchronous decoding matches bytes and rejects corruption across chunk boundaries",async()=>{
  for(const length of [0,1,2,3,24575,24576,24577,49153,2*1024*1024+1]){
    const bytes=Uint8Array.from({length},(_,i)=>(i*31+7)%256),encoded=Buffer.from(bytes).toString("base64");
    assert.deepEqual(await decodeBase64Async(encoded,length,true),bytes);
  }
  for(const value of ["AB==","AAB=","A===","A".repeat(32764)+"AA==AAAA","A".repeat(32768)+"AA!A"]){
    await assert.rejects(decodeBase64Async(value,100000));
  }
  await assert.rejects(decodeBase64Async("AAAA",2));await assert.rejects(decodeBase64Async("",0));
  let yielded=false;setTimeout(()=>{yielded=true;},0);await decodeBase64Async("A".repeat(2*1024*1024),2*1024*1024);
  assert.equal(yielded,true);
});
test("asynchronous decoding works without native Uint8Array base64 support",async()=>{
  const native=Object.getOwnPropertyDescriptor(Uint8Array,"fromBase64");
  try{
    Object.defineProperty(Uint8Array,"fromBase64",{value:undefined,configurable:true});
    const bytes=Uint8Array.from({length:70001},(_,i)=>i%251),encoded=Buffer.from(bytes).toString("base64");
    assert.deepEqual(await decodeBase64Async(encoded,bytes.length),bytes);
  }finally{if(native)Object.defineProperty(Uint8Array,"fromBase64",native);else delete Uint8Array.fromBase64;}
});
test("incremental base64 validation preserves boundary and padding rules",async()=>{
  for(const value of ["AAAA","AA==","AAA=","AB==","AAB=","A".repeat(65534)+"==AAAA","A".repeat(65536)+"AA==","A".repeat(65536)+"AA=A"]){
    assert.equal(await isCanonicalBase64Async(value),isCanonicalBase64(value));
  }
});
test("large journal validation yields and captures the submitted operation before waiting",async()=>{
  let timerRan=false,firstWriteSawTimer=false;
  const storage={data:null,async read(){return this.data;},async replace(value){firstWriteSawTimer=timerRan;this.data=value;}};
  const journal=await OperationJournal.load(storage),ciphertext="A".repeat(2*1024*1024);
  const op={operationId:"30000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put",protocolVersion:1,nonce:"AAAAAAAAAAAAAAAA",ciphertext};
  setTimeout(()=>{timerRan=true;op.ciphertext="invalid";},0);
  await journal.enqueue(op);assert.equal(firstWriteSawTimer,true);
  let loadTimer=false;setTimeout(()=>{loadTimer=true;},0);
  const reopened=await OperationJournal.load(storage);assert.equal(loadTimer,true);
  assert.equal((await reopened.pending())[0].ciphertext,ciphertext);
  const corrupt=JSON.parse(storage.data);corrupt.pending[0].ciphertext=ciphertext.slice(0,-4)+"AA!A";storage.data=JSON.stringify(corrupt);
  await assert.rejects(OperationJournal.load(storage),/Invalid journal/);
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
