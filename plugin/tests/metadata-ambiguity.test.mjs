import test from "node:test";
import assert from "node:assert/strict";
import { EncryptedCatalog } from "../src/catalog.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { encodeBase64 } from "../src/base64.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",file="40000000-0000-4000-8000-000000000001";
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
async function envelope(key,aad,text){
  const nonce=crypto.getRandomValues(new Uint8Array(12)),ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:new TextEncoder().encode(JSON.stringify(aad)),tagLength:128},key,new TextEncoder().encode(text)));
  return JSON.stringify({version:1,nonce:encodeBase64(nonce),ciphertext:encodeBase64(ciphertext)});
}
test("authenticated metadata rejects duplicated decrypted fields and preserves its storage",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage();
  const cases=[
    {aad:["jasync-catalog",1,vault,device],text:`[{"fileId":"${file}","path":"first.md","pa\\u0074h":"second.md"}]`,read:()=>new EncryptedCatalog(storage,key,vault,device).list()},
    {aad:["jasync-file-index",1,vault,file],text:`{"fileId":"${file}","revision":"1","path":"a.md","content":"first","content":"second"}`,read:()=>new EncryptedIndex(storage,key,vault,file).get()},
    {aad:["jasync-apply-intent",1,vault,file],text:`{"fileId":"${file}","revision":"1","baseRevision":"0","path":"a.md","expected":null,"desired":"first","desired":"second"}`,read:()=>new EncryptedApplyIntent(storage,key,vault,file).get()},
  ];
  for(const item of cases){storage.data=await envelope(key,item.aad,item.text);const before=storage.data;await assert.rejects(item.read(),/Duplicate JSON field/);assert.equal(storage.data,before);}
});
test("encrypted metadata rejects ambiguous envelope fields",async()=>{
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]),storage=new Storage();
  const checks=[
    {aad:["jasync-catalog",1,vault,device],plain:"[]",read:()=>new EncryptedCatalog(storage,key,vault,device).list()},
    {aad:["jasync-file-index",1,vault,file],plain:`{"fileId":"${file}","revision":"1","path":"a.md","content":"x"}`,read:()=>new EncryptedIndex(storage,key,vault,file).get()},
    {aad:["jasync-apply-intent",1,vault,file],plain:"null",read:()=>new EncryptedApplyIntent(storage,key,vault,file).get()},
    {aad:["jasync-folder-index",1,vault,file],plain:`{"folderId":"${file}","revision":"1","path":"a","proof":"${"0".repeat(64)}"}`,read:()=>new EncryptedFolderIndex(storage,key,vault,file).get()},
  ];
  for(const item of checks){storage.data=(await envelope(key,item.aad,item.plain)).replace('"version":','"version":2,"ver\\u0073ion":');const before=storage.data;await assert.rejects(item.read(),/Invalid .* envelope/);assert.equal(storage.data,before);}
});
