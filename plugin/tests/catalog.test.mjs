import test from "node:test";
import assert from "node:assert/strict";
import { EncryptedCatalog } from "../src/catalog.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";

const vault="10000000-0000-4000-8000-000000000001",device="20000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;async read(){return this.data;}async replace(value){if(this.fail)throw new Error("disk full");this.data=value;}}
test("legacy lossy aliases remain readable but block mutations until reconciled",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage();
  const first={fileId:crypto.randomUUID(),path:"bad\ud800.md"},second={fileId:crypto.randomUUID(),path:"bad\ufffd.md"};
  const nonce=crypto.getRandomValues(new Uint8Array(12)),aad=new TextEncoder().encode(JSON.stringify(["jasync-catalog",1,vault,device]));
  const encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:aad,tagLength:128},key,new TextEncoder().encode(JSON.stringify([first,second])));
  const b64=bytes=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""));
  storage.data=JSON.stringify({version:1,nonce:b64(nonce),ciphertext:b64(new Uint8Array(encrypted))});
  const catalog=new EncryptedCatalog(storage,key,vault,device),before=storage.data;
  assert.deepEqual(await catalog.list(),[first,second]);
  await assert.rejects(catalog.checkRemote(crypto.randomUUID(),"other.md"),/collision/);
  await assert.rejects(catalog.adopt(crypto.randomUUID(),"other.md"),/collision/);
  assert.equal(storage.data,before);
  await catalog.relocate(first.fileId,first.path,"safe.md");
  assert.deepEqual(await catalog.list(),[{...first,path:"safe.md"},second]);
});
test("catalog blocks a replacement-character alias of a historical name",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),catalog=new EncryptedCatalog(new Storage(),key,vault,device);
  const first={fileId:crypto.randomUUID(),path:"bad\ud800.md"},other=crypto.randomUUID();
  await catalog.adopt(first.fileId,first.path);
  await assert.rejects(catalog.checkRemote(other,"bad\ufffd.md"),/collision/);
  await assert.rejects(catalog.checkNewBatch([{fileId:other,path:"bad\ufffd.md"}]),/collision/);
  assert.deepEqual(await catalog.list(),[first]);
});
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
test("batch adoption is atomic, replayable and rejects collisions inside the group",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage(),catalog=new EncryptedCatalog(storage,key,vault,device);
  const a={fileId:crypto.randomUUID(),path:"a.md"},b={fileId:crypto.randomUUID(),path:"b.md"};
  await assert.rejects(catalog.adoptBatch([a,{...b,path:"A.md"}]),/collision/);assert.deepEqual(await catalog.list(),[]);
  await assert.rejects(catalog.adoptBatch([a,{...b,path:"a.md/child.md"}]),/blocks descendant/);assert.deepEqual(await catalog.list(),[]);
  const input=[{...a},{...b}],operation=catalog.adoptBatch(input);input[0].path="changed.md";await operation;
  await catalog.adoptBatch([a,b]);assert.deepEqual(await catalog.list(),[a,b]);
  await assert.rejects(catalog.adoptBatch([{...a,path:"moved.md"}]),/reconciliation/);assert.deepEqual(await catalog.list(),[a,b]);
});
test("batch path validation matches sequential adoption for files and folders",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog");
  const folder={fileId:crypto.randomUUID(),path:"folder",kind:"folder"},file={fileId:crypto.randomUUID(),path:"folder/existing.md"};
  for(const candidates of [
    [{fileId:crypto.randomUUID(),path:"folder/new.md"},{fileId:crypto.randomUUID(),path:"other.md"}],
    [{fileId:crypto.randomUUID(),path:"FOLDER/EXISTING.md"}],
    [{fileId:crypto.randomUUID(),path:"folder/existing.md/child.md"}],
    [{fileId:crypto.randomUUID(),path:"fresh/child.md"},{fileId:crypto.randomUUID(),path:"fresh"}],
    [{fileId:crypto.randomUUID(),path:"fresh"},{fileId:crypto.randomUUID(),path:"fresh/child.md"}],
    [{fileId:folder.fileId,path:folder.path}],
    [{...file}],
  ]){
    const a=new EncryptedCatalog(new Storage(),key,vault,device,".obsidian",true),b=new EncryptedCatalog(new Storage(),key,vault,device,".obsidian",true);
    for(const catalog of [a,b]){await catalog.adoptFolder(folder.fileId,folder.path);await catalog.adopt(file.fileId,file.path);}
    let sequential=true,batch=true;
    try{for(const item of candidates)await a.adopt(item.fileId,item.path);}catch{sequential=false;}
    try{await b.adoptBatch(candidates);}catch{batch=false;}
    assert.equal(batch,sequential,JSON.stringify(candidates));
    if(batch)assert.deepEqual(await b.list(),await a.list());
    else assert.deepEqual(await b.list(),[folder,file]);
  }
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
test("explicit folder identities survive reload and never alias file identities",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage(),catalog=new EncryptedCatalog(storage,key,vault,device,".obsidian",true);
  const folder="40000000-0000-4000-8000-000000000010",file="40000000-0000-4000-8000-000000000011";
  await catalog.adopt(file,"old.md");await catalog.adoptFolder(folder,"folder.md");await catalog.adoptFolder(folder,"folder.md");
  await assert.rejects(catalog.adopt(folder,"folder.md"),/type differs/);
  await assert.rejects(catalog.adoptFolder(file,"old.md"),/type differs/);
  await assert.rejects(catalog.reserve("folder.md"),/collision/);
  await assert.rejects(catalog.releaseCancelledCreation(folder,"folder.md"),/type differs/);
  await assert.rejects(catalog.adoptFolder(crypto.randomUUID(),"FOLDER.md"),/collision/);
  await assert.rejects(catalog.checkRelocation(folder,"folder.md","folder.md/child"),/inside itself/);
  await assert.rejects(catalog.checkRelocation(folder,"folder.md","FOLDER.MD/child"),/inside itself/);
  await assert.rejects(catalog.relocate(folder,"folder.md","folder.md/child"),/inside itself/);
  await catalog.relocate(folder,"folder.md","renamed");await catalog.relocate(folder,"folder.md","renamed");
  assert.deepEqual(await new EncryptedCatalog(storage,key,vault,device,".obsidian",true).list(),[{fileId:file,path:"old.md"},{fileId:folder,path:"renamed",kind:"folder"}]);
  await assert.rejects(new EncryptedCatalog(storage,key,vault,device).list(),/compatible client/);
  assert.ok(!storage.data.includes("renamed"));
});
test("failed folder relocation retains its previous encrypted identity",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage();
  const open=()=>new EncryptedCatalog(storage,key,vault,device,".obsidian",true),id="40000000-0000-4000-8000-000000000010",catalog=open();
  await catalog.adoptFolder(id,"old");storage.fail=true;await assert.rejects(catalog.relocate(id,"old","new"),/disk full/);
  storage.fail=false;const recovered=open();assert.deepEqual(await recovered.list(),[{fileId:id,path:"old",kind:"folder"}]);
  await recovered.relocate(id,"old","new");assert.deepEqual(await open().list(),[{fileId:id,path:"new",kind:"folder"}]);
});
test("a folder with tracked descendants cannot be relocated independently",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage();
  const catalog=new EncryptedCatalog(storage,key,vault,device,".obsidian",true),folder="40000000-0000-4000-8000-000000000010";
  await catalog.adoptFolder(folder,"parent");await catalog.adopt("40000000-0000-4000-8000-000000000011","parent/child.md");
  await assert.rejects(catalog.checkRelocation(folder,"parent","new"),/batch relocation/);
  await assert.rejects(catalog.relocate(folder,"parent","new"),/batch relocation/);
  assert.equal((await catalog.list())[0].path,"parent");
});
test("files cannot become ancestors of catalog entries",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage();
  const catalog=new EncryptedCatalog(storage,key,vault,device,".obsidian",true),a="40000000-0000-4000-8000-000000000010",b="40000000-0000-4000-8000-000000000011";
  await catalog.adopt(a,"file");await assert.rejects(catalog.checkRemote(b,"FILE/child.md"),/blocks descendant/);
  await assert.rejects(catalog.adoptFolder(b,"file/child"),/blocks descendant/);
  await catalog.adopt(b,"other/child.md");await assert.rejects(catalog.checkRemote(crypto.randomUUID(),"other"),/blocks descendant/);
  await assert.rejects(catalog.checkRelocation(a,"file","other"),/blocks descendant/);
  assert.equal((await catalog.list()).length,2);
});
test("folder tree relocation preserves identities, rejects conflicts and replays after interruption",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage();
  const open=()=>new EncryptedCatalog(storage,key,vault,device,".obsidian",true),catalog=open();
  const folder="40000000-0000-4000-8000-000000000010",nested="40000000-0000-4000-8000-000000000011",file="40000000-0000-4000-8000-000000000012";
  await catalog.adoptFolder(folder,"old");await catalog.adoptFolder(nested,"old/sub");await catalog.adopt(file,"old/sub/note.md");
  const snapshot=await catalog.list();
  await assert.rejects(catalog.relocateFolderTree(folder,"old","old/sub/new",snapshot),/overlapping/);
  await assert.rejects(catalog.relocateFolderTree(folder,"old","new",snapshot.slice(0,2)),/snapshot changed/);
  storage.fail=true;await assert.rejects(catalog.relocateFolderTree(folder,"old","new",snapshot),/disk full/);storage.fail=false;
  let reopened=open();assert.deepEqual(await reopened.list(),snapshot);
  const replace=storage.replace.bind(storage);storage.replace=async value=>{await replace(value);throw new Error("response lost");};
  await assert.rejects(reopened.relocateFolderTree(folder,"old","new",snapshot),/response lost/);storage.replace=replace;
  reopened=open();await reopened.relocateFolderTree(folder,"old","new",snapshot);await reopened.relocateFolderTree(folder,"old","new",snapshot);
  assert.deepEqual(await open().list(),snapshot.map(entry=>({...entry,path:"new"+entry.path.slice(3)})));
  await reopened.adopt("40000000-0000-4000-8000-000000000013","old/new-file.md");
  await assert.rejects(reopened.relocateFolderTree(folder,"old","new",snapshot),/snapshot changed/);
});
test("folder tree relocation rejects destination merges and stale snapshots",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage();
  const catalog=new EncryptedCatalog(storage,key,vault,device,".obsidian",true),folder="40000000-0000-4000-8000-000000000010";
  await catalog.adoptFolder(folder,"old");const snapshot=await catalog.list();
  await catalog.adopt("40000000-0000-4000-8000-000000000011","new/untracked.md");
  await assert.rejects(catalog.relocateFolderTree(folder,"old","new",snapshot),/destination collision/);
  await catalog.adopt("40000000-0000-4000-8000-000000000012","old/later.md");
  await assert.rejects(catalog.relocateFolderTree(folder,"old","elsewhere",snapshot),/snapshot changed/);
  assert.equal((await catalog.list()).find(entry=>entry.fileId===folder).path,"old");
});
test("folder tree relocation handles case-only moves without accepting a changed caller snapshot",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),key=await deriveDeviceKey(root,vault,device,"catalog"),storage=new Storage();
  const catalog=new EncryptedCatalog(storage,key,vault,device,".obsidian",true),folder="40000000-0000-4000-8000-000000000010";
  await catalog.adoptFolder(folder,"old");await catalog.adopt("40000000-0000-4000-8000-000000000011","old/note.md");
  const snapshot=await catalog.list(),relocation=catalog.relocateFolderTree(folder,"old","OLD",snapshot);snapshot[1].path="unrelated.md";
  await relocation;assert.deepEqual((await catalog.list()).map(entry=>entry.path),["OLD","OLD/note.md"]);
});
