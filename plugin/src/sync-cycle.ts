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
    await this.stages.upload();
    // A conflict must halt before creating new uploads.
    await this.stages.download();
    await this.stages.queueLocal();
    await this.stages.upload();
    // Consume our own acknowledged revisions and any intervening changes.
    await this.stages.download();
  }
}
