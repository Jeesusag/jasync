import { inspectSnapshotRevision } from "./snapshot-applier.ts";
import type { SyncEngineOptions } from "./sync-engine";
import type { SnapshotMaterial } from "./snapshot-applier";

/** Authenticate a specific live historical state without applying its path. */
export async function historicalMaterial(options:SyncEngineOptions,fileId:string,cursor:string):Promise<SnapshotMaterial & {operationId:string}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const revision=await options.transport.revision(cursor);check();
  if(revision.cursor!==cursor || revision.file_id!==fileId || revision.kind!=="put")throw new Error("Revision does not belong to this file or is not a live revision");
  const material=await inspectSnapshotRevision(options.vaultId,options.configDir,async id=>{check();const key=await options.deviceKey(id,"content");check();return key;},async id=>{check();const result=await options.transport.revision(id);check();return result;},true,revision);check();
  if(material.deleted)throw new Error("Historical deletion requires separate review");
  return {...material,operationId:revision.operation_id};
}
