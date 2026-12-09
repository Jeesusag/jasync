/**
 * Experimental encrypted operation journal. Durability depends on the supplied
 * storage implementing atomic, durable replacement. The Obsidian adapter can
 * detect some torn writes but cannot guarantee filesystem durability. The
 * journal never stores plaintext, paths, credentials or keys.
 */
import { isCanonicalBase64Async } from "./base64.ts";
import { parseUniqueJson } from "./unique-json.ts";

export interface AtomicStorage {
  read(): Promise<string | null>;
  replace(contents: string): Promise<void>;
}

type PendingOperationFields = {
  operationId: string;
  fileId: string;
  baseRevision: string;
  kind: "put" | "delete";
  nonce: string;
  ciphertext: string;
};
export type LegacyPendingOperation = PendingOperationFields & {protocolVersion:1;payloadFormat?:never};
export type PendingOperationV2 = PendingOperationFields & {protocolVersion:2;payloadFormat:1|2|3|4};
export type PendingOperation = LegacyPendingOperation | PendingOperationV2;

/** Old consumers must stop before interpreting a version 2 operation. */
export function requireLegacyOperation(op:PendingOperation):asserts op is LegacyPendingOperation {
  if(op.protocolVersion!==1)throw new Error("Version 2 operation requires an updated synchronization engine");
}

type Cancellation = { operationId:string; confirmed:boolean; purpose?:"migration" };
type State = { version: 2; pending: PendingOperation[]; confirmed: Record<string, string>; cancelling: Cancellation | null };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const decimal = /^(0|[1-9][0-9]{0,18})$/;
const maxCursor = 9223372036854775807n;

function validCursor(value: unknown): value is string {
  return typeof value === "string" && decimal.test(value) && BigInt(value) <= maxCursor;
}

export async function validOperation(value: unknown): Promise<boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const op = value as Record<string, unknown>;
  const fields = ["operationId", "fileId", "baseRevision", "kind", "protocolVersion", "nonce", "ciphertext"];
  const format=op.protocolVersion===1 ? Object.keys(op).length===fields.length && !Object.prototype.hasOwnProperty.call(op,"payloadFormat") :
    op.protocolVersion===2 && Object.keys(op).length===fields.length+1 && Object.prototype.hasOwnProperty.call(op,"payloadFormat") && [1,2,3,4].includes(op.payloadFormat as number);
  return format && fields.every(field => Object.prototype.hasOwnProperty.call(op, field)) &&
    typeof op.operationId === "string" && uuid.test(op.operationId) &&
    typeof op.fileId === "string" && uuid.test(op.fileId) && validCursor(op.baseRevision) &&
    (op.kind === "put" || op.kind === "delete") &&
    typeof op.nonce === "string" && /^[A-Za-z0-9+/]{16}$/.test(op.nonce) &&
    typeof op.ciphertext === "string" && op.ciphertext.length >= 24 && op.ciphertext.length <= 35_000_100 &&
    await isCanonicalBase64Async(op.ciphertext);
}

async function parse(contents: string | null): Promise<State> {
  if (contents === null) return {version: 2, pending: [], confirmed: {}, cancelling: null};
  const value: unknown = parseUniqueJson(contents);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid journal");
  const state = value as Record<string, unknown>;
  const legacy=state.version===1 && Object.keys(state).sort().join(",")==="confirmed,pending,version";
  const current=state.version===2 && Object.keys(state).sort().join(",")==="cancelling,confirmed,pending,version";
  if ((!legacy && !current) || !Array.isArray(state.pending) ||
      !state.confirmed || typeof state.confirmed !== "object" || Array.isArray(state.confirmed)) throw new Error("Invalid journal");
  const confirmed = state.confirmed as Record<string, unknown>;
  if (Object.entries(confirmed).some(([file, revision]) => !uuid.test(file) || !validCursor(revision))) throw new Error("Invalid journal");
  for(const operation of state.pending)if(!await validOperation(operation))throw new Error("Invalid journal");
  const ids = new Set<string>(); const files = new Set<string>();
  for (const op of state.pending as PendingOperation[]) {
    if (ids.has(op.operationId) || files.has(op.fileId) || (confirmed[op.fileId] ?? "0") !== op.baseRevision) throw new Error("Inconsistent journal");
    ids.add(op.operationId); files.add(op.fileId);
  }
  // The first version-2 journals used a string for an unconfirmed intent.
  let cancelling:Cancellation|null=null;
  if(current && state.cancelling!==null){
    const raw=state.cancelling;
    if(typeof raw==="string")cancelling={operationId:raw,confirmed:false};
    else if(raw && typeof raw==="object" && !Array.isArray(raw) && (Object.keys(raw).sort().join(",")==="confirmed,operationId" || (Object.keys(raw).sort().join(",")==="confirmed,operationId,purpose" && (raw as Cancellation).purpose==="migration")) && typeof (raw as Cancellation).operationId==="string" && typeof (raw as Cancellation).confirmed==="boolean")cancelling={...(raw as Cancellation)};
    else throw new Error("Invalid cancellation intent");
    if(!ids.has(cancelling.operationId) || !(state.pending as PendingOperation[]).some(op=>op.operationId===cancelling!.operationId && (cancelling!.purpose==="migration"?op.protocolVersion===1:op.baseRevision==="0" && op.kind==="put")))throw new Error("Invalid cancellation intent");
  }
  return {version:2,pending:state.pending as PendingOperation[],confirmed:confirmed as Record<string,string>,cancelling};
}

