import type { AtomicStorage } from "./queue";
import type { RemoteRevision } from "./transport";
import { isCanonicalBase64 } from "./base64.ts";
import { parseUniqueJson } from "./unique-json.ts";

type DownloadState = {version: 1; cursor: string; inflight: RemoteRevision | null};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const integer=/^(0|[1-9][0-9]{0,18})$/;
function validCursor(value: unknown): value is string { return typeof value === "string" && integer.test(value) && BigInt(value)<=9223372036854775807n; }
function validRevision(value: unknown, after: string): value is RemoteRevision {
  if (!value || typeof value!=="object" || Array.isArray(value)) return false;
  const r=value as Record<string,unknown>;
  const fields=["cursor","file_id","operation_id","device_id","base_revision","kind","protocol_version","nonce","ciphertext"];
  return Object.keys(r).length===fields.length && fields.every(field=>Object.prototype.hasOwnProperty.call(r,field)) &&
    validCursor(r.cursor) && BigInt(r.cursor)===BigInt(after)+1n && validCursor(r.base_revision) && BigInt(r.base_revision)<BigInt(r.cursor) &&
    [r.file_id,r.operation_id,r.device_id].every(x=>typeof x==="string" && uuid.test(x)) &&
    (r.kind==="put" || r.kind==="delete") && r.protocol_version===1 &&
    typeof r.nonce==="string" && /^[A-Za-z0-9+/]{16}$/.test(r.nonce) &&
    typeof r.ciphertext==="string" && r.ciphertext.length>=24 && r.ciphertext.length<=35_000_100 && isCanonicalBase64(r.ciphertext);
}
function parse(raw:string|null): DownloadState {
  if(raw===null) return {version:1,cursor:"0",inflight:null};
  const value:unknown=parseUniqueJson(raw);
  if(!value || typeof value!=="object" || Array.isArray(value)) throw new Error("Invalid download journal");
  const state=value as Record<string,unknown>;
  if(Object.keys(state).sort().join(",")!=="cursor,inflight,version" || state.version!==1 || !validCursor(state.cursor) || (state.inflight!==null && !validRevision(state.inflight,state.cursor))) throw new Error("Invalid download journal");
  return state as DownloadState;
}

/** Writes only opaque encrypted payloads. Storage must provide durable replacement. */
export class DownloadJournal {
  private readonly storage: AtomicStorage;
  private state: DownloadState;
  private poisoned=false;
  private claimed=false;
  private constructor(storage:AtomicStorage,state:DownloadState){this.storage=storage;this.state=state;}
  static async load(storage:AtomicStorage):Promise<DownloadJournal>{return new DownloadJournal(storage,parse(await storage.read()));}
  snapshot():DownloadState { if(this.poisoned) throw new Error("Download journal must be reloaded"); return {version:1,cursor:this.state.cursor,inflight:this.state.inflight ? {...this.state.inflight} : null}; }
  claim():void { if(this.claimed)throw new Error("Download journal already in use"); this.claimed=true; }
  release():void { this.claimed=false; }
  private async persist(next:DownloadState):Promise<void>{
    if(this.poisoned)throw new Error("Download journal must be reloaded");
    try { await this.storage.replace(JSON.stringify(next)); } catch(error) { this.poisoned=true;throw error; }
    this.state=next;
  }
  async stage(revision:RemoteRevision):Promise<void>{
    if(this.state.inflight || !validRevision(revision,this.state.cursor))throw new Error("Invalid or out-of-order revision");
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

export interface ChangeSource { changes(after:string):Promise<RemoteRevision[]> }
export interface RevisionApplier {
  /** Must authenticate before mutation, durably preserve conflicts, and be idempotent across restart. */
  apply(revision:RemoteRevision):Promise<void>;
}

export class Downloader {
  private active:Promise<number>|null=null;
  private readonly journal:DownloadJournal;
  private readonly source:ChangeSource;
  private readonly applier:RevisionApplier;
  constructor(journal:DownloadJournal,source:ChangeSource,applier:RevisionApplier){this.journal=journal;this.source=source;this.applier=applier;}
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
          if(page.length!==1 || !validRevision(page[0],state.cursor))throw new Error("Invalid or missing revision");
          revision=page[0];await this.journal.stage(revision);
        }
        await this.applier.apply(revision);
        await this.journal.commit(revision.cursor);
        applied++;
      }
      return applied;
    } finally { this.journal.release(); }
  }
}
