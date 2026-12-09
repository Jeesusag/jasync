import test from "node:test";
import assert from "node:assert/strict";
import { decodeMarkdownPayload } from "../src/apply-revision.ts";
import { encodeAttachment,decodeAttachment } from "../src/attachment-payload.ts";

test("canonical attachment is rejected as markdown without decoding its large body",()=>{
  const bytes=Uint8Array.from({length:1024*1024},(_,i)=>i%251),plain=encodeAttachment("synthetic.bin",bytes);
  const original=TextDecoder.prototype.decode;let calls=0;
  try{
    TextDecoder.prototype.decode=function(...args){calls++;return original.apply(this,args);};
    assert.throws(()=>decodeMarkdownPayload(plain),/Invalid decrypted payload/);
    assert.equal(calls,0);
  }finally{TextDecoder.prototype.decode=original;}
  assert.deepEqual(decodeAttachment(plain),{path:"synthetic.bin",bytes});
});

test("markdown and alternative historical JSON layouts retain validation",()=>{
  const encoder=new TextEncoder();
  for(const value of ['{"version":1,"path":"note.md","content":"synthetic"}','{"content":"synthetic","version":1,"path":"note.md"}']){
    assert.deepEqual(decodeMarkdownPayload(encoder.encode(value)),{path:"note.md",content:"synthetic"});
  }
  for(const value of ['{"type":"attachment","version":2,"path":"a.bin","content":"AQ=="}','{"version":2,"type":"attachment","path":','{"version":1,"type":"attachment","path":"a.bin","content":"AQ=="}']){
    assert.throws(()=>decodeMarkdownPayload(encoder.encode(value)));
  }
});
