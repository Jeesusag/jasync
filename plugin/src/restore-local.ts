import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { OperationJournal } from "./queue.ts";
import { DownloadJournal } from "./download.ts";
import { collisionKey,validatePath } from "./paths.ts";
import { preserveLocalSnapshot } from "./preserved-operation.ts";
import { historicalMaterial,verifyHistoricalMaterial } from "./historical-material.ts";
import { verifyManualHistory } from "./review-history.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";
import type { SyncEngineOptions } from "./sync-engine";

/** Return a bounded page of server revision identifiers for a tracked path. */
export async function listNoteHistory(options:SyncEngineOptions,path:string):Promise<string[]>{
  if(!options.isActive())throw new Error("Sync session closed");
  validatePath(path,options.configDir);
  const suffix=options.deviceId.replace(/-/g,""),key=await options.deviceKey(options.deviceId,"catalog");
  const entry=(await new EncryptedCatalog(options.storage(`cat-${suffix}`),key,options.vaultId,options.deviceId,options.configDir).list()).find(item=>item.path===path);
  if(!entry)throw new Error("Note is not synchronized");
  const cursors:string[]=[];let before="0";
  while(cursors.length<20){
    if(!options.isActive())throw new Error("Sync session closed");
    const page=await options.transport.history(entry.fileId,before);if(!page.length)break;
    before=page[0].cursor;cursors.push(before);
  }
  return cursors;
}

/** Preserve the current revision before restoring an authenticated older note. */
export async function restoreLocalMarkdown(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runRestoreLocalMarkdown(options,path,cursor);}finally{release();}
}
async function runRestoreLocalMarkdown(options:SyncEngineOptions,path:string,cursor:string):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();validatePath(path,options.configDir);if(!path.toLowerCase().endsWith(".md"))throw new Error("Only Markdown is supported");
  const suffix=options.deviceId.replace(/-/g,""),catKey=await options.deviceKey(options.deviceId,"catalog");
  const catalog=new EncryptedCatalog(options.storage(`cat-${suffix}`),catKey,options.vaultId,options.deviceId,options.configDir);
  const entry=(await catalog.list()).find(item=>item.path===path);if(!entry)throw new Error("Note is not synchronized");
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  if((await outgoing.pending()).some(item=>item.fileId===entry.fileId))throw new Error("Note has a pending upload");
  const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`));
  if(incoming.snapshot().inflight)throw new Error("A remote change requires review first");
  await verifyManualHistory(options,incoming);check();
  const indexKey=await options.deviceKey(options.deviceId,"index");
  const index=new EncryptedIndex(options.storage(`idx-${suffix}-${entry.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,entry.fileId,options.configDir);
  const base=await index.get();if(!base || base.deleted || base.path!==path)throw new Error("Authenticated base unavailable");
  const latest=await options.transport.history(entry.fileId);if(latest.length!==1 || latest[0].cursor!==base.revision)throw new Error("Download current changes before restoring");
  const current=await historicalMaterial(options,entry.fileId,base.revision);
  if(current.format!=="markdown" || current.path!==path || current.content!==base.content)throw new Error("Authenticated server base differs");
  if(!/^[1-9][0-9]{0,18}$/.test(cursor) || BigInt(cursor)>=BigInt(base.revision))throw new Error("Revision does not belong to this note or is not older");
  const data=await historicalMaterial(options,entry.fileId,cursor);
  if(data.format!=="markdown")throw new Error("Historical revision is not Markdown");
  check();const local=await options.source.readText(path);if(local!==base.content)throw new Error("Local note has unsynchronized edits");
  if(local===data.content)throw new Error("Revision has the same content");
  const operationId=crypto.randomUUID(),copy=`jasync-before-restore-${operationId}.md`,key=collisionKey(copy,options.configDir);
  if(options.vault.allPaths().some(p=>{try{return collisionKey(p,options.configDir)===key;}catch{return false;}}))throw new Error("Backup destination exists");
  check();await options.vault.createText(copy,local);check();
  if(await options.source.readText(copy)!==local)throw new Error("Backup verification failed");
  await preserveLocalSnapshot(options,entry.fileId,base.revision,operationId,path,local);check();
  if(await options.source.readText(copy)!==local)throw new Error("Backup verification failed");
  await verifyManualHistory(options,incoming);await verifyHistoricalMaterial(options,cursor,data.historyAnchor,data.historyDigest);await verifyHistoricalMaterial(options,base.revision,current.historyAnchor,current.historyDigest);check();
  const finalLatest=await options.transport.history(entry.fileId);if(finalLatest.length!==1 || finalLatest[0].cursor!==base.revision)throw new Error("Download current changes before restoring");
  check();await options.vault.processText(path,current=>{check();if(current!==local)throw new Error("Note changed during restore");return data.content;});
  return copy;
}
