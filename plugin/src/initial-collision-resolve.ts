import { OperationJournal } from "./queue.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { collisionKey,validatePath } from "./paths.ts";
import { prepareInitialCollisionReview } from "./initial-collision-review.ts";
import { prepareInitialOperationCopy } from "./initial-queue-review.ts";
import { recoverCancellation } from "./cancellation-recovery.ts";
import type { SyncEngineOptions } from "./sync-engine";

/** Caller serializes this with sync and all other local mutations. Never moves
 * or deletes a vault file: the user must preserve and free the original path. */
export async function resolveInitialCollision(options:SyncEngineOptions,path:string):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  const requireFree=()=>{
    const target=collisionKey(path,options.configDir);
    if(options.vault.allPaths().some(candidate=>{try{return collisionKey(candidate.normalize("NFC"),options.configDir)===target;}catch{return false;}}))throw new Error("Preserva el archivo actual en otra ruta y deja libre la ruta original antes de continuar");
  };
  check();validatePath(path,options.configDir);const suffix=options.deviceId.replace(/-/g,"");
  const journal=await OperationJournal.load(options.storage(`out-${suffix}`));
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),await options.deviceKey(options.deviceId,"catalog"),options.vaultId,options.deviceId,options.configDir);
  let intent=await journal.cancellation();
  if(!intent){
    const entry=(await catalog.list()).find(item=>item.path===path);if(!entry)throw new Error("Queued initial path unavailable");
    const pending=(await journal.pending()).find(item=>item.fileId===entry.fileId && item.baseRevision==="0" && item.kind==="put");
    if(!pending)throw new Error("Queued initial creation unavailable");
    // Authentication and both review copies precede the durable cancellation.
    await prepareInitialCollisionReview(options,path);check();requireFree();
    await journal.beginCancellation(pending.operationId);check();intent=await journal.cancellation();
  }
  if(!intent)throw new Error("Cancellation intent unavailable");
  const op=intent.operation;
  // The encrypted operation itself authenticates the supplied path, including
  // after a previous attempt released the catalog entry.
  const copy=await prepareInitialOperationCopy(options,op,path);check();requireFree();
  const indexKey=await options.deviceKey(options.deviceId,"index");
  const index=new EncryptedIndex(options.storage(`idx-${suffix}-${op.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,op.fileId,options.configDir);
  if(await index.get())throw new Error("Local authenticated base already exists; cancellation requires review");
  await recoverCancellation(journal,options.transport,check);check();
  // Keep the intent and queued ciphertext until the catalog mutation succeeds.
  requireFree();await catalog.releaseCancelledCreation(op.fileId,path);check();requireFree();
  await prepareInitialOperationCopy(options,op,path);check();
  await journal.finishCancellation(op.operationId,op.fileId);check();
  return copy;
}
