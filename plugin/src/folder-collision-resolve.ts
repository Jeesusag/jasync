import { inspectFolderCreationCollision } from "./folder-collision-review.ts";
import { openCompatibleFolderOperation,pendingFolderRevision } from "./folder-operation.ts";
import { verifyResolvedFolderPath } from "./folder-path-check.ts";
import { recoverCancellation } from "./cancellation-recovery.ts";
import { preserveOperation } from "./preserved-operation.ts";
import type { EncryptedFolderIndex } from "./encrypted-folder-index";
import type { FolderPathSource } from "./folder-path-check";
import { OperationJournal } from "./queue.ts";
import type { SyncEngineOptions } from "./sync-engine";

type Inspection=Parameters<typeof inspectFolderCreationCollision>[0];
type Review=Awaited<ReturnType<typeof inspectFolderCreationCollision>>;
type Options=Inspection & Pick<SyncEngineOptions,"storage"|"deviceKey"> & {source:FolderPathSource;indexFor:(id:string)=>Promise<EncryptedFolderIndex>;transport:Inspection["transport"] & {cancelOperation(id:string):Promise<void>}};

/** Experimental, explicit recovery. Caller serializes all vault operations and
 * verifies the user has preserved the folder elsewhere. Never moves or deletes
 * filesystem data; the archived ciphertext is not sent automatically. */
export async function cancelCollidingFolderCreation(options:Options,approved:Review):Promise<{archivedOperationId:string}>{
  const {journal,catalog,vaultId,deviceId,path,contentKey}=options,config=options.configDir??".obsidian";
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  const preserve=(op:Parameters<typeof preserveOperation>[1])=>preserveOperation({...options,configDir:config},op);
  const requireFree=async()=>{await verifyResolvedFolderPath(options.source,{version:4,type:"folder",action:"delete",path},config,true);check();};
  check();let intent=await journal.cancellation();check();
  if(intent?.purpose)throw new Error("Migration recovery required");
  if(!intent){
    const current=await inspectFolderCreationCollision(options);check();
    if(Object.keys(approved).sort().join(",")!==Object.keys(current).sort().join(",") || Object.entries(current).some(([key,value])=>(approved as unknown as Record<string,unknown>)[key]!==value))throw new Error("Folder collision review changed");
    const op=(await journal.pending()).find(item=>item.operationId===current.operationId);check();
    if(!op)throw new Error("Queued folder unavailable");
    if(await (await options.indexFor(op.fileId)).get())throw new Error("Folder base already exists");check();
    await catalog.checkCancelledFolderCreation(op.fileId,path);check();await requireFree();await preserve(op);check();await requireFree();
    await journal.beginCancellation(op.operationId);check();intent=await journal.cancellation();check();
  }
  if(!intent || intent.purpose)throw new Error("Folder cancellation unavailable");
  const op=intent.operation,decoded=await openCompatibleFolderOperation(contentKey,vaultId,pendingFolderRevision(op,deviceId,"1"),config);check();
  if(op.baseRevision!=="0" || decoded.action!=="create" || decoded.path!==path)throw new Error("Folder cancellation differs");
  if(await (await options.indexFor(op.fileId)).get())throw new Error("Folder base already exists");check();
  await preserve(op);check();await catalog.checkCancelledFolderCreation(op.fileId,path);check();await requireFree();
  await recoverCancellation(journal,options.transport,check);check();
  if(await (await options.indexFor(op.fileId)).get())throw new Error("Folder base already exists");check();
  await requireFree();await catalog.releaseCancelledFolderCreation(op.fileId,path);check();await requireFree();
  await preserve(op);check();await journal.finishCancellation(op.operationId,op.fileId);check();
  return {archivedOperationId:op.operationId};
}

/** Authenticate a preserved folder creation for later manual recovery. */
export async function inspectPreservedFolderCreation(options:Pick<SyncEngineOptions,"vaultId"|"deviceId"|"deviceKey"|"storage"|"isActive"|"configDir">,operationId:string,sourceDeviceId=options.deviceId):Promise<{operationId:string;folderId:string;path:string}>{
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if(!uuid.test(operationId) || !uuid.test(sourceDeviceId))throw new Error("Invalid preserved folder identity");
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const name=`keep-${sourceDeviceId.replace(/-/g,"")}-${operationId.replace(/-/g,"")}`;
  const journal=await OperationJournal.load(options.storage(name)),items=await journal.pending();check();
  if(items.length!==1 || items[0].operationId!==operationId || items[0].baseRevision!=="0" || items[0].kind!=="put")throw new Error("Preserved folder creation unavailable");
  const op=items[0],key=await options.deviceKey(sourceDeviceId,"content");check();
  const decoded=await openCompatibleFolderOperation(key,options.vaultId,pendingFolderRevision(op,sourceDeviceId,"1"),options.configDir);check();
  if(decoded.action!=="create")throw new Error("Preserved operation is not a folder creation");
  return {operationId,folderId:op.fileId,path:decoded.path};
}
