import { collisionKey,validatePath,validateNewPortablePath } from "./paths.ts";
import { sealPathOperation } from "./path-operation.ts";
import type { CatalogEntry,EncryptedCatalog } from "./catalog";
import type { EncryptedIndex,IndexEntry } from "./encrypted-index";
import type { OperationJournal,PendingOperation } from "./queue";
import { OperationJournal as Journal } from "./queue.ts";
import { DownloadJournal } from "./download.ts";
import { EncryptedCatalog as Catalog } from "./catalog.ts";
import { EncryptedIndex as Index } from "./encrypted-index.ts";
import type { SyncEngineOptions } from "./sync-engine";
import { encodeBase64 } from "./base64.ts";
import { snapshotPending } from "./snapshot-bootstrap.ts";
import { excludedPath } from "./scan.ts";
import { pathBaseFingerprint } from "./path-base-fingerprint.ts";

/** Caller supplies a complete loaded-vault listing and exact current bytes. */
export interface PathOperationSource {
  listPaths():Promise<string[]>;
  readContent(path:string,format:"markdown"|"attachment"):Promise<string>;
}
export type ExplicitPathChange={type:"move";from:string;to:string}|{type:"delete";path:string};
type FolderSnapshot={entries:CatalogEntry[];byPath:Map<string,CatalogEntry>;byKey:Map<string,CatalogEntry>;paths:string[];pathsByKey:Map<string,string[]>;pendingIds:Set<string>};
type PreparedPathChange={operation:PendingOperation;base:IndexEntry;verify:()=>Promise<void>};

async function folderSnapshot(source:PathOperationSource,catalog:EncryptedCatalog,journal:OperationJournal,configDir:string):Promise<FolderSnapshot>{
  const entries=await catalog.list(),paths=await source.listPaths(),pending=await journal.pending();
  if(paths.length>10000)throw new Error("Vault scan limit exceeded");
  const byPath=new Map(entries.map(entry=>[entry.path,entry])),byKey=new Map(entries.map(entry=>[collisionKey(entry.path,configDir),entry]));
  const pathsByKey=new Map<string,string[]>();
  for(const path of paths){let key:string;try{key=collisionKey(path.normalize("NFC"),configDir);}catch{continue;}const matches=pathsByKey.get(key)??[];matches.push(path);pathsByKey.set(key,matches);}
  return {entries,byPath,byKey,paths:[...paths],pathsByKey,pendingIds:new Set(pending.map(op=>op.fileId))};
}

/** Enqueue only an explicit user/event operation; never infer one from absence. */
export async function enqueuePathChange(source:PathOperationSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,change:ExplicitPathChange,configDir=".obsidian",v2?:{deviceId:string}):Promise<PendingOperation>{
  const prepared=await preparePathChange(source,catalog,indexFor,journal,key,vaultId,{...change},configDir,undefined,v2===undefined?undefined:{deviceId:v2.deviceId});
  await prepared.verify();await journal.enqueue(prepared.operation);
  return prepared.operation;
}

