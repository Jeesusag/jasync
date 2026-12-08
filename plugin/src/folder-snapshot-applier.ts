import { inspectFolderSnapshot } from "./folder-snapshot-history.ts";
import { verifyResolvedFolderPath } from "./folder-path-check.ts";
import { collisionKey } from "./paths.ts";
import type { CompatibleRevision } from "./transport-v2";
import type { CompatibleFolderRevision } from "./folder-operation";
import type { FolderPathSource } from "./folder-path-check";
import type { EncryptedCatalog } from "./catalog";
import type { EncryptedFolderIndex,FolderIndexEntry } from "./encrypted-folder-index";

/** Explicitly reviewed metadata-only snapshot for an empty folder. The caller
 * must serialize all vault work and durably retain the snapshot item until the
 * index, catalog and snapshot journal have all been committed. */
export class FolderSnapshotApplier{
  private busy=false;
  constructor(privateOptions:{vaultId:string;source:FolderPathSource;catalog:EncryptedCatalog;indexFor:(id:string)=>Promise<EncryptedFolderIndex>;keyFor:(id:string)=>Promise<CryptoKey>;readRevision:(cursor:string)=>Promise<CompatibleRevision>;isActive:()=>boolean;configDir?:string}){this.options=privateOptions;}
  private readonly options:{vaultId:string;source:FolderPathSource;catalog:EncryptedCatalog;indexFor:(id:string)=>Promise<EncryptedFolderIndex>;keyFor:(id:string)=>Promise<CryptoKey>;readRevision:(cursor:string)=>Promise<CompatibleRevision>;isActive:()=>boolean;configDir?:string};
  async applyReviewed(input:CompatibleFolderRevision,approvedProof:string):Promise<void>{
    if(this.busy)throw new Error("Folder snapshot application already in progress");this.busy=true;
    try{await this.applyOne({...input},approvedProof);}finally{this.busy=false;}
  }
  private async applyOne(revision:CompatibleFolderRevision,approvedProof:string):Promise<void>{
    const o=this.options,config=o.configDir??".obsidian",check=()=>{if(!o.isActive())throw new Error("Sync session closed");};check();
    const material=await inspectFolderSnapshot(o.vaultId,revision,o.keyFor,o.readRevision,o.isActive,config);check();
    if(material.proof!==approvedProof)throw new Error("Folder snapshot review no longer matches revision");
    const entries=await o.catalog.list();check();await o.catalog.checkFolder(material.folderId,material.path);check();
    const root=collisionKey(material.path,config);
    if(entries.some(entry=>entry.fileId!==material.folderId && collisionKey(entry.path,config).startsWith(root+"/")))throw new Error("Folder descendants require review");
    const operation={version:4 as const,type:"folder" as const,action:material.deleted?"delete" as const:"create" as const,path:material.path};
    await verifyResolvedFolderPath(o.source,operation,config,true);check();
    const index=await o.indexFor(material.folderId),current=await index.get();check();
    if(current){
      if(current.revision!==material.revision || current.path!==material.path || current.proof!==material.proof || !!current.deleted!==material.deleted)throw new Error("Folder snapshot index differs");
    }else{
      if(entries.some(entry=>entry.fileId===material.folderId))throw new Error("Folder snapshot catalog already exists");
      const desired:FolderIndexEntry=material.deleted?{folderId:material.folderId,revision:material.revision,path:material.path,proof:material.proof,deleted:true}:{folderId:material.folderId,revision:material.revision,path:material.path,proof:material.proof};
      await index.put(desired,null);check();
    }
    // Recheck the filesystem after the index write; this is not an OS lock.
    await verifyResolvedFolderPath(o.source,operation,config,true);check();
    await o.catalog.adoptFolder(material.folderId,material.path);check();
  }
}
