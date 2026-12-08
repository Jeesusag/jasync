import { requireLegacyOperation } from "./queue.ts";
import { openFolderOperation } from "./folder-operation.ts";
import { folderRevisionProof } from "./folder-index-transition.ts";
import { FolderRevisionApplier,previewFolderRevision } from "./folder-revision-applier.ts";
import { recoverPendingFolderCreation } from "./local-folder-operation.ts";
import { verifyResolvedFolderPath } from "./folder-path-check.ts";
import { collisionKey } from "./paths.ts";
import type { PendingOperation } from "./queue";
import type { RemoteRevision } from "./transport";

type Dependencies=Parameters<typeof recoverPendingFolderCreation>[0];

/** Experimental committer for a reviewed folder-only queue. The transport
 * must independently verify the server acknowledgement before commit. */
export class FolderOutgoingCommitter{
  constructor(privateOptions:Dependencies){this.options=privateOptions;}
  private readonly options:Dependencies;
  private revision(op:PendingOperation,cursor:string):RemoteRevision{
    requireLegacyOperation(op);
    return {cursor,file_id:op.fileId,operation_id:op.operationId,device_id:this.options.deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
  }
  private async requireQueued(op:PendingOperation):Promise<void>{
    const pending=(await this.options.journal.pending()).find(item=>item.operationId===op.operationId),cancellation=await this.options.journal.cancellation();
    if(cancellation)throw new Error("Cancellation recovery required");
    if(!pending || Object.keys(op).length!==Object.keys(pending).length || Object.entries(pending).some(([key,value])=>(op as unknown as Record<string,unknown>)[key]!==value))throw new Error("Queued folder operation unavailable");
  }
  async prepare(input:PendingOperation):Promise<void>{
    const op={...input},options=this.options,configDir=options.configDir??".obsidian",check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
    await this.requireQueued(op);check();
    const candidate=(BigInt(op.baseRevision)+1n).toString(),operation=await openFolderOperation(options.contentKey,options.vaultId,this.revision(op,candidate),configDir);check();
    if(operation.action==="create")await recoverPendingFolderCreation(options,op);check();
    const entries=await options.catalog.list(),known=entries.find(entry=>entry.fileId===op.fileId),index=await (await options.indexFor(op.fileId)).get();check();
    const from=operation.action==="move"?operation.from:operation.path;
    if(!known || known.kind!=="folder" || (known.path!==from && !(operation.action==="move" && known.path===operation.path)))throw new Error("Folder catalog base differs");
    const committed=index!==null && BigInt(index.revision)>BigInt(op.baseRevision);
    if(committed){
      const actual=this.revision(op,index.revision),proof=await folderRevisionProof(options.vaultId,actual);check();
      if(index.proof!==proof || index.path!==operation.path || !!index.deleted!==(operation.action==="delete"))throw new Error("Folder confirmed revision differs");
    }else if(operation.action==="create"){
      if(index)throw new Error("Folder base unavailable");
    }else if(!index || index.revision!==op.baseRevision || index.path!==from || (operation.action==="restore"?!index.deleted:!!index.deleted))throw new Error("Folder base unavailable");
    if(!committed && operation.action==="move" && known.path!==from)throw new Error("Folder catalog base differs");
    if(operation.action==="move")await options.catalog.checkRelocation(op.fileId,operation.from,operation.path);check();
    const roots=[collisionKey(from,configDir),collisionKey(operation.path,configDir)];
    if(entries.some(entry=>entry.fileId!==op.fileId && roots.some(root=>collisionKey(entry.path,configDir).startsWith(root+"/"))))throw new Error("Folder descendants require review");
    await verifyResolvedFolderPath(options.source,operation,configDir,true);check();
  }
  async commit(input:PendingOperation,cursor:string):Promise<void>{
    const op={...input},options=this.options,check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
    await this.requireQueued(op);check();
    const revision=this.revision(op,cursor),preview=await previewFolderRevision(options.contentKey,options.vaultId,revision,options.configDir??".obsidian");check();
    const applier=new FolderRevisionApplier(options.vaultId,options.source,options.catalog,options.indexFor,async id=>{if(id!==options.deviceId)throw new Error("Folder device differs");return options.contentKey;},options.isActive,options.configDir);
    await applier.applyReviewed(revision,preview.proof);check();
  }
}
