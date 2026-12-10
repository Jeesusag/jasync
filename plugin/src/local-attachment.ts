import { encodeAttachmentAsync,maxAttachmentBytes,validateAttachmentPath } from "./attachment-payload.ts";
import { collisionKey, validatePath,validateNewPortablePath } from "./paths.ts";
import { sealPendingEnvelope } from "./pending-envelope.ts";
import type { EncryptedCatalog } from "./catalog";
import type { EncryptedIndex } from "./encrypted-index";
import type { OperationJournal, PendingOperation } from "./queue";
import { equalsBase64 } from "./base64.ts";
import { LocalScanReviewError } from "./local-scan-review.ts";
import { AttachmentReadInconsistentError,AttachmentTooLargeError } from "./attachment-size-error.ts";

export interface AttachmentSource {
  list(): Promise<string[]>;
  readBinary(path: string): Promise<Uint8Array<ArrayBuffer>>;
  /** A hint can reject an oversized file early; it never authorizes a read. */
  sizeHint?(path:string):Promise<number>;
}

export async function checkAttachmentSizeHint(source:AttachmentSource,path:string):Promise<void>{
  if(!source.sizeHint)return;
  const size=await source.sizeHint(path);
  if(!Number.isSafeInteger(size) || size<0)throw new LocalScanReviewError("attachments",[{path,reason:"inconsistent-read"}]);
  if(size>maxAttachmentBytes)throw new LocalScanReviewError("attachments",[{path,reason:"too-large"}]);
}

/** Preserve unexpected source errors; translate only explicit review signals. */
export async function readAttachmentForSync(source:AttachmentSource,path:string):Promise<Uint8Array<ArrayBuffer>>{
  try{
    const bytes=await source.readBinary(path);
    if(bytes.byteLength>maxAttachmentBytes)throw new AttachmentTooLargeError();
    return bytes;
  }catch(error){
    if(error instanceof AttachmentTooLargeError)throw new LocalScanReviewError("attachments",[{path,reason:"too-large"}]);
    if(error instanceof AttachmentReadInconsistentError)throw new LocalScanReviewError("attachments",[{path,reason:"inconsistent-read"}]);
    throw error;
  }
}

/** Persist an attachment revision before updating the catalog. */
export async function enqueueAttachment(source:AttachmentSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,path:string,approveNew:boolean,configDir=".obsidian",v2?:{deviceId:string}):Promise<PendingOperation|null>{
  const v2Options=v2===undefined?undefined:{deviceId:v2.deviceId};
  validatePath(path,configDir);
  const target=collisionKey(path,configDir),paths=await source.list();let matches=0;
  for(const existing of paths){
    let candidate:string;try{candidate=collisionKey(existing.normalize("NFC"),configDir);}catch{continue;}
    if(candidate===target){if(existing!==path)throw new Error("Path collision");matches++;}
  }
  if(matches!==1)throw new Error("File unavailable or ambiguous");
  const entry=(await catalog.list()).find(item=>collisionKey(item.path,configDir)===target);
  if(entry && entry.path!==path)throw new Error("Catalog path collision");
  if(!entry)validateNewPortablePath(path,configDir);
  if(!entry && !approveNew)throw new Error("Initial upload requires confirmation");
  const fileId=entry?.fileId??crypto.randomUUID(),operationId=crypto.randomUUID();
  if((await journal.pending()).some(item=>item.fileId===fileId))throw new Error("File already has a pending operation");
  await catalog.checkRemote(fileId,path);
  const base=await (await indexFor(fileId)).get();
  if(entry && (!base || base.fileId!==fileId || base.path!==path))throw new Error("Authenticated base unavailable");
  if(base?.deleted)throw new Error("Deleted file requires explicit restoration");
  if(!entry && base)throw new Error("Unexpected existing index");
  await checkAttachmentSizeHint(source,path);
  const bytes=await readAttachmentForSync(source,path);
  validateAttachmentPath(path,configDir);
  if(base && equalsBase64(bytes,base.content))return null;
  const plain=await encodeAttachmentAsync(path,bytes,configDir);
  let operation:PendingOperation;
  try{
    const baseRevision=base?.revision??"0";
    operation=await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision,kind:"put"},plain,v2Options?{deviceId:v2Options.deviceId,payloadFormat:2}:undefined);
  }finally{plain.fill(0);}
  await journal.enqueue(operation);
  await catalog.adopt(fileId,path);
  return operation;
}

/** Compatibility wrapper for callers that require a newly reserved path. */
export async function enqueueNewAttachment(source:AttachmentSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,path:string,approveNew:boolean,configDir=".obsidian",v2?:{deviceId:string}):Promise<PendingOperation>{
  const v2Options=v2===undefined?undefined:{deviceId:v2.deviceId};
  if((await catalog.list()).some(item=>collisionKey(item.path,configDir)===collisionKey(path,configDir)))throw new Error("Existing attachment requires reconciliation");
  const operation=await enqueueAttachment(source,catalog,indexFor,journal,key,vaultId,path,approveNew,configDir,v2Options);
  if(!operation)throw new Error("Unexpected unchanged attachment");return operation;
}
