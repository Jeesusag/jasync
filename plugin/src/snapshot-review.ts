import { snapshotInflight } from "./snapshot-bootstrap.ts";
import { inspectSnapshotRevision } from "./snapshot-applier.ts";
import { collisionKey,validateNewPortablePath } from "./paths.ts";
import { decodeBase64,encodeBase64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import type { SyncEngineOptions } from "./sync-engine";
import type { CompatibleRevision } from "./transport-v2";

/** Copy a staged, authenticated initial revision without replacing local data. */
export async function prepareSnapshotReview(options:SyncEngineOptions):Promise<{path:string;copy:string;deleted:boolean;portable:boolean}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const suffix=options.deviceId.replace(/-/g,"");
  const revision=snapshotInflight(await options.storage(`snap-${suffix}`).read());
  if(!revision)throw new Error("No initial snapshot revision requires review");
  return copyAuthenticatedRevision(options,revision,"initial");
}

/** Caller must authenticate the retained revision against the server and hold
 * the vault lease before exporting an incremental revision. */
export async function copyAuthenticatedRevision(options:SyncEngineOptions,revision:CompatibleRevision,prefix:"initial"|"remote",requireNonportable=false):Promise<{path:string;copy:string;deleted:boolean;portable:boolean}>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const material=await inspectSnapshotRevision(options.vaultId,options.configDir,async id=>{check();return options.deviceKey(id,"content");},async cursor=>{check();const result=await options.transport.revision(cursor);check();return result;},!!options.binary,revision);
  let portable=true;try{validateNewPortablePath(material.path,options.configDir);}catch{portable=false;}
  if(requireNonportable && portable)throw new Error("Remote path is portable; use the appropriate review command");
  const ext=material.format==="markdown"?"md":material.path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const copy=`jasync-${prefix}-${revision.operation_id}.${ext}`,target=collisionKey(copy,options.configDir);let exists=false;
  for(const candidate of options.vault.allPaths()){
    let key:string;try{key=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(key===target){if(candidate!==copy)throw new Error("Review copy destination exists");exists=true;}
  }
  check();
  if(material.format==="markdown"){
    if(!exists)await options.vault.createText(copy,material.content);check();
    if(await options.source.readText(copy)!==material.content)throw new Error("Review copy verification failed");
  }else{
    const binary=options.binary!,bytes=decodeBase64(material.content,maxAttachmentBytes,true);
    if(!exists)await binary.vault.createBinary(copy,bytes);check();
    if(encodeBase64(await binary.source.readBinary(copy))!==material.content)throw new Error("Review copy verification failed");
  }
  check();return {path:material.path,copy,deleted:material.deleted,portable};
}
