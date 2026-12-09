import { DownloadJournal } from "./download.ts";
import { OperationJournal } from "./queue.ts";
import { verifyManualHistory } from "./review-history.ts";
import { copyAuthenticatedRevision } from "./snapshot-review.ts";
import { claimVaultOperation } from "./vault-operation-lease.ts";
import type { SyncEngineOptions } from "./sync-engine";

/** Export only a staged creation; never confirm its cursor or modify its queue. */
export async function preserveNonportableRemote(options:SyncEngineOptions):Promise<{path:string;copy:string}>{
  const release=claimVaultOperation(options.vaultId,options.deviceId);
  try{
    const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
    const suffix=options.deviceId.replace(/-/g,""),download=await DownloadJournal.load(options.storage(`in-${suffix}`));
    const revision=download.snapshot().inflight;
    if(!revision || revision.base_revision!=="0" || revision.kind!=="put")throw new Error("No pending remote creation");
    await verifyManualHistory(options,download);check();
    const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
    if(await outgoing.cancellation() || (await outgoing.pending()).some(op=>op.fileId===revision.file_id))throw new Error("Local operation requires separate review");
    const result=await copyAuthenticatedRevision(options,revision,"remote",true);check();
    await verifyManualHistory(options,download);check();
    return {path:result.path,copy:result.copy};
  }finally{release();}
}
