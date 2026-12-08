import { EncryptedCatalog } from "./catalog.ts";
import { OperationJournal } from "./queue.ts";
import { collisionKey,validatePath } from "./paths.ts";
import { findInitialQueuedCollision } from "./preflight-initial.ts";
import { prepareInitialQueuedReview } from "./initial-queue-review.ts";
import { decodeBase64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import type { SyncEngineOptions } from "./sync-engine";

/** Prepare both authenticated variants without resolving or changing the queue. */
export async function prepareInitialCollisionReview(options:SyncEngineOptions,path:string):Promise<{queuedCopy:string;remoteCopy:string;remotePath:string;deleted:boolean}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();validatePath(path,options.configDir);
  const suffix=options.deviceId.replace(/-/g,"");
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),await options.deviceKey(options.deviceId,"catalog"),options.vaultId,options.deviceId,options.configDir);
  const entry=(await catalog.list()).find(item=>item.path===path);if(!entry)throw new Error("Queued initial path unavailable");
  const journal=await OperationJournal.load(options.storage(`out-${suffix}`));
  const pending=(await journal.pending()).filter(op=>op.fileId===entry.fileId && op.baseRevision==="0" && op.kind==="put");
  if(pending.length!==1)throw new Error("Queued initial creation unavailable");
  const collision=await findInitialQueuedCollision(options.vaultId,options.configDir,pending,catalog,options.transport,id=>options.deviceKey(id,"content"),check);
  if(!collision || collision.localFileId!==entry.fileId)throw new Error("No initial collision found for this path");
  const {material,revision}=collision;
  if(material.format==="attachment" && !options.binary)throw new Error("Attachment synchronization is disabled");
  const queuedCopy=await prepareInitialQueuedReview(options,path);check();
  const ext=material.format==="markdown"?"md":material.path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const remoteCopy=`jasync-initial-remote-${revision.operation_id}.${ext}`,target=collisionKey(remoteCopy,options.configDir);let exists=false;
  for(const candidate of options.vault.allPaths()){
    let key:string;try{key=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(key===target){if(candidate!==remoteCopy)throw new Error("Review copy destination exists");exists=true;}
  }
  check();
  if(material.format==="markdown"){
    if(!exists)await options.vault.createText(remoteCopy,material.content);
    check();if(await options.source.readText(remoteCopy)!==material.content)throw new Error("Review copy verification failed");
  }else{
    const binary=options.binary!,bytes=decodeBase64(material.content,maxAttachmentBytes,true);
    if(!exists)await binary.vault.createBinary(remoteCopy,bytes);
    check();const actual=await binary.source.readBinary(remoteCopy);
    if(actual.length!==bytes.length || actual.some((byte,i)=>byte!==bytes[i]))throw new Error("Review copy verification failed");
  }
  check();return {queuedCopy,remoteCopy,remotePath:material.path,deleted:material.deleted};
}