export class OperationJournal {
  private chain: Promise<void> = Promise.resolve();
  private poisoned = false;
  private readonly storage: AtomicStorage;
  private state: State;
  private constructor(storage: AtomicStorage, state: State) { this.storage = storage; this.state = state; }

  static async load(storage: AtomicStorage): Promise<OperationJournal> {
    return new OperationJournal(storage, await parse(await storage.read()));
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(() => { if (this.poisoned) throw new Error("Journal must be reloaded after a storage failure"); return task(); });
    this.chain = result.then(() => undefined, () => undefined);
    return result;
  }

  private async persist(next: State): Promise<void> {
    try { await this.storage.replace(JSON.stringify(next)); }
    catch (error) { this.poisoned = true; throw error; }
    this.state = next;
  }

  pending(): Promise<PendingOperation[]> {
    return this.run(async () => this.state.pending.map(op => ({...op})));
  }

  /** Persist the fence before contacting the server. The owner must serialize
   * upload and recovery; a request already in flight is decided by the server. */
  beginCancellation(operationId:string):Promise<void>{
    return this.run(async()=>{
      const op=this.state.pending.find(item=>item.operationId===operationId);
      if(!op || op.baseRevision!=="0" || op.kind!=="put")throw new Error("Initial creation unavailable");
      if(this.state.cancelling?.operationId===operationId && !this.state.cancelling.purpose)return;
      if(this.state.cancelling!==null)throw new Error("Another cancellation is pending");
      await this.persist({...this.state,cancelling:{operationId,confirmed:false}});
    });
  }

  /** The encrypted operation must be preserved and authenticated before this fence. */
  beginMigration(operationId:string):Promise<void>{
    return this.run(async()=>{
      const op=this.state.pending.find(item=>item.operationId===operationId);
      if(!op || op.protocolVersion!==1)throw new Error("Legacy migration unavailable");
      if(this.state.cancelling?.operationId===operationId && this.state.cancelling.purpose==="migration")return;
      if(this.state.cancelling)throw new Error("Another cancellation is pending");
      await this.persist({...this.state,cancelling:{operationId,confirmed:false,purpose:"migration"}});
    });
  }

  cancellation():Promise<{operation:PendingOperation;confirmed:boolean;purpose?:"migration"}|null>{
    return this.run(async()=>{
      const intent=this.state.cancelling;
      if(!intent)return null;
      const op=this.state.pending.find(item=>item.operationId===intent.operationId);
      if(!op)throw new Error("Invalid cancellation intent");
      return {operation:{...op},confirmed:intent.confirmed,...(intent.purpose?{purpose:intent.purpose}:{})};
    });
  }

  /** Only call after receiving the server's exact 204 cancellation response. */
  confirmCancellation(operationId:string):Promise<void>{
    return this.run(async()=>{
      const intent=this.state.cancelling;
      if(!intent || intent.operationId!==operationId)throw new Error("Cancellation intent changed");
      if(!intent.confirmed)await this.persist({...this.state,cancelling:{...intent,confirmed:true}});
    });
  }

  /** The caller must first verify the preserved copy and release the catalog. */
  finishCancellation(operationId:string,fileId:string):Promise<void>{
    return this.run(async()=>{
      const intent=this.state.cancelling,op=this.state.pending.find(item=>item.operationId===operationId);
      if(!intent?.confirmed || intent.purpose || intent.operationId!==operationId || !op || op.fileId!==fileId)throw new Error("Confirmed cancellation unavailable");
      await this.persist({...this.state,cancelling:null,pending:this.state.pending.filter(item=>item.operationId!==operationId)});
    });
  }

  /** Caller has verified cancellation, archived the original, and authenticated
   * the replacement. One durable replacement keeps queue order and base. */
  replaceMigrated(operationId:string,input:PendingOperationV2):Promise<void>{
    const replacement={...input};
    return this.run(async()=>{
      const intent=this.state.cancelling,index=this.state.pending.findIndex(item=>item.operationId===operationId),old=this.state.pending[index];
      if(!intent?.confirmed || intent.purpose!=="migration" || intent.operationId!==operationId || !old || old.protocolVersion!==1 || !(await validOperation(replacement)) || replacement.protocolVersion!==2 || replacement.operationId===old.operationId || replacement.fileId!==old.fileId || replacement.baseRevision!==old.baseRevision || replacement.kind!==old.kind || this.state.pending.some(item=>item.operationId===replacement.operationId))throw new Error("Migration replacement unavailable");
      const pending=this.state.pending.slice();pending[index]={...replacement};await this.persist({...this.state,cancelling:null,pending});
    });
  }

