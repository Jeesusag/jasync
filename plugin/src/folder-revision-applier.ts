import { openCompatibleFolderOperation } from "./folder-operation.ts";
import { commitFolderIndexRevision,folderRevisionProof } from "./folder-index-transition.ts";
import { verifyResolvedFolderPath } from "./folder-path-check.ts";
import { collisionKey } from "./paths.ts";
import type { CompatibleFolderRevision,FolderOperation } from "./folder-operation";
import type { FolderPathSource } from "./folder-path-check";
import type { EncryptedFolderIndex } from "./encrypted-folder-index";
import type { EncryptedCatalog } from "./catalog";

/** Bind a user review to the exact authenticated revision, not merely a path. */
export async function previewFolderRevision(key:CryptoKey,vaultId:string,input:CompatibleFolderRevision,configDir=".obsidian"):Promise<{operation:FolderOperation;proof:string}>{
  const revision={...input},operation=await openCompatibleFolderOperation(key,vaultId,revision,configDir);
  return {operation,proof:await folderRevisionProof(vaultId,revision)};
}

/** Experimental reviewed empty-folder metadata reconciliation. It never
 * mutates filesystem paths. The caller owns serialization and must retain the
 * remote revision until this method completes, including across restarts. */
export class FolderRevisionApplier{
  private busy=false;
  private readonly vaultId:string;private readonly source:FolderPathSource;private readonly catalog:EncryptedCatalog;
  private readonly indexFor:(id:string)=>Promise<EncryptedFolderIndex>;private readonly keyFor:(id:string)=>Promise<CryptoKey>;private readonly isActive:()=>boolean;private readonly configDir:string;
  constructor(vaultId:string,source:FolderPathSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedFolderIndex>,keyFor:(id:string)=>Promise<CryptoKey>,isActive:()=>boolean,configDir=".obsidian"){
    this.vaultId=vaultId;this.source=source;this.catalog=catalog;this.indexFor=indexFor;this.keyFor=keyFor;this.isActive=isActive;this.configDir=configDir;
  }
  async applyReviewed(input:CompatibleFolderRevision,approvedProof:string):Promise<void>{
    if(this.busy)throw new Error("Folder application already in progress");this.busy=true;
    try{await this.applyOne({...input},approvedProof);}finally{this.busy=false;}
  }
  private async applyOne(revision:CompatibleFolderRevision,approvedProof:string):Promise<void>{
    const check=()=>{if(!this.isActive())throw new Error("Sync session closed");};check();
    const key=await this.keyFor(revision.device_id);check();
    const {operation,proof}=await previewFolderRevision(key,this.vaultId,revision,this.configDir);check();
    if(proof!==approvedProof)throw new Error("Folder review no longer matches revision");
    const entries=await this.catalog.list();check();
    const current=entries.find(entry=>entry.fileId===revision.file_id);
    const old=operation.action==="move"?operation.from:operation.path;
    if(operation.action==="create")await this.catalog.checkFolder(revision.file_id,operation.path);
    else{
      if(!current || current.kind!=="folder" || (current.path!==old && !(operation.action==="move" && current.path===operation.path)))throw new Error("Folder catalog base differs");
      if(operation.action==="move")await this.catalog.checkRelocation(revision.file_id,operation.from,operation.path);
    }
    const roots=[collisionKey(old,this.configDir),collisionKey(operation.path,this.configDir)];
    if(entries.some(entry=>entry.fileId!==revision.file_id && roots.some(root=>collisionKey(entry.path,this.configDir).startsWith(root+"/"))))throw new Error("Folder descendants require review");
    check();await verifyResolvedFolderPath(this.source,operation,this.configDir,true);check();
    const index=await this.indexFor(revision.file_id);check();
    await commitFolderIndexRevision(index,key,this.vaultId,revision,this.configDir);check();
    // Index-first ordering is replayable if catalog persistence fails. Recheck
    // the visible paths before updating the catalog; this is not an OS lock.
    await verifyResolvedFolderPath(this.source,operation,this.configDir,true);check();
    if(operation.action==="create")await this.catalog.adoptFolder(revision.file_id,operation.path);
    else if(operation.action==="move")await this.catalog.relocate(revision.file_id,operation.from,operation.path);
    check();
  }
}
