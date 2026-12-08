import { openCompatibleFolderOperation } from "./folder-operation.ts";
import type { CompatibleFolderRevision } from "./folder-operation";
import type { EncryptedFolderIndex,FolderIndexEntry } from "./encrypted-folder-index";

/** Update metadata only. The caller must first reconcile the catalog and
 * filesystem and serialize this with all other operations for the vault. */
export async function folderRevisionProof(vaultId:string,revision:CompatibleFolderRevision):Promise<string>{
  const fields=["jasync-folder-revision",1,vaultId,revision.cursor,revision.file_id,revision.operation_id,revision.device_id,revision.base_revision,revision.kind,revision.protocol_version,revision.nonce,revision.ciphertext];
  if(revision.protocol_version===2)fields.push(revision.payload_format);
  const proofBytes=new TextEncoder().encode(JSON.stringify(fields));
  const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",proofBytes));
  return Array.from(hash,byte=>byte.toString(16).padStart(2,"0")).join("");
}
export async function commitFolderIndexRevision(index:EncryptedFolderIndex,key:CryptoKey,vaultId:string,input:CompatibleFolderRevision,configDir=".obsidian"):Promise<void>{
  const revision={...input};
  const operation=await openCompatibleFolderOperation(key,vaultId,revision,configDir);
  const proof=await folderRevisionProof(vaultId,revision);
  const current=await index.get(),deleted=operation.action==="delete";
  if(current?.revision===revision.cursor){
    if(current.proof!==proof || current.path!==operation.path || !!current.deleted!==deleted)throw new Error("Folder revision differs from recorded state");
    return;
  }
  if(operation.action==="create"){
    if(current)throw new Error("Folder identity already exists");
  }else{
    if(!current || current.revision!==revision.base_revision)throw new Error("Folder base unavailable");
    if(operation.action==="restore"){
      if(!current.deleted || current.path!==operation.path)throw new Error("Folder restoration base differs");
    }else{
      if(current.deleted || current.path!==(operation.action==="move"?operation.from:operation.path))throw new Error("Folder operation base differs");
    }
  }
  const next:FolderIndexEntry=deleted?{folderId:revision.file_id,revision:revision.cursor,path:operation.path,proof,deleted:true}:{folderId:revision.file_id,revision:revision.cursor,path:operation.path,proof};
  await index.put(next,current?.revision??null);
}
