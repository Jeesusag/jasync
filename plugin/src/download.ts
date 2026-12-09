import type { AtomicStorage } from "./queue";
import type { RemoteRevision } from "./transport";
import { validRemoteRevision } from "./transport.ts";
import { validCompatibleRevision } from "./transport-v2.ts";
import type { CompatibleRevision } from "./transport-v2";
import { parseUniqueJson } from "./unique-json.ts";
import { sameEncryptedRevision } from "./revision-identity.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { encodeBase64,isCanonicalBase64 } from "./base64.ts";

type DownloadState<T extends CompatibleRevision> = {version: 1; cursor: string; inflight: T | null; anchor?:string};
const integer=/^(0|[1-9][0-9]{0,18})$/;
function validCursor(value: unknown): value is string { return typeof value === "string" && integer.test(value) && BigInt(value)<=9223372036854775807n; }
function validRevision(value: unknown, after: string, allowV2:boolean): value is CompatibleRevision {
  if(allowV2?!validCompatibleRevision(value):!validRemoteRevision(value))return false;
  return BigInt((value as CompatibleRevision).cursor)===BigInt(after)+1n;
}
function parse(raw:string|null,allowV2:boolean): {state:DownloadState<CompatibleRevision>;v2:boolean;established:boolean;initialPending:boolean} {
  if(raw===null) return {state:{version:1,cursor:"0",inflight:null},v2:false,established:false,initialPending:true};
  const value:unknown=parseUniqueJson(raw);
  if(!value || typeof value!=="object" || Array.isArray(value)) throw new Error("Invalid download journal");
  const state=value as Record<string,unknown>;
  const keys=Object.keys(state).filter(key=>key!=="anchor").sort().join(",");
  const legacy=keys==="cursor,inflight,version" && state.version===1;
  const previous=allowV2 && keys==="cursor,inflight,protocol,version" && state.version===2 && state.protocol===2;
  const current=allowV2 && keys==="cursor,inflight,initial_inventory_pending,protocol,version" && state.version===2 && state.protocol===2 && typeof state.initial_inventory_pending==="boolean";
  if("anchor" in state && (typeof state.anchor!=="string" || !/^[A-Za-z0-9+/]{43}=$/.test(state.anchor) || !isCanonicalBase64(state.anchor) || state.cursor==="0"))throw new Error("Invalid download journal");
  if((!legacy && !previous && !current) || !validCursor(state.cursor) || (state.inflight!==null && !validRevision(state.inflight,state.cursor,previous||current))) throw new Error("Invalid download journal");
  return {state:{version:1,cursor:state.cursor,inflight:state.inflight as CompatibleRevision|null,...(typeof state.anchor==="string"?{anchor:state.anchor}:{})},v2:current,established:previous||current,initialPending:current?state.initial_inventory_pending as boolean:state.cursor==="0"};
}

/** Domain-separated digest over a fixed ordering of validated revision fields. */
export async function revisionAnchor(revision:CompatibleRevision):Promise<string>{
  const fields=["jasync-confirmed-revision-v1",revision.cursor,revision.file_id,revision.operation_id,revision.device_id,revision.base_revision,revision.kind,revision.protocol_version,revision.protocol_version===2?revision.payload_format:null,revision.nonce];
  const hash=sha256.create(),encoder=new TextEncoder();hash.update(encoder.encode(JSON.stringify(fields)));
  const chunk=32768;let nextYield=1048576;
  for(let start=0;start<revision.ciphertext.length;start+=chunk){
    hash.update(encoder.encode(revision.ciphertext.slice(start,start+chunk)));
    if(start+chunk<revision.ciphertext.length && start+chunk>=nextYield){nextYield=start+chunk+1048576;await new Promise<void>(resolve=>setTimeout(resolve,0));}
  }
  return encodeBase64(hash.digest());
}

