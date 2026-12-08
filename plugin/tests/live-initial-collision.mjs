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

const vaultId=process.env.JASYNC_LIVE_VAULT,deviceId=process.env.JASYNC_LIVE_DEVICE;
const root=await importVaultRoot(crypto.getRandomValues(new Uint8Array(32)));
const key=await deriveDeviceKey(root,vaultId,deviceId,"content");
const requester=async request=>{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error"});return {status:response.status,text:await response.text()};};
const server=new Transport(process.env.JASYNC_LIVE_URL,vaultId,process.env.JASYNC_LIVE_TOKEN,requester,true);
const b64=bytes=>btoa(Array.from(bytes,byte=>String.fromCharCode(byte)).join(""));
const context={vaultId,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
const sealed=await seal(key,context,new TextEncoder().encode(JSON.stringify({version:1,path:"collision.md",content:"remote fixture"})));
await server.submit({operationId:context.operationId,fileId:context.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)});
class Storage{data=null;async read(){return this.data;}async replace(value){this.data=value;}}
class Vault{
  files=new Map();allPaths(){return [...this.files.keys()];}
  async list(){return this.allPaths().filter(path=>path.endsWith(".md"));}
  async readText(path){if(!this.files.has(path))throw new Error("missing");return this.files.get(path);}
  async createText(path,value){if(this.files.has(path))throw new Error("exists");this.files.set(path,value);}
  async processText(path,fn){this.files.set(path,fn(await this.readText(path)));}
}
let offline=true;
const transport={snapshot:(...args)=>{if(offline)throw new TransportError(503);return server.snapshot(...args);},
  changes:(...args)=>{if(offline)throw new TransportError(503);return server.changes(...args);},
  submit:(...args)=>{if(offline)throw new TransportError(503);return server.submit(...args);},
  revision:(...args)=>server.revision(...args),cancelOperation:(...args)=>server.cancelOperation(...args)};
function client(){
  const vault=new Vault(),states=new Map();
  const options={vaultId,deviceId,configDir:".obsidian",source:vault,vault,storage:prefix=>{if(!states.has(prefix))states.set(prefix,new Storage());return states.get(prefix);},
    transport,deviceKey:(id,purpose)=>deriveDeviceKey(root,vaultId,id,purpose),isActive:()=>true,approveNew:true};
  return {vault,options};
}
const first=client();first.vault.files.set("collision.md","queued fixture");
await assert.rejects(syncMarkdown(first.options),TransportError);offline=false;
const out=first.options.storage(`out-${deviceId.replaceAll("-","")}`),operation=(await (await OperationJournal.load(out)).pending())[0];
// Simulate the delayed upload winning the cancellation race.
await server.submit(operation);first.vault.files.set("preserved.md","later fixture");first.vault.files.delete("collision.md");
const result=await resolveInitialCollision(first.options,"collision.md");assert.equal(result.outcome,"committed");
await enqueueExplicitPathChange(first.options,{type:"move",from:"collision.md",to:result.copy});
await syncMarkdown(first.options);
assert.equal(first.vault.files.get("collision.md"),"remote fixture");assert.equal(first.vault.files.get(result.copy),"queued fixture");assert.equal(first.vault.files.get("preserved.md"),"later fixture");
const fresh=client();await syncMarkdown(fresh.options);
assert.equal(fresh.vault.files.get("collision.md"),"remote fixture");assert.equal(fresh.vault.files.get(result.copy),"queued fixture");assert.equal(fresh.vault.files.get("preserved.md"),"later fixture");
let cut,after;const pathsById=new Map();
for(;;){
  const page=await server.snapshot(cut,after);cut=page.cut;
  if(!page.items.length)break;
  const revision=page.items[0],material=await inspectSnapshotRevision(vaultId,".obsidian",id=>deriveDeviceKey(root,vaultId,id,"content"),cursor=>server.revision(cursor),false,revision);
  pathsById.set(revision.file_id,material.path);after=page.nextAfter;
}
assert.equal(pathsById.get(context.fileId),"collision.md");assert.equal(pathsById.get(operation.fileId),result.copy);
