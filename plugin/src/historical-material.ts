import { inspectSnapshotRevision } from "./snapshot-applier.ts";
import type { SyncEngineOptions } from "./sync-engine";
import type { SnapshotMaterial } from "./snapshot-applier";
import { revisionAnchor } from "./download.ts";
import { operationDigest,validRemoteRevision } from "./transport.ts";

/** Re-read the selected revision, retaining only a digest between checks. */
export async function verifyHistoricalMaterial(options:SyncEngineOptions,cursor:string,anchor:string,digest?:string):Promise<void>{
  if(!options.isActive())throw new Error("Sync session closed");
  if(digest && typeof options.transport.verifyStoredRevisionDigest==="function"){
    const verified=await options.transport.verifyStoredRevisionDigest(cursor,digest);
    if(!options.isActive())throw new Error("Sync session closed");
    if(verified)return;
  }
  const revision=await options.transport.revision(cursor);
  if(!options.isActive())throw new Error("Sync session closed");
  if(!validRemoteRevision(revision) || revision.cursor!==cursor || await revisionAnchor(revision)!==anchor)throw new Error("Historical revision changed; recovery required");
  if(!options.isActive())throw new Error("Sync session closed");
}

/** Authenticate a specific live historical state without applying its path. */
export async function historicalMaterial(options:SyncEngineOptions,fileId:string,cursor:string):Promise<SnapshotMaterial & {operationId:string;historyAnchor:string;historyDigest?:string}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const revision={...await options.transport.revision(cursor)};check();
  if(revision.cursor!==cursor || revision.file_id!==fileId || revision.kind!=="put")throw new Error("Revision does not belong to this file or is not a live revision");
  if(!validRemoteRevision(revision))throw new Error("Invalid historical revision");
  const historyAnchor=await revisionAnchor(revision);check();
  const historyDigest=typeof options.transport.verifyStoredRevisionDigest==="function"?await operationDigest(options.vaultId,revision.device_id,{operationId:revision.operation_id,fileId:revision.file_id,baseRevision:revision.base_revision,kind:revision.kind,protocolVersion:1,nonce:revision.nonce,ciphertext:revision.ciphertext}):undefined;check();
  const material=await inspectSnapshotRevision(options.vaultId,options.configDir,async id=>{check();const key=await options.deviceKey(id,"content");check();return key;},async id=>{check();const result=await options.transport.revision(id);check();return result;},true,revision);check();
  if(material.deleted)throw new Error("Historical deletion requires separate review");
  await verifyHistoricalMaterial(options,cursor,historyAnchor,historyDigest);check();
  return {...material,operationId:revision.operation_id,historyAnchor,...(historyDigest?{historyDigest}:{})};
}
