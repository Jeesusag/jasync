import { requireLegacyOperation } from "./queue.ts";
import { DownloadJournal } from "./download.ts";
import { verifyManualHistory } from "./review-history.ts";
import { OperationJournal } from "./queue.ts";
import { EncryptedApplyIntent } from "./apply-intent.ts";
import { decryptAttachment } from "./attachment-payload.ts";
import { collisionKey } from "./paths.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { IndexedAttachmentApplier } from "./indexed-attachment-applier.ts";
import { LocalConflict } from "./apply-markdown.ts";
import type { SyncEngineOptions } from "./sync-engine";
import type { PendingOperation } from "./queue";
import type { RemoteRevision } from "./transport";
import { encodeBase64 as b64,equalsBase64 } from "./base64.ts";
import { preserveLocalSnapshot,preserveOperation } from "./preserved-operation.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";
import { pendingOperationVersion } from "./pending-operation-version.ts";

function equal(a:Uint8Array,b:Uint8Array):boolean{return a.length===b.length && a.every((value,index)=>value===b[index]);}
async function ensureCopy(options:SyncEngineOptions,path:string,bytes:Uint8Array<ArrayBuffer>):Promise<void>{
  const binary=options.binary;if(!binary)throw new Error("Binary adapter unavailable");
  const target=collisionKey(path,options.configDir);let exists=false;
  for(const candidate of binary.vault.allPaths()){
    let key:string;try{key=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(key===target){if(candidate!==path)throw new Error("Review copy destination exists");exists=true;}
  }
  if(!options.isActive())throw new Error("Sync session closed");
  if(!exists)await binary.vault.createBinary(path,bytes);
  if(!options.isActive())throw new Error("Sync session closed");
  if(!equal(await binary.source.readBinary(path),bytes))throw new Error("Review copy verification failed");
}

/** Export a staged remote revision without modifying an existing local file. */
export async function copyRemoteAttachmentForReview(options:SyncEngineOptions):Promise<{copy:string;path:string}>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runCopyRemoteAttachmentForReview(options);}finally{release();}
}
async function runCopyRemoteAttachmentForReview(options:SyncEngineOptions):Promise<{copy:string;path:string}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const binary=options.binary;if(!binary)throw new Error("Binary adapter unavailable");
  const suffix=options.deviceId.replace(/-/g,""),download=await DownloadJournal.load(options.storage(`in-${suffix}`));
  const revision=download.snapshot().inflight;if(!revision)throw new Error("No pending remote revision");
  await verifyManualHistory(options,download);check();
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  if((await outgoing.pending()).some(op=>op.fileId===revision.file_id))throw new Error("Queued attachment conflict requires separate resolution");
  const payload=await decryptAttachment(await options.deviceKey(revision.device_id,"content"),options.vaultId,revision,options.configDir);
  const key=await options.deviceKey(options.deviceId,"intent"),intents=new EncryptedApplyIntent(options.storage(`int-${suffix}-${revision.file_id.replace(/-/g,"")}`),key,options.vaultId,revision.file_id,options.configDir);
  const intent=await intents.get();
  if(intent && (intent.revision!==revision.cursor || intent.baseRevision!==revision.base_revision || intent.path!==payload.path || !equalsBase64(payload.bytes,intent.desired)))throw new Error("No supported authenticated attachment revision");
  // A first-create collision is rejected before an intent is written. It is
  // still safe to export its authenticated remote bytes for manual review.
  if(!intent && (revision.base_revision!=="0" || !binary.vault.allPaths().includes(payload.path)))throw new Error("No supported authenticated attachment revision");
  const extension=payload.path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const copy=`jasync-remote-${revision.operation_id}.${extension}`;
  await ensureCopy(options,copy,payload.bytes);check();await verifyManualHistory(options,download);check();
  const currentDownload=await DownloadJournal.load(options.storage(`in-${suffix}`));
  if(JSON.stringify(currentDownload.snapshot())!==JSON.stringify(download.snapshot()) || JSON.stringify(currentDownload.confirmedAnchor())!==JSON.stringify(download.confirmedAnchor()))throw new Error("Pending revision changed during review");
  const currentOutgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  if((await currentOutgoing.pending()).some(op=>op.fileId===revision.file_id))throw new Error("Queued attachment conflict requires separate resolution");
  if(!equal(await binary.source.readBinary(copy),payload.bytes))throw new Error("Review copy verification failed");
  check();
  return {copy,path:payload.path};
}