/** Writes only opaque encrypted payloads. Storage must provide durable replacement. */
export class DownloadJournal<T extends CompatibleRevision=RemoteRevision> {
  private readonly storage: AtomicStorage;
  private state: DownloadState<T>;
  private readonly allowV2:boolean;
  private initialPending:boolean;
  private poisoned=false;
  private claimed=false;
  private constructor(storage:AtomicStorage,state:DownloadState<T>,allowV2:boolean,initialPending:boolean){this.storage=storage;this.state=state;this.allowV2=allowV2;this.initialPending=initialPending;}
  static async load(storage:AtomicStorage):Promise<DownloadJournal>{return new DownloadJournal(storage,parse(await storage.read(),false).state as DownloadState<RemoteRevision>,false,false);}
  /** Call only after the caller verifies the server's irreversible v2 fence. */
  static async loadV2(storage:AtomicStorage):Promise<DownloadJournal<CompatibleRevision>>{
    const {state,v2,initialPending}=parse(await storage.read(),true);
    if(!v2)await storage.replace(JSON.stringify({...state,version:2,protocol:2,initial_inventory_pending:initialPending}));
    return new DownloadJournal(storage,state,true,initialPending);
  }
  /** Offline staging may only reopen a protocol fence established earlier. */
  static async loadExistingV2(storage:AtomicStorage):Promise<DownloadJournal<CompatibleRevision>>{
    const {state,v2,established,initialPending}=parse(await storage.read(),true);
    if(!established)throw new Error("Version 2 download journal is not established");
    if(!v2)await storage.replace(JSON.stringify({...state,version:2,protocol:2,initial_inventory_pending:initialPending}));
    return new DownloadJournal(storage,state,true,initialPending);
  }
  protocolVersion():1|2{return this.allowV2?2:1;}
  requiresInitialInventory():boolean{if(this.poisoned)throw new Error("Download journal must be reloaded");return this.allowV2 && this.initialPending;}
  /** Only after a complete snapshot or authenticated initial inventory. */
  async completeInitialInventory():Promise<void>{
    if(!this.allowV2 || this.state.inflight)throw new Error("Initial inventory cannot be completed");
    if(this.initialPending)await this.persist(this.state,false);
  }
  snapshot():DownloadState<T> { if(this.poisoned) throw new Error("Download journal must be reloaded"); return {version:1,cursor:this.state.cursor,inflight:this.state.inflight ? {...this.state.inflight} : null}; }
  confirmedAnchor():{cursor:string;digest:string}|null{if(this.poisoned)throw new Error("Download journal must be reloaded");return this.state.anchor?{cursor:this.state.cursor,digest:this.state.anchor}:null;}
  claim():void { if(this.claimed)throw new Error("Download journal already in use"); this.claimed=true; }
  release():void { this.claimed=false; }
  private async persist(next:DownloadState<T>,initialPending=this.initialPending):Promise<void>{
    if(this.poisoned)throw new Error("Download journal must be reloaded");
    try { await this.storage.replace(JSON.stringify(this.allowV2?{...next,version:2,protocol:2,initial_inventory_pending:initialPending}:next)); } catch(error) { this.poisoned=true;throw error; }
    this.state=next;this.initialPending=initialPending;
  }
  async stage(revision:T):Promise<void>{
    if(this.state.inflight || !validRevision(revision,this.state.cursor,this.allowV2))throw new Error("Invalid or out-of-order revision");
    await this.persist({...this.state,inflight:{...revision}});
  }
  async commit(cursor:string):Promise<void>{
    if(!this.state.inflight || this.state.inflight.cursor!==cursor)throw new Error("Unexpected commit");
    await this.persist({version:1,cursor,inflight:null,anchor:await revisionAnchor(this.state.inflight)});
  }
  /** Called only after a durable, complete initial snapshot has been applied. */
  async completeSnapshot(cut:string,anchor?:string):Promise<void>{
    if(!validCursor(cut) || this.state.cursor!=="0" || this.state.inflight || (anchor!==undefined && (cut==="0" || !/^[A-Za-z0-9+/]{43}=$/.test(anchor) || !isCanonicalBase64(anchor))))throw new Error("Snapshot cannot advance this journal");
    await this.persist({version:1,cursor:cut,inflight:null,...(anchor?{anchor}:{})},false);
  }
}

/** verifyRevision must reject unless the server still stores this exact revision. */
export interface ChangeSource<T extends CompatibleRevision=RemoteRevision> { changes(after:string):Promise<T[]>; revision?(cursor:string):Promise<T>; verifyRevision?(revision:T):Promise<void> }
/** Do not upload to a server whose observed cursor precedes durable local
 * download progress, including a revision already staged for application. */
