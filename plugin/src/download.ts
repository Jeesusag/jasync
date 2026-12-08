import type { AtomicStorage } from "./queue";
import type { RemoteRevision } from "./transport";
import { validRemoteRevision } from "./transport.ts";
import { validCompatibleRevision } from "./transport-v2.ts";
import type { CompatibleRevision } from "./transport-v2";
import { parseUniqueJson } from "./unique-json.ts";

type DownloadState<T extends CompatibleRevision> = {version: 1; cursor: string; inflight: T | null};
const integer=/^(0|[1-9][0-9]{0,18})$/;
function validCursor(value: unknown): value is string { return typeof value === "string" && integer.test(value) && BigInt(value)<=9223372036854775807n; }
function validRevision(value: unknown, after: string, allowV2:boolean): value is CompatibleRevision {
  if(allowV2?!validCompatibleRevision(value):!validRemoteRevision(value))return false;
  return BigInt((value as CompatibleRevision).cursor)===BigInt(after)+1n;
}
function parse(raw:string|null,allowV2:boolean): {state:DownloadState<CompatibleRevision>;v2:boolean} {
  if(raw===null) return {state:{version:1,cursor:"0",inflight:null},v2:false};
  const value:unknown=parseUniqueJson(raw);
  if(!value || typeof value!=="object" || Array.isArray(value)) throw new Error("Invalid download journal");
  const state=value as Record<string,unknown>;
  const legacy=Object.keys(state).sort().join(",")==="cursor,inflight,version" && state.version===1;
  const current=allowV2 && Object.keys(state).sort().join(",")==="cursor,inflight,protocol,version" && state.version===2 && state.protocol===2;
  if((!legacy && !current) || !validCursor(state.cursor) || (state.inflight!==null && !validRevision(state.inflight,state.cursor,current))) throw new Error("Invalid download journal");
  return {state:{version:1,cursor:state.cursor,inflight:state.inflight as CompatibleRevision|null},v2:current};
}

/** Writes only opaque encrypted payloads. Storage must provide durable replacement. */
export class DownloadJournal<T extends CompatibleRevision=RemoteRevision> {
  private readonly storage: AtomicStorage;
  private state: DownloadState<T>;
  private readonly allowV2:boolean;
  private poisoned=false;
  private claimed=false;
  private constructor(storage:AtomicStorage,state:DownloadState<T>,allowV2:boolean){this.storage=storage;this.state=state;this.allowV2=allowV2;}
  static async load(storage:AtomicStorage):Promise<DownloadJournal>{return new DownloadJournal(storage,parse(await storage.read(),false).state as DownloadState<RemoteRevision>,false);}
  /** Call only after the caller verifies the server's irreversible v2 fence. */
  static async loadV2(storage:AtomicStorage):Promise<DownloadJournal<CompatibleRevision>>{
    const {state,v2}=parse(await storage.read(),true);
    if(!v2)await storage.replace(JSON.stringify({...state,version:2,protocol:2}));
    return new DownloadJournal(storage,state,true);
  }
  protocolVersion():1|2{return this.allowV2?2:1;}
  snapshot():DownloadState<T> { if(this.poisoned) throw new Error("Download journal must be reloaded"); return {version:1,cursor:this.state.cursor,inflight:this.state.inflight ? {...this.state.inflight} : null}; }
  claim():void { if(this.claimed)throw new Error("Download journal already in use"); this.claimed=true; }
  release():void { this.claimed=false; }
  private async persist(next:DownloadState<T>):Promise<void>{
    if(this.poisoned)throw new Error("Download journal must be reloaded");
    try { await this.storage.replace(JSON.stringify(this.allowV2?{...next,version:2,protocol:2}:next)); } catch(error) { this.poisoned=true;throw error; }
    this.state=next;
  }
  async stage(revision:T):Promise<void>{
    if(this.state.inflight || !validRevision(revision,this.state.cursor,this.allowV2))throw new Error("Invalid or out-of-order revision");
    await this.persist({...this.state,inflight:{...revision}});
  }
  async commit(cursor:string):Promise<void>{
    if(!this.state.inflight || this.state.inflight.cursor!==cursor)throw new Error("Unexpected commit");
    await this.persist({version:1,cursor,inflight:null});
  }
  /** Called only after a durable, complete initial snapshot has been applied. */
  async completeSnapshot(cut:string):Promise<void>{
    if(!validCursor(cut) || this.state.cursor!=="0" || this.state.inflight)throw new Error("Snapshot cannot advance this journal");
    await this.persist({version:1,cursor:cut,inflight:null});
  }
}

export interface ChangeSource<T extends CompatibleRevision=RemoteRevision> { changes(after:string):Promise<T[]> }
export interface RevisionApplier<T extends CompatibleRevision=RemoteRevision> {
  /** Must authenticate before mutation, durably preserve conflicts, and be idempotent across restart. */
  apply(revision:T):Promise<void>;
}

export class Downloader<T extends CompatibleRevision=RemoteRevision> {
  private active:Promise<number>|null=null;
  private readonly journal:DownloadJournal<T>;
  private readonly source:ChangeSource<T>;
  private readonly applier:RevisionApplier<T>;
  constructor(journal:DownloadJournal<T>,source:ChangeSource<T>,applier:RevisionApplier<T>){this.journal=journal;this.source=source;this.applier=applier;}
  drain(limit=100):Promise<number>{
    if(!Number.isSafeInteger(limit)||limit<1||limit>1000)return Promise.reject(new Error("Invalid download limit"));
    if(this.active)return this.active;
    const current=this.run(limit);this.active=current;
    void current.then(()=>{if(this.active===current)this.active=null;},()=>{if(this.active===current)this.active=null;});
    return current;
  }
  private async run(limit:number):Promise<number>{
    this.journal.claim();
    try {
      let applied=0;
      while(applied<limit){
        const state=this.journal.snapshot();
        let revision=state.inflight;
        if(!revision){
          const page=await this.source.changes(state.cursor);
          if(page.length===0)return applied;
          if(page.length!==1 || !validCompatibleRevision(page[0]) || BigInt(page[0].cursor)!==BigInt(state.cursor)+1n)throw new Error("Invalid or missing revision");
          revision=page[0];await this.journal.stage(revision);
        }
        if(!revision)throw new Error("Missing staged revision");
        const revisionCursor=revision.cursor;
        await this.applier.apply(revision);
        await this.journal.commit(revisionCursor);
        applied++;
      }
      return applied;
    } finally { this.journal.release(); }
  }
}
