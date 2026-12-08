import test from "node:test";
import assert from "node:assert/strict";
import { preserveOperation,preparePreservedOperation,listPreservedOperations } from "../src/preserved-operation.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { seal } from "../src/crypto.ts";
import { encodeBase64 } from "../src/base64.ts";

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