async function preparePathChange(source:PathOperationSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,change:ExplicitPathChange,configDir:string,snapshot?:FolderSnapshot,v2?:{deviceId:string}):Promise<PreparedPathChange>{
  if(change.type==="move")validateNewPortablePath(change.to,configDir);
  const from=change.type==="move"?change.from:change.path,target=collisionKey(from,configDir);
  if(excludedPath(from,configDir) || (change.type==="move" && excludedPath(change.to,configDir)))throw new Error("Excluded path");
  const entries=snapshot?.entries??await catalog.list(),entry=snapshot?snapshot.byPath.get(from):entries.find(item=>item.path===from);
  if(!entry)throw new Error("Tracked path unavailable");
  if(snapshot?snapshot.pendingIds.has(entry.fileId):(await journal.pending()).some(item=>item.fileId===entry.fileId))throw new Error("File already has a pending operation");
  const base=await (await indexFor(entry.fileId)).get();
  if(!base || base.path!==from || base.deleted)throw new Error("Authenticated base unavailable");
  const paths=snapshot?.paths??await source.listPaths();if(paths.length>10000)throw new Error("Vault scan limit exceeded");
  let destinationMatches=0;
  const destination=change.type==="move"?collisionKey(change.to,configDir):null;
  const candidates=snapshot?[...(snapshot.pathsByKey.get(target)??[]),...(destination===null || destination===target?[]:snapshot.pathsByKey.get(destination)??[])]:paths;
  for(const path of candidates){
    let candidate:string;try{candidate=collisionKey(path.normalize("NFC"),configDir);}catch{continue;}
    // A case-only rename has the same portable collision key. The exact new
    // path is permitted; the old spelling and any third spelling are not.
    if(candidate===target && !(change.type==="move" && destination===target && path===change.to))throw new Error("Original path still exists or collides");
    if(change.type==="move" && candidate===destination){if(path!==change.to)throw new Error("Move destination collision");destinationMatches++;}
  }
  let operation:PendingOperation;
  if(change.type==="move"){
    if(destinationMatches!==1)throw new Error("Move destination unavailable or ambiguous");
    if(snapshot?(snapshot.byKey.has(destination!) && snapshot.byKey.get(destination!)!.fileId!==entry.fileId):entries.some(item=>item.fileId!==entry.fileId && collisionKey(item.path,configDir)===destination))throw new Error("Catalog path collision");
    const format=from.toLowerCase().endsWith(".md")?"markdown":"attachment";
    if(await source.readContent(change.to,format)!==base.content)throw new Error("Moved file changed; review required");
    operation=await sealPathOperation(key,vaultId,entry.fileId,base.revision,{version:3,type:"move",from,path:change.to,format,content:base.content},configDir,v2);
  }else operation=await sealPathOperation(key,vaultId,entry.fileId,base.revision,{version:3,type:"delete",path:from},configDir,v2);
  const verify=async()=>{
    const current=(await catalog.list()).find(item=>item.fileId===entry.fileId),pending=await journal.pending(),latest=await (await indexFor(entry.fileId)).get();
    if(!current || current.path!==from || current.kind!==entry.kind || pending.some(item=>item.fileId===entry.fileId) || !latest || latest.fileId!==base.fileId || latest.path!==base.path || latest.revision!==base.revision || latest.content!==base.content || !!latest.deleted!==!!base.deleted)throw new Error("Path operation base changed; review required");
    if(change.type==="move")await catalog.checkRelocation(entry.fileId,from,change.to);
    const now=await source.listPaths();if(now.length>10000)throw new Error("Vault scan limit exceeded");let matches=0;
    for(const path of now){
      let candidate:string;try{candidate=collisionKey(path.normalize("NFC"),configDir);}catch{continue;}
      if(candidate===target && !(change.type==="move" && destination===target && path===change.to))throw new Error("Original path still exists or collides");
      if(change.type==="move" && candidate===destination){if(path!==change.to)throw new Error("Move destination collision");matches++;}
    }
    if(change.type==="move"){
      if(matches!==1)throw new Error("Move destination unavailable or ambiguous");
      if(await source.readContent(change.to,from.toLowerCase().endsWith(".md")?"markdown":"attachment")!==base.content)throw new Error("Moved file changed; review required");
    }
  };
  return {operation,base:{...base},verify};
}

/** Group tracked descendants into one durable journal write after a confirmed folder move. */
export async function enqueueFolderMove(source:PathOperationSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,from:string,to:string,configDir=".obsidian",v2?:{deviceId:string}):Promise<number>{
  const v2Options=v2===undefined?undefined:{deviceId:v2.deviceId};
  validatePath(from,configDir);validatePath(to,configDir);
  if(excludedPath(from,configDir) || excludedPath(to,configDir))throw new Error("Excluded path");
  if(from===to || to.startsWith(from+"/") || from.startsWith(to+"/"))throw new Error("Invalid folder move");
  return enqueueFolderChange(source,catalog,indexFor,journal,key,vaultId,from,to,configDir,v2Options);
}

/** Deletion requires an explicit confirmation and absent tracked descendants. */
export async function enqueueFolderDelete(source:PathOperationSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,path:string,configDir=".obsidian",v2?:{deviceId:string}):Promise<number>{
  const v2Options=v2===undefined?undefined:{deviceId:v2.deviceId};
  validatePath(path,configDir);if(excludedPath(path,configDir))throw new Error("Excluded path");await requireAbsentFolder(source,path,configDir);
  return enqueueFolderChange(source,catalog,indexFor,journal,key,vaultId,path,null,configDir,v2Options);
}

async function requireAbsentFolder(source:PathOperationSource,path:string,configDir:string):Promise<void>{
  const root=collisionKey(path,configDir),paths=await source.listPaths();
  if(paths.length>10000)throw new Error("Vault scan limit exceeded");
  for(const candidate of paths){
    let keyPath:string;try{keyPath=collisionKey(candidate.normalize("NFC"),configDir);}catch{continue;}
    if(keyPath===root || keyPath.startsWith(root+"/"))throw new Error("Folder still exists or collides");
  }
}

