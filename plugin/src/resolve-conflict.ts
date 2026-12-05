import { DownloadJournal } from "./download.ts";
import { OperationJournal } from "./queue.ts";
import { EncryptedApplyIntent } from "./apply-intent.ts";
import { decryptMarkdownRevision } from "./apply-revision.ts";
import { collisionKey } from "./paths.ts";
import type { SyncEngineOptions } from "./sync-engine";

/** Explicitly preserve the local text before accepting an authenticated remote edit. */
export async function preserveLocalConflict(options:SyncEngineOptions):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const suffix=options.deviceId.replace(/-/g,"");
  const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`)),revision=incoming.snapshot().inflight;
  if(!revision)throw new Error("No pending remote revision");
  const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
  if((await outgoing.pending()).some(op=>op.fileId===revision.file_id))throw new Error("Local upload must be reconciled first");
  const key=await options.deviceKey(revision.device_id,"content"),payload=await decryptMarkdownRevision(key,options.vaultId,revision);
  const intentKey=await options.deviceKey(options.deviceId,"intent");
  const intent=await new EncryptedApplyIntent(options.storage(`int-${suffix}-${revision.file_id.replace(/-/g,"")}`),intentKey,options.vaultId,revision.file_id,options.configDir).get();
  if(!intent || intent.expected===null || intent.revision!==revision.cursor || intent.baseRevision!==revision.base_revision || intent.path!==payload.path || intent.desired!==payload.content)throw new Error("No supported authenticated conflict");
  check();const local=await options.source.readText(intent.path);check();
  if(local===intent.expected || local===intent.desired)throw new Error("No local conflict to preserve");
  const copy=`jasync-conflict-${crypto.randomUUID()}.md`,keyPath=collisionKey(copy,options.configDir);
  if(options.vault.allPaths().some(path=>{try{return collisionKey(path,options.configDir)===keyPath;}catch{return false;}}))throw new Error("Conflict copy destination exists");
  await options.vault.createText(copy,local);check();
  if(await options.source.readText(copy)!==local)throw new Error("Conflict copy verification failed");
  check();await options.vault.processText(intent.path,current=>{
    check();if(current!==local)throw new Error("Local file changed during conflict preservation");return intent.desired;
  });
  return copy;
}
