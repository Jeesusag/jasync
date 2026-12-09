import { verifyReviewRevision } from "./download.ts";
import { checkSnapshotCheckpoint,checkSnapshotCheckpointV2,snapshotPending,snapshotPendingV2,verifySnapshotCut } from "./snapshot-bootstrap.ts";
import type { DownloadJournal } from "./download";
import type { SyncEngineOptions } from "./sync-engine";
import type { CompatibleRevision } from "./transport-v2";
import type { AtomicStorage } from "./queue";

export async function verifyReviewCheckpoints<T extends CompatibleRevision>(download:DownloadJournal<T>,source:{revision(cursor:string):Promise<T>;verifyRevision?(revision:T):Promise<void>},snapshot:AtomicStorage,allowV2:boolean):Promise<void>{
  const raw=await snapshot.read();
  if(allowV2)checkSnapshotCheckpointV2(raw,download.snapshot().cursor,false,download.confirmedAnchor());
  else checkSnapshotCheckpoint(raw,download.snapshot().cursor,false,download.confirmedAnchor());
  if(allowV2?snapshotPendingV2(raw):snapshotPending(raw))throw new Error("Snapshot must be recovered before manual review");
  await verifySnapshotCut(raw,source,allowV2);
  await verifyReviewRevision(download,source);
}

/** Manual changes must observe the same checkpoints as synchronization. */
export async function verifyManualHistory(options:SyncEngineOptions,download:DownloadJournal):Promise<void>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};
  check();const suffix=options.deviceId.replace(/-/g,"");
  await verifyReviewCheckpoints(download,options.transport,options.storage(`snap-${suffix}`),false);check();
}
