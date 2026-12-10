import { sealPendingEnvelope } from "./pending-envelope.ts";
import { collisionKey,validatePath,validateNewPortablePath } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import { exceedsUtf8Limit } from "./utf8-limit.ts";
import { checkMarkdownSizeHint,maxMarkdownBytes } from "./markdown-size.ts";
import { LocalScanReviewError } from "./local-scan-review.ts";
import { maxNewNoteBatch } from "./batch-limits.ts";
import type { EncryptedCatalog,CatalogEntry } from "./catalog";
import type { EncryptedIndex } from "./encrypted-index";
import type { OperationJournal,PendingOperation } from "./queue";

export interface LocalSource { list():Promise<string[]>; readText(path:string):Promise<string>; textSizeHint?(path:string):Promise<number> }

/**
 * Prepare one local note. New notes require explicit initial-upload approval.
 * The operation is persisted before the path-to-ID mapping; a crash in between
 * can reconstruct the mapping by decrypting the still-pending operation.
 */
export async function enqueueLocalMarkdown(source:LocalSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,path:string,approveNew:boolean,configDir=".obsidian",v2?:{deviceId:string}):Promise<PendingOperation|null>{
  const prepared=await prepareLocalMarkdown(source,catalog,indexFor,journal,key,vaultId,path,approveNew,configDir,v2);
  if(!prepared)return null;
  await journal.enqueue(prepared.operation);await catalog.adopt(prepared.operation.fileId,path);return prepared.operation;
}

/** The caller must serialize vault work. Each bounded group is persisted before
 * catalog adoption; a partially completed call remains recoverable. */
export async function enqueueNewMarkdownBatch(source:LocalSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,input:readonly string[],approveNew:boolean,configDir=".obsidian",v2?:{deviceId:string},isActive:()=>boolean=()=>true):Promise<void>{
  const paths=[...input];if(!paths.length || paths.length>maxNewNoteBatch || new Set(paths).size!==paths.length)throw new Error("Invalid note batch");
  const desired=new Set(paths.map(path=>collisionKey(path,configDir)));
  const listMatches=async()=>{
    const listed=await source.list();if(listed.length>10000)throw new Error("Vault scan limit exceeded");const all=[...listed];
    const groups=new Map<string,string[]>();
    let scanned=0;
    for(const existing of all){
      if(++scanned%512===0){await new Promise<void>(resolve=>setTimeout(resolve,0));if(!isActive())throw new Error("Sync session closed");}
      let key:string;try{key=collisionKey(existing.normalize("NFC"),configDir);}catch{continue;}
      if(desired.has(key)){const matches=groups.get(key)??[];matches.push(existing);groups.set(key,matches);}
    }
    return groups;
  };
  if(!isActive())throw new Error("Sync session closed");
  const initial=await listMatches();if(!isActive())throw new Error("Sync session closed");
  const entries=await catalog.list(),pendingIds=new Set((await journal.pending()).map(item=>item.fileId));
  const entriesByKey=new Map<string,CatalogEntry>();let indexed=0;
  for(const entry of entries){
    if(++indexed%512===0){await new Promise<void>(resolve=>setTimeout(resolve,0));if(!isActive())throw new Error("Sync session closed");}
    const key=collisionKey(entry.path,configDir);if(!entriesByKey.has(key))entriesByKey.set(key,entry);
  }
  if(!isActive())throw new Error("Sync session closed");
  let prepared:Array<{operation:PendingOperation;path:string}>=[],ciphertextChars=0;
  const flush=async()=>{
    if(!prepared.length)return;if(!isActive())throw new Error("Sync session closed");
    const current=await listMatches();if(!isActive())throw new Error("Sync session closed");
    for(const item of prepared){
      const matches=current.get(collisionKey(item.path,configDir))??[];
      if(matches.length!==1 || matches[0]!==item.path)throw new Error("File unavailable or ambiguous during batch preparation");
    }
    await catalog.checkNewBatch(prepared.map(item=>({fileId:item.operation.fileId,path:item.path})));if(!isActive())throw new Error("Sync session closed");
    await journal.enqueueBatch(prepared.map(item=>item.operation));
    if(!isActive())throw new Error("Sync session closed");
    await catalog.adoptBatch(prepared.map(item=>({fileId:item.operation.fileId,path:item.path})));
    prepared=[];ciphertextChars=0;
  };
  for(const path of paths){
    if(!isActive())throw new Error("Sync session closed");
    const selected:LocalSource={list:async()=>[...(initial.get(collisionKey(path,configDir))??[])],readText:name=>source.readText(name),...(source.textSizeHint?{textSizeHint:(name:string)=>source.textSizeHint!(name)}:{})};
    const item=await prepareLocalMarkdown(selected,catalog,indexFor,journal,key,vaultId,path,approveNew,configDir,v2,{entriesByKey,pendingIds});
    if(!item || item.operation.baseRevision!=="0")throw new Error("New note changed during batch preparation");
    if(ciphertextChars && ciphertextChars+item.operation.ciphertext.length>2_000_000)await flush();
    prepared.push(item);ciphertextChars+=item.operation.ciphertext.length;
    if(ciphertextChars>=2_000_000)await flush();
  }
  await flush();
}

