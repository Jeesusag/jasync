import { DownloadJournal,revisionAnchor } from "./download.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import type { AtomicStorage } from "./queue";
import type { CompatibleRevision } from "./transport-v2";
import { inspectSnapshotRevision, type SnapshotMaterial } from "./snapshot-applier.ts";

/** Recognize only a completed local synthetic probe with matching durable,
 * authenticated metadata and the exact downloaded encrypted revision. */
type ProbeContext={vaultId:string;deviceId:string;configDir:string;indexKey:CryptoKey;catalogKey:CryptoKey;storage(name:string):AtomicStorage;check():void};
async function recognize(args:ProbeContext,revision:CompatibleRevision,material:SnapshotMaterial,latestOnly:boolean):Promise<boolean>{
  if(revision.protocol_version!==1 || revision.device_id!==args.deviceId || revision.base_revision!=="0" || revision.kind!=="put" || material.deleted || material.format!=="markdown" || material.path!==`jasync-test-${revision.file_id}.md` || material.content!=="Nota sintética de prueba de Jasync.\n")return false;
  const suffix=args.deviceId.replace(/-/g,"");args.check();
  const journal=await DownloadJournal.load(args.storage(`syn-in-${suffix}`)),state=journal.snapshot(),anchor=journal.confirmedAnchor();args.check();
  const digest=await revisionAnchor(revision);args.check();
  const latest=!state.inflight && state.cursor===revision.cursor && anchor?.digest===digest;
  if(!latest){
    if(latestOnly)return false;
    const proof=new EncryptedIndex(args.storage(`syn-proof-${suffix}-${revision.file_id.replace(/-/g,"")}`),args.indexKey,args.vaultId,revision.file_id,args.configDir);
    const saved=await proof.get();args.check();
    if(!saved || saved.deleted || saved.revision!==revision.cursor || saved.path!==material.path || saved.content!==digest)return false;
  }
  const catalog=new EncryptedCatalog(args.storage(`syn-cat-${suffix}`),args.catalogKey,args.vaultId,args.deviceId,args.configDir);
  const entries=await catalog.list();args.check();
  if(!entries.some(entry=>entry.fileId===revision.file_id && entry.path===material.path && !entry.kind))return false;
  const index=new EncryptedIndex(args.storage(`syn-idx-${suffix}-${revision.file_id.replace(/-/g,"")}`),args.indexKey,args.vaultId,revision.file_id,args.configDir);
  const entry=await index.get();args.check();
  return !!entry && !entry.deleted && entry.revision===revision.cursor && entry.path===material.path && entry.content===material.content;
}

export async function recognizeSyntheticProbe(args:ProbeContext,revision:CompatibleRevision,material:SnapshotMaterial):Promise<boolean>{
  return recognize(args,revision,material,false);
}

/** Record a separate authenticated anchor while this revision is still the
 * last confirmed probe download. Existing probes remain readable via the
 * journal anchor even when no separate proof has been written. */
export async function recordSyntheticProbeProof(args:ProbeContext,revision:CompatibleRevision,material:SnapshotMaterial):Promise<void>{
  if(!await recognize(args,revision,material,true))throw new Error("Synthetic probe evidence does not match confirmed download");
  const suffix=args.deviceId.replace(/-/g,"");
  const proof=new EncryptedIndex(args.storage(`syn-proof-${suffix}-${revision.file_id.replace(/-/g,"")}`),args.indexKey,args.vaultId,revision.file_id,args.configDir);
  const digest=await revisionAnchor(revision),existing=await proof.get();args.check();
  if(existing){
    if(existing.deleted || existing.revision!==revision.cursor || existing.path!==material.path || existing.content!==digest)throw new Error("Synthetic probe proof differs");
    return;
  }
  await proof.put({fileId:revision.file_id,revision:revision.cursor,path:material.path,content:digest},null);args.check();
}

/** Preserve the previous probe before a new download can advance its anchor. */
export async function recoverLatestSyntheticProbeProof(args:ProbeContext,readRevision:(cursor:string)=>Promise<CompatibleRevision>,keyFor:(deviceId:string)=>Promise<CryptoKey>):Promise<void>{
  const journal=await DownloadJournal.load(args.storage(`syn-in-${args.deviceId.replace(/-/g,"")}`)),state=journal.snapshot();args.check();
  if(state.inflight)throw new Error("Previous synthetic download requires review");
  if(state.cursor==="0")return;
  const revision=await readRevision(state.cursor);args.check();
  if(revision.cursor!==state.cursor || revision.device_id!==args.deviceId || revision.protocol_version!==1 || revision.base_revision!=="0" || revision.kind!=="put")throw new Error("Previous synthetic revision requires review");
  const material=await inspectSnapshotRevision(args.vaultId,args.configDir,keyFor,readRevision,false,revision);args.check();
  await recordSyntheticProbeProof(args,revision,material);
}
