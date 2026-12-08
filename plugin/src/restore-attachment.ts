import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { OperationJournal } from "./queue.ts";
import { DownloadJournal } from "./download.ts";
import { decryptAttachment } from "./attachment-payload.ts";
import { collisionKey,validatePath } from "./paths.ts";
import type { SyncEngineOptions } from "./sync-engine";
import { encodeBase64 as b64 } from "./base64.ts";
import { openPathOperation } from "./path-operation.ts";
import { decodeBase64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import { preserveLocalSnapshot } from "./preserved-operation.ts";

function equal(a:Uint8Array,b:Uint8Array):boolean{return a.length===b.length && a.every((value,index)=>value===b[index]);}

/** Export a historical attachment for an explicit, non-destructive decision. */
export async function prepareHistoricalAttachment(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const binary=options.binary;if(!binary)throw new Error("Attachment synchronization is disabled");
  validatePath(path,options.configDir);if(path.toLowerCase().endsWith(".md"))throw new Error("Only attachments are supported");
  const suffix=options.deviceId.replace(/-/g,""),catKey=await options.deviceKey(options.deviceId,"catalog");
  const entry=(await new EncryptedCatalog(options.storage(`cat-${suffix}`),catKey,options.vaultId,options.deviceId,options.configDir).list()).find(item=>item.path===path);
  if(!entry)throw new Error("Attachment is not synchronized");
  const old=await options.transport.revision(cursor);
  if(old.file_id!==entry.fileId || old.kind!=="put")throw new Error("Revision does not belong to this attachment");
  const key=await options.deviceKey(old.device_id,"content");let bytes:Uint8Array<ArrayBuffer>;
  try{bytes=(await decryptAttachment(key,options.vaultId,old,options.configDir)).bytes;}
  catch(attachmentError){
    try{const operation=await openPathOperation(key,options.vaultId,old,options.configDir);if(operation.type==="delete" || operation.format!=="attachment")throw new Error("Not an attachment");bytes=decodeBase64(operation.content,maxAttachmentBytes,true);}
    catch{throw attachmentError;}
  }
  const extension=path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin",copy=`jasync-history-${old.operation_id}.${extension}`,target=collisionKey(copy,options.configDir);let exists=false;
  for(const candidate of binary.vault.allPaths()){
    let candidateKey:string;try{candidateKey=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(candidateKey===target){if(candidate!==copy)throw new Error("History copy destination exists");exists=true;}
  }
  check();if(!exists)await binary.vault.createBinary(copy,bytes);check();
  if(!equal(await binary.source.readBinary(copy),bytes))throw new Error("History copy verification failed");
  check();return copy;
}

/** Preserve current bytes before restoring an authenticated historical revision. */
export async function restoreLocalAttachment(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const binary=options.binary;if(!binary)throw new Error("Atomic binary adapter unavailable");
  validatePath(path,options.configDir);if(path.toLowerCase().endsWith(".md"))throw new Error("Only attachments are supported");
  const suffix=options.deviceId.replace(/-/g,""),catKey=await options.deviceKey(options.deviceId,"catalog");
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),catKey,options.vaultId,options.deviceId,options.configDir);
  const entry=(await catalog.list()).find(item=>item.path===path);if(!entry)throw new Error("Attachment is not synchronized");
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  if((await outgoing.pending()).some(item=>item.fileId===entry.fileId))throw new Error("Attachment has a pending upload");
  const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`));
  if(incoming.snapshot().inflight)throw new Error("A remote change requires review first");
  const indexKey=await options.deviceKey(options.deviceId,"index");
  const index=new EncryptedIndex(options.storage(`idx-${suffix}-${entry.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,entry.fileId,options.configDir);
  const base=await index.get();if(!base || base.deleted || base.path!==path)throw new Error("Authenticated base unavailable");
  const latest=await options.transport.history(entry.fileId);if(latest.length!==1 || latest[0].cursor!==base.revision)throw new Error("Download current changes before restoring");
  const old=await options.transport.revision(cursor);
  if(old.file_id!==entry.fileId || BigInt(old.cursor)>=BigInt(base.revision))throw new Error("Revision does not belong to this attachment or is not older");
  const payload=await decryptAttachment(await options.deviceKey(old.device_id,"content"),options.vaultId,old,options.configDir);
  check();const local=await binary.source.readBinary(path);
  if(b64(local)!==base.content)throw new Error("Local attachment has unsynchronized edits");
  if(equal(local,payload.bytes))throw new Error("Revision has the same content");
  const operationId=crypto.randomUUID(),copy=`jasync-before-restore-${operationId}.bin`,target=collisionKey(copy,options.configDir);
  if(binary.vault.allPaths().some(item=>{try{return collisionKey(item.normalize("NFC"),options.configDir)===target;}catch{return false;}}))throw new Error("Backup destination exists");
  check();await binary.vault.createBinary(copy,local);check();
  if(!equal(await binary.source.readBinary(copy),local))throw new Error("Backup verification failed");
  await preserveLocalSnapshot(options,entry.fileId,base.revision,operationId,path,local);check();
  if(!equal(await binary.source.readBinary(copy),local))throw new Error("Backup verification failed");
  check();await binary.vault.processBinary(path,current=>{check();if(!equal(current,local))throw new Error("Attachment changed during restore");return payload.bytes;});
  return copy;
}
