import { requireLegacyOperation } from "./queue.ts";
import { OperationJournal } from "./queue.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { decryptMarkdownRevision } from "./apply-revision.ts";
import { decryptAttachment } from "./attachment-payload.ts";
import { collisionKey,validatePath } from "./paths.ts";
import type { SyncEngineOptions } from "./sync-engine";
import type { PendingOperation } from "./queue";

/** Export the exact authenticated creation queued on first use. This neither
 * cancels the operation nor changes the original file, which may have newer edits. */
export async function prepareInitialQueuedReview(options:SyncEngineOptions,path:string):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();validatePath(path,options.configDir);
  const suffix=options.deviceId.replace(/-/g,"");
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),await options.deviceKey(options.deviceId,"catalog"),options.vaultId,options.deviceId,options.configDir);
  const entry=(await catalog.list()).find(item=>item.path===path);
  if(!entry)throw new Error("Queued initial path unavailable");
  const journal=await OperationJournal.load(options.storage(`out-${suffix}`));
  const op=(await journal.pending()).find(item=>item.fileId===entry.fileId);
  if(!op || op.baseRevision!=="0" || op.kind!=="put")throw new Error("Queued initial creation unavailable");
  return prepareInitialOperationCopy(options,op,path);
}

/** Reconstructible after the catalog entry has been released during recovery. */
export async function prepareInitialOperationCopy(options:SyncEngineOptions,op:PendingOperation,path:string):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();validatePath(path,options.configDir);
  if(op.baseRevision!=="0" || op.kind!=="put")throw new Error("Queued initial creation unavailable");
  requireLegacyOperation(op);
  const revision={cursor:"1",file_id:op.fileId,operation_id:op.operationId,device_id:options.deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
  const key=await options.deviceKey(options.deviceId,"content"),markdown=path.toLowerCase().endsWith(".md");
  const payload=markdown?await decryptMarkdownRevision(key,options.vaultId,revision):await decryptAttachment(key,options.vaultId,revision,options.configDir);
  if(payload.path!==path)throw new Error("Queued path differs from catalog");
  const ext=markdown?"md":path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const copy=`jasync-initial-queued-${op.operationId}.${ext}`,target=collisionKey(copy,options.configDir);let exists=false;
  for(const candidate of options.vault.allPaths()){
    let candidateKey:string;try{candidateKey=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(candidateKey===target){if(candidate!==copy)throw new Error("Review copy destination exists");exists=true;}
  }
  check();
  if("content" in payload){
    if(!exists)await options.vault.createText(copy,payload.content);
    check();if(await options.source.readText(copy)!==payload.content)throw new Error("Review copy verification failed");
  }else{
    const binary=options.binary;if(!binary)throw new Error("Attachment synchronization is disabled");
    if(!exists)await binary.vault.createBinary(copy,payload.bytes);
    check();const actual=await binary.source.readBinary(copy);
    if(actual.length!==payload.bytes.length || actual.some((byte,i)=>byte!==payload.bytes[i]))throw new Error("Review copy verification failed");
  }
  check();return copy;
}
