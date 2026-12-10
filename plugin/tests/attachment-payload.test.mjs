import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { decodeAttachment, decryptAttachment, encodeAttachment, encodeAttachmentAsync, inspectAttachmentPath, maxAttachmentBytes } from "../src/attachment-payload.ts";
import { open, seal } from "../src/crypto.ts";

const context={vaultId:"10000000-0000-4000-8000-000000000001",fileId:"40000000-0000-4000-8000-000000000001",operationId:"30000000-0000-4000-8000-000000000001",baseRevision:"0",kind:"put"};
test("chunked attachment encoding preserves the existing JSON wire bytes",()=>{
  const path="carpeta/archivo-é-😀.bin";
  for(const size of [0,1,2,3,24575,24576,24577,49153]){
    const bytes=Uint8Array.from({length:size},(_,i)=>i%256);
    const expected=new TextEncoder().encode(JSON.stringify({version:2,type:"attachment",path,content:Buffer.from(bytes).toString("base64")}));
    assert.deepEqual(encodeAttachment(path,bytes),expected);
  }
});
test("asynchronous attachment encoding yields and captures bytes before external mutation",async()=>{
  const bytes=Uint8Array.from({length:2*1024*1024},(_,i)=>i%251),expected=encodeAttachment("synthetic.bin",bytes);let yielded=false;
  setTimeout(()=>{yielded=true;bytes.fill(0);},0);
  const encoded=await encodeAttachmentAsync("synthetic.bin",bytes);
  assert.equal(yielded,true);assert.deepEqual(encoded,expected);
  await assert.rejects(encodeAttachmentAsync("synthetic.bin",new Uint8Array(maxAttachmentBytes+1)),/size limit/);
});
test("in-place attachment snapshot preserves wire bytes at chunk and maximum boundaries",async()=>{
  const path="prueba/á.bin",prefix=JSON.stringify({version:2,type:"attachment",path,content:""}).slice(0,-2);
  for(const size of [24575,24576,24577,maxAttachmentBytes-1,maxAttachmentBytes]){
    const bytes=Uint8Array.from({length:size},(_,i)=>(i*73+19)&255);
    const expected=createHash("sha256").update(prefix).update(Buffer.from(bytes).toString("base64")).update('"}').digest("hex");
    const encoded=await encodeAttachmentAsync(path,bytes),actual=createHash("sha256").update(encoded).digest("hex");
    assert.equal(actual,expected,`size ${size}`);encoded.fill(0);bytes.fill(0);
  }
});
test("attachment encoding and decoding work without native Uint8Array Base64",async()=>{
  const original=Object.getOwnPropertyDescriptor(Uint8Array.prototype,"toBase64");
  const originalDecoder=Object.getOwnPropertyDescriptor(Uint8Array,"fromBase64");
  try{
    Object.defineProperty(Uint8Array.prototype,"toBase64",{value:undefined,configurable:true});
    Object.defineProperty(Uint8Array,"fromBase64",{value:undefined,configurable:true});
    for(const size of [0,1,2,24575,24576,24577,49153]){
      const path="móvil/archivo-é.bin",bytes=Uint8Array.from({length:size},(_,i)=>i%256);
      const expected=new TextEncoder().encode(JSON.stringify({version:2,type:"attachment",path,content:Buffer.from(bytes).toString("base64")}));
      const encoded=encodeAttachment(path,bytes);assert.deepEqual(encoded,expected);
      assert.deepEqual(decodeAttachment(encoded).bytes,bytes);
      if(size===24577){
        const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
        const envelope=await seal(key,context,encoded),opened=await open(key,context,envelope);
        assert.deepEqual(decodeAttachment(opened).bytes,bytes);opened.fill(0);
      }
    }
  }finally{
    if(original)Object.defineProperty(Uint8Array.prototype,"toBase64",original);else delete Uint8Array.prototype.toBase64;
    if(originalDecoder)Object.defineProperty(Uint8Array,"fromBase64",originalDecoder);else delete Uint8Array.fromBase64;
  }
});
test("attachment encoding falls back without encodeInto and clears a partial buffer on failure",()=>{
  const descriptor=Object.getOwnPropertyDescriptor(TextEncoder.prototype,"encodeInto"),bytes=Uint8Array.from({length:24577},(_,i)=>i%256);
  try{
    Object.defineProperty(TextEncoder.prototype,"encodeInto",{value:undefined,configurable:true});
    const encoded=encodeAttachment("test.bin",bytes);assert.deepEqual(decodeAttachment(encoded).bytes,bytes);
    let partial;
    Object.defineProperty(TextEncoder.prototype,"encodeInto",{value:(_text,destination)=>{partial=destination;destination[0]=123;throw new Error("synthetic failure");},configurable:true});
    assert.throws(()=>encodeAttachment("test.bin",bytes),/synthetic failure/);
    assert.ok(partial);assert.ok(partial.every(value=>value===0));
  }finally{
    if(descriptor)Object.defineProperty(TextEncoder.prototype,"encodeInto",descriptor);else delete TextEncoder.prototype.encodeInto;
  }
});
test("binary payload round-trips every byte through authenticated encryption",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const bytes=Uint8Array.from({length:1024},(_,i)=>i%256);
  const plain=encodeAttachment("images/ficticia.png",bytes);
  const envelope=await seal(key,context,plain);plain.fill(0);
  const opened=await open(key,context,envelope);
  const restored=decodeAttachment(opened);opened.fill(0);
  assert.equal(restored.path,"images/ficticia.png");assert.deepEqual(restored.bytes,bytes);
  envelope.ciphertext[0]^=1;
  await assert.rejects(open(key,context,envelope));
});
test("attachment revision validates its encrypted operation context",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const bytes=Uint8Array.of(0,1,128,255), envelope=await seal(key,context,encodeAttachment("a.pdf",bytes));
  const encode=bytes=>btoa(Array.from(bytes,x=>String.fromCharCode(x)).join(""));
  const revision={cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:encode(envelope.nonce),ciphertext:encode(envelope.ciphertext)};
  assert.deepEqual((await decryptAttachment(key,context.vaultId,revision)).bytes,bytes);
  await assert.rejects(decryptAttachment(key,context.vaultId,{...revision,file_id:"40000000-0000-4000-8000-000000000002"}));
  await assert.rejects(decryptAttachment(key,context.vaultId,{...revision,kind:"delete"}));
});
test("authenticated attachment decoding yields while preserving exact bytes",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),bytes=Uint8Array.from({length:2*1024*1024},(_,i)=>i%251);
  const envelope=await seal(key,context,encodeAttachment("synthetic.bin",bytes));
  const revision={cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:Buffer.from(envelope.nonce).toString("base64"),ciphertext:Buffer.from(envelope.ciphertext).toString("base64")};
  const original=crypto.subtle.decrypt;let yielded=false;
  try{
    crypto.subtle.decrypt=async function(...args){const plain=await original.apply(this,args);setTimeout(()=>{yielded=true;},0);return plain;};
    const result=await decryptAttachment(key,context.vaultId,revision);
    assert.equal(yielded,true);assert.equal(result.path,"synthetic.bin");assert.deepEqual(result.bytes,bytes);
  }finally{crypto.subtle.decrypt=original;}
});
test("downloaded attachment captures its context before ciphertext decoding yields",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),bytes=Uint8Array.from({length:2*1024*1024},(_,i)=>i%251);
  const envelope=await seal(key,context,encodeAttachment("synthetic.bin",bytes));
  const revision={cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:Buffer.from(envelope.nonce).toString("base64"),ciphertext:Buffer.from(envelope.ciphertext).toString("base64")};
  let yielded=false;setTimeout(()=>{yielded=true;revision.file_id=crypto.randomUUID();revision.ciphertext="invalid";},0);
  assert.deepEqual(await decryptAttachment(key,context.vaultId,revision),{path:"synthetic.bin",bytes});assert.equal(yielded,true);
});
test("authenticated attachment decoding retains historical JSON compatibility and rejects ambiguous content",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const revisionFor=async text=>{const envelope=await seal(key,context,new TextEncoder().encode(text));return {cursor:"1",file_id:context.fileId,operation_id:context.operationId,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:Buffer.from(envelope.nonce).toString("base64"),ciphertext:Buffer.from(envelope.ciphertext).toString("base64")};};
  const valid=await revisionFor('{ "content": "AAE=", "path": "a.bin", "type": "attachment", "version": 2 }');
  assert.deepEqual(await decryptAttachment(key,context.vaultId,valid),{path:"a.bin",bytes:Uint8Array.of(0,1)});
  const invalid=await revisionFor('{"version":2,"type":"attachment","path":"a.bin","content":"AAE=","content":"AAAA"}');
  await assert.rejects(decryptAttachment(key,context.vaultId,invalid),/Invalid attachment/);
});
test("rejects oversize, excluded, malformed and noncanonical payloads",()=>{
  assert.throws(()=>encodeAttachment("large.pdf",new Uint8Array(maxAttachmentBytes+1)),/size limit/);
  assert.throws(()=>encodeAttachment(".obsidian/private.pdf",new Uint8Array()));
  assert.throws(()=>encodeAttachment("notes.md",new Uint8Array()));
  const payload=value=>new TextEncoder().encode(JSON.stringify(value));
  assert.throws(()=>decodeAttachment(payload({version:2,type:"attachment",path:"x.pdf",content:"AA"})));
  assert.throws(()=>decodeAttachment(payload({version:2,type:"attachment",path:"../x.pdf",content:""})));
  assert.throws(()=>decodeAttachment(payload({version:2,type:"attachment",path:"x.pdf",content:"",extra:true})));
  assert.throws(()=>decodeAttachment(new TextEncoder().encode('{"version":2,"type":"attachment","path":"a.pdf","path":"b.pdf","content":""}')));
});
test("authenticated attachment path inspection validates encoding without decoding bytes",()=>{
  const payload=content=>new TextEncoder().encode(JSON.stringify({version:2,type:"attachment",path:"synthetic.bin",content}));
  for(const content of ["","AA==","AAE=","AAEC"])assert.equal(inspectAttachmentPath(payload(content)),"synthetic.bin");
  for(const content of ["AA","AB==","A===","AA=A","AB C"])assert.throws(()=>inspectAttachmentPath(payload(content)));
  const tooLarge="A".repeat(Math.ceil(maxAttachmentBytes/3)*4);
  assert.throws(()=>inspectAttachmentPath(payload(tooLarge)),/encoding/);
  const native=Object.getOwnPropertyDescriptor(Uint8Array,"fromBase64"),atobOriginal=globalThis.atob;
  try{
    Object.defineProperty(Uint8Array,"fromBase64",{value:()=>{throw new Error("unexpected base64 decoding");},configurable:true});
    globalThis.atob=()=>{throw new Error("unexpected base64 decoding");};
    assert.equal(inspectAttachmentPath(encodeAttachment("synthetic.bin",new Uint8Array(50000))),"synthetic.bin");
  }finally{
    globalThis.atob=atobOriginal;if(native)Object.defineProperty(Uint8Array,"fromBase64",native);else delete Uint8Array.fromBase64;
  }
});

