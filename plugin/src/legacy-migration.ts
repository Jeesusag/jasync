import { CancellationConflictError } from "./transport.ts";
import { findCommittedLegacy } from "./legacy-committed.ts";
import { inspectPendingPayload,pendingOperationVersion } from "./pending-operation-version.ts";
import { sealPendingEnvelope } from "./pending-envelope.ts";
import { recoverCancellation } from "./cancellation-recovery.ts";
import { claimOperationJournal } from "./operation-journal-lease.ts";
import { verifyReviewCheckpoints } from "./review-history.ts";
import { assertRemoteCutNotBehind } from "./download.ts";
import type { AtomicStorage,OperationJournal,PendingOperation } from "./queue";
import type { DownloadJournal } from "./download";
import type { CompatibleRevision } from "./transport-v2";
import type { UploadCommitter } from "./upload";

/** Explicit experimental transition. The owner serializes vault activity and
 * archive must durably preserve and verify the original ciphertext and any
 * base needed to recover it. This function never removes local vault files. */
export async function migrateLegacyOperation(args:{journal:OperationJournal;download:DownloadJournal<CompatibleRevision>;snapshot:AtomicStorage;source:{requireSyncCapabilities():Promise<void>;vaultCursor():Promise<string>;cancelOperation(id:string):Promise<void>;history(fileId:string,before?:string):Promise<CompatibleRevision[]>;revision(cursor:string):Promise<CompatibleRevision>;verifyRevision?(revision:CompatibleRevision):Promise<void>};committer:UploadCommitter;archive(op:PendingOperation):Promise<void>;guard():Promise<void>;key:CryptoKey;vaultId:string;deviceId:string;operationId:string;isActive():boolean}):Promise<"migrated"|"committed">{
  const check=()=>{if(!args.isActive())throw new Error("Sync session closed");};
  const release=claimOperationJournal(args.journal,"Operation journal already in use");
  try{
    check();await args.source.requireSyncCapabilities();check();await args.guard();check();
    const pending=(await args.journal.pending()).find(op=>op.operationId===args.operationId);
    if(!pending || pending.protocolVersion!==1)throw new Error("Legacy migration unavailable");
    const checkCut=async()=>{await verifyReviewCheckpoints(args.download,args.source,args.snapshot,true);check();const cut=await args.source.vaultCursor();check();assertRemoteCutNotBehind(args.download,cut);if(BigInt(cut)<BigInt(pending.baseRevision))throw new Error("Server cursor is behind the queued operation base; recovery required");};
    await checkCut();
    if(await pendingOperationVersion(args.key,args.vaultId,pending)===4)throw new Error("Legacy folder migration requires separate recovery");
    if(!args.committer.prepare)throw new Error("Operation validation unavailable");
    await args.committer.prepare(pending);check();
    await args.archive(pending);check();await args.guard();check();await checkCut();
    await args.journal.beginMigration(pending.operationId);check();
    try{await recoverCancellation(args.journal,args.source,check);}
    catch(error){
      if(!(error instanceof CancellationConflictError))throw error;
      if((await args.journal.cancellation())?.confirmed)throw new Error("Confirmed cancellation conflicts with server history");
      const cursor=await findCommittedLegacy(pending,args.deviceId,args.source,check);check();await checkCut();
      await args.guard();check();await args.committer.commit(pending,cursor);check();await args.guard();check();
      await args.journal.confirmCommittedCancellation(pending.operationId,pending.fileId,cursor);check();
      return "committed";
    }
    // Copy before leaving inspectPendingPayload: it clears its plaintext buffer.
    const payload=await inspectPendingPayload(args.key,args.vaultId,pending,(format,plain)=>({format,plain:plain.slice()}));
    try{
      const replacement=await sealPendingEnvelope(args.key,{vaultId:args.vaultId,fileId:pending.fileId,operationId:crypto.randomUUID(),baseRevision:pending.baseRevision,kind:pending.kind},payload.plain,{deviceId:args.deviceId,payloadFormat:payload.format});check();
      if(replacement.protocolVersion!==2)throw new Error("Version 2 replacement unavailable");
      await args.guard();check();await args.committer.prepare(replacement);check();await args.guard();check();await checkCut();
      await args.journal.replaceMigrated(pending.operationId,replacement);check();
      return "migrated";
    }finally{payload.plain.fill(0);}
  }finally{release();}
}
