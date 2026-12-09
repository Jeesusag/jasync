import { requireLegacyOperation } from "./queue.ts";
import { DownloadJournal } from "./download.ts";
import { verifyManualHistory } from "./review-history.ts";
import { OperationJournal } from "./queue.ts";
import { EncryptedApplyIntent } from "./apply-intent.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { IndexedMarkdownApplier } from "./indexed-applier.ts";
import { LocalConflict } from "./apply-markdown.ts";
import { decryptMarkdownRevision } from "./apply-revision.ts";
import { collisionKey } from "./paths.ts";
import { preserveLocalSnapshot,preserveOperation } from "./preserved-operation.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";
import type { SyncEngineOptions } from "./sync-engine";
import type { PendingOperation } from "./queue";
import type { RemoteRevision } from "./transport";

async function preserveQueuedConflict(options:SyncEngineOptions,revision:RemoteRevision,pending:PendingOperation,journal:OperationJournal,verify:()=>Promise<void>):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  if(pending.baseRevision==="0" || BigInt(revision.cursor)<=BigInt(pending.baseRevision) || revision.operation_id===pending.operationId)throw new Error("Queued conflict cannot be resolved safely");
  const ownKey=await options.deviceKey(options.deviceId,"content"),remoteKey=await options.deviceKey(revision.device_id,"content");
  requireLegacyOperation(pending);
  const queued=await decryptMarkdownRevision(ownKey,options.vaultId,{cursor:(BigInt(pending.baseRevision)+1n).toString(),file_id:pending.fileId,operation_id:pending.operationId,device_id:options.deviceId,base_revision:pending.baseRevision,kind:pending.kind,protocol_version:pending.protocolVersion,nonce:pending.nonce,ciphertext:pending.ciphertext});
  const remote=await decryptMarkdownRevision(remoteKey,options.vaultId,revision);
  if(queued.path!==remote.path)throw new Error("Move conflicts require manual review");
  const suffix=options.deviceId.replace(/-/g,""),indexKey=await options.deviceKey(options.deviceId,"index"),intentKey=await options.deviceKey(options.deviceId,"intent"),catalogKey=await options.deviceKey(options.deviceId,"catalog");
  const indexFor=async(id:string)=>new EncryptedIndex(options.storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,options.vaultId,id,options.configDir);
  const index=await (await indexFor(pending.fileId)).get();
  if(!index || index.revision!==pending.baseRevision || index.path!==queued.path)throw new Error("Authenticated local base unavailable");
  const copy=`jasync-queued-conflict-${pending.operationId}.md`,target=collisionKey(copy,options.configDir);let exists=false;
  check();for(const path of options.vault.allPaths()){let key:string;try{key=collisionKey(path,options.configDir);}catch{continue;}if(key===target){if(path!==copy)throw new Error("Conflict copy destination exists");exists=true;}}
  if(!exists)await options.vault.createText(copy,queued.content);check();
  if(await options.source.readText(copy)!==queued.content)throw new Error("Conflict copy verification failed");
  // The queued bytes are now preserved. The staged remote revision precedes
  // any possible successful application of this stale-base operation.
  check();await preserveOperation(options,pending);check();
  if(await options.source.readText(copy)!==queued.content)throw new Error("Conflict copy verification failed");
  await verify();check();await journal.discardPreservedConflict(pending.operationId,pending.fileId,pending.baseRevision);check();
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),catalogKey,options.vaultId,options.deviceId,options.configDir);
  const guarded={allPaths:()=>{check();return options.vault.allPaths();},createText:async(path:string,text:string)=>{check();await options.vault.createText(path,text);},processText:async(path:string,fn:(current:string)=>string)=>{check();await options.vault.processText(path,current=>{check();return fn(current);});}};
  const applier=new IndexedMarkdownApplier(guarded,options.vaultId,id=>options.deviceKey(id,"content"),indexFor,
    async id=>new EncryptedApplyIntent(options.storage(`int-${suffix}-${id.replace(/-/g,"")}`),intentKey,options.vaultId,id,options.configDir),options.configDir,catalog);
  try{await applier.apply(revision);return copy;}
  catch(error){
    if(!(error instanceof LocalConflict))throw error;
    const currentCopy=await runPreserveLocalConflict(options);return `${copy}, ${currentCopy}`;
  }
}

/** Explicitly preserve the local text before accepting an authenticated remote edit. */
export async function preserveLocalConflict(options:SyncEngineOptions):Promise<string>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runPreserveLocalConflict(options);}finally{release();}
}
async function runPreserveLocalConflict(options:SyncEngineOptions):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const suffix=options.deviceId.replace(/-/g,"");
  const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`)),revision=incoming.snapshot().inflight;
  if(!revision)throw new Error("No pending remote revision");
  const verify=async()=>{await verifyManualHistory(options,incoming);check();};
  await verify();
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  const pending=(await outgoing.pending()).find(op=>op.fileId===revision.file_id);
  if(pending)return preserveQueuedConflict(options,revision,pending,outgoing,verify);
  const key=await options.deviceKey(revision.device_id,"content"),payload=await decryptMarkdownRevision(key,options.vaultId,revision);
  const intentKey=await options.deviceKey(options.deviceId,"intent");
  const intent=await new EncryptedApplyIntent(options.storage(`int-${suffix}-${revision.file_id.replace(/-/g,"")}`),intentKey,options.vaultId,revision.file_id,options.configDir).get();
  if(!intent || intent.expected===null || intent.revision!==revision.cursor || intent.baseRevision!==revision.base_revision || intent.path!==payload.path || intent.desired!==payload.content)throw new Error("No supported authenticated conflict");
  check();const local=await options.source.readText(intent.path);check();
  if(local===intent.expected || local===intent.desired)throw new Error("No local conflict to preserve");
  const operationId=crypto.randomUUID(),copy=`jasync-conflict-${operationId}.md`,keyPath=collisionKey(copy,options.configDir);
  if(options.vault.allPaths().some(path=>{try{return collisionKey(path,options.configDir)===keyPath;}catch{return false;}}))throw new Error("Conflict copy destination exists");
  await options.vault.createText(copy,local);check();
  if(await options.source.readText(copy)!==local)throw new Error("Conflict copy verification failed");
  await preserveLocalSnapshot(options,revision.file_id,revision.base_revision,operationId,intent.path,local);check();
  if(await options.source.readText(copy)!==local)throw new Error("Conflict copy verification failed");
  await verify();check();await options.vault.processText(intent.path,current=>{
    check();if(current!==local)throw new Error("Local file changed during conflict preservation");return intent.desired;
  });
  return copy;
}