/** Prepare both authenticated versions without changing the pending queue,
 * local original, application intent, index or download cursor. */
export type QueuedAttachmentReview={copy:string;path:string;queuedCopy:string;remoteOperationId:string;pendingOperationId:string;cursor:string};
export async function previewQueuedAttachmentForReview(options:SyncEngineOptions):Promise<QueuedAttachmentReview|null>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runPreviewQueuedAttachmentForReview(options);}finally{release();}
}
async function runPreviewQueuedAttachmentForReview(options:SyncEngineOptions):Promise<QueuedAttachmentReview|null>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const binary=options.binary;if(!binary?.reviewOnly)throw new Error("Review-only binary adapter required");
  const suffix=options.deviceId.replace(/-/g,""),download=await DownloadJournal.load(options.storage(`in-${suffix}`));
  const revision=download.snapshot().inflight;if(!revision)throw new Error("No pending remote revision");
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  const pending=(await outgoing.pending()).find(op=>op.fileId===revision.file_id);
  if(!pending)throw new Error("No pending local operation");
  const ownKey=await options.deviceKey(options.deviceId,"content");check();
  if(await pendingOperationVersion(ownKey,options.vaultId,pending,options.deviceId)!==2)return null;
  if(pending.baseRevision==="0" || revision.base_revision!==pending.baseRevision || BigInt(revision.cursor)<=BigInt(pending.baseRevision) || revision.operation_id===pending.operationId)throw new Error("Queued conflict requires separate review");
  requireLegacyOperation(pending);
  await verifyManualHistory(options,download);check();
  const queued=await decryptAttachment(ownKey,options.vaultId,{cursor:(BigInt(pending.baseRevision)+1n).toString(),file_id:pending.fileId,operation_id:pending.operationId,device_id:options.deviceId,base_revision:pending.baseRevision,kind:pending.kind,protocol_version:pending.protocolVersion,nonce:pending.nonce,ciphertext:pending.ciphertext},options.configDir);
  const remote=await decryptAttachment(await options.deviceKey(revision.device_id,"content"),options.vaultId,revision,options.configDir);check();
  if(queued.path!==remote.path)throw new Error("Move conflicts require manual review");
  const indexKey=await options.deviceKey(options.deviceId,"index");
  const index=new EncryptedIndex(options.storage(`idx-${suffix}-${pending.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,pending.fileId,options.configDir);
  const base=await index.get();if(!base || base.revision!==pending.baseRevision || base.path!==queued.path)throw new Error("Authenticated local base unavailable");
  const extension=remote.path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const queuedCopy=`jasync-queued-${pending.operationId}.${extension}`,copy=`jasync-remote-${revision.operation_id}.${extension}`;
  await ensureCopy(options,queuedCopy,queued.bytes);await ensureCopy(options,copy,remote.bytes);check();
  await verifyManualHistory(options,download);check();
  const currentDownload=await DownloadJournal.load(options.storage(`in-${suffix}`));
  if(JSON.stringify(currentDownload.snapshot())!==JSON.stringify(download.snapshot()) || JSON.stringify(currentDownload.confirmedAnchor())!==JSON.stringify(download.confirmedAnchor()))throw new Error("Pending revision changed during review");
  const current=await OperationJournal.load(options.storage(`out-${suffix}`));
  const remaining=(await current.pending()).find(op=>op.operationId===pending.operationId);
  if(!remaining || JSON.stringify(remaining)!==JSON.stringify(pending))throw new Error("Queued operation changed during review");
  if(!equal(await binary.source.readBinary(queuedCopy),queued.bytes) || !equal(await binary.source.readBinary(copy),remote.bytes))throw new Error("Review copy verification failed");
  check();return {copy,path:remote.path,queuedCopy,remoteOperationId:revision.operation_id,pendingOperationId:pending.operationId,cursor:revision.cursor};
}

/** Preserve a queued edit and stage its competing remote version for review. */
export async function prepareQueuedAttachmentForReview(options:SyncEngineOptions,expected?:Pick<QueuedAttachmentReview,"remoteOperationId"|"pendingOperationId"|"cursor">):Promise<{copy:string;path:string;queuedCopy:string}>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runPrepareQueuedAttachmentForReview(options,expected);}finally{release();}
}
async function runPrepareQueuedAttachmentForReview(options:SyncEngineOptions,expected?:Pick<QueuedAttachmentReview,"remoteOperationId"|"pendingOperationId"|"cursor">):Promise<{copy:string;path:string;queuedCopy:string}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const binary=options.binary;if(!binary?.reviewOnly)throw new Error("Review-only binary adapter required");
  const suffix=options.deviceId.replace(/-/g,""),download=await DownloadJournal.load(options.storage(`in-${suffix}`));
  const revision=download.snapshot().inflight;if(!revision)throw new Error("No pending remote revision");
  await verifyManualHistory(options,download);check();
  const journal=await OperationJournal.load(options.storage(`out-${suffix}`)),pending=(await journal.pending()).find(op=>op.fileId===revision.file_id);
  if(expected && (!pending || revision.operation_id!==expected.remoteOperationId || revision.cursor!==expected.cursor || pending.operationId!==expected.pendingOperationId))throw new Error("Attachment review changed; prepare it again");
  if(!pending || pending.baseRevision==="0" || revision.base_revision!==pending.baseRevision || BigInt(revision.cursor)<=BigInt(pending.baseRevision) || revision.operation_id===pending.operationId)throw new Error("Queued conflict cannot be resolved safely");
  requireLegacyOperation(pending);
  const queued=await decryptAttachment(await options.deviceKey(options.deviceId,"content"),options.vaultId,{cursor:(BigInt(pending.baseRevision)+1n).toString(),file_id:pending.fileId,operation_id:pending.operationId,device_id:options.deviceId,base_revision:pending.baseRevision,kind:pending.kind,protocol_version:pending.protocolVersion,nonce:pending.nonce,ciphertext:pending.ciphertext},options.configDir);
  const remote=await decryptAttachment(await options.deviceKey(revision.device_id,"content"),options.vaultId,revision,options.configDir);
  if(queued.path!==remote.path)throw new Error("Move conflicts require manual review");
  const indexKey=await options.deviceKey(options.deviceId,"index"),intentKey=await options.deviceKey(options.deviceId,"intent"),catalogKey=await options.deviceKey(options.deviceId,"catalog");
  const indexFor=async(id:string)=>new EncryptedIndex(options.storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,options.vaultId,id,options.configDir);
  const base=await (await indexFor(pending.fileId)).get();
  if(!base || base.revision!==pending.baseRevision || base.path!==queued.path)throw new Error("Authenticated local base unavailable");
  const extension=remote.path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const intentFor=async(id:string)=>new EncryptedApplyIntent(options.storage(`int-${suffix}-${id.replace(/-/g,"")}`),intentKey,options.vaultId,id,options.configDir);
  const queuedCopy=`jasync-queued-${pending.operationId}.${extension}`,copy=`jasync-remote-${revision.operation_id}.${extension}`;
  await ensureCopy(options,queuedCopy,queued.bytes);await ensureCopy(options,copy,remote.bytes);
  // Persist the authenticated remote intent before discarding the queued
  // operation, so a crash at either boundary leaves an actionable recovery.
  const intents=await intentFor(revision.file_id),existing=await intents.get();
  const desired=b64(remote.bytes);
  if(existing){
    if(existing.revision!==revision.cursor || existing.baseRevision!==revision.base_revision || existing.path!==remote.path || existing.expected!==base.content || existing.desired!==desired)throw new Error("Another application is pending");
  }else await intents.begin({fileId:revision.file_id,revision:revision.cursor,baseRevision:revision.base_revision,path:remote.path,expected:base.content,desired});
  check();await preserveOperation(options,pending);check();
  if(!equal(await binary.source.readBinary(queuedCopy),queued.bytes))throw new Error("Queued review copy verification failed");
  await verifyManualHistory(options,download);check();
  if(!equal(await binary.source.readBinary(copy),remote.bytes))throw new Error("Remote review copy verification failed");
  check();await journal.discardPreservedConflict(pending.operationId,pending.fileId,pending.baseRevision);check();
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),catalogKey,options.vaultId,options.deviceId,options.configDir);
  const guarded={allPaths:()=>{check();return binary.vault.allPaths();},createBinary:async(path:string,bytes:Uint8Array<ArrayBuffer>)=>{check();await binary.vault.createBinary(path,bytes);},processBinary:async(path:string,fn:(current:Uint8Array<ArrayBuffer>)=>Uint8Array<ArrayBuffer>)=>{check();await binary.vault.processBinary(path,current=>{check();return fn(current);});}};
  const applier=new IndexedAttachmentApplier(guarded,options.vaultId,id=>options.deviceKey(id,"content"),indexFor,intentFor,catalog,options.configDir);
  try{await applier.apply(revision);}catch(error){
    if(!(error instanceof LocalConflict))throw error;
    const intent=await (await intentFor(revision.file_id)).get();
    if(!intent || intent.revision!==revision.cursor || intent.path!==remote.path || !equalsBase64(remote.bytes,intent.desired))throw error;
  }
  return {copy,path:remote.path,queuedCopy};
}

async function preserveQueuedAttachment(options:SyncEngineOptions,revision:RemoteRevision,pending:PendingOperation,journal:OperationJournal,verify:()=>Promise<void>):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  const binary=options.binary;if(!binary)throw new Error("Atomic binary adapter unavailable");
  if(pending.baseRevision==="0" || revision.base_revision!==pending.baseRevision || BigInt(revision.cursor)<=BigInt(pending.baseRevision) || revision.operation_id===pending.operationId)throw new Error("Queued conflict cannot be resolved safely");
  requireLegacyOperation(pending);
  const queued=await decryptAttachment(await options.deviceKey(options.deviceId,"content"),options.vaultId,{cursor:(BigInt(pending.baseRevision)+1n).toString(),file_id:pending.fileId,operation_id:pending.operationId,device_id:options.deviceId,base_revision:pending.baseRevision,kind:pending.kind,protocol_version:pending.protocolVersion,nonce:pending.nonce,ciphertext:pending.ciphertext},options.configDir);
  const remote=await decryptAttachment(await options.deviceKey(revision.device_id,"content"),options.vaultId,revision,options.configDir);
  if(queued.path!==remote.path)throw new Error("Move conflicts require manual review");
  const suffix=options.deviceId.replace(/-/g,""),indexKey=await options.deviceKey(options.deviceId,"index"),intentKey=await options.deviceKey(options.deviceId,"intent"),catalogKey=await options.deviceKey(options.deviceId,"catalog");
  const indexFor=async(id:string)=>new EncryptedIndex(options.storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,options.vaultId,id,options.configDir);
  const base=await (await indexFor(pending.fileId)).get();
  if(!base || base.revision!==pending.baseRevision || base.path!==queued.path)throw new Error("Authenticated local base unavailable");
  const copy=`jasync-queued-conflict-${pending.operationId}.bin`;
  await ensureCopy(options,copy,queued.bytes);check();
  await preserveOperation(options,pending);check();
  if(!equal(await binary.source.readBinary(copy),queued.bytes))throw new Error("Queued conflict copy verification failed");
  await verify();check();await journal.discardPreservedConflict(pending.operationId,pending.fileId,pending.baseRevision);check();
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),catalogKey,options.vaultId,options.deviceId,options.configDir);
  const guarded={allPaths:()=>{check();return binary.vault.allPaths();},createBinary:async(path:string,bytes:Uint8Array<ArrayBuffer>)=>{check();await binary.vault.createBinary(path,bytes);},processBinary:async(path:string,fn:(current:Uint8Array<ArrayBuffer>)=>Uint8Array<ArrayBuffer>)=>{check();await binary.vault.processBinary(path,current=>{check();return fn(current);});}};
  const applier=new IndexedAttachmentApplier(guarded,options.vaultId,id=>options.deviceKey(id,"content"),indexFor,
    async id=>new EncryptedApplyIntent(options.storage(`int-${suffix}-${id.replace(/-/g,"")}`),intentKey,options.vaultId,id,options.configDir),catalog,options.configDir);
  try{await applier.apply(revision);return copy;}
  catch(error){
    if(!(error instanceof LocalConflict))throw error;
    const currentCopy=await runPreserveAttachmentConflict(options);return `${copy}, ${currentCopy}`;
  }
}

/** Preserve local bytes before accepting the staged authenticated revision. */
export async function preserveAttachmentConflict(options:SyncEngineOptions):Promise<string>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runPreserveAttachmentConflict(options);}finally{release();}
}
async function runPreserveAttachmentConflict(options:SyncEngineOptions):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const binary=options.binary;if(!binary)throw new Error("Atomic binary adapter unavailable");
  const suffix=options.deviceId.replace(/-/g,""),download=await DownloadJournal.load(options.storage(`in-${suffix}`));
  const revision=download.snapshot().inflight;if(!revision)throw new Error("No pending remote revision");
  const verify=async()=>{await verifyManualHistory(options,download);check();};
  await verify();
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  const pending=(await outgoing.pending()).find(op=>op.fileId===revision.file_id);
  if(pending)return preserveQueuedAttachment(options,revision,pending,outgoing,verify);
  const payload=await decryptAttachment(await options.deviceKey(revision.device_id,"content"),options.vaultId,revision,options.configDir);
  const key=await options.deviceKey(options.deviceId,"intent"),intents=new EncryptedApplyIntent(options.storage(`int-${suffix}-${revision.file_id.replace(/-/g,"")}`),key,options.vaultId,revision.file_id,options.configDir);
  const intent=await intents.get();
  if(!intent || intent.expected===null || intent.revision!==revision.cursor || intent.baseRevision!==revision.base_revision || intent.path!==payload.path || !equalsBase64(payload.bytes,intent.desired))throw new Error("No supported authenticated conflict");
  check();const local=await binary.source.readBinary(intent.path);check();
  if(equalsBase64(local,intent.expected) || equal(local,payload.bytes))throw new Error("No local conflict to preserve");
  const operationId=crypto.randomUUID(),copy=`jasync-conflict-${operationId}.bin`,target=collisionKey(copy,options.configDir);
  if(binary.vault.allPaths().some(path=>{try{return collisionKey(path.normalize("NFC"),options.configDir)===target;}catch{return false;}}))throw new Error("Conflict copy destination exists");
  await binary.vault.createBinary(copy,local);check();
  if(!equal(await binary.source.readBinary(copy),local))throw new Error("Conflict copy verification failed");
  await preserveLocalSnapshot(options,revision.file_id,revision.base_revision,operationId,intent.path,local);check();
  if(!equal(await binary.source.readBinary(copy),local))throw new Error("Conflict copy verification failed");
  await verify();check();await binary.vault.processBinary(intent.path,current=>{
    check();if(!equal(current,local))throw new Error("Local file changed during conflict preservation");return payload.bytes;
  });
  return copy;
}
