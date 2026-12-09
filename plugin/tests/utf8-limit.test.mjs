import test from "node:test";
import assert from "node:assert/strict";
import { exceedsUtf8Limit,exceedsJsonStringBudget } from "../src/utf8-limit.ts";

test("chunked size checks match UTF-8 encoding including split and unpaired surrogates",()=>{
  const samples=["", "ascii", "café", "😀", "\ud800", "\udc00", "a".repeat(4095)+"😀", "a".repeat(4095)+"\ud800x", "ñ😀a".repeat(4000)];
  for(const text of samples){
    const length=new TextEncoder().encode(text).byteLength;
    for(const limit of [Math.max(0,length-1),length,length+1])assert.equal(exceedsUtf8Limit(text,limit),length>limit);
  }
  assert.throws(()=>exceedsUtf8Limit("",-1),/Invalid/);
});
test("JSON string budgets match complete serialized UTF-8 at escaping boundaries",()=>{
  const samples=["","line\n\u0000\"\\","café😀","\ud800","\udc00","x".repeat(4095)+"😀","x".repeat(4095)+"\ud800\ud800","\u0001".repeat(5000)];
  for(const content of samples)for(const deleted of [false,true]){
    const value={fileId:"synthetic",revision:"1",path:"é.md",content,...(deleted?{deleted:true}:{})};
    const size=new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const overhead=new TextEncoder().encode(JSON.stringify({...value,content:""})).byteLength;
    for(const limit of [size-1,size,size+1])assert.equal(exceedsJsonStringBudget(content,overhead,limit),size>limit);
  }
  assert.throws(()=>exceedsJsonStringBudget("",-1,0),/Invalid/);
});
