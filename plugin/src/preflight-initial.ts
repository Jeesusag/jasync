import { collisionKey } from "./paths.ts";
import { inspectSnapshotRevision } from "./snapshot-applier.ts";
import type { SnapshotMaterial } from "./snapshot-applier";
import { LocalConflict } from "./apply-markdown.ts";
import { validRemoteRevision } from "./transport.ts";
import type { PendingOperation } from "./queue";
import type { EncryptedCatalog } from "./catalog";
import type { Transport,RemoteRevision } from "./transport";
import { validCompatibleRevision } from "./transport-v2.ts";
import type { CompatibleRevision,TransportV2 } from "./transport-v2";
import { inspectFolderSnapshot } from "./folder-snapshot-history.ts";
import type { CompatibleFolderRevision } from "./folder-operation";

type LocalCreation={id:string;folder:boolean;exclusiveSubtree?:boolean};
/** Exact matches and file/descendant conflicts; folder ancestry is valid. */
function conflictingCreation(local:Map<string,LocalCreation>,sorted:string[],remotePath:string,remoteId:string,remoteKind:"file"|"folder"):string|null{
  const exact=local.get(remotePath);if(exact && exact.id!==remoteId)return exact.id;
  let slash=remotePath.indexOf("/");
  while(slash!==-1){const ancestor=local.get(remotePath.slice(0,slash));if(ancestor && (!ancestor.folder || ancestor.exclusiveSubtree) && ancestor.id!==remoteId)return ancestor.id;slash=remotePath.indexOf("/",slash+1);}
  if(remoteKind==="file"){
    const prefix=remotePath+"/";let lo=0,hi=sorted.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(sorted[mid]<prefix)lo=mid+1;else hi=mid;}
    for(let i=lo;i<sorted.length && sorted[i].startsWith(prefix);i++){const child=local.get(sorted[i])!;if(child.id!==remoteId)return child.id;}
  }
  return null;
}
async function localCreations(pending:PendingOperation[],catalog:EncryptedCatalog,configDir:string,check:()=>void):Promise<{local:Map<string,LocalCreation>;sorted:string[]}>{
  const creates=new Set(pending.filter(op=>op.baseRevision==="0").map(op=>op.fileId)),local=new Map<string,LocalCreation>();
  if(!creates.size)return {local,sorted:[]};
  const entries=await catalog.list();check();
  for(const entry of entries)if(creates.has(entry.fileId))local.set(collisionKey(entry.path,configDir),{id:entry.fileId,folder:entry.kind==="folder"});
  if(local.size!==creates.size)throw new Error("Queued initial paths are unavailable");
  return {local,sorted:[...local.keys()].sort()};
}

/** Check queued first-use creations against a stable authenticated inventory. */
type InitialCollision={localFileId:string;revision:RemoteRevision;material:SnapshotMaterial};
async function inventoryInitial(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Transport,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void,target?:{id:string;path:string}):Promise<{collision:InitialCollision|null;cut:string|null}>{
  const {local,sorted}=target?{local:new Map([[collisionKey(target.path,configDir),{id:target.id,folder:false}]]),sorted:[collisionKey(target.path,configDir)]}:await localCreations(pending,catalog,configDir,check);if(!local.size)return {collision:null,cut:null};
  let cut:string|undefined,after:string|undefined,count=0;
  for(;;){
    check();const page=await transport.snapshot(cut,after);check();
    if(cut!==undefined && page.cut!==cut)throw new Error("Initial inventory changed");cut=page.cut;
    if(page.items.length===0){if(page.nextAfter!=="" || (count===0 && page.cut!=="0"))throw new Error("Invalid initial inventory");return {collision:null,cut:page.cut};}
    if(page.items.length!==1 || !validRemoteRevision(page.items[0]) || page.nextAfter!==page.items[0].file_id || BigInt(page.items[0].cursor)>BigInt(page.cut) || (after!==undefined && page.nextAfter<=after))throw new Error("Invalid initial inventory");
    if(++count>10000)throw new Error("Initial inventory exceeds file limit");
    const revision=page.items[0],remote=await inspectSnapshotRevision(vaultId,configDir,keyFor,cursor=>transport.revision(cursor),true,revision);check();
    const existing=conflictingCreation(local,sorted,collisionKey(remote.path,configDir),revision.file_id,"file");
    if(existing)return {collision:{localFileId:existing,revision,material:remote},cut:null};
    after=page.nextAfter;
  }
}