test("chunked attachment decoding retains historical JSON compatibility and rejects malformed chunks",()=>{
  const encode=text=>new TextEncoder().encode(text);
  for(const text of ['{"content":"AAE=","path":"x.bin","type":"attachment","version":2}','{"version":2,"type":"attachment","path":"x.bin","content":"\\u0041AE="}']){
    const decoded=decodeAttachment(encode(text));assert.equal(decoded.path,"x.bin");assert.deepEqual(decoded.bytes,Uint8Array.of(0,1));
  }
  const make=content=>encode(`{"version":2,"type":"attachment","path":"x.bin","content":"${content}"}`);
  for(const content of ["AB==","AA=A","AA==AAAA","A".repeat(32764)+"AA==AAAA","A".repeat(32768)+"AB=="])assert.throws(()=>decodeAttachment(make(content)));
  const invalid=make("AAAA");invalid[invalid.length-3]=0xff;assert.throws(()=>decodeAttachment(invalid));
  for(const length of [0,1,2,24575,24576,24577,49153]){
    const bytes=Uint8Array.from({length},(_,i)=>(i*73+19)&255),encoded=encodeAttachment("á/😀.bin",bytes);
    assert.deepEqual(decodeAttachment(encoded),{path:"á/😀.bin",bytes});
  }
});
