import { openCompatibleFolderOperation,pendingFolderRevision } from "./folder-operation.ts";
import { findInitialQueuedCollisionV2 } from "./preflight-initial.ts";
import { validatePath } from "./paths.ts";
import type { EncryptedCatalog } from "./catalog";
import type { OperationJournal,PendingOperation } from "./queue";
import type { TransportV2 } from "./transport-v2";

/** Read-only review of a queued folder creation and an authenticated remote
 * collision. The caller serializes vault work; the remote result can change. */
export async function inspectFolderCreationCollision(options:{vaultId:string;deviceId:string;path:string;catalog:EncryptedCatalog;journal:OperationJournal;contentKey:CryptoKey;transport:Pick<TransportV2,"snapshot"|"revision">;keyFor:(id:string)=>Promise<CryptoKey>;isActive:()=>boolean;configDir?:string}):Promise<{localId:string;localPath:string;operationId:string;remoteId:string;remotePath:string;remoteKind:"file"|"folder";remoteCursor:string}>{
  const {vaultId,deviceId,path,catalog,journal,contentKey,transport,keyFor}=options,config=options.configDir??".obsidian";
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();validatePath(path,config);
  const entry=(await catalog.list()).find(item=>item.path===path);check();
  if(!entry || entry.kind!=="folder")throw new Error("Queued folder unavailable");
  const cancellation=await journal.cancellation(),pending=(await journal.pending()).filter(item=>item.fileId===entry.fileId && item.baseRevision==="0" && item.kind==="put");check();
  if(cancellation)throw new Error("Cancellation recovery required");
  if(pending.length!==1)throw new Error("Queued folder creation unavailable");
  const op:PendingOperation={...pending[0]},decoded=await openCompatibleFolderOperation(contentKey,vaultId,pendingFolderRevision(op,deviceId,"1"),config);check();
  if(decoded.action!=="create" || decoded.path!==path)throw new Error("Queued folder differs from catalog");
  const collision=await findInitialQueuedCollisionV2(vaultId,config,[op],catalog,transport,keyFor,check);check();
  if(!collision || collision.localFileId!==entry.fileId)throw new Error("No initial folder collision found");
  const latest=(await journal.pending()).find(item=>item.operationId===op.operationId),fence=await journal.cancellation();check();
  if(fence || !latest || Object.keys(latest).length!==Object.keys(op).length || Object.entries(op).some(([key,value])=>(latest as unknown as Record<string,unknown>)[key]!==value))throw new Error("Queued folder changed during review");
  const current=(await catalog.list()).find(item=>item.fileId===entry.fileId);check();
  if(!current || current.kind!=="folder" || current.path!==path)throw new Error("Folder catalog changed during review");
  return {localId:entry.fileId,localPath:path,operationId:op.operationId,remoteId:collision.revision.file_id,remotePath:collision.path,remoteKind:collision.kind,remoteCursor:collision.revision.cursor};
}