  /** Caller must authenticate the exact committed revision and persist its base. */
  confirmCommittedCancellation(operationId:string,fileId:string,revision:string):Promise<void>{
    return this.run(async()=>{
      const intent=this.state.cancelling,op=this.state.pending.find(item=>item.operationId===operationId);
      if(!intent || intent.confirmed || intent.operationId!==operationId || !op || op.fileId!==fileId || !validCursor(revision) || revision==="0" || BigInt(revision)<=BigInt(op.baseRevision))throw new Error("Committed cancellation recovery unavailable");
      await this.persist({...this.state,cancelling:null,pending:this.state.pending.filter(item=>item.operationId!==operationId),confirmed:{...this.state.confirmed,[fileId]:revision}});
    });
  }

  pendingForUpload():Promise<PendingOperation[]>{
    return this.run(async()=>{
      if(this.state.cancelling!==null)throw new Error("Cancellation recovery required before upload");
      return this.state.pending.map(op=>({...op}));
    });
  }

  /** Read only the head for upload, while enforcing the cancellation fence. */
  nextForUpload():Promise<PendingOperation|null>{
    return this.run(async()=>{
      if(this.state.cancelling!==null)throw new Error("Cancellation recovery required before upload");
      const first=this.state.pending[0];return first?{...first}:null;
    });
  }

  pendingCount():Promise<number>{return this.run(async()=>this.state.pending.length);}

  confirmedBase(fileId:string):Promise<string>{
    return this.run(async()=>{if(!uuid.test(fileId))throw new Error("Invalid file identity");return this.state.confirmed[fileId]??"0";});
  }

  enqueue(input: PendingOperation): Promise<void> {
    return this.enqueueBatch([input]);
  }

  /** Persist a validated group together, so failure cannot enqueue only a prefix. */
  enqueueBatch(inputs: readonly PendingOperation[]): Promise<void> {
    if(!inputs.length || inputs.length>10000)return Promise.reject(new Error("Invalid operation batch"));
    // Capture the full batch before asynchronous validation can yield to the caller.
    const captured=inputs.map(input=>({...input}));
    return this.run(async () => {
      const pending=this.state.pending.map(op=>({...op}));let changed=false;
      const byId=new Map(pending.map(op=>[op.operationId,op])),files=new Set(pending.map(op=>op.fileId));
      for(const op of captured){
        if (!await validOperation(op)) throw new Error("Invalid encrypted operation");
        const existing = byId.get(op.operationId);
        if (existing) {
          if (existing.fileId === op.fileId && existing.baseRevision === op.baseRevision && existing.kind === op.kind && existing.protocolVersion === op.protocolVersion && existing.payloadFormat === op.payloadFormat && existing.nonce === op.nonce && existing.ciphertext === op.ciphertext) continue;
          throw new Error("Operation ID reused");
        }
        if (files.has(op.fileId)) throw new Error("File already has a pending operation");
        if ((this.state.confirmed[op.fileId] ?? "0") !== op.baseRevision) throw new Error("Operation base is stale");
        pending.push(op);byId.set(op.operationId,op);files.add(op.fileId);changed=true;
      }
      if(changed && this.state.cancelling)throw new Error("Cancellation recovery required before adding operations");
      if(changed)await this.persist({...this.state,pending});
    });
  }

  confirm(operationId: string, revision: string): Promise<void> {
    return this.run(async () => {
      if (!validCursor(revision) || revision === "0") throw new Error("Invalid confirmation");
      const op = this.state.pending.find(item => item.operationId === operationId);
      if (!op) throw new Error("Unknown pending operation");
      if(this.state.cancelling)throw new Error("Cancellation recovery required before confirmation");
      if (BigInt(revision) <= BigInt(op.baseRevision)) throw new Error("Invalid confirmation");
      await this.persist({...this.state, pending: this.state.pending.filter(item => item.operationId !== operationId), confirmed: {...this.state.confirmed, [op.fileId]: revision}});
    });
  }

  /** Caller must authenticate a conflicting revision and preserve the local contents first. */
  discardPreservedConflict(operationId:string,fileId:string,baseRevision:string):Promise<void>{
    return this.run(async()=>{
      const op=this.state.pending.find(item=>item.operationId===operationId);
      if(!op || op.fileId!==fileId || op.baseRevision!==baseRevision)throw new Error("Pending operation changed");
      if(this.state.cancelling?.operationId===operationId)throw new Error("Cancellation recovery required before discarding");
      await this.persist({...this.state,pending:this.state.pending.filter(item=>item.operationId!==operationId)});
    });
  }

  /** Record an applied remote base without ever discarding a pending local edit. */
  advanceBase(fileId:string,revision:string):Promise<void>{
    return this.run(async()=>{
      if(this.state.cancelling)throw new Error("Cancellation recovery required before advancing a base");
      if(!uuid.test(fileId) || !validCursor(revision) || revision==="0")throw new Error("Invalid remote base");
      if(this.state.pending.some(item=>item.fileId===fileId))throw new Error("Local operation pending");
      const current=this.state.confirmed[fileId]??"0";
      if(BigInt(current)>=BigInt(revision))return;
      await this.persist({...this.state,confirmed:{...this.state.confirmed,[fileId]:revision}});
    });
  }
}
