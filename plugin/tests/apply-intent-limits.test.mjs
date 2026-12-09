import test from "node:test";
import assert from "node:assert/strict";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";

test("oversized recovery intent fields are rejected before storage is touched",async()=>{
  const vault="10000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001";
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);let touched=0;
  const storage={read:async()=>{touched++;return null;},replace:async()=>{touched++;}};
  const intents=new EncryptedApplyIntent(storage,key,vault,fileId),base={fileId,revision:"2",baseRevision:"1",path:"synthetic.md",expected:"base",desired:"remote"};
  for(const value of [{...base,desired:"a".repeat(25*1024*1024+1)},{...base,expected:"é".repeat(25*1024*1024/2+1)}]){
    await assert.rejects(intents.begin(value),/Apply intent too large/);assert.equal(touched,0);
  }
});
