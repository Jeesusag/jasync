import test from "node:test";
import assert from "node:assert/strict";
import { EncryptedCatalog } from "../src/catalog.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
test("encrypted catalog reserves stable IDs and rejects path collisions",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage(),catalog=new EncryptedCatalog(storage,key,vault,device);
  const entry=await catalog.reserve("Private/Synthetic.md");assert.deepEqual(await catalog.reserve(entry.path),entry);assert.ok(!storage.data.includes(entry.path));
  await assert.rejects(catalog.reserve("private/synthetic.md"));await assert.rejects(catalog.reserve("../x.md"));
  assert.deepEqual(await new EncryptedCatalog(storage,key,vault,device).list(),[entry]);
  const damaged=JSON.parse(storage.data);damaged.ciphertext=(damaged.ciphertext[0]==="A"?"B":"A")+damaged.ciphertext.slice(1);storage.data=JSON.stringify(damaged);await assert.rejects(catalog.list());
});
test("concurrent reservations serialize and failures never silently reset",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage(),catalog=new EncryptedCatalog(storage,key,vault,device);
  await Promise.all([catalog.reserve("a.md"),catalog.reserve("b.md")]);assert.equal((await catalog.list()).length,2);
  storage.fail=true;await assert.rejects(catalog.reserve("c.md"));await assert.rejects(catalog.list());storage.fail=false;
  assert.equal((await new EncryptedCatalog(storage,key,vault,device).list()).length,2);
});
test("remote adoption preserves identity and rejects collisions and moves",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage(),catalog=new EncryptedCatalog(storage,key,vault,device);
  const id="40000000-0000-4000-8000-000000000001",other="40000000-0000-4000-8000-000000000002";
  await catalog.checkRemote(id,"synthetic.md");assert.deepEqual(await catalog.list(),[]);
  await catalog.adopt(id,"synthetic.md");await catalog.adopt(id,"synthetic.md");
  await assert.rejects(catalog.checkRemote(other,"SYNTHETIC.md"));await assert.rejects(catalog.adopt(id,"moved.md"));
  assert.deepEqual(await catalog.list(),[{fileId:id,path:"synthetic.md"}]);
});
test("catalog relocation preserves identity, is replayable and rejects stale or colliding moves",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage(),catalog=new EncryptedCatalog(storage,key,vault,device);
  const a=await catalog.reserve("old.md"),b=await catalog.reserve("occupied.md");
  await assert.rejects(catalog.relocate(a.fileId,"old.md","OCCUPIED.md"),/collision/);
  await catalog.relocate(a.fileId,"old.md","new.md");
  await catalog.relocate(a.fileId,"old.md","new.md");
  await assert.rejects(catalog.relocate(a.fileId,"old.md","other.md"),/changed/);
  assert.deepEqual(await new EncryptedCatalog(storage,key,vault,device).list(),[{...a,path:"new.md"},b]);
  assert.ok(!storage.data.includes("new.md"));
});
