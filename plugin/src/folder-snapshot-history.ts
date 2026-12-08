import { openFolderOperation } from "./folder-operation.ts";
import { folderRevisionProof } from "./folder-index-transition.ts";
import { validRemoteRevision } from "./transport.ts";
import type { RemoteRevision } from "./transport";

export type FolderSnapshotMaterial={folderId:string;revision:string;path:string;deleted:boolean;proof:string};

/** Reconstruct an authenticated folder's latest state without touching local
 * data. History is traversed backwards with bounded memory. The caller must
 * separately review paths, serialize mutations and persist snapshot progress. */
export async function inspectFolderSnapshot(vaultId:string,input:RemoteRevision,keyFor:(id:string)=>Promise<CryptoKey>,readRevision:(cursor:string)=>Promise<RemoteRevision>,isActive:()=>boolean,configDir=".obsidian"):Promise<FolderSnapshotMaterial>{
  const latest={...input},check=()=>{if(!isActive())throw new Error("Sync session closed");};check();
  if(!validRemoteRevision(latest))throw new Error("Invalid folder snapshot revision");
  let revision=latest,expected:{path:string;deleted:boolean}|null=null,material:FolderSnapshotMaterial|null=null;
  for(let count=0;count<10000;count++){
    check();const key=await keyFor(revision.device_id);check();
    const operation=await openFolderOperation(key,vaultId,revision,configDir);check();
    const after={path:operation.path,deleted:operation.action==="delete"};
    if(expected && (expected.path!==after.path || expected.deleted!==after.deleted))throw new Error("Folder snapshot history differs");
    if(!material){const proof=await folderRevisionProof(vaultId,latest);check();material={folderId:latest.file_id,revision:latest.cursor,...after,proof};}
    if(operation.action==="create")return material;
    if(operation.action==="move")expected={path:operation.from,deleted:false};
    else if(operation.action==="delete")expected={path:operation.path,deleted:false};
    else expected={path:operation.path,deleted:true};
    const base=revision.base_revision,next=await readRevision(base);check();
    if(!validRemoteRevision(next) || next.cursor!==base || next.file_id!==latest.file_id)throw new Error("Folder snapshot base unavailable");
    revision={...next};
  }
  throw new Error("Folder snapshot history limit exceeded");
}