async function enqueueFolderChange(source:PathOperationSource,catalog:EncryptedCatalog,indexFor:(id:string)=>Promise<EncryptedIndex>,journal:OperationJournal,key:CryptoKey,vaultId:string,from:string,to:string|null,configDir:string,v2?:{deviceId:string}):Promise<number>{
  const snapshot=await folderSnapshot(source,catalog,journal,configDir);
  let entries=snapshot.entries.filter(entry=>entry.path.startsWith(from+"/"));
  if(to===null){
    const live=[];for(const entry of entries){const base=await (await indexFor(entry.fileId)).get();if(!base || base.path!==entry.path)throw new Error("Authenticated base unavailable");if(!base.deleted)live.push(entry);}
    entries=live;
  }
  if(!entries.length)throw new Error("No tracked descendants; empty folders are not synchronized");
  const operations:PendingOperation[]=[],bases:Array<{fileId:string;path:string;revision:string;fingerprint:string}>=[];
  let ciphertextChars=0;
  for(const entry of entries){
    const change:ExplicitPathChange=to===null?{type:"delete",path:entry.path}:{type:"move",from:entry.path,to:to+entry.path.slice(from.length)};
    const {operation,base}=await preparePathChange(source,catalog,indexFor,journal,key,vaultId,change,configDir,snapshot,v2);
    ciphertextChars+=operation.ciphertext.length;if(ciphertextChars>40_000_000)throw new Error("Folder move exceeds the encrypted batch size limit");
    operations.push(operation);bases.push({fileId:base.fileId,path:base.path,revision:base.revision,fingerprint:await pathBaseFingerprint(base.content)});
  }
  // Preparing encrypted operations can take time. Do not queue deletion if
  // any descendant, including an untracked one, reappeared during preparation.
  const expectedPaths=[...snapshot.paths].sort();
  const verifyPaths=async()=>{
    const currentPaths=await source.listPaths(),currentEntries=await catalog.list();
    if(currentPaths.length!==expectedPaths.length || [...currentPaths].sort().some((path,i)=>path!==expectedPaths[i]))throw new Error("Vault paths changed during folder operation; review required");
    if(JSON.stringify(currentEntries)!==JSON.stringify(snapshot.entries))throw new Error("Catalog changed during folder operation; review required");
    if(to===null)await requireAbsentFolder(source,from,configDir);
  };
  await verifyPaths();
  // Validate bases for deletes as well as moves after the asynchronous path
  // checks. A changed base must not be submitted as an old deletion intent.
  for(let i=0;i<entries.length;i++){
    const entry=entries[i],base=await (await indexFor(entry.fileId)).get();
    if(!base || base.deleted || base.fileId!==bases[i].fileId || base.path!==bases[i].path || base.revision!==bases[i].revision || await pathBaseFingerprint(base.content)!==bases[i].fingerprint)throw new Error("Folder operation base changed; review required");
    if(to!==null){
      const format=entry.path.toLowerCase().endsWith(".md")?"markdown":"attachment";
      if(await source.readContent(to+entry.path.slice(from.length),format)!==base.content)throw new Error("Moved file changed; review required");
    }
  }
  await verifyPaths();
  await journal.enqueueBatch(operations);return operations.length;
}

/** Record a user-confirmed filesystem change using the vault's durable stores. */
export async function enqueueExplicitPathChange(options:SyncEngineOptions,change:ExplicitPathChange|{type:"folder-move";from:string;to:string}|{type:"folder-delete";path:string}):Promise<void>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const suffix=options.deviceId.replace(/-/g,"");
  const storage:SyncEngineOptions["storage"]=(prefix)=>{
    const raw=options.storage(prefix);
    return {read:async()=>{check();const value=await raw.read();check();return value;},replace:async value=>{check();await raw.replace(value);check();}};
  };
  const incoming=await DownloadJournal.load(storage(`in-${suffix}`));
  if(incoming.snapshot().inflight)throw new Error("A remote change requires review first");
  if(snapshotPending(await storage(`snap-${suffix}`).read()))throw new Error("Initial snapshot requires recovery first");
  const [key,indexKey,catalogKey]=await Promise.all((["content","index","catalog"] as const).map(p=>options.deviceKey(options.deviceId,p)));
  const catalog=new Catalog(storage(`cat-${suffix}`),catalogKey,options.vaultId,options.deviceId,options.configDir);
  const indexFor=async(id:string)=>new Index(storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,options.vaultId,id,options.configDir);
  const journal=await Journal.load(storage(`out-${suffix}`));
  const source:PathOperationSource={
    listPaths:async()=>{check();return options.vault.allPaths();},
    readContent:async(path,format)=>{
      check();if(format==="markdown"){const text=await options.source.readText(path);check();return text;}
      if(!options.binary)throw new Error("Attachment synchronization is disabled");
      const bytes=await options.binary.source.readBinary(path);check();return encodeBase64(bytes);
    }
  };
  check();if(change.type==="folder-move")await enqueueFolderMove(source,catalog,indexFor,journal,key,options.vaultId,change.from,change.to,options.configDir);
  else if(change.type==="folder-delete")await enqueueFolderDelete(source,catalog,indexFor,journal,key,options.vaultId,change.path,options.configDir);
  else await enqueuePathChange(source,catalog,indexFor,journal,key,options.vaultId,change,options.configDir);check();
}

