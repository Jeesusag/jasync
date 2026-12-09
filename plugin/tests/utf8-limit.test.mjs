import test from "node:test";
import assert from "node:assert/strict";
import { exceedsUtf8Limit } from "../src/utf8-limit.ts";

test("chunked size checks match UTF-8 encoding including split and unpaired surrogates",()=>{
  const samples=["", "ascii", "café", "😀", "\ud800", "\udc00", "a".repeat(4095)+"😀", "a".repeat(4095)+"\ud800x", "ñ😀a".repeat(4000)];
  for(const text of samples){
    const length=new TextEncoder().encode(text).byteLength;
    for(const limit of [Math.max(0,length-1),length,length+1])assert.equal(exceedsUtf8Limit(text,limit),length>limit);
  }
  assert.throws(()=>exceedsUtf8Limit("",-1),/Invalid/);
});
