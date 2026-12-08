import type { DownloadJournal } from "./download";
import type { OperationJournal } from "./queue";
import type { FolderRevisionApplier } from "./folder-revision-applier";
import { assertPendingPathsDisjoint } from "./folder-pending-paths.ts";

/** Complete an explicitly reviewed, already staged empty-folder revision.
 * The caller must serialize all vault activity, including other journal
 * instances. This is experimental and does not negotiate compatibility. */
export async function applyPendingFolderReview(download:DownloadJournal,outgoing:OperationJournal,applier:FolderRevisionApplier,approvedProof:string,isActive:()=>boolean,pendingPathOptions?:Parameters<typeof assertPendingPathsDisjoint>[0]):Promise<void>{
  const check=()=>{if(!isActive())throw new Error("Sync session closed");};check();download.claim();
  try{
    const revision=download.snapshot().inflight;if(!revision)throw new Error("Pending folder revision unavailable");
    const cancellation=await outgoing.cancellation(),pending=await outgoing.pending();check();
    if(cancellation)throw new Error("Cancellation recovery required");
    if(pending.some(item=>item.fileId===revision.file_id))throw new Error("Local operation conflicts with folder revision");
    if(pending.length){
      if(!pendingPathOptions)throw new Error("Pending local operations require reconciliation before folder review");
      await assertPendingPathsDisjoint(pendingPathOptions,revision,pending);check();
    }
    const base=await outgoing.confirmedBase(revision.file_id);check();
    if(base!==revision.base_revision && base!==revision.cursor)throw new Error("Folder journal base differs");
    await applier.applyReviewed(revision,approvedProof);check();
    // The outgoing base is replayable; the download cursor advances last.
    await outgoing.advanceBase(revision.file_id,revision.cursor);check();
    await download.commit(revision.cursor);check();
  }finally{download.release();}
}
