import type { ObservedPathJournal } from "./observed-path-journal";
import type { ObservedPathEvent,ObservedPathResult } from "./observed-path-buffer";

/** One worker owns processing for one device. Appends may continue while an
 * event is processed; the durable head is removed only after the operation
 * has been recorded or the source was verified to be untracked. */
export class ObservedPathWorker{
  private active:Promise<ObservedPathResult|null>|null=null;
  constructor(privateJournal:ObservedPathJournal,privateAction:(event:ObservedPathEvent)=>Promise<ObservedPathResult>,privateGuard:()=>()=>void=()=>()=>{}){
    this.journal=privateJournal;this.action=privateAction;this.guard=privateGuard;
  }
  private readonly journal:ObservedPathJournal;
  private readonly action:(event:ObservedPathEvent)=>Promise<ObservedPathResult>;
  private readonly guard:()=>()=>void;
  record(event:ObservedPathEvent):Promise<boolean>{return this.journal.append(event);}
  snapshot(){return this.journal.snapshot();}
  process():Promise<ObservedPathResult|null>{
    if(this.active)return this.active;
    const task=this.processOne();this.active=task;
    void task.then(()=>{if(this.active===task)this.active=null;},()=>{if(this.active===task)this.active=null;});
    return task;
  }
  private async processOne():Promise<ObservedPathResult|null>{
    const check=this.guard();check();
    const state=await this.journal.snapshot();
    check();
    if(state.overflowed)throw new Error("Observed path overflow requires manual recovery");
    const head=state.events[0];if(!head)return null;
    const result=await this.action({...head.event});
    check();
    if(result==="recorded" || result==="untracked")await this.journal.removeHead(head.id,check);
    else if(result==="deferred")await this.journal.markDeferred(head.id,check);
    else if(result!=="review")throw new Error("Invalid observed path result");
    return result;
  }
}
