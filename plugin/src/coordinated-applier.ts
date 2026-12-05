import type { OperationJournal } from "./queue";
import type { RemoteRevision } from "./transport";
import type { RevisionApplier } from "./download";

/** Caller must serialize local enqueue and remote application per vault. */
export class CoordinatedApplier implements RevisionApplier {
  private readonly inner:RevisionApplier;private readonly journal:OperationJournal;
  constructor(inner:RevisionApplier,journal:OperationJournal){this.inner=inner;this.journal=journal;}
  async apply(revision:RemoteRevision):Promise<void>{
    if((await this.journal.pending()).some(item=>item.fileId===revision.file_id))throw new Error("Local operation conflicts with remote revision");
    await this.inner.apply(revision);
    await this.journal.advanceBase(revision.file_id,revision.cursor);
  }
}