export function assertRemoteCutNotBehind<T extends CompatibleRevision>(journal:DownloadJournal<T>,cut:string):void {
  if(!validCursor(cut))throw new Error("Invalid remote cursor");
  const state=journal.snapshot(),minimum=state.inflight?.cursor??state.cursor;
  if(BigInt(cut)<BigInt(minimum))throw new Error("Server cursor is behind local download journal; recovery required");
}
/** A staged revision is durable local evidence. Refuse to apply or upload
 * when the server no longer returns exactly the same encrypted revision. */
export async function verifyStagedRevision<T extends CompatibleRevision>(journal:DownloadJournal<T>,source:{revision(cursor:string):Promise<T>;verifyRevision?(revision:T):Promise<void>}):Promise<void>{
  const staged=journal.snapshot().inflight;
  if(!staged)return;
  if(source.verifyRevision){await source.verifyRevision(staged);return;}
  const remote=await source.revision(staged.cursor);
  if(!validCompatibleRevision(remote) || !sameEncryptedRevision(remote,staged))throw new Error("Server revision differs from staged download; recovery required");
}
/** A legacy journal or a snapshot checkpoint without an anchor remains unverified. */
export async function verifyConfirmedRevision<T extends CompatibleRevision>(journal:DownloadJournal<T>,source:{revision(cursor:string):Promise<T>}):Promise<T|null>{
  const anchor=journal.confirmedAnchor();if(!anchor)return null;
  const remote=await source.revision(anchor.cursor);
  if(!validCompatibleRevision(remote) || remote.cursor!==anchor.cursor || await revisionAnchor(remote)!==anchor.digest)throw new Error("Server revision differs from confirmed download; recovery required");
  return {...remote};
}
/** Manual review can mutate local state outside the regular sync cycle. */
export async function verifyReviewRevision<T extends CompatibleRevision>(journal:DownloadJournal<T>,source:{revision(cursor:string):Promise<T>;verifyRevision?(revision:T):Promise<void>}):Promise<void>{
  await verifyConfirmedRevision(journal,source);
  await verifyStagedRevision(journal,source);
}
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
      let confirmed:T|null=null;
      if(this.source.revision)confirmed=await verifyConfirmedRevision(this.journal,{revision:cursor=>this.source.revision!(cursor)});
      let applied=0;
      while(applied<limit){
        const state=this.journal.snapshot();
        let revision=state.inflight;
        if(!revision){
          const page=await this.source.changes(state.cursor);
          if(page.length===0)return applied;
          if(page.length!==1 || !validCompatibleRevision(page[0]) || BigInt(page[0].cursor)!==BigInt(state.cursor)+1n)throw new Error("Invalid or missing revision");
          await this.journal.stage(page[0]);
          revision=this.journal.snapshot().inflight;
        }
        if(!revision)throw new Error("Missing staged revision");
        if(this.source.revision)await verifyStagedRevision(this.journal,{revision:cursor=>this.source.revision!(cursor),...(this.source.verifyRevision?{verifyRevision:item=>this.source.verifyRevision!(item)}:{})});
        const revisionCursor=revision.cursor;
        await this.applier.apply({...revision});
        // Applying can await storage or user-visible filesystem operations.
        // If the server was restored during that interval, retain the staged
        // revision and old checkpoint for recovery instead of advancing it.
        if(this.source.revision){
          if(confirmed && this.source.verifyRevision)await this.source.verifyRevision({...confirmed});
          else await verifyConfirmedRevision(this.journal,{revision:cursor=>this.source.revision!(cursor)});
          await verifyStagedRevision(this.journal,{revision:cursor=>this.source.revision!(cursor),...(this.source.verifyRevision?{verifyRevision:item=>this.source.verifyRevision!(item)}:{})});
        }
        const committed=this.journal.snapshot().inflight;
        if(!committed || committed.cursor!==revisionCursor)throw new Error("Staged revision changed during application");
        await this.journal.commit(revisionCursor);
        confirmed=committed;
        applied++;
      }
      return applied;
    } finally { this.journal.release(); }
  }
}
