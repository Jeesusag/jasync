import test from "node:test";
import assert from "node:assert/strict";
import { preserveOperation,preparePreservedOperation,listPreservedOperations } from "../src/preserved-operation.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { seal } from "../src/crypto.ts";
import { encodeBase64 } from "../src/base64.ts";
import { sealPathOperation } from "../src/path-operation.ts";
import { sealPendingEnvelope } from "../src/pending-envelope.ts";
import { encodeAttachment } from "../src/attachment-payload.ts";

const vaultId="10000000-0000-4000-8000-000000000001",deviceId="20000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001",operationId="30000000-0000-4000-8000-000000000001";
class Storage{data=null;fail=false;writes=0;failAt=0;async read(){return this.data;}async replace(value){if(this.fail || ++this.writes===this.failAt)throw new Error("disk full");this.data=value;}}
test("retained encrypted Markdown survives copy alteration and can be recovered repeatedly",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),deviceKey=(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose);
  const contentKey=await deviceKey(deviceId,"content"),context={vaultId,fileId,operationId,baseRevision:"7",kind:"put"};
  const encrypted=await seal(contentKey,context,new TextEncoder().encode(JSON.stringify({version:1,path:"sample.md",content:"synthetic"})));
  const op={operationId,fileId,baseRevision:"7",kind:"put",protocolVersion:1,nonce:encodeBase64(encrypted.nonce),ciphertext:encodeBase64(encrypted.ciphertext)};
  const stores=new Map(),files=new Map(),storage=name=>{if(!stores.has(name))stores.set(name,new Storage());return stores.get(name);};
  const vault={allPaths:()=>[...files.keys()],createText:async(path,value)=>{if(files.has(path))throw new Error("exists");files.set(path,value);}};
  const options={vaultId,deviceId,configDir:".obsidian",deviceKey,storage,vault,source:{readText:async path=>files.get(path)},isActive:()=>true};
  const archive=storage(`keep-${deviceId.replaceAll("-","")}-${operationId.replaceAll("-","")}`);
  archive.fail=true;await assert.rejects(preserveOperation(options,op),/disk full/);archive.fail=false;
  archive.failAt=2;await assert.rejects(preserveOperation(options,op),/disk full/);archive.failAt=0;
  await preserveOperation(options,op);await preserveOperation(options,op);
  assert.ok(!archive.data.includes("synthetic"));const copy=await preparePreservedOperation(options,operationId);
  assert.equal(files.get(copy),"synthetic");assert.equal(await preparePreservedOperation(options,operationId),copy);
  files.set(copy,"changed");await assert.rejects(preparePreservedOperation(options,operationId),/verification failed/);
  files.delete(copy);assert.equal(await preparePreservedOperation(options,operationId),copy);assert.equal(files.get(copy),"synthetic");
  files.delete(copy);const replacement={...options,deviceId:"20000000-0000-4000-8000-000000000002"};
  await assert.rejects(preparePreservedOperation(replacement,operationId),/unavailable/);
  const wrongRoot=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
  await assert.rejects(preparePreservedOperation({...replacement,deviceKey:(id,purpose)=>deriveDeviceKey(wrongRoot,vaultId,id,purpose)},operationId,deviceId));
  assert.equal(files.has(copy),false);
  assert.equal(await preparePreservedOperation(replacement,operationId,deviceId),copy);assert.equal(files.get(copy),"synthetic");
  files.delete(copy);const altered=JSON.parse(archive.data);
  altered.pending[0].ciphertext=(altered.pending[0].ciphertext[0]==="A"?"B":"A")+altered.pending[0].ciphertext.slice(1);archive.data=JSON.stringify(altered);
  await assert.rejects(preparePreservedOperation(options,operationId));assert.equal(files.has(copy),false);
});
test("inventory finds complete and interrupted archives without reading or changing them",async()=>{
  const directory=".obsidian/plugins/jasync",stem=`${directory}/keep-${deviceId.replaceAll("-","")}-`;
  const other="30000000-0000-4000-8000-000000000002",name=id=>id.replaceAll("-","");
  const files=[`${stem}${name(operationId)}-b.json`,`${stem}${name(other)}-a.json`,`${stem}${name(operationId)}-a.json`,`${directory}/unrelated.json`];
  assert.deepEqual(await listPreservedOperations(deviceId,directory,{list:async()=>({files,folders:[]})},()=>true),[{deviceId,operationId,slots:2},{deviceId,operationId:other,slots:1}]);
  const previousDevice="20000000-0000-4000-8000-000000000002";
  const prior=`${directory}/keep-${previousDevice.replaceAll("-","")}-${name(other)}-a.json`;
  assert.deepEqual(await listPreservedOperations(null,directory,{list:async()=>({files:[...files,prior],folders:[]})},()=>true),[{deviceId,operationId,slots:2},{deviceId,operationId:other,slots:1},{deviceId:previousDevice,operationId:other,slots:1}]);
  await assert.rejects(listPreservedOperations(deviceId,directory,{list:async()=>({files:[`${stem}unexpected`],folders:[]})},()=>true),/Unrecognized/);
  await assert.rejects(listPreservedOperations(deviceId,directory,{list:async()=>({files:[files[0],files[0]],folders:[]})},()=>true),/Duplicate/);
  let active=true;await assert.rejects(listPreservedOperations(deviceId,directory,{list:async()=>{active=false;return {files,folders:[]};}},()=>active),/session closed/);
});
test("preserved deletes retain authenticated base bytes for Markdown and attachments",async()=>{
  for(const [path,original] of [["sample.md","synthetic text"],["image.bin",encodeBase64(Uint8Array.of(0,128,255))]]){
    const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),deviceKey=(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose);
    const key=await deviceKey(deviceId,"content"),op=await sealPathOperation(key,vaultId,fileId,"7",{version:3,type:"delete",path});
    const stores=new Map(),textFiles=new Map(),binaryFiles=new Map(),storage=name=>{if(!stores.has(name))stores.set(name,new Storage());return stores.get(name);};
    const vault={allPaths:()=>[...textFiles.keys(),...binaryFiles.keys()],createText:async(p,value)=>{textFiles.set(p,value);}};
    const binary={vault:{createBinary:async(p,value)=>{binaryFiles.set(p,value.slice());}},source:{readBinary:async p=>binaryFiles.get(p).slice()}};
    const options={vaultId,deviceId,configDir:".obsidian",deviceKey,storage,vault,binary,source:{readText:async p=>textFiles.get(p)},isActive:()=>true};
    const base={fileId,revision:"7",path,content:original};
    await assert.rejects(preserveOperation(options,op),/requires its authenticated base/);
    await preserveOperation(options,op,base);
    const copy=await preparePreservedOperation(options,op.operationId);
    if(path.endsWith(".md"))assert.equal(textFiles.get(copy),original);else assert.deepEqual(binaryFiles.get(copy),Uint8Array.of(0,128,255));
  }
});
test("preserved move and restore operations export their authenticated content",async()=>{
  for(const change of [{version:3,type:"move",from:"old.md",path:"new.md",format:"markdown",content:"moved"},{version:3,type:"restore",path:"old.md",format:"markdown",content:"restored"}]){
    const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),deviceKey=(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose);
    const op=await sealPathOperation(await deviceKey(deviceId,"content"),vaultId,fileId,"7",change);
    const stores=new Map(),files=new Map(),storage=name=>{if(!stores.has(name))stores.set(name,new Storage());return stores.get(name);};
    const options={vaultId,deviceId,configDir:".obsidian",deviceKey,storage,vault:{allPaths:()=>[...files.keys()],createText:async(path,value)=>{files.set(path,value);}},source:{readText:async path=>files.get(path)},isActive:()=>true};
    await preserveOperation(options,op);const copy=await preparePreservedOperation(options,op.operationId);assert.equal(files.get(copy),change.content);
  }
});

