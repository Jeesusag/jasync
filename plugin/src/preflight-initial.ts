import { collisionKey } from "./paths.ts";
import { inspectSnapshotRevision } from "./snapshot-applier.ts";
import type { SnapshotMaterial } from "./snapshot-applier";
import { LocalConflict } from "./apply-markdown.ts";
import { validRemoteRevision } from "./transport.ts";
import type { PendingOperation } from "./queue";
import type { EncryptedCatalog } from "./catalog";
import type { Transport,RemoteRevision } from "./transport";

/** Check queued first-use creations against a stable authenticated inventory. */
export async function findInitialQueuedCollision(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Transport,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<{localFileId:string;revision:RemoteRevision;material:SnapshotMaterial}|null>{
  const creates=new Set(pending.filter(op=>op.baseRevision==="0").map(op=>op.fileId));if(!creates.size)return null;
  const local=new Map<string,string>();
  for(const entry of await catalog.list())if(creates.has(entry.fileId))local.set(collisionKey(entry.path,configDir),entry.fileId);
  if(local.size!==creates.size)throw new Error("Queued initial paths are unavailable");
  let cut:string|undefined,after:string|undefined,count=0;
  for(;;){
    check();const page=await transport.snapshot(cut,after);check();
    if(cut!==undefined && page.cut!==cut)throw new Error("Initial inventory changed");cut=page.cut;
    if(page.items.length===0){if(page.nextAfter!=="" || (count===0 && page.cut!=="0"))throw new Error("Invalid initial inventory");return null;}
    if(page.items.length!==1 || !validRemoteRevision(page.items[0]) || page.nextAfter!==page.items[0].file_id || BigInt(page.items[0].cursor)>BigInt(page.cut) || (after!==undefined && page.nextAfter<=after))throw new Error("Invalid initial inventory");
    if(++count>10000)throw new Error("Initial inventory exceeds file limit");
    const revision=page.items[0],remote=await inspectSnapshotRevision(vaultId,configDir,keyFor,cursor=>transport.revision(cursor),true,revision);check();
    const existing=local.get(collisionKey(remote.path,configDir));
    if(existing && existing!==revision.file_id)return {localFileId:existing,revision,material:remote};
    after=page.nextAfter;
  }
}

export async function checkInitialQueuedPaths(vaultId:string,configDir:string,pending:PendingOperation[],catalog:EncryptedCatalog,transport:Transport,keyFor:(id:string)=>Promise<CryptoKey>,check:()=>void):Promise<void>{
  const collision=await findInitialQueuedCollision(vaultId,configDir,pending,catalog,transport,keyFor,check);
  if(collision)throw new LocalConflict(`La ruta ${collision.material.path} ya existe en el servidor. Se conservó la cola; esta colisión inicial requiere recuperación manual.`);
}
