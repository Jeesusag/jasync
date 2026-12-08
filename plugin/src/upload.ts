import type { PendingOperation } from "./queue";

export interface UploadJournal {
  pending(): Promise<PendingOperation[]>;
  pendingForUpload(): Promise<PendingOperation[]>;
  confirm(operationId: string, revision: string): Promise<void>;
}
export interface Submitter { submit(operation: PendingOperation): Promise<string> }
export interface UploadCommitter { prepare?(operation:PendingOperation):Promise<void>; commit(operation:PendingOperation,revision:string):Promise<void> }
export type UploadResult = {sent: number; remaining: number};

/**
 * Experimental upload loop. Never clears an operation before a durable ACK.
 * This does not implement scanning, remote application or conflict resolution.
 */
export class Uploader {
  private active: Promise<UploadResult> | null = null;
  private readonly journal: UploadJournal;
  private readonly transport: Submitter;
  private readonly committer:UploadCommitter|null;
  constructor(journal: UploadJournal, transport: Submitter,committer:UploadCommitter|null=null) { this.journal = journal; this.transport = transport;this.committer=committer; }

  flush(limit = 100): Promise<UploadResult> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return Promise.reject(new Error("Invalid upload limit"));
    if (this.active) return this.active;
    const current = this.run(limit);
    this.active = current;
    void current.then(() => { if (this.active === current) this.active = null; }, () => { if (this.active === current) this.active = null; });
    return current;
  }

  private async run(limit: number): Promise<UploadResult> {
    let sent = 0;
    while (sent < limit) {
      const operation = (await this.journal.pendingForUpload())[0];
      if (!operation) return {sent, remaining: 0};
      // Fail closed on network errors, HTTP 409, malformed ACK, or disk errors.
      // On a lost ACK the journal retains exactly the same operation bytes.
      if(this.committer?.prepare)await this.committer.prepare(operation);
      const revision = await this.transport.submit(operation);
      if(this.committer)await this.committer.commit(operation,revision);
      await this.journal.confirm(operation.operationId, revision);
      sent++;
    }
    return {sent, remaining: (await this.journal.pending()).length};
  }
}
