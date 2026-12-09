import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { OperationJournal } from "./queue.ts";
import { DownloadJournal } from "./download.ts";
import { collisionKey,validatePath } from "./paths.ts";
import type { SyncEngineOptions } from "./sync-engine";
import { encodeBase64 as b64 } from "./base64.ts";
import { decodeBase64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import { preserveLocalSnapshot } from "./preserved-operation.ts";
import { historicalMaterial,verifyHistoricalMaterial } from "./historical-material.ts";
import { verifyManualHistory } from "./review-history.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";

function equal(a:Uint8Array,b:Uint8Array):boolean{return a.length===b.length && a.every((value,index)=>value===b[index]);}

/** Export a historical attachment for an explicit, non-destructive decision. */
export async function prepareHistoricalAttachment(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runPrepareHistoricalAttachment(options,path,cursor);}finally{release();}
}
async function runPrepareHistoricalAttachment(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const binary=options.binary;if(!binary)throw new Error("Attachment synchronization is disabled");
  validatePath(path,options.configDir);if(path.toLowerCase().endsWith(".md"))throw new Error("Only attachments are supported");
  const suffix=options.deviceId.replace(/-/g,""),catKey=await options.deviceKey(options.deviceId,"catalog");
  const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`));await verifyManualHistory(options,incoming);check();
  const entry=(await new EncryptedCatalog(options.storage(`cat-${suffix}`),catKey,options.vaultId,options.deviceId,options.configDir).list()).find(item=>item.path===path);
  if(!entry)throw new Error("Attachment is not synchronized");
  const data=await historicalMaterial(options,entry.fileId,cursor);if(data.format!=="attachment")throw new Error("Historical revision is not an attachment");
  const bytes=decodeBase64(data.content,maxAttachmentBytes,true);
  const extension=path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin",copy=`jasync-history-${data.operationId}.${extension}`,target=collisionKey(copy,options.configDir);let exists=false;
  for(const candidate of binary.vault.allPaths()){
    let candidateKey:string;try{candidateKey=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(candidateKey===target){if(candidate!==copy)throw new Error("History copy destination exists");exists=true;}
  }
  check();if(!exists)await binary.vault.createBinary(copy,bytes);check();
  if(!equal(await binary.source.readBinary(copy),bytes))throw new Error("History copy verification failed");
  await verifyManualHistory(options,incoming);await verifyHistoricalMaterial(options,cursor,data.historyAnchor,data.historyDigest);
  check();return copy;
}

/** Preserve current bytes before restoring an authenticated historical revision. */
export async function restoreLocalAttachment(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runRestoreLocalAttachment(options,path,cursor);}finally{release();}
}
async function runRestoreLocalAttachment(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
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
  await verifyManualHistory(options,incoming);check();
  const indexKey=await options.deviceKey(options.deviceId,"index");
  const index=new EncryptedIndex(options.storage(`idx-${suffix}-${entry.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,entry.fileId,options.configDir);
  const base=await index.get();if(!base || base.deleted || base.path!==path)throw new Error("Authenticated base unavailable");
  const latest=await options.transport.history(entry.fileId);if(latest.length!==1 || latest[0].cursor!==base.revision)throw new Error("Download current changes before restoring");
  const current=await historicalMaterial(options,entry.fileId,base.revision);
  if(current.format!=="attachment" || current.path!==path || current.content!==base.content)throw new Error("Authenticated server base differs");
  if(!/^[1-9][0-9]{0,18}$/.test(cursor) || BigInt(cursor)>=BigInt(base.revision))throw new Error("Revision does not belong to this attachment or is not older");
  const data=await historicalMaterial(options,entry.fileId,cursor);if(data.format!=="attachment")throw new Error("Historical revision is not an attachment");
  const historical=decodeBase64(data.content,maxAttachmentBytes,true);
  check();const local=await binary.source.readBinary(path);
  if(b64(local)!==base.content)throw new Error("Local attachment has unsynchronized edits");
  if(equal(local,historical))throw new Error("Revision has the same content");
  const operationId=crypto.randomUUID(),copy=`jasync-before-restore-${operationId}.bin`,target=collisionKey(copy,options.configDir);
  if(binary.vault.allPaths().some(item=>{try{return collisionKey(item.normalize("NFC"),options.configDir)===target;}catch{return false;}}))throw new Error("Backup destination exists");
  check();await binary.vault.createBinary(copy,local);check();
  if(!equal(await binary.source.readBinary(copy),local))throw new Error("Backup verification failed");
  await preserveLocalSnapshot(options,entry.fileId,base.revision,operationId,path,local);check();
  if(!equal(await binary.source.readBinary(copy),local))throw new Error("Backup verification failed");
  await verifyManualHistory(options,incoming);await verifyHistoricalMaterial(options,cursor,data.historyAnchor,data.historyDigest);await verifyHistoricalMaterial(options,base.revision,current.historyAnchor,current.historyDigest);check();
  const finalLatest=await options.transport.history(entry.fileId);if(finalLatest.length!==1 || finalLatest[0].cursor!==base.revision)throw new Error("Download current changes before restoring");
  check();await binary.vault.processBinary(path,current=>{check();if(!equal(current,local))throw new Error("Attachment changed during restore");return historical;});
  return copy;
}
