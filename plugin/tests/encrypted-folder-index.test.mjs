import test from "node:test";
import assert from "node:assert/strict";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { EncryptedIndex } from "../src/encrypted-index.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",folder="40000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"index"),storage=new Storage();return {key,storage,open:()=>new EncryptedFolderIndex(storage,key,vault,folder)};}

test("encrypted folder index tracks moves, tombstones and restoration with revision fencing",async()=>{
  const s=await setup(),index=s.open(),initial={folderId:folder,revision:"1",proof:"a".repeat(64),path:"private/empty"};
  await index.put(initial,null);assert.ok(!s.storage.data.includes(initial.path));assert.deepEqual(await s.open().get(),initial);
  await assert.rejects(index.put({...initial,revision:"2"},null),/base changed/);
  await assert.rejects(index.put({...initial,revision:"1"},"1"),/must advance/);
  await index.put({...initial,revision:"2",path:"private/moved"},"1");
  await index.put({...initial,revision:"3",path:"private/moved",deleted:true},"2");
  assert.equal((await s.open().get()).deleted,true);
  await index.put({...initial,revision:"4",path:"private/moved"},"3");assert.deepEqual(await s.open().get(),{...initial,revision:"4",path:"private/moved"});
});
test("folder index rejects identity substitution, tampering and excluded paths",async()=>{
  const s=await setup(),index=s.open(),entry={folderId:folder,revision:"1",proof:"a".repeat(64),path:"private"};await index.put(entry,null);
  await assert.rejects(new EncryptedFolderIndex(s.storage,s.key,vault,"40000000-0000-4000-8000-000000000002").get());
  await assert.rejects(new EncryptedFolderIndex(s.storage,s.key,"10000000-0000-4000-8000-000000000002",folder).get());
  await assert.rejects(new EncryptedIndex(s.storage,s.key,vault,folder).get());
  await assert.rejects(index.put({...entry,revision:"2",path:".obsidian/private"},"1"),/Excluded|Invalid/);
  await assert.rejects(index.put({...entry,revision:"2",deleted:false},"1"),/Invalid folder index/);
  const envelope=JSON.parse(s.storage.data);envelope.ciphertext=(envelope.ciphertext[0]==="A"?"B":"A")+envelope.ciphertext.slice(1);s.storage.data=JSON.stringify(envelope);
  await assert.rejects(s.open().get());
});
test("folder index preserves its prior or committed state after interrupted writes",async()=>{
  const s=await setup(),index=s.open(),entry={folderId:folder,revision:"1",proof:"a".repeat(64),path:"old"};await index.put(entry,null);
  s.storage.fail=true;await assert.rejects(index.put({...entry,revision:"2",path:"new"},"1"),/disk full/);
  await assert.rejects(index.get(),/reopened/);s.storage.fail=false;let reopened=s.open();assert.deepEqual(await reopened.get(),entry);
  const replace=s.storage.replace.bind(s.storage);s.storage.replace=async value=>{await replace(value);throw new Error("response lost");};
  await assert.rejects(reopened.put({...entry,revision:"2",path:"new"},"1"),/response lost/);s.storage.replace=replace;
  reopened=s.open();assert.deepEqual(await reopened.get(),{...entry,revision:"2",path:"new"});
  await assert.rejects(reopened.put({...entry,revision:"2",path:"new"},"1"),/base changed/);
});
test("folder index captures caller input before asynchronous storage reads",async()=>{
  const s=await setup(),index=s.open(),entry={folderId:folder,revision:"1",proof:"a".repeat(64),path:"original"};
  const pending=index.put(entry,null);entry.path="changed";await pending;
  assert.equal((await s.open().get()).path,"original");
  const update={...entry,revision:"2",path:"next"};
  const first=index.put(update,"1"),second=index.put({...update,revision:"3",path:"later"},"1");
  await first;await assert.rejects(second,/base changed/);assert.equal((await s.open().get()).path,"next");
});
