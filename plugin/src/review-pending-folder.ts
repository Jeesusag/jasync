import { verifyReviewCheckpoints } from "./review-history.ts";
import type { DownloadJournal } from "./download";
import type { OperationJournal } from "./queue";
import type { FolderRevisionApplier } from "./folder-revision-applier";
import { assertObservedPathsDisjoint,assertPendingPathsDisjoint } from "./folder-pending-paths.ts";
import type { ObservedPathJournal } from "./observed-path-journal";
import type { LockedPathGuard } from "./locked-path-guard";
import type { CompatibleRevision } from "./transport-v2";
import type { CompatibleFolderRevision } from "./folder-operation";
import type { AtomicStorage } from "./queue";

/** Complete an explicitly reviewed, already staged empty-folder revision.
 * The caller must serialize all vault activity, including other journal
 * instances. This is experimental and does not negotiate compatibility. */
export async function applyPendingFolderReview(download:DownloadJournal<CompatibleRevision>,outgoing:OperationJournal,applier:FolderRevisionApplier,approvedProof:string,isActive:()=>boolean,pathState:{observed:ObservedPathJournal;locked:LockedPathGuard},source:{revision(cursor:string):Promise<CompatibleRevision>;verifyRevision?(revision:CompatibleRevision):Promise<void>},snapshot:AtomicStorage,pendingPathOptions?:Parameters<typeof assertPendingPathsDisjoint>[0]):Promise<void>{
  const check=()=>{if(!isActive())throw new Error("Sync session closed");};check();download.claim();
  try{
    const staged=download.snapshot().inflight;if(!staged || (staged.protocol_version===2 && staged.payload_format!==4))throw new Error("Pending folder revision unavailable");
    const verify=async()=>{await verifyReviewCheckpoints(download,source,snapshot,download.protocolVersion()===2);check();};
    await verify();
    const revision=staged as CompatibleFolderRevision;
    const checkPaths=async()=>{
      const locked=await pathState.locked.snapshot(),observed=await pathState.observed.snapshot();check();
      if(locked.dirty || observed.overflowed)throw new Error("Observed path changes require reconciliation before folder review");
      if(observed.events.length){
        if(!pendingPathOptions)throw new Error("Observed path changes require reconciliation before folder review");
        await assertObservedPathsDisjoint(pendingPathOptions,revision,observed.events.map(entry=>entry.event));check();
      }
    };
    await checkPaths();
    const checkOutgoing=async()=>{
      const cancellation=await outgoing.cancellation(),pending=await outgoing.pending();check();
      if(cancellation)throw new Error("Cancellation recovery required");
      if(pending.some(item=>item.fileId===revision.file_id))throw new Error("Local operation conflicts with folder revision");
      if(pending.length){
        if(!pendingPathOptions)throw new Error("Pending local operations require reconciliation before folder review");
        await assertPendingPathsDisjoint(pendingPathOptions,revision,pending);check();
      }
      const base=await outgoing.confirmedBase(revision.file_id);check();
      if(base!==revision.base_revision && base!==revision.cursor)throw new Error("Folder journal base differs");
    };
    await checkOutgoing();
    await verify();await applier.applyReviewed(revision,approvedProof);check();await checkPaths();
    // Application can take time or partially succeed. Never confirm the
    // cursor if the server changed meanwhile; replay remains possible.
    await verify();await checkOutgoing();
    // The outgoing base is replayable; the download cursor advances last.
    await outgoing.advanceBase(revision.file_id,revision.cursor);check();
    await download.commit(revision.cursor);check();
  }finally{download.release();}
}
