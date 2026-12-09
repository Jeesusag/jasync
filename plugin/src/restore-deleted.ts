import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { DownloadJournal } from "./download.ts";
import { OperationJournal } from "./queue.ts";
import { sealPathOperation } from "./path-operation.ts";
import { collisionKey,validatePath } from "./paths.ts";
import type { SyncEngineOptions } from "./sync-engine";
import { decodeBase64,encodeBase64 as b64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import { historicalMaterial,verifyHistoricalMaterial } from "./historical-material.ts";
import { verifyManualHistory } from "./review-history.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";

function unb64(value:string):Uint8Array<ArrayBuffer>{return decodeBase64(value,maxAttachmentBytes,true);}

async function historical(options:SyncEngineOptions,path:string,cursor:string){
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();validatePath(path,options.configDir);
  const suffix=options.deviceId.replace(/-/g,""),catKey=await options.deviceKey(options.deviceId,"catalog"),indexKey=await options.deviceKey(options.deviceId,"index");
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),catKey,options.vaultId,options.deviceId,options.configDir);
  const entry=(await catalog.list()).find(item=>item.path===path);if(!entry)throw new Error("Tracked file unavailable");
  const journal=await OperationJournal.load(options.storage(`out-${suffix}`));
  if((await journal.pending()).some(op=>op.fileId===entry.fileId))throw new Error("File has a pending upload");
  const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`));
  if(incoming.snapshot().inflight)throw new Error("A remote change requires review first");
  await verifyManualHistory(options,incoming);check();
  const index=new EncryptedIndex(options.storage(`idx-${suffix}-${entry.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,entry.fileId,options.configDir),base=await index.get();
  if(!base || !base.deleted || base.path!==path)throw new Error("Deleted file base unavailable");
  const latest=await options.transport.history(entry.fileId);if(latest.length!==1 || latest[0].cursor!==base.revision)throw new Error("Download current changes before restoring");
  if(!/^[1-9][0-9]{0,18}$/.test(cursor) || BigInt(cursor)>=BigInt(base.revision))throw new Error("Invalid historical revision");
  const value=await historicalMaterial(options,entry.fileId,cursor);
  // The file identity, not its former path, identifies a historical version.
  // Restoring it keeps the current tombstone's path and never replays a move.
  if(path.toLowerCase().endsWith(".md")!==(value.format==="markdown"))throw new Error("Historical file type differs");
  if(value.format==="attachment" && !options.binary)throw new Error("Attachment synchronization is disabled");
  check();return {entry,base,journal,value,incoming};
}

/** Create an authenticated historical copy without replacing any local file. */
export async function prepareDeletedRestore(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runPrepareDeletedRestore(options,path,cursor);}finally{release();}
}
async function runPrepareDeletedRestore(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const result=await historical(options,path,cursor),{value,incoming}=result;
  const extension=value.format==="markdown"?"md":path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const copy=`jasync-restore-${value.operationId}.${extension}`,key=collisionKey(copy,options.configDir);let exists=false;
  for(const candidate of options.vault.allPaths()){
    let candidateKey:string;try{candidateKey=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(candidateKey===key){if(candidate!==copy)throw new Error("Restore copy destination exists");exists=true;}
  }
  if(!options.isActive())throw new Error("Sync session closed");
  if(value.format==="markdown"){
    if(!exists)await options.vault.createText(copy,value.content);
    if(await options.source.readText(copy)!==value.content)throw new Error("Restore copy verification failed");
  }else{
    const binary=options.binary!;const bytes=unb64(value.content);
    if(!exists)await binary.vault.createBinary(copy,bytes);
    if(b64(await binary.source.readBinary(copy))!==value.content)throw new Error("Restore copy verification failed");
  }
  await verifyManualHistory(options,incoming);await verifyHistoricalMaterial(options,cursor,value.historyAnchor,value.historyDigest);
  if(!options.isActive())throw new Error("Sync session closed");return copy;
}

/** Enqueue a restore only after the user has placed the selected bytes locally. */
export async function enqueueDeletedRestore(options:SyncEngineOptions,path:string,cursor:string):Promise<void>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{await runEnqueueDeletedRestore(options,path,cursor);}finally{release();}
}
async function runEnqueueDeletedRestore(options:SyncEngineOptions,path:string,cursor:string):Promise<void>{
  const {entry,base,journal,value,incoming}=await historical(options,path,cursor);
  const paths=options.vault.allPaths(),key=collisionKey(path,options.configDir);let matches=0;
  for(const candidate of paths){
    let candidateKey:string;try{candidateKey=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(candidateKey===key){if(candidate!==path)throw new Error("Restore destination collision");matches++;}
  }
  if(matches!==1)throw new Error("Restore destination unavailable or ambiguous");
  const local=value.format==="markdown"?await options.source.readText(path):b64(await options.binary!.source.readBinary(path));
  if(local!==value.content)throw new Error("Restore destination differs from selected revision");
  const keyForWrite=await options.deviceKey(options.deviceId,"content");
  const op=await sealPathOperation(keyForWrite,options.vaultId,entry.fileId,base.revision,{version:3,type:"restore",path,format:value.format,content:value.content},options.configDir);
  await verifyManualHistory(options,incoming);await verifyHistoricalMaterial(options,cursor,value.historyAnchor,value.historyDigest);
  if(!options.isActive())throw new Error("Sync session closed");await journal.enqueue(op);
}
