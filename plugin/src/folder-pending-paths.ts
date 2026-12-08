import { requireLegacyOperation } from "./queue.ts";
import { decodeMarkdownPayload } from "./apply-revision.ts";
import { decodeAttachment } from "./attachment-payload.ts";
import { openPathOperation } from "./path-operation.ts";
import { openFolderOperation } from "./folder-operation.ts";
import { previewFolderRevision } from "./folder-revision-applier.ts";
import { collisionKey } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import { inspectPendingPayload } from "./pending-operation-version.ts";
import type { PendingOperation } from "./queue";
import type { RemoteRevision } from "./transport";
import type { ObservedPathEvent } from "./observed-path-buffer";

type Options={vaultId:string;deviceId:string;contentKey:CryptoKey;keyFor:(deviceId:string)=>Promise<CryptoKey>;isActive:()=>boolean;configDir?:string};

async function reviewedRoots(options:Options,revision:RemoteRevision):Promise<string[]>{
  if(!options.isActive())throw new Error("Sync session closed");
  const key=await options.keyFor(revision.device_id);if(!options.isActive())throw new Error("Sync session closed");
  const folder=(await previewFolderRevision(key,options.vaultId,revision,options.configDir??".obsidian")).operation;
  if(!options.isActive())throw new Error("Sync session closed");
  return [folder.path,...(folder.action==="move"?[folder.from]:[])].map(path=>collisionKey(path,options.configDir));
}
function overlaps(roots:string[],path:string,config:string):boolean{
  const key=collisionKey(path,config);return roots.some(root=>key===root || key.startsWith(root+"/") || root.startsWith(key+"/"));
}

/** Events are read from the authenticated observed-path journal by the caller. */
export async function assertObservedPathsDisjoint(options:Options,input:RemoteRevision,inputs:readonly ObservedPathEvent[]):Promise<void>{
  const events=inputs.map(event=>({...event})),roots=await reviewedRoots(options,{...input}),config=options.configDir??".obsidian";
  for(const event of events){
    if(!options.isActive())throw new Error("Sync session closed");
    const paths="from" in event?[event.from,event.to]:[event.path];
    if(paths.some(path=>overlaps(roots,path,config)))throw new Error("Observed path conflicts with folder revision");
  }
}

/** Authenticate every pending operation before comparing either endpoint with
 * the incoming folder. Unknown or damaged formats stop the review. The caller
 * must serialize all vault mutations while this guard and the review run. */
export async function assertPendingPathsDisjoint(options:Options,input:RemoteRevision,inputs:readonly PendingOperation[]):Promise<void>{
  const revision={...input},pending=inputs.map(item=>({...item})),config=options.configDir??".obsidian",check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const roots=await reviewedRoots(options,revision);check();
  for(const op of pending){
    check();requireLegacyOperation(op);const candidate=(BigInt(op.baseRevision)+1n).toString();
    const local:RemoteRevision={cursor:candidate,file_id:op.fileId,operation_id:op.operationId,device_id:options.deviceId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext};
    let paths:string[];
    try{
      const inspected=await inspectPendingPayload(options.contentKey,options.vaultId,op,(version,plain)=>{
        if(version===1){if(op.kind!=="put")throw new Error("Unsupported operation");const value=decodeMarkdownPayload(plain);if(excludedPath(value.path,config) || !value.path.toLowerCase().endsWith(".md"))throw new Error("Unsupported path");collisionKey(value.path,config);return {version,paths:[value.path]};}
        if(version===2){if(op.kind!=="put")throw new Error("Unsupported operation");const value=decodeAttachment(plain,config);value.bytes.fill(0);return {version,paths:[value.path]};}
        return {version};
      });check();
      if(inspected.version===4){const value=await openFolderOperation(options.contentKey,options.vaultId,local,config);paths=[value.path,...(value.action==="move"?[value.from]:[])];}
      else if(inspected.version===3){const value=await openPathOperation(options.contentKey,options.vaultId,local,config);paths=[value.path,...(value.type==="move"?[value.from]:[])];}
      else if(inspected.paths)paths=inspected.paths;
      else throw new Error("Unsupported operation");
    }catch{check();throw new Error("Pending operation requires review");}check();
    for(const path of paths)if(overlaps(roots,path,config))throw new Error("Pending path conflicts with folder revision");
  }
}
