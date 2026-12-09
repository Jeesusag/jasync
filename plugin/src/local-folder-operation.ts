import { sealFolderOperation,sealFolderOperationV2,openCompatibleFolderOperation,pendingFolderRevision } from "./folder-operation.ts";
import { verifyResolvedFolderPath } from "./folder-path-check.ts";
import { collisionKey,validateNewPortablePath } from "./paths.ts";
import type { FolderOperation } from "./folder-operation";
import type { FolderPathSource } from "./folder-path-check";
import type { EncryptedCatalog } from "./catalog";
import type { EncryptedFolderIndex } from "./encrypted-folder-index";
import type { OperationJournal,PendingOperation } from "./queue";

type Dependencies={vaultId:string;deviceId:string;source:FolderPathSource;catalog:EncryptedCatalog;indexFor:(id:string)=>Promise<EncryptedFolderIndex>;journal:OperationJournal;contentKey:CryptoKey;isActive:()=>boolean;configDir?:string};

/** Explicitly record a reviewed empty-folder change. This experimental helper
 * is not connected to the engine; compatibility must be negotiated first. */
export async function enqueueReviewedFolderOperation(options:Dependencies,input:FolderOperation,protocol:1|2=1):Promise<PendingOperation>{
  if(protocol!==1 && protocol!==2)throw new Error("Unsupported folder protocol");
  const operation={...input},deviceId=options.deviceId,configDir=options.configDir??".obsidian",check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  if(operation.action==="create" || operation.action==="move")validateNewPortablePath(operation.path,configDir);
  const entries=await options.catalog.list(),pending=await options.journal.pending(),cancellation=await options.journal.cancellation();check();
  if(cancellation)throw new Error("Cancellation recovery required");
  const known=new Set(entries.map(entry=>entry.fileId));
  if(pending.some(item=>!known.has(item.fileId)))throw new Error("Pending identity requires recovery");
  const from=operation.action==="move"?operation.from:operation.path,entry=entries.find(item=>item.path===from);
  let id:string,base:string;
  if(operation.action==="create"){
    id=crypto.randomUUID();base="0";await options.catalog.checkFolder(id,operation.path);check();
    if(await (await options.indexFor(id)).get())throw new Error("Unexpected folder index");check();
  }else{
    if(!entry || entry.kind!=="folder")throw new Error("Tracked folder unavailable");
    id=entry.fileId;
    if(pending.some(item=>item.fileId===id))throw new Error("Folder has a pending operation");
    const index=await (await options.indexFor(id)).get();check();
    if(!index || index.path!==from || (operation.action==="restore"?!index.deleted:!!index.deleted))throw new Error("Folder base unavailable");
    base=index.revision;
    if(operation.action==="move"){await options.catalog.checkRelocation(id,operation.from,operation.path);check();}
  }
  const roots=[collisionKey(from,configDir),collisionKey(operation.path,configDir)];
  if(entries.some(item=>item.fileId!==id && roots.some(root=>collisionKey(item.path,configDir).startsWith(root+"/"))))throw new Error("Folder descendants require review");
  await verifyResolvedFolderPath(options.source,operation,configDir,true);check();
  const sealed=protocol===2?await sealFolderOperationV2(options.contentKey,options.vaultId,deviceId,id,base,operation,configDir):await sealFolderOperation(options.contentKey,options.vaultId,id,base,operation,configDir);check();
  await verifyResolvedFolderPath(options.source,operation,configDir,true);check();
  await options.journal.enqueue(sealed);check();
  if(operation.action==="create"){await options.catalog.adoptFolder(id,operation.path);check();}
  return sealed;
}

/** Recover a queued creation whose catalog write did not finish. The caller
 * must serialize this with all other queue and catalog mutations. */
export async function recoverPendingFolderCreation(options:Dependencies,input:PendingOperation):Promise<void>{
  const op={...input},check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const pending=(await options.journal.pending()).find(item=>item.operationId===op.operationId),cancellation=await options.journal.cancellation();check();
  if(cancellation)throw new Error("Cancellation recovery required");
  if(!pending || Object.keys(op).length!==Object.keys(pending).length || Object.entries(pending).some(([key,value])=>(op as unknown as Record<string,unknown>)[key]!==value) || op.baseRevision!=="0" || op.kind!=="put")throw new Error("Queued folder creation unavailable");
  const revision=pendingFolderRevision(op,options.deviceId,"1");
  const decoded=await openCompatibleFolderOperation(options.contentKey,options.vaultId,revision,options.configDir??".obsidian");check();
  if(decoded.action!=="create")throw new Error("Queued operation is not a folder creation");
  await options.catalog.checkFolder(op.fileId,decoded.path);check();await options.catalog.adoptFolder(op.fileId,decoded.path);check();
}
