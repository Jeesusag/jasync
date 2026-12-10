import { OfflineStagingError,retryableSyncError } from "./retry.ts";
import { RevisionConflictError } from "./transport.ts";

/** Serializes all mutations belonging to one vault during an explicit sync cycle. */
export interface SyncStages {
  download():Promise<void>;
  queueLocal():Promise<void>;
  upload():Promise<void>;
}

export class SyncCycle {
  private active:Promise<void>|null=null;
  private readonly stages:SyncStages;
  constructor(stages:SyncStages){this.stages=stages;}

  run():Promise<void>{
    if(this.active)return this.active;
    const task=this.execute();this.active=task;
    void task.then(()=>{if(this.active===task)this.active=null;},()=>{if(this.active===task)this.active=null;});
    return task;
  }

  private async execute():Promise<void>{
    // Retry previously persisted work first, including an acknowledgement lost
    // after the server committed. The server rejects stale bases.
    try{
      await this.uploadOrStageConflict();
      // A conflict must halt before creating new uploads.
      await this.stages.download();
    }catch(error){
      // Preserve new work locally while the service is temporarily unavailable.
      // Conflict and data errors never trigger this path.
      if(retryableSyncError(error)){
        try{await this.stages.queueLocal();}catch(localError){throw new OfflineStagingError(error,localError);}
      }
      throw error;
    }
    await this.stages.queueLocal();
    await this.uploadOrStageConflict();
    // Consume our own acknowledged revisions and any intervening changes.
    await this.stages.download();
  }

  private async uploadOrStageConflict():Promise<void>{
    try{await this.stages.upload();}
    catch(error){
      // Keep the operation and stage its conflicting server revision.
      if(error instanceof RevisionConflictError)await this.stages.download();
      throw error;
    }
  }
}
