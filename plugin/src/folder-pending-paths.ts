import { decryptMarkdownRevision } from "./apply-revision.ts";
import { decryptAttachment } from "./attachment-payload.ts";
import { openPathOperation } from "./path-operation.ts";
import { openFolderOperation } from "./folder-operation.ts";
import { previewFolderRevision } from "./folder-revision-applier.ts";
import { collisionKey } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import type { PendingOperation } from "./queue";
import type { RemoteRevision } from "./transport";

type Options={vaultId:string;deviceId:string;contentKey:CryptoKey;keyFor:(deviceId:string)=>Promise<CryptoKey>;isActive:()=>boolean;configDir?:string};

/** Authenticate every pending operation before comparing either endpoint with
 * the incoming folder. Unknown or damaged formats stop the review. The caller
 * must serialize all vault mutations while this guard and the review run. */
export async function assertPendingPathsDisjoint(options:Options,input:RemoteRevision,inputs:readonly PendingOperation[]):Promise<void>{
  const revision={...input},pending=inputs.map(item=>({...item})),config=options.configDir??".obsidian",check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const remoteKey=await options.keyFor(revision.device_id);check();
  const folder=(await previewFolderRevision(remoteKey,options.vaultId,revision,config)).operation;check();
  const roots=[folder.path,...(folder.action==="move"?[folder.from]:[])].map(path=>collisionKey(path,config));
  for(const op of pending){
    check();const candidate=(BigInt(op.baseRevision)+1n).toString();
    const local:RemoteRevision={cursor:candidate,file_id:op.fileId,operation_id:op.operationId,device_id:options.deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
    let paths:string[]|undefined;
    try{const value=await openFolderOperation(options.contentKey,options.vaultId,local,config);paths=[value.path,...(value.action==="move"?[value.from]:[])];}catch{}check();
    if(!paths){try{const value=await openPathOperation(options.contentKey,options.vaultId,local,config);paths=[value.path,...(value.type==="move"?[value.from]:[])];}catch{}check();}
    if(!paths){try{const value=await decryptMarkdownRevision(options.contentKey,options.vaultId,local);if(excludedPath(value.path,config) || !value.path.toLowerCase().endsWith(".md"))throw new Error("Unsupported path");collisionKey(value.path,config);paths=[value.path];}catch{}check();}
    if(!paths){try{const value=await decryptAttachment(options.contentKey,options.vaultId,local,config);paths=[value.path];value.bytes.fill(0);}catch{}check();}
    if(!paths)throw new Error("Pending operation requires review");
    for(const path of paths){const key=collisionKey(path,config);if(roots.some(root=>key===root || key.startsWith(root+"/") || root.startsWith(key+"/")))throw new Error("Pending path conflicts with folder revision");}
  }
}
