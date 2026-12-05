import test from "node:test";
import assert from "node:assert/strict";
import { seal } from "../src/crypto.ts";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { DownloadJournal } from "../src/download.ts";
import { EncryptedApplyIntent } from "../src/apply-intent.ts";
import { preserveLocalConflict } from "../src/resolve-conflict.ts";

const vaultId="10000000-0000-4000-8000-000000000001",deviceId="20000000-0000-4000-8000-000000000001",fileId="40000000-0000-4000-8000-000000000001",operationId="30000000-0000-4000-8000-000000000001";
const b64=bytes=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""));
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
test("a newer human edit during conflict resolution is never overwritten",async()=>{
  const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32))),deviceKey=(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose);
  const contentKey=await deviceKey(deviceId,"content"),intentKey=await deviceKey(deviceId,"intent"),states=new Map();
  const storage=prefix=>{if(!states.has(prefix))states.set(prefix,new Storage());return states.get(prefix);},suffix=deviceId.replace(/-/g,"");
  const ctx={vaultId,fileId,operationId,baseRevision:"1",kind:"put"},payload={version:1,path:"test.md",content:"remote"};
  const encrypted=await seal(contentKey,ctx,new TextEncoder().encode(JSON.stringify(payload)));
  const incoming=await DownloadJournal.load(storage(`in-${suffix}`));
  // The staged change must follow the already committed cursor.
  const first={cursor:"1",file_id:fileId,operation_id:crypto.randomUUID(),device_id:deviceId,base_revision:"0",kind:"put",protocol_version:1,nonce:b64(encrypted.nonce),ciphertext:b64(encrypted.ciphertext)};
  await incoming.stage(first);await incoming.commit("1");
  await incoming.stage({cursor:"2",file_id:fileId,operation_id:operationId,device_id:deviceId,base_revision:"1",kind:"put",protocol_version:1,nonce:b64(encrypted.nonce),ciphertext:b64(encrypted.ciphertext)});
  await new EncryptedApplyIntent(storage(`int-${suffix}-${fileId.replace(/-/g,"")}`),intentKey,vaultId,fileId).begin({fileId,revision:"2",baseRevision:"1",path:"test.md",expected:"base",desired:"remote"});
  const files=new Map([["test.md","local edit"]]);
  const source={list:async()=>[...files.keys()],readText:async path=>files.get(path)};
  const vault={allPaths:()=>[...files.keys()],createText:async(path,text)=>{files.set(path,text);},processText:async(path,fn)=>{files.set(path,"newer human edit");files.set(path,fn(files.get(path)));}};
  await assert.rejects(preserveLocalConflict({vaultId,deviceId,configDir:".obsidian",source,vault,storage,deviceKey,isActive:()=>true}),/changed during/);
  assert.equal(files.get("test.md"),"newer human edit");assert.ok([...files.values()].includes("local edit"));
});
