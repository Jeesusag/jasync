import { DownloadJournal,revisionAnchor } from "./download.ts";
import { EncryptedCatalog } from "./catalog.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import type { AtomicStorage } from "./queue";
import type { CompatibleRevision } from "./transport-v2";
import type { SnapshotMaterial } from "./snapshot-applier";

/** Recognize only a completed local synthetic probe with matching durable,
 * authenticated metadata and the exact downloaded encrypted revision. */
export async function recognizeSyntheticProbe(args:{vaultId:string;deviceId:string;configDir:string;indexKey:CryptoKey;catalogKey:CryptoKey;storage(name:string):AtomicStorage;check():void},revision:CompatibleRevision,material:SnapshotMaterial):Promise<boolean>{
  if(revision.protocol_version!==1 || revision.device_id!==args.deviceId || revision.base_revision!=="0" || revision.kind!=="put" || material.deleted || material.format!=="markdown" || material.path!==`jasync-test-${revision.file_id}.md` || material.content!=="Nota sintética de prueba de Jasync.\n")return false;
  const suffix=args.deviceId.replace(/-/g,"");args.check();
  const journal=await DownloadJournal.load(args.storage(`syn-in-${suffix}`)),state=journal.snapshot(),anchor=journal.confirmedAnchor();args.check();
  if(state.inflight || state.cursor!==revision.cursor || !anchor || anchor.digest!==await revisionAnchor(revision))return false;
  const catalog=new EncryptedCatalog(args.storage(`syn-cat-${suffix}`),args.catalogKey,args.vaultId,args.deviceId,args.configDir);
  const entries=await catalog.list();args.check();
  if(!entries.some(entry=>entry.fileId===revision.file_id && entry.path===material.path && !entry.kind))return false;
  const index=new EncryptedIndex(args.storage(`syn-idx-${suffix}-${revision.file_id.replace(/-/g,"")}`),args.indexKey,args.vaultId,revision.file_id,args.configDir);
  const entry=await index.get();args.check();
  return !!entry && !entry.deleted && entry.revision===revision.cursor && entry.path===material.path && entry.content===material.content;
}
