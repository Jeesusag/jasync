import { requireLegacyOperation } from "./queue.ts";
import { DownloadJournal } from "./download.ts";
import { verifyManualHistory } from "./review-history.ts";
import { OperationJournal } from "./queue.ts";
import { openPathOperation } from "./path-operation.ts";
import { decryptMarkdownRevision } from "./apply-revision.ts";
import { decryptAttachment } from "./attachment-payload.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { collisionKey } from "./paths.ts";
import type { SyncEngineOptions } from "./sync-engine";
import type { PendingOperation } from "./queue";
import type { RemoteRevision } from "./transport";
import type { PathOperation } from "./path-operation";
import { decodeBase64,encodeBase64 as b64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import { preserveOperation } from "./preserved-operation.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";

type QueuedReview={queued:boolean;queuedCopy?:string;queuedKind?:string};
export type PathReview=({type:"delete";path:string}|{type:"move";from:string;path:string;copy:string}|{type:"restore";path:string;copy:string})&QueuedReview;

async function preserveQueued(options:SyncEngineOptions,revision:RemoteRevision,pending:PendingOperation,journal:OperationJournal,remote:PathOperation,verify:()=>Promise<void>):Promise<{queuedCopy:string;queuedKind:string}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  if(revision.base_revision!==pending.baseRevision || revision.operation_id===pending.operationId || BigInt(revision.cursor)<=BigInt(pending.baseRevision))throw new Error("Queued conflict cannot be resolved safely");
  const suffix=options.deviceId.replace(/-/g,""),indexKey=await options.deviceKey(options.deviceId,"index");
  const index=new EncryptedIndex(options.storage(`idx-${suffix}-${pending.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,pending.fileId,options.configDir),base=await index.get();
  const remotePath=remote.type==="move"?remote.from:remote.path;
  if(!base || base.revision!==pending.baseRevision || base.path!==remotePath || (remote.type==="restore"?!base.deleted:!!base.deleted) || (remote.type==="move" && remote.content!==base.content))throw new Error("Authenticated local base unavailable");
  requireLegacyOperation(pending);
  const own={cursor:(BigInt(pending.baseRevision)+1n).toString(),file_id:pending.fileId,operation_id:pending.operationId,device_id:options.deviceId,base_revision:pending.baseRevision,kind:pending.kind,protocol_version:pending.protocolVersion,nonce:pending.nonce,ciphertext:pending.ciphertext};
  const key=await options.deviceKey(options.deviceId,"content");
  let saved:{path:string;format:"markdown"|"attachment";content:string;kind:string};
  try{const note=await decryptMarkdownRevision(key,options.vaultId,own);saved={...note,format:"markdown",kind:"edit"};}
  catch(markdownError){
    try{const attachment=await decryptAttachment(key,options.vaultId,own,options.configDir);saved={path:attachment.path,format:"attachment",content:b64(attachment.bytes),kind:"edit"};}
    catch{
      try{
        const op=await openPathOperation(key,options.vaultId,own,options.configDir);
        if((op.type==="restore"?!base.deleted:!!base.deleted) || (op.type==="move" && op.content!==base.content))throw new Error("Queued path base differs");
        if(op.type==="delete")saved={path:op.path,format:op.path.toLowerCase().endsWith(".md")?"markdown":"attachment",content:base.content,kind:"delete"};
        else saved={path:op.type==="move"?op.from:op.path,format:op.format,content:op.content,kind:op.type};
      }catch{throw markdownError;}
    }
  }
  if(saved.path!==base.path || (base.deleted && saved.kind!=="restore"))throw new Error("Queued path conflicts require separate review");
  const extension=saved.format==="markdown"?"md":base.path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const copy=`jasync-queued-${pending.operationId}.${extension}`,target=collisionKey(copy,options.configDir);let exists=false;
  for(const path of options.vault.allPaths()){
    let keyPath:string;try{keyPath=collisionKey(path.normalize("NFC"),options.configDir);}catch{continue;}
    if(keyPath===target){if(path!==copy)throw new Error("Queued copy destination exists");exists=true;}
  }
  check();
  if(saved.format==="markdown"){
    if(!exists)await options.vault.createText(copy,saved.content);check();
    if(await options.source.readText(copy)!==saved.content)throw new Error("Queued copy verification failed");
  }else{
    const binary=options.binary;if(!binary)throw new Error("Attachment synchronization is disabled");
    const bytes=decodeBase64(saved.content,maxAttachmentBytes,true);
    if(!exists)await binary.vault.createBinary(copy,bytes);check();
    if(b64(await binary.source.readBinary(copy))!==saved.content)throw new Error("Queued copy verification failed");
  }
  check();await preserveOperation(options,pending,base);check();
  if(saved.format==="markdown"){
    if(await options.source.readText(copy)!==saved.content)throw new Error("Queued copy verification failed");
  }else{
    if(!options.binary || b64(await options.binary.source.readBinary(copy))!==saved.content)throw new Error("Queued copy verification failed");
  }
  await verify();check();await journal.discardPreservedConflict(pending.operationId,pending.fileId,pending.baseRevision);check();
  return {queuedCopy:copy,queuedKind:saved.kind};
}

/** Inspect an authenticated staged path operation without altering existing files. */
export async function preparePathReview(options:SyncEngineOptions):Promise<PathReview>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runPreparePathReview(options);}finally{release();}
}
async function runPreparePathReview(options:SyncEngineOptions):Promise<PathReview>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const suffix=options.deviceId.replace(/-/g,"");
  const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`)),revision=incoming.snapshot().inflight;
  if(!revision)throw new Error("No pending remote revision");
  const verify=async()=>{await verifyManualHistory(options,incoming);check();};
  await verify();
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  const operation=await openPathOperation(await options.deviceKey(revision.device_id,"content"),options.vaultId,revision,options.configDir);
  const pending=(await outgoing.pending()).find(op=>op.fileId===revision.file_id);
  if(operation.type==="delete"){
    const queuedReview=pending?await preserveQueued(options,revision,pending,outgoing,operation,verify):null;
    return {type:"delete",path:operation.path,queued:queuedReview!==null,...queuedReview};
  }
  const extension=operation.format==="markdown"?"md":operation.path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const copy=`jasync-${operation.type}-${revision.operation_id}.${extension}`,target=collisionKey(copy,options.configDir);
  let exists=false;
  for(const path of options.vault.allPaths()){
    let key:string;try{key=collisionKey(path.normalize("NFC"),options.configDir);}catch{continue;}
    if(key===target){if(path!==copy)throw new Error("Review copy destination exists");exists=true;}
  }
  if(operation.format==="markdown"){
    check();if(!exists)await options.vault.createText(copy,operation.content);check();
    if(await options.source.readText(copy)!==operation.content)throw new Error("Review copy verification failed");
  }else{
    const binary=options.binary;if(!binary)throw new Error("Attachment synchronization is disabled");
    const bytes=decodeBase64(operation.content,maxAttachmentBytes,true);
    check();if(!exists)await binary.vault.createBinary(copy,bytes);check();
    const actual=await binary.source.readBinary(copy);
    if(actual.length!==bytes.length || actual.some((byte,index)=>byte!==bytes[index]))throw new Error("Review copy verification failed");
  }
  const queuedReview=pending?await preserveQueued(options,revision,pending,outgoing,operation,verify):null,queued=queuedReview!==null;
  return operation.type==="move"?{type:"move",from:operation.from,path:operation.path,copy,queued,...queuedReview}:{type:"restore",path:operation.path,copy,queued,...queuedReview};
}
