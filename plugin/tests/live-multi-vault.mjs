// Isolated integration fixture: all identities, keys and content are synthetic.
import assert from "node:assert/strict";
import { LinkCoordinator } from "../src/link.ts";
import { Transport,RevisionConflictError } from "../src/transport.ts";
import { OperationJournal } from "../src/queue.ts";
import { Uploader } from "../src/upload.ts";
import { createRecovery, recoverMasterKey } from "../src/recovery.ts";
import { importVaultRoot, deriveDeviceKey } from "../src/key-derivation.ts";
import { seal } from "../src/crypto.ts";
import { decryptMarkdownRevision } from "../src/apply-revision.ts";
import { probeNotifications } from "../src/notification-probe.ts";
import { syncMarkdown } from "../src/sync-engine.ts";
import { syncWithConflictCopies } from "../src/sync-conflict-cycle.ts";
import { NetworkError } from "../src/retry.ts";

const url=process.env.JASYNC_MULTI_URL;
let stage="setup";
process.on("uncaughtException",error=>{
  const known=["File changed locally","Queued conflict cannot be resolved safely","Authenticated local base unavailable","Sync session closed","Sync session unavailable","Initial inventory is unavailable","Conflict copy destination exists","Another application is pending","Missing apply intent","No supported authenticated conflict"];
  const reason=known.indexOf(error?.message)+1;
  process.stderr.write(`JASYNC_SAFE_STAGE:${stage} REASON:${reason}\n`);process.exitCode=1;
});
const inputs=JSON.parse(process.env.JASYNC_MULTI_FIXTURES);
const requester=async r=>{
  const response=await fetch(r.url,{method:r.method,headers:r.headers,body:r.body,redirect:"error"});
  return {status:response.status,text:await response.text()};
};
class Secrets{values=new Map();getSecret(id){return this.values.get(id)??null;}setSecret(id,value){this.values.set(id,value);}}
class Settings{value=null;async get(){return this.value;}async save(value){this.value=value;}}
class Storage{value=null;async read(){return this.value;}async replace(value){this.value=value;}}
class Vault{
  files=new Map();allPaths(){return [...this.files.keys()];}async list(){return this.allPaths();}
  async readText(path){if(!this.files.has(path))throw new Error("missing synthetic file");return this.files.get(path);}
  async createText(path,content){if(this.files.has(path))throw new Error("synthetic destination exists");this.files.set(path,content);}
  async processText(path,fn){this.files.set(path,fn(await this.readText(path)));}
}
const b64=bytes=>btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""));
const clients=[];
for(const [index,item] of inputs.entries()){
  const primary=new Transport(url,item.vault,item.token,requester,true,item.device);
  const recovery=await createRecovery(item.vault);
  await primary.storeRecovery(recovery.envelope);
  const secrets=new Secrets(),settings=new Settings();let lose=true;
  const coordinator=new LinkCoordinator(secrets,settings,async r=>{
    assert.ok(r.url.includes(`/v1/vaults/${item.vault}/pair/redeem-retryable`));
    const result=await requester(r);
    if(lose){lose=false;throw new Error("simulated lost acknowledgement");}
    return result;
  });
  await assert.rejects(coordinator.link(url,item.code,true,item.vault),/result is unknown/);
  assert.equal(await coordinator.recoverPending(coordinator.pendingLink()),null);
  const link=await coordinator.recoverPending(coordinator.pendingLink());
  assert.equal(link.vaultId,item.vault);
  const secondary=new Transport(url,item.vault,secrets.getSecret(link.secretId),requester,true,link.deviceId);
  stage="device-identity";
  const identityResponse=await requester({url:`${url}/v1/vaults/${item.vault}/device-identity`,method:"GET",headers:{Authorization:`Bearer ${secrets.getSecret(link.secretId)}`}});
  assert.equal(identityResponse.status,200);assert.deepEqual(JSON.parse(identityResponse.text),{vault_id:item.vault,device_id:link.deviceId});
  const recovered=await recoverMasterKey(recovery.code,await secondary.recovery(),item.vault);
  assert.ok(recovered.every((value,i)=>value===recovery.masterKey[i]));
  const root=await importVaultRoot(recovered);
  const key=await deriveDeviceKey(root,item.vault,item.device,"content");
  recovered.fill(0);
  const context={vaultId:item.vault,fileId:crypto.randomUUID(),operationId:crypto.randomUUID(),baseRevision:"0",kind:"put"};
  const content=`synthetic-person-${index}`,path=`synthetic-${index}.md`;
  const sealed=await seal(key,context,new TextEncoder().encode(JSON.stringify({version:1,path,content})));
  const operation={operationId:context.operationId,fileId:context.fileId,baseRevision:"0",kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)};
  const cursor=await primary.submit(operation);
  assert.equal(cursor,"1");
  const changes=await secondary.changes("0");
  assert.equal(changes.length,1);
  assert.deepEqual(await decryptMarkdownRevision(key,item.vault,changes[0]),{path,content});
  const history=await secondary.history(context.fileId);
  assert.equal(history.length,1);
  const secondaryKey=await deriveDeviceKey(root,item.vault,link.deviceId,"content");
  const nextContext={vaultId:item.vault,fileId:context.fileId,operationId:crypto.randomUUID(),baseRevision:cursor,kind:"put"};
  const edited=`synthetic-person-${index}-second-device`;
  const nextSealed=await seal(secondaryKey,nextContext,new TextEncoder().encode(JSON.stringify({version:1,path,content:edited})));
  const nextOperation={operationId:nextContext.operationId,fileId:nextContext.fileId,baseRevision:cursor,kind:"put",protocolVersion:1,nonce:b64(nextSealed.nonce),ciphertext:b64(nextSealed.ciphertext)};
  assert.equal(await secondary.submit(nextOperation),"2");
  const nextChanges=await primary.changes(cursor);assert.equal(nextChanges.length,1);
  assert.deepEqual(await decryptMarkdownRevision(secondaryKey,item.vault,nextChanges[0]),{path,content:edited});
  const newest=await primary.history(context.fileId);assert.equal(newest.length,1);
  const older=await primary.history(context.fileId,newest[0].cursor);assert.equal(older.length,1);
  assert.equal((await primary.history(context.fileId,older[0].cursor)).length,0);
  const fullHistory=[...newest,...older];
  const keys=new Map([[item.device,key],[link.deviceId,secondaryKey]]);
  for(const revision of fullHistory){
    const revisionKey=keys.get(revision.device_id);assert.ok(revisionKey);
    const decoded=await decryptMarkdownRevision(revisionKey,item.vault,revision);
    assert.equal(decoded.content,revision.device_id===item.device?content:edited);
  }
  // Both devices prepare independently against cursor 2 before either sends.
  const competing=async(key,content)=>{
    const context={vaultId:item.vault,fileId:nextContext.fileId,operationId:crypto.randomUUID(),baseRevision:"2",kind:"put"};
    const sealed=await seal(key,context,new TextEncoder().encode(JSON.stringify({version:1,path,content})));
    return {operationId:context.operationId,fileId:context.fileId,baseRevision:context.baseRevision,kind:"put",protocolVersion:1,nonce:b64(sealed.nonce),ciphertext:b64(sealed.ciphertext)};
  };
  const winning=await competing(key,"synthetic concurrent winner"),losing=await competing(secondaryKey,"synthetic concurrent queued edit");
  const storage=new Storage(),journal=await OperationJournal.load(storage);await journal.advanceBase(losing.fileId,"2");await journal.enqueue(losing);
  assert.equal(await primary.submit(winning),"3");
  await assert.rejects(new Uploader(journal,secondary).flush(),RevisionConflictError);
  const pending=await (await OperationJournal.load(storage)).pending();assert.deepEqual(pending,[losing]);
  const committed=await secondary.revision("3");assert.deepEqual(await decryptMarkdownRevision(key,item.vault,committed),{path,content:"synthetic concurrent winner"});
  const local={cursor:"3",file_id:losing.fileId,operation_id:losing.operationId,device_id:link.deviceId,base_revision:losing.baseRevision,kind:losing.kind,protocol_version:losing.protocolVersion,nonce:losing.nonce,ciphertext:losing.ciphertext};
  assert.deepEqual(await decryptMarkdownRevision(secondaryKey,item.vault,local),{path,content:"synthetic concurrent queued edit"});
  // Exercise the actual sync engine and conflict-copy recovery independently
  // in each vault, using separate local files and durable journals per device.
  const engine=(deviceId,transport)=>{
    const vault=new Vault(),stores=new Map();
    return {vault,options:{vaultId:item.vault,deviceId,configDir:".obsidian",vault,source:vault,transport,
      storage:prefix=>{if(!stores.has(prefix))stores.set(prefix,new Storage());return stores.get(prefix);},
      deviceKey:(id,purpose)=>deriveDeviceKey(root,item.vault,id,purpose),isActive:()=>true,approveNew:true}};
  };
  const first=engine(item.device,primary),second=engine(link.deviceId,secondary),conflictPath=`conflict-${index}.md`;
  stage="bootstrap-first";await syncMarkdown(first.options);stage="bootstrap-second";await syncMarkdown(second.options);
  stage="create-base";first.vault.files.set(conflictPath,"synthetic common base");await syncMarkdown(first.options);stage="download-base";await syncMarkdown(second.options);
  second.vault.files.set(conflictPath,"synthetic offline edit");
  const originalCapabilities=secondary.requireSyncCapabilities;secondary.requireSyncCapabilities=async()=>{throw new NetworkError();};
  stage="offline-edit";await assert.rejects(syncMarkdown(second.options),NetworkError);secondary.requireSyncCapabilities=originalCapabilities;
  stage="remote-edit";first.vault.files.set(conflictPath,"synthetic remote edit");await syncMarkdown(first.options);
  stage="resolve-conflict";const copies=[];await syncWithConflictCopies(second.options,copy=>copies.push(copy));
  stage="check-original";
  assert.equal(second.vault.files.get(conflictPath),"synthetic remote edit");
  stage="check-count";assert.equal(copies.length,1);const paths=copies[0].split(", ");
  stage="check-copy";assert.ok(paths.length>=1);for(const copy of paths)assert.equal(second.vault.files.get(copy),"synthetic offline edit");
  stage="download-copy";await syncMarkdown(first.options);for(const copy of paths)assert.equal(first.vault.files.get(copy),"synthetic offline edit");
  assert.equal(first.vault.files.get(conflictPath),"synthetic remote edit");
  await probeNotifications(secondary,address=>new WebSocket(address),()=>true);
  clients.push({item,primary,secondary,recovery,key,revision:changes[0],operation});
}
for(const [i,client] of clients.entries()){
  const other=clients[1-i];
  // A valid credential remains scoped to its own vault even when identifiers
  // from a different vault are known. Cancellation reserves the ID locally;
  // it cannot cancel or modify the other vault's committed operation.
  stage="foreign-file-history";
  assert.deepEqual(await client.primary.history(other.revision.file_id),[]);
  const ownRevision=await client.primary.revision("1");
  assert.equal(ownRevision.file_id,client.revision.file_id);
  assert.notEqual(ownRevision.file_id,other.revision.file_id);
  stage="foreign-operation-cancel";
  await client.primary.cancelOperation(other.operation.operationId);
  await client.primary.cancelOperation(other.operation.operationId);
  assert.equal(await other.primary.submit(other.operation),"1");
  const otherRevision=await other.primary.revision("1");
  assert.equal(otherRevision.operation_id,other.operation.operationId);
  assert.deepEqual(await decryptMarkdownRevision(other.key,other.item.vault,otherRevision),await decryptMarkdownRevision(other.key,other.item.vault,other.revision));
  stage="cross-vault-credentials";
  const forbidden=new Transport(url,client.item.vault,other.item.token,requester,true,other.item.device);
  await assert.rejects(forbidden.changes("0"),error=>error.status===401);
  await assert.rejects(forbidden.snapshot(),error=>error.status===401);
  await assert.rejects(forbidden.submit(client.operation),error=>error.status===401);
  await assert.rejects(forbidden.recovery(),error=>error.status===401);
  await assert.rejects(forbidden.history(client.revision.file_id),error=>error.status===401);
  await assert.rejects(probeNotifications(forbidden,address=>new WebSocket(address),()=>true));
  await assert.rejects(recoverMasterKey(other.recovery.code,await client.secondary.recovery(),client.item.vault));
  await assert.rejects(decryptMarkdownRevision(other.key,client.item.vault,client.revision));
  client.recovery.masterKey.fill(0);
}
