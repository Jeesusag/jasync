import type { OperationJournal } from "./queue";
import type { RemoteRevision } from "./transport";
import type { CompatibleRevision } from "./transport-v2";
import type { RevisionApplier } from "./download";
import type { UploadCommitter } from "./upload";
import { claimOperationJournal } from "./operation-journal-lease.ts";

export class PendingRevisionConflict extends Error {
  constructor(){super("Local operation conflicts with remote revision");this.name="PendingRevisionConflict";}
}

/** Caller must serialize local enqueue and remote application per vault. */
export class CoordinatedApplier<T extends CompatibleRevision=RemoteRevision> implements RevisionApplier<T> {
  private readonly inner:RevisionApplier<T>;private readonly journal:OperationJournal;
  private readonly committer:UploadCommitter|null;private readonly deviceId:string|null;
  constructor(inner:RevisionApplier<T>,journal:OperationJournal,committer:UploadCommitter|null=null,deviceId:string|null=null){this.inner=inner;this.journal=journal;this.committer=committer;this.deviceId=deviceId;}
  async apply(input:T):Promise<void>{
    const revision={...input};
    const release=claimOperationJournal(this.journal,"Operation journal already in use");
    try{
      const checkCancellation=async()=>{if(await this.journal.cancellation())throw new Error("Cancellation recovery required before applying revisions");};
      await checkCancellation();
      const pending=(await this.journal.pending()).find(item=>item.fileId===revision.file_id);
      if(pending){
        // Older history is already represented by the local base; it must not
        // discard or advance a pending operation.
        if(BigInt(revision.cursor)<=BigInt(pending.baseRevision)){await this.inner.apply({...revision});await checkCancellation();return;}
        const same=revision.device_id===this.deviceId && revision.operation_id===pending.operationId && revision.base_revision===pending.baseRevision && revision.kind===pending.kind && revision.protocol_version===pending.protocolVersion && (revision.protocol_version===1 || (pending.protocolVersion===2 && revision.payload_format===pending.payloadFormat)) && revision.nonce===pending.nonce && revision.ciphertext===pending.ciphertext;
        if(!same || !this.committer)throw new PendingRevisionConflict();
        // This is our own durable server revision after a lost ACK. Authenticate
        // and persist the base before clearing the local operation.
        await this.committer.commit(pending,revision.cursor);
        await checkCancellation();
        await this.journal.confirm(pending.operationId,revision.cursor);
      }
      await this.inner.apply({...revision});
      await checkCancellation();
      await this.journal.advanceBase(revision.file_id,revision.cursor);
    }finally{release();}
  }
}
