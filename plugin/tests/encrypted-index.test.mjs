import test from "node:test";
import assert from "node:assert/strict";
import { deriveIndexKey,EncryptedIndex } from "../src/encrypted-index.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",file="40000000-0000-4000-8000-000000000001";
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
test("encrypted index protects path and base content and rejects tampering",async()=>{
  const master=crypto.getRandomValues(new Uint8Array(32)),key=await deriveIndexKey(master,vault,device),storage=new Storage();
  const index=new EncryptedIndex(storage,key,vault,file),entry={fileId:file,revision:"1",path:"private/synthetic.md",content:"synthetic note body"};
  await index.put(entry,null);assert.ok(!storage.data.includes(entry.path));assert.ok(!storage.data.includes(entry.content));assert.deepEqual(await index.get(),entry);
  await assert.rejects(index.put({...entry,revision:"2"},null));
  const envelope=JSON.parse(storage.data);envelope.ciphertext=(envelope.ciphertext[0]==="A"?"B":"A")+envelope.ciphertext.slice(1);storage.data=JSON.stringify(envelope);await assert.rejects(index.get());
});
test("index keys are separated per device and vault context",async()=>{
  const master=crypto.getRandomValues(new Uint8Array(32)),storage=new Storage(),key=await deriveIndexKey(master,vault,device);
  const first=new EncryptedIndex(storage,key,vault,file);await first.put({fileId:file,revision:"1",path:"synthetic.md",content:"base"},null);
  const other=await deriveIndexKey(master,vault,"20000000-0000-4000-8000-000000000002");await assert.rejects(new EncryptedIndex(storage,other,vault,file).get());
  await assert.rejects(new EncryptedIndex(storage,key,"10000000-0000-4000-8000-000000000002",file).get());
});
