import test from "node:test";
import assert from "node:assert/strict";
import { EncryptedFolderIndex } from "../src/encrypted-folder-index.ts";
import { commitFolderIndexRevision } from "../src/folder-index-transition.ts";
import { sealFolderOperation } from "../src/folder-operation.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001",folder="40000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
async function setup(){
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"content"),indexKey=await deriveDeviceKey(root,vault,device,"index"),storage=new Storage();
  const open=()=>new EncryptedFolderIndex(storage,indexKey,vault,folder);
  const revision=async(operation,base,cursor)=>{const op=await sealFolderOperation(key,vault,folder,base,operation);return {cursor,file_id:folder,operation_id:op.operationId,device_id:device,base_revision:base,kind:op.kind,protocol_version:1,nonce:op.nonce,ciphertext:op.ciphertext};};
  return {key,storage,open,revision};
}
test("folder index transitions authenticate and replay create, move, delete and restore",async()=>{
  const s=await setup();let index=s.open();
  const actions=[{version:4,type:"folder",action:"create",path:"a"},{version:4,type:"folder",action:"move",from:"a",path:"b"},{version:4,type:"folder",action:"delete",path:"b"},{version:4,type:"folder",action:"restore",path:"b"}];
  for(let i=0;i<actions.length;i++){
    const rev=await s.revision(actions[i],String(i),String(i+1));
    await commitFolderIndexRevision(index,s.key,vault,rev);index=s.open();await commitFolderIndexRevision(index,s.key,vault,rev);
    const current=await index.get();assert.equal(current.folderId,folder);assert.equal(current.revision,String(i+1));assert.equal(current.path,actions[i].path);assert.equal(!!current.deleted,actions[i].action==="delete");
  }
});
test("folder transitions reject wrong bases, state and a different revision at the same cursor",async()=>{
  const s=await setup(),index=s.open();
  const create=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");
  await commitFolderIndexRevision(index,s.key,vault,create);
  const altered=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");
  await assert.rejects(commitFolderIndexRevision(index,s.key,vault,altered),/differs/);
  const wrong=await s.revision({version:4,type:"folder",action:"move",from:"other",path:"b"},"1","2");
  await assert.rejects(commitFolderIndexRevision(index,s.key,vault,wrong),/base differs/);
  const stale=await s.revision({version:4,type:"folder",action:"delete",path:"a"},"2","3");
  await assert.rejects(commitFolderIndexRevision(index,s.key,vault,stale),/base unavailable/);
  const restore=await s.revision({version:4,type:"folder",action:"restore",path:"a"},"1","2");
  await assert.rejects(commitFolderIndexRevision(index,s.key,vault,restore),/restoration base differs/);
  assert.equal((await index.get()).revision,"1");
});
test("folder transition can replay an index write after lost acknowledgement",async()=>{
  const s=await setup(),create=await s.revision({version:4,type:"folder",action:"create",path:"a"},"0","1");
  const replace=s.storage.replace.bind(s.storage);s.storage.replace=async value=>{await replace(value);throw new Error("response lost");};
  await assert.rejects(commitFolderIndexRevision(s.open(),s.key,vault,create),/response lost/);s.storage.replace=replace;
  const reopened=s.open();await commitFolderIndexRevision(reopened,s.key,vault,create);assert.equal((await reopened.get()).revision,"1");
});