async function prepareLocalMarkdown(source:LocalSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,path:string,approveNew:boolean,configDir=".obsidian",v2?:{deviceId:string},batch?:{entriesByKey:Map<string,CatalogEntry>;pendingIds:Set<string>}):Promise<{operation:PendingOperation;path:string}|null>{
  const v2Options=v2===undefined?undefined:{deviceId:v2.deviceId};
  validatePath(path,configDir);
  if(excludedPath(path,configDir)||!path.toLowerCase().endsWith(".md"))throw new Error("Path is excluded or unsupported");
  const paths=await source.list(),target=collisionKey(path,configDir);let matches=0;
  for(const existing of paths){let candidate:string;try{candidate=collisionKey(existing.normalize("NFC"),configDir);}catch{continue;}if(candidate===target){if(existing!==path)throw new Error("Path collision");matches++;}}
  if(matches!==1)throw new Error("File unavailable or ambiguous");
  const entry=batch?batch.entriesByKey.get(target):(await catalog.list()).find(item=>collisionKey(item.path,configDir)===target);
  if(entry && entry.path!==path)throw new Error("Catalog path collision");
  if(!entry)validateNewPortablePath(path,configDir);
  if(!entry && !approveNew)throw new Error("Initial upload requires confirmation");
  const fileId=entry?.fileId??crypto.randomUUID();
  if(batch?batch.pendingIds.has(fileId):(await journal.pending()).some(op=>op.fileId===fileId))throw new Error("File already has a pending operation");
  if(!batch)await catalog.checkRemote(fileId,path);
  const current=await (await indexFor(fileId)).get();
  if(entry && (!current || current.fileId!==fileId))throw new Error("Authenticated base unavailable");
  if(!entry && current)throw new Error("Unexpected existing index");
  if(current?.deleted)throw new Error("Deleted file requires explicit restoration");
  if(current && current.path!==path)throw new Error("Move requires reconciliation");
  await checkMarkdownSizeHint(source,path);
  const content=await source.readText(path);if(exceedsUtf8Limit(content,maxMarkdownBytes))throw new LocalScanReviewError("files",[{path,reason:"too-large"}]);
  if(current && current.content===content)return null;
  const base=current?.revision??"0",operationId=crypto.randomUUID();
  const plain=new TextEncoder().encode(JSON.stringify({version:1,path,content}));
  if(plain.byteLength>maxMarkdownBytes){plain.fill(0);throw new LocalScanReviewError("files",[{path,reason:"too-large"}]);}
  let op:PendingOperation;
  try{
    op=await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision:base,kind:"put"},plain,v2Options?{deviceId:v2Options.deviceId,payloadFormat:1}:undefined);
  }finally{plain.fill(0);}
  return {operation:op,path};
}