test("v2 preserved notes, attachments and path changes authenticate before export",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),deviceKey=(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),key=await deviceKey(deviceId,"content");
  const stores=new Map(),texts=new Map(),binaries=new Map(),storage=name=>{if(!stores.has(name))stores.set(name,new Storage());return stores.get(name);};
  const options={vaultId,deviceId,configDir:".obsidian",deviceKey,storage,isActive:()=>true,vault:{allPaths:()=>[...texts.keys(),...binaries.keys()],createText:async(path,value)=>{if(texts.has(path))throw new Error("exists");texts.set(path,value);}},source:{readText:async path=>texts.get(path)},binary:{vault:{createBinary:async(path,value)=>{if(binaries.has(path))throw new Error("exists");binaries.set(path,value.slice());}},source:{readBinary:async path=>binaries.get(path).slice()}}};
  const context=()=>({vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"});
  const note=await sealPendingEnvelope(key,context(),new TextEncoder().encode(JSON.stringify({version:1,path:"note.md",content:"v2 text"})),{deviceId,payloadFormat:1});
  const attachment=await sealPendingEnvelope(key,context(),encodeAttachment("image.bin",Uint8Array.of(0,128,255)),{deviceId,payloadFormat:2});
  const move=await sealPathOperation(key,vaultId,crypto.randomUUID(),"7",{version:3,type:"move",from:"old.md",path:"new.md",format:"markdown",content:"v2 moved"},".obsidian",{deviceId});
  const deletion=await sealPathOperation(key,vaultId,crypto.randomUUID(),"7",{version:3,type:"delete",path:"removed.md"},".obsidian",{deviceId});
  for(const op of [note,attachment,move])await preserveOperation(options,op);
  await preserveOperation(options,deletion,{fileId:deletion.fileId,revision:"7",path:"removed.md",content:"v2 base"});
  assert.equal(texts.get(await preparePreservedOperation(options,note.operationId)),"v2 text");
  assert.deepEqual(binaries.get(await preparePreservedOperation(options,attachment.operationId)),Uint8Array.of(0,128,255));
  assert.equal(texts.get(await preparePreservedOperation(options,move.operationId)),"v2 moved");
  assert.equal(texts.get(await preparePreservedOperation(options,deletion.operationId)),"v2 base");
  const altered=storage(`keep-${deviceId.replaceAll("-","")}-${note.operationId.replaceAll("-","")}`),raw=JSON.parse(altered.data);raw.pending[0].payloadFormat=2;altered.data=JSON.stringify(raw);
  texts.clear();await assert.rejects(preparePreservedOperation(options,note.operationId));assert.equal(texts.size,0);
});
