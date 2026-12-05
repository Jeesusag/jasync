import test from "node:test";
import assert from "node:assert/strict";
import { seal,open } from "../src/crypto.ts";
import { prepareMarkdownRestore } from "../src/restore.ts";

const vault="10000000-0000-4000-8000-000000000001",file="40000000-0000-4000-8000-000000000001",id="30000000-0000-4000-8000-000000000001";
const enc=b=>btoa(Array.from(b,x=>String.fromCharCode(x)).join(""));const dec=s=>Uint8Array.from(atob(s),x=>x.charCodeAt(0));
test("restore authenticates history and creates a new encrypted operation",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const plain=new TextEncoder().encode(JSON.stringify({version:1,path:"synthetic.md",content:"old"}));
  const e=await seal(key,{vaultId:vault,fileId:file,operationId:id,baseRevision:"0",kind:"put"},plain);
  const old={cursor:"1",file_id:file,operation_id:id,device_id:"20000000-0000-4000-8000-000000000001",base_revision:"0",kind:"put",protocol_version:1,nonce:enc(e.nonce),ciphertext:enc(e.ciphertext)};
  const op=await prepareMarkdownRestore(key,key,vault,old,"2");assert.notEqual(op.operationId,id);assert.equal(op.baseRevision,"2");
  const decoded=await open(key,{vaultId:vault,fileId:file,operationId:op.operationId,baseRevision:"2",kind:"put"},{version:1,nonce:dec(op.nonce),ciphertext:dec(op.ciphertext)});
  assert.deepEqual(decoded,plain);await assert.rejects(prepareMarkdownRestore(key,key,vault,old,"0"));
  const wrong=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);await assert.rejects(prepareMarkdownRestore(wrong,key,vault,old,"2"));
});
