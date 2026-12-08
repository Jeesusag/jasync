// Isolated HTTP/PostgreSQL integration fixture; all contents are synthetic.
import assert from "node:assert/strict";
import { importVaultRoot,deriveDeviceKey } from "../src/key-derivation.ts";
import { seal } from "../src/crypto.ts";
import { Transport,TransportError } from "../src/transport.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { OperationJournal } from "../src/queue.ts";
import { resolveInitialCollision } from "../src/initial-collision-resolve.ts";
import { enqueueExplicitPathChange } from "../src/local-path-operation.ts";
import { inspectSnapshotRevision } from "../src/snapshot-applier.ts";
import { encodeAttachment } from "../src/attachment-payload.ts";

const vaultId=process.env.JASYNC_LIVE_VAULT,remoteDeviceId=process.env.JASYNC_LIVE_DEVICE,deviceId=process.env.JASYNC_LIVE_DEVICE_2,freshDeviceId=process.env.JASYNC_LIVE_DEVICE_3;
const binary=process.env.JASYNC_LIVE_BINARY==="1",path=binary?"collision.bin":"collision.md",preserved=binary?"preserved.bin":"preserved.md";
const remoteValue=binary?Uint8Array.of(0,128,255):"remote fixture",queuedValue=binary?Uint8Array.of(1,2,3):"queued fixture",laterValue=binary?Uint8Array.of(4,5):"later fixture";
const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
const key=await deriveDeviceKey(root,vaultId,remoteDeviceId,"content");
const requester=async request=>{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});return {status:response.status,text:await response.text()};};
const remoteServer=new Transport(process.env.JASYNC_LIVE_URL,vaultId,process.env.JASYNC_LIVE_TOKEN,requester,true);
const server=new Transport(process.env.JASYNC_LIVE_URL,vaultId,process.env.JASYNC_LIVE_TOKEN_2,requester,true);
const freshServer=new Transport(process.env.JASYNC_LIVE_URL,vaultId,process.env.JASYNC_LIVE_TOKEN_3,requester,true);
const b64=bytes=>btoa(Array.from(bytes,byte=>String.fromCharCode(byte)).join(""));
const context={vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
const sealed=await seal(key,context,binary?encodeAttachment(path,remoteValue):new TextEncoder().encode(JSON.stringify({version:1,path,content:remoteValue})));
await remoteServer.submit({operationId:context.operationId,fileId:context.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)});
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
class Vault{
  files=new Map();allPaths(){return [...this.files.keys()];}
  async list(){return this.allPaths().filter(path=>path.endsWith(".md"));}
  async readText(path){if(!this.files.has(path))throw new Error("missing");return this.files.get(path);}
  async createText(path,value){if(this.files.has(path))throw new Error("exists");this.files.set(path,value);}
  async processText(path,fn){this.files.set(path,fn(await this.readText(path)));}
  async readBinary(path){const value=this.files.get(path);if(!(value instanceof Uint8Array))throw new Error("missing binary");return value.slice();}
  async createBinary(path,value){if(this.files.has(path))throw new Error("exists");this.files.set(path,value.slice());}
  async processBinary(path,fn){this.files.set(path,fn(await this.readBinary(path)).slice());}
}
let offline=true;
const transport={snapshot:(...args)=>{if(offline)throw new TransportError(503);return server.snapshot(...args);},
  changes:(...args)=>{if(offline)throw new TransportError(503);return server.changes(...args);},
  submit:(...args)=>{if(offline)throw new TransportError(503);return server.submit(...args);},
  revision:(...args)=>server.revision(...args),cancelOperation:(...args)=>server.cancelOperation(...args)};
function client(clientDeviceId=deviceId,clientTransport=transport){
  const vault=new Vault(),states=new Map();
  const options={vaultId,deviceId:clientDeviceId,configDir:".obsidian",source:vault,vault,storage:prefix=>{if(!states.has(prefix))states.set(prefix,new Storage());return states.get(prefix);},
    transport:clientTransport,deviceKey:(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),isActive:()=>true,approveNew:true,
    ...(binary?{binary:{vault,source:{list:async()=>vault.allPaths(),readBinary:path=>vault.readBinary(path)}}}:{})};
  return {vault,options};
}
const first=client();first.vault.files.set(path,queuedValue);
await assert.rejects(syncMarkdown(first.options),TransportError);offline=false;
const out=first.options.storage(`out-${deviceId.replaceAll("-","")}`),operation=(await (await OperationJournal.load(out)).pending())[0];
// Simulate the delayed upload winning the cancellation race.
await server.submit(operation);first.vault.files.set(preserved,laterValue);first.vault.files.delete(path);
const result=await resolveInitialCollision(first.options,path);assert.equal(result.outcome,"committed");
await enqueueExplicitPathChange(first.options,{type:"move",from:path,to:result.copy});
await syncMarkdown(first.options);
assert.deepEqual(first.vault.files.get(path),remoteValue);assert.deepEqual(first.vault.files.get(result.copy),queuedValue);assert.deepEqual(first.vault.files.get(preserved),laterValue);
const fresh=client(freshDeviceId,freshServer);await syncMarkdown(fresh.options);
assert.deepEqual(fresh.vault.files.get(path),remoteValue);assert.deepEqual(fresh.vault.files.get(result.copy),queuedValue);assert.deepEqual(fresh.vault.files.get(preserved),laterValue);
let cut,after;const pathsById=new Map();
for(;;){
  const page=await server.snapshot(cut,after);cut=page.cut;
  if(!page.items.length)break;
  const revision=page.items[0],material=await inspectSnapshotRevision(vaultId,".obsidian",id=>deriveDeviceKey(root,vaultId,id,"content"),cursor=>server.revision(cursor),binary,revision);
  pathsById.set(revision.file_id,material.path);after=page.nextAfter;
}
assert.equal(pathsById.get(context.fileId),path);assert.equal(pathsById.get(operation.fileId),result.copy);
