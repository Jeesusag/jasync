import { DownloadJournal } from "./download.ts";
import { OperationJournal } from "./queue.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { OutgoingIndexer } from "./outgoing-indexer.ts";
import { ObservedPathJournal } from "./observed-path-journal.ts";
import { LockedPathGuard } from "./locked-path-guard.ts";
import { preserveOperation } from "./preserved-operation.ts";
import { migrateLegacyOperation } from "./legacy-migration.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";
import type { AtomicStorage } from "./queue";
import type { SyncV2Options } from "./sync-engine-v2";

/** Explicit file-only migration. The owner must serialize all vault work and
 * journal instances, and must have completed the version 2 server transition. */
export async function migrateLegacyFileV2(options:SyncV2Options,operationId:string):Promise<"migrated"|"committed">{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{return await runLegacyMigration(options,operationId);}finally{release();}
}
async function runLegacyMigration(options:SyncV2Options,operationId:string):Promise<"migrated"|"committed">{
  const {vaultId,deviceId,configDir,transport}=options,check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  const storage=(name:string):AtomicStorage=>{const raw=options.storage(name);return {read:async()=>{check();const value=await raw.read();check();return value;},replace:async value=>{check();await raw.replace(value);check();}};};
  check();await transport.requireSyncCapabilities();check();
  const suffix=deviceId.replace(/-/g,""),incoming=storage(`in-${suffix}`);
  const download=await DownloadJournal.loadExistingV2(incoming),journal=await OperationJournal.load(storage(`out-${suffix}`));
  const [contentKey,indexKey,intentKey,catalogKey]=await Promise.all((["content","index","intent","catalog"] as const).map(p=>options.deviceKey(deviceId,p)));check();
  const guard=async()=>{
    const locked=await new LockedPathGuard(storage(`locked-${suffix}`)).snapshot();
    const observed=await new ObservedPathJournal(storage(`observed-${suffix}`),intentKey,vaultId,deviceId).snapshot();check();
    if(locked.dirty || observed.overflowed || observed.events.length || options.deferredPaths?.length)throw new Error("Observed path changes require reconciliation before migration");
  };
  const catalog=new EncryptedCatalog(storage(`cat-${suffix}`),catalogKey,vaultId,deviceId,configDir,true);
  const indexFor=async(id:string)=>new EncryptedIndex(storage(`idx-${suffix}-${id.replace(/-/g,"")}`),indexKey,vaultId,id,configDir);
  const committer=new OutgoingIndexer(vaultId,deviceId,contentKey,indexFor,catalog,configDir);
  return migrateLegacyOperation({journal,download,snapshot:storage(`snap-${suffix}`),source:transport,committer,guard,key:contentKey,vaultId,deviceId,operationId,isActive:options.isActive,archive:async op=>{
    let base=op.baseRevision==="0"?undefined:await (await indexFor(op.fileId)).get();check();
    // The commit may have updated the live index before queue confirmation
    // failed. Only reuse a previously archived, authenticated base; never
    // infer the old base from a newer index or from the server.
    if(op.baseRevision!=="0" && (!base || base.revision!==op.baseRevision)){
      const name=`base-${suffix}-${op.operationId.replace(/-/g,"")}`;
      base=await new EncryptedIndex(storage(name),indexKey,vaultId,op.fileId,configDir).get();check();
    }
    if(op.baseRevision!=="0" && (!base || base.revision!==op.baseRevision))throw new Error("Authenticated migration base unavailable");
    await preserveOperation({...options,storage},op,base??undefined);check();
  }});
}