/** A reliable vault rename event is only a hint until checked against the catalog and base. */
export async function recordObservedMove(options:SyncEngineOptions,from:string,to:string):Promise<"recorded"|"untracked"|"review"|"deferred">{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const suffix=options.deviceId.replace(/-/g,"");
  if(snapshotPending(await options.storage(`snap-${suffix}`).read())){check();return "review";}
  if((await DownloadJournal.load(options.storage(`in-${suffix}`))).snapshot().inflight){check();return "review";}
  const key=await options.deviceKey(options.deviceId,"catalog");
  const catalog=new Catalog(options.storage(`cat-${suffix}`),key,options.vaultId,options.deviceId,options.configDir);
  const entries=await catalog.list(),pending=await (await Journal.load(options.storage(`out-${suffix}`))).pending();check();
  const known=new Set(entries.map(entry=>entry.fileId));if(pending.some(op=>!known.has(op.fileId)))return "deferred";
  const entry=entries.find(entry=>entry.path===from);if(!entry)return "untracked";
  if(pending.some(op=>op.fileId===entry.fileId))return "deferred";
  await enqueueExplicitPathChange(options,{type:"move",from,to});return "recorded";
}

/** A loaded-vault delete event is evidence to validate, not a missing-scan inference. */
export async function recordObservedDelete(options:SyncEngineOptions,path:string):Promise<"recorded"|"untracked"|"review"|"deferred">{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const suffix=options.deviceId.replace(/-/g,"");
  if(snapshotPending(await options.storage(`snap-${suffix}`).read())){check();return "review";}
  if((await DownloadJournal.load(options.storage(`in-${suffix}`))).snapshot().inflight){check();return "review";}
  const key=await options.deviceKey(options.deviceId,"catalog");
  const catalog=new Catalog(options.storage(`cat-${suffix}`),key,options.vaultId,options.deviceId,options.configDir);
  const entries=await catalog.list(),pending=await (await Journal.load(options.storage(`out-${suffix}`))).pending();check();
  const known=new Set(entries.map(entry=>entry.fileId));if(pending.some(op=>!known.has(op.fileId)))return "deferred";
  const entry=entries.find(entry=>entry.path===path);if(!entry)return "untracked";
  if(pending.some(op=>op.fileId===entry.fileId))return "deferred";
  const indexKey=await options.deviceKey(options.deviceId,"index");
  const base=await new Index(options.storage(`idx-${suffix}-${entry.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,entry.fileId,options.configDir).get();
  if(base?.deleted){check();return "untracked";}
  await enqueueExplicitPathChange(options,{type:"delete",path});return "recorded";
}

/** Folder events may overlap child events; wait for queued children first. */
export async function recordObservedFolderChange(options:SyncEngineOptions,change:{type:"folder-move";from:string;to:string}|{type:"folder-delete";path:string}):Promise<"recorded"|"untracked"|"review"|"deferred">{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const suffix=options.deviceId.replace(/-/g,"");
  if(snapshotPending(await options.storage(`snap-${suffix}`).read()) || (await DownloadJournal.load(options.storage(`in-${suffix}`))).snapshot().inflight){check();return "review";}
  const key=await options.deviceKey(options.deviceId,"catalog"),catalog=new Catalog(options.storage(`cat-${suffix}`),key,options.vaultId,options.deviceId,options.configDir);
  const from=change.type==="folder-move"?change.from:change.path;
  const allEntries=await catalog.list(),pending=await (await Journal.load(options.storage(`out-${suffix}`))).pending();check();
  const known=new Set(allEntries.map(entry=>entry.fileId));if(pending.some(op=>!known.has(op.fileId)))return "deferred";
  let entries=allEntries.filter(entry=>entry.path.startsWith(from+"/"));
  if(!entries.length)return "untracked";
  const pendingIds=new Set(pending.map(op=>op.fileId));
  if(entries.some(entry=>pendingIds.has(entry.fileId))){check();return "deferred";}
  if(change.type==="folder-delete"){
    const indexKey=await options.deviceKey(options.deviceId,"index"),live=[];
    for(const entry of entries){const base=await new Index(options.storage(`idx-${suffix}-${entry.fileId.replace(/-/g,"")}`),indexKey,options.vaultId,entry.fileId,options.configDir).get();if(!base || base.path!==entry.path)throw new Error("Authenticated base unavailable");if(!base.deleted)live.push(entry);}
    entries=live;if(!entries.length){check();return "untracked";}
  }
  await enqueueExplicitPathChange(options,change);return "recorded";
}