export async function findInitialQueuedCollision(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Transport,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<InitialCollision|null>{
  return (await inventoryInitial(vaultId,configDir,pending,catalog,transport,keyFor,check)).collision;
}
export async function checkInitialQueuedPaths(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Transport,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<string|null>{
  const {collision,cut}=await inventoryInitial(vaultId,configDir,pending,catalog,transport,keyFor,check);
  if(collision)throw new LocalConflict(`La ruta ${collision.material.path} ya existe en el servidor. Se conservó la cola; esta colisión inicial requiere recuperación manual.`);
  return cut;
}
/** Check an authenticated v1 file move or restoration destination. */
export async function checkQueuedTarget(vaultId:string,configDir:string,target:{id:string;path:string},catalog:EncryptedCatalog,transport:Transport,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<string>{
  const {collision,cut}=await inventoryInitial(vaultId,configDir,[],catalog,transport,keyFor,check,target);
  if(collision)throw new LocalConflict(`La ruta ${collision.material.path} entra en conflicto con el destino. Se conservó la cola; requiere recuperación manual.`);
  if(cut===null)throw new Error("Target inventory cut unavailable");
  return cut;
}

/** Version 2 inventory includes folder identities as well as file identities. */
type InitialCollisionV2={localFileId:string;revision:CompatibleRevision;path:string;kind:"file"|"folder"};
async function inventoryInitialV2(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Pick<TransportV2,"snapshot"|"revision">,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void,target?:{id:string;path:string;folder:boolean}):Promise<{collision:InitialCollisionV2|null;cut:string|null}>{
  const {local,sorted}=target?{local:new Map([[collisionKey(target.path,configDir),{id:target.id,folder:target.folder,exclusiveSubtree:target.folder}]]),sorted:[collisionKey(target.path,configDir)]}:await localCreations(pending,catalog,configDir,check);if(!local.size)return {collision:null,cut:null};
  let cut:string|undefined,after:string|undefined,count=0;
  for(;;){
    check();const page=await transport.snapshot(cut,after);check();
    if(cut!==undefined && page.cut!==cut)throw new Error("Initial inventory changed");cut=page.cut;
    if(page.items.length===0){if(page.nextAfter!=="" || (count===0 && page.cut!=="0"))throw new Error("Invalid initial inventory");return {collision:null,cut:page.cut};}
    if(page.items.length!==1 || !validCompatibleRevision(page.items[0]) || page.nextAfter!==page.items[0].file_id || BigInt(page.items[0].cursor)>BigInt(page.cut) || (after!==undefined && page.nextAfter<=after))throw new Error("Invalid initial inventory");
    if(++count>10000)throw new Error("Initial inventory exceeds file limit");
    const revision=page.items[0];let path:string,kind:"file"|"folder";
    const folder=async()=>inspectFolderSnapshot(vaultId,revision as CompatibleFolderRevision,keyFor,cursor=>transport.revision(cursor),()=>{check();return true;},configDir);
    if(revision.protocol_version===2 && revision.payload_format===4){path=(await folder()).path;kind="folder";}
    else if(revision.protocol_version===2){path=(await inspectSnapshotRevision(vaultId,configDir,keyFor,cursor=>transport.revision(cursor),true,revision)).path;kind="file";}
    else{
      try{path=(await inspectSnapshotRevision(vaultId,configDir,keyFor,cursor=>transport.revision(cursor),true,revision)).path;kind="file";}
      catch(fileError){try{path=(await folder()).path;kind="folder";}catch{throw fileError;}}
    }
    check();const existing=conflictingCreation(local,sorted,collisionKey(path,configDir),revision.file_id,kind);
    if(existing)return {collision:{localFileId:existing,revision,path,kind},cut:null};
    after=page.nextAfter;
  }
}
export async function findInitialQueuedCollisionV2(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Pick<TransportV2,"snapshot"|"revision">,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<InitialCollisionV2|null>{
  return (await inventoryInitialV2(vaultId,configDir,pending,catalog,transport,keyFor,check)).collision;
}
export async function checkInitialQueuedPathsV2(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Pick<TransportV2,"snapshot"|"revision">,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<string|null>{
  const {collision,cut}=await inventoryInitialV2(vaultId,configDir,pending,catalog,transport,keyFor,check);
  if(collision)throw new LocalConflict(`La ruta ${collision.path} ya existe en el servidor. Se conservó la cola; esta colisión inicial requiere recuperación manual.`);
  return cut;
}

/** Check an authenticated move or restore destination against the whole cut.
 * A folder destination must also have no unrelated remote descendants. */
export async function checkQueuedTargetV2(vaultId:string,configDir:string,target:{id:string;path:string;folder:boolean},catalog:EncryptedCatalog,transport:Pick<TransportV2,"snapshot"|"revision">,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<string>{
  const {collision,cut}=await inventoryInitialV2(vaultId,configDir,[],catalog,transport,keyFor,check,target);
  if(collision)throw new LocalConflict(`La ruta ${collision.path} entra en conflicto con el destino. Se conservó la cola; requiere recuperación manual.`);
  if(cut===null)throw new Error("Target inventory cut unavailable");
  return cut;
}
