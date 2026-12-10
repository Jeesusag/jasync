import { requireLegacyOperation } from "./queue.ts";
import type { PendingOperation } from "./queue";
import type { RecoveryEnvelope } from "./recovery";
import { decodeBase64,encodeBase64,isCanonicalBase64 } from "./base64.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { parseFlatJson } from "./flat-json.ts";
import { parseUniqueJson } from "./unique-json.ts";
import { sameEncryptedRevision } from "./revision-identity.ts";

type Request = {url: string; method: "GET" | "POST" | "PUT"; headers: Record<string,string>; body?: string; throw: false; timeoutMs?:number};
type Response = {status: number; text: string; retryAfterSeconds?:number};
export type Requester = (request: Request) => Promise<Response>;
export type RemoteRevision = {cursor: string; file_id: string; operation_id: string; device_id: string; base_revision: string; kind: "put" | "delete"; protocol_version: 1; nonce: string; ciphertext: string};
export type SnapshotPage={cut:string;items:RemoteRevision[];nextAfter:string};
export type DeviceCapability={deviceId:string;folderV4:boolean|null};

/** Matches the server's versioned, length-prefixed operation digest. */
export async function operationDigest(vault:string,device:string,op:PendingOperation):Promise<string>{
  const hash=sha256.create(),encoder=new TextEncoder();
  const length=(n:bigint)=>{const b=new Uint8Array(8);new DataView(b.buffer).setBigUint64(0,n);hash.update(b);};
  const field=(value:Uint8Array)=>{length(BigInt(value.length));hash.update(value);};
  for(const value of [vault,device,op.operationId,op.fileId,op.kind])field(encoder.encode(value));
  const number=(n:bigint)=>{const b=new Uint8Array(8);new DataView(b.buffer).setBigUint64(0,n);field(b);};
  number(BigInt(op.protocolVersion));number(BigInt(op.baseRevision));field(decodeBase64(op.nonce,12));
  // Validate each aligned chunk as it is hashed, rather than scanning a
  // potentially 35 MB string synchronously before the first yield.
  if(op.ciphertext.length===0 || op.ciphertext.length%4!==0)throw new Error("Invalid queued ciphertext");
  const padding=op.ciphertext.endsWith("==")?2:op.ciphertext.endsWith("=")?1:0;
  length(BigInt(op.ciphertext.length/4*3-padding));
  const chunk=32768;let nextYield=1048576;
  for(let start=0;start<op.ciphertext.length;start+=chunk){
    const value=op.ciphertext.slice(start,start+chunk);
    if(start+chunk<op.ciphertext.length && value.includes("="))throw new Error("Invalid queued ciphertext");
    hash.update(decodeBase64(value,chunk));
    if(start+chunk<op.ciphertext.length && start+chunk>=nextYield){nextYield=start+chunk+1048576;await new Promise<void>(resolve=>setTimeout(resolve,0));}
  }
  if(op.protocolVersion===2){field(encoder.encode("jasync-payload-format-v2"));number(BigInt(op.payloadFormat));}
  return encodeBase64(hash.digest());
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor = /^(0|[1-9][0-9]{0,18})$/;
const validCursor = (value: unknown): value is string => typeof value === "string" && cursor.test(value) && BigInt(value) <= 9223372036854775807n;

/** The inventory is a security-relevant complete list, so accept only the
 * server's documented flat shape with unique, strictly ordered device IDs. */
function parseDeviceInventory(text:string):DeviceCapability[]{
  if(text.length>100_000)throw new Error("Invalid device capability inventory");
  const head=/[ \t\r\n]*\{[ \t\r\n]*"devices"[ \t\r\n]*:[ \t\r\n]*\[/y;
  const item=/[ \t\r\n]*\{[ \t\r\n]*(?:"device_id"[ \t\r\n]*:[ \t\r\n]*"([0-9a-f-]{36})"[ \t\r\n]*,[ \t\r\n]*"folder_v4"[ \t\r\n]*:[ \t\r\n]*(true|false|null)|"folder_v4"[ \t\r\n]*:[ \t\r\n]*(true|false|null)[ \t\r\n]*,[ \t\r\n]*"device_id"[ \t\r\n]*:[ \t\r\n]*"([0-9a-f-]{36})")[ \t\r\n]*\}/y;
  const comma=/[ \t\r\n]*,[ \t\r\n]*/y,end=/[ \t\r\n]*\][ \t\r\n]*\}[ \t\r\n]*/y;
  if(!head.exec(text))throw new Error("Invalid device capability inventory");
  let pos=head.lastIndex;const result:DeviceCapability[]=[];
  while(true){
    end.lastIndex=pos;if(end.exec(text)){if(end.lastIndex!==text.length || !result.length)throw new Error("Invalid device capability inventory");return result;}
    if(result.length){comma.lastIndex=pos;if(!comma.exec(text))throw new Error("Invalid device capability inventory");pos=comma.lastIndex;}
    item.lastIndex=pos;const match=item.exec(text);if(!match || result.length>=1000)throw new Error("Invalid device capability inventory");
    const id=match[1]??match[4],flag=match[2]??match[3];
    if(!uuid.test(id) || (result.length && result[result.length-1].deviceId>=id))throw new Error("Invalid device capability inventory");
    result.push({deviceId:id,folderV4:flag==="null"?null:flag==="true"});pos=item.lastIndex;
  }
}
/** Checks fields and bounds only; callers must still validate ciphertext encoding. */
export function hasRemoteRevisionFields(item: unknown):item is RemoteRevision {
  if(!item || typeof item!=="object" || Array.isArray(item))return false;
  const r=item as Record<string,unknown>;
  return Object.keys(r).sort().join(",")==="base_revision,ciphertext,cursor,device_id,file_id,kind,nonce,operation_id,protocol_version" &&
    validCursor(r.cursor) && r.cursor!=="0" && validCursor(r.base_revision) && BigInt(r.base_revision)<BigInt(r.cursor) &&
    [r.file_id,r.operation_id,r.device_id].every(x=>typeof x==="string" && uuid.test(x)) &&
    (r.kind==="put" || r.kind==="delete") && r.protocol_version===1 &&
    typeof r.nonce==="string" && /^[A-Za-z0-9+/]{16}$/.test(r.nonce) &&
    typeof r.ciphertext==="string" && r.ciphertext.length>=24 && r.ciphertext.length<=35_000_100;
}
export function validRemoteRevision(item: unknown):item is RemoteRevision {
  return hasRemoteRevisionFields(item) && isCanonicalBase64(item.ciphertext);
}

export function serverRoot(base: string, allowLoopbackHttp: boolean): string {
  const url = new URL(base);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(allowLoopbackHttp && url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash) throw new Error("Invalid server configuration");
  return url.toString().replace(/\/$/, "");
}

/** The caller must transfer the vault encryption key by a separate channel. */
export async function redeemPairing(base: string, code: string, request: Requester, allowLoopbackHttp = false): Promise<{vaultId:string; deviceId:string; token:string}> {
  const root = serverRoot(base,allowLoopbackHttp);
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error("Invalid pairing code");
  const response = await request({url:`${root}/v1/pair/redeem`,method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({code}),throw:false});
  if (response.status < 200 || response.status >= 300) throw new TransportError(response.status);
  if(response.status!==200 || response.text.length>4096)throw new Error("Invalid server response");
  let value: unknown; try { value = parseFlatJson(response.text); } catch { throw new Error("Invalid server response"); }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="device_id,token,vault_id") throw new Error("Invalid server response");
  const result = value as Record<string,unknown>;
  if (typeof result.vault_id !== "string" || !uuid.test(result.vault_id) || typeof result.device_id !== "string" || !uuid.test(result.device_id) || typeof result.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(result.token)) throw new Error("Invalid server response");
  return {vaultId:result.vault_id,deviceId:result.device_id,token:result.token};
}

/** The caller must securely persist the same inputs before the first request. */
export async function redeemPairingRetryable(base:string,code:string,deviceId:string,token:string,request:Requester,allowLoopbackHttp=false,expectedVaultId?:string):Promise<{vaultId:string;deviceId:string}> {
  const root=serverRoot(base,allowLoopbackHttp);
  const canonical=/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
  if(!canonical.test(code) || !canonical.test(token) || !uuid.test(deviceId) || (expectedVaultId!==undefined && !uuid.test(expectedVaultId)))throw new Error("Invalid pairing request");
  let response:Awaited<ReturnType<Requester>>;
  try{response=await request({url:expectedVaultId?`${root}/v1/vaults/${expectedVaultId}/pair/redeem-retryable`:`${root}/v1/pair/redeem-retryable`,method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({code,device_id:deviceId,token}),throw:false});}
  catch{throw new Error("Pairing request failed; its result is unknown");}
  if(response.status<200 || response.status>=300)throw new TransportError(response.status,response.retryAfterSeconds);
  if(response.status!==200 || response.text.length>4096)throw new Error("Invalid server response");
  let value:unknown;try{value=parseFlatJson(response.text);}catch{throw new Error("Invalid server response");}
  if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="device_id,vault_id")throw new Error("Invalid server response");
  const result=value as Record<string,unknown>;
  if(typeof result.vault_id!=="string" || !uuid.test(result.vault_id) || (expectedVaultId!==undefined && result.vault_id!==expectedVaultId) || result.device_id!==deviceId)throw new Error("Invalid server response");
  return {vaultId:result.vault_id,deviceId};
}

/** An uncertain result must be retried with the same persisted inputs. */
export async function cancelPairingRetryable(base:string,code:string,deviceId:string,token:string,request:Requester,allowLoopbackHttp=false,expectedVaultId?:string):Promise<void>{
  const root=serverRoot(base,allowLoopbackHttp),canonical=/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
  if(!canonical.test(code) || !canonical.test(token) || !uuid.test(deviceId) || (expectedVaultId!==undefined && !uuid.test(expectedVaultId)))throw new Error("Invalid pairing request");
  let response:Awaited<ReturnType<Requester>>;
  try{response=await request({url:expectedVaultId?`${root}/v1/vaults/${expectedVaultId}/pair/cancel-retryable`:`${root}/v1/pair/cancel-retryable`,method:"POST",headers:{"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({code,device_id:deviceId,token}),throw:false});}
  catch{throw new Error("Pairing cancellation failed; its result is unknown");}
  if(response.status<200 || response.status>=300)throw new TransportError(response.status,response.retryAfterSeconds);
  if(response.status!==204 || response.text!=="")throw new Error("Invalid server response");
}

export class TransportError extends Error {
  readonly status: number;
  readonly retryAfterSeconds:number|undefined;
  constructor(status: number,retryAfterSeconds?:number) {
    super(`Jasync server returned HTTP ${status}`);this.status=status;
    this.retryAfterSeconds=status===429 && typeof retryAfterSeconds==="number" && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds>=1 && retryAfterSeconds<=3600?retryAfterSeconds:undefined;
  }
}

/** A 409 from the cancellation POST itself, not its capability preflight. */
export class CancellationConflictError extends TransportError {
  constructor(){super(409);this.name="CancellationConflictError";}
}

/** A 409 specifically from submitting an encrypted revision. */
export class RevisionConflictError extends TransportError {
  constructor(){super(409);this.name="RevisionConflictError";}
}

export class QuotaError extends TransportError {
  constructor(){super(429);this.name="QuotaError";this.message="La cuota de revisiones cifradas está llena; el operador debe revisarla.";}
}
export class CancellationQuotaError extends QuotaError {
  constructor(){super();this.name="CancellationQuotaError";this.message="La cuota de cancelaciones está llena; el operador debe revisarla.";}
}

/** Credentials remain in memory; only loopback can opt in to insecure HTTP. */
export class Transport {
  private readonly root: string;
  private readonly vault: string;
  private readonly token: string;
  private readonly request: Requester;
  private readonly device: string | undefined;
  private digestAvailable=false;
  constructor(base: string, vault: string, token: string, request: Requester, allowLoopbackHttp = false, device?:string) {
    if (!uuid.test(vault) || !/^[A-Za-z0-9_-]{43}$/.test(token) || (device!==undefined && !uuid.test(device))) throw new Error("Invalid server configuration");
    this.root = serverRoot(base,allowLoopbackHttp); this.vault = vault; this.token = token; this.request = request;this.device=device;
  }
  private async call(method: "GET" | "POST" | "PUT", endpoint: string, body?: string, noContent = false, revisionAck = false, digestAck = false, expectedCursor?:string): Promise<unknown> {
    const headers: Record<string,string> = {Authorization: `Bearer ${this.token}`, Accept: "application/json"};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if(expectedCursor!==undefined)headers["Jasync-If-Vault-Cursor"]=expectedCursor;
    const result = await this.request({url: `${this.root}/v1/vaults/${this.vault}/${endpoint}`,method,headers,body,throw:false,...(method==="POST" && endpoint==="ws-ticket"?{timeoutMs:10000}:{})});
    if (result.status === 429 && result.text.trim() === "quota exceeded") throw new QuotaError();
    if (result.status === 429 && result.text.trim() === "cancellation quota exceeded") throw new CancellationQuotaError();
    if (result.status < 200 || result.status >= 300) throw new TransportError(result.status);
    if(noContent) { if(result.status!==204) throw new Error("Invalid server response"); return null; }
    if(method==="GET" && endpoint==="device-capabilities"){
      if(result.status!==200)throw new Error("Invalid device capability inventory");
      return parseDeviceInventory(result.text);
    }
    if(method==="GET" && endpoint==="capabilities"){
      if(result.status!==200 || result.text.length>4096)throw new Error("Invalid server capability response");
      try{return parseFlatJson(result.text);}catch{throw new Error("Invalid server capability response");}
    }
    if(method==="GET" && endpoint==="device-capabilities/self"){
      if(result.status!==200 || result.text.length>1024)throw new Error("Invalid device capability readback");
      try{return parseFlatJson(result.text);}catch{throw new Error("Invalid device capability readback");}
    }
    if(method==="GET" && endpoint==="folder-mode"){
      if(result.status!==200 || result.text.length>1024)throw new Error("Invalid folder mode response");
      try{return parseFlatJson(result.text);}catch{throw new Error("Invalid folder mode response");}
    }
    if(method==="GET" && endpoint==="cursor"){
      if(result.status!==200 || result.text.length>1024)throw new Error("Invalid server response");
      try{return parseFlatJson(result.text);}catch{throw new Error("Invalid server response");}
    }
    if(method==="GET" && result.status!==200)throw new Error("Invalid server response");
    // An ambiguous acknowledgement must never clear durable work. The
    // current API returns HTTP 200 and exactly one canonical cursor field.
    if(revisionAck && (result.status!==200 || !/^\s*\{\s*"cursor"\s*:\s*"(?:0|[1-9][0-9]{0,18})"\s*\}\s*$/.test(result.text)))throw new Error("Invalid server response");
    if(digestAck && (result.status!==200 || !/^\s*\{\s*"cursor"\s*:\s*"(?:0|[1-9][0-9]{0,18})"\s*,\s*"digest"\s*:\s*"[A-Za-z0-9+/]{43}="\s*\}\s*$/.test(result.text)))throw new Error("Invalid server response");
    try { return parseUniqueJson(result.text); } catch { throw new Error("Invalid server response"); }
  }
  async submit(op: PendingOperation): Promise<string> {
    return this.submitWithCursor({...op});
  }
  /** Capability discovery covers one process, not other instances behind a proxy. */
  async submitConditional(input:PendingOperation,expectedCursor:string):Promise<string>{
    const op={...input};requireLegacyOperation(op);
    if(!validCursor(expectedCursor))throw new Error("Invalid conditional write");
    const value=await this.call("GET","capabilities");
    if(!value || typeof value!=="object" || Array.isArray(value) || (value as Record<string,unknown>).version!==1 || (value as Record<string,unknown>).legacy_cursor_precondition!==1)throw new Error("Server does not advertise legacy vault cursor precondition");
    return this.submitWithCursor(op,expectedCursor);
  }
  private async submitWithCursor(op:PendingOperation,expectedCursor?:string):Promise<string>{
    requireLegacyOperation(op);
    if(!validCursor(op.baseRevision))throw new Error("Invalid queued operation base");
    const body = JSON.stringify({operation_id:op.operationId,file_id:op.fileId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,nonce:op.nonce,ciphertext:op.ciphertext});
    let result:unknown;
    try{result=await this.call("POST","operations",body,false,true,false,expectedCursor);}
    catch(error){if(error instanceof TransportError && error.status===409)throw new RevisionConflictError();throw error;}
    if (!result || typeof result !== "object" || !validCursor((result as {cursor?: unknown}).cursor) || (result as {cursor:string}).cursor === "0") throw new Error("Invalid server response");
    const cursor=(result as {cursor:string}).cursor;
    if(BigInt(cursor)<=BigInt(op.baseRevision))throw new Error("Invalid server response");
    if(this.digestAvailable && this.device!==undefined){
      let response:unknown;
      try{response=await this.call("GET",`revisions/${cursor}/digest`,undefined,false,false,true);}
      catch(error){if(!(error instanceof TransportError && error.status===404))throw error;response=null;}
      if(response!==null){
        if(typeof response!=="object" || Array.isArray(response) || Object.keys(response).sort().join(",")!=="cursor,digest")throw new Error("Invalid server response");
        const value=response as Record<string,unknown>;
        if(value.cursor!==cursor || typeof value.digest!=="string" || value.digest.length!==44 || !isCanonicalBase64(value.digest))throw new Error("Invalid server response");
        if(value.digest!==await operationDigest(this.vault,this.device,op))throw new Error("Confirmed revision does not match queued operation");
        return cursor;
      }
    }
    const revision=await this.revision(cursor);
    if(revision.file_id!==op.fileId || revision.operation_id!==op.operationId || (this.device!==undefined && revision.device_id!==this.device) || revision.base_revision!==op.baseRevision || revision.kind!==op.kind || revision.protocol_version!==op.protocolVersion || revision.nonce!==op.nonce || revision.ciphertext!==op.ciphertext)throw new Error("Confirmed revision does not match queued operation");
    return cursor;
  }
  /** Fail closed before exchanging revisions with an incompatible server. */
  async requireSyncCapabilities():Promise<void>{
    const value=await this.call("GET","capabilities");
    if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Server does not advertise compatible synchronization");
    const capabilities=value as Record<string,unknown>;
    if(capabilities.version!==1 || capabilities.revision_protocol!==1 || capabilities.snapshot!==1 || capabilities.operation_cancellation!==1)throw new Error("Server does not advertise compatible synchronization");
    if(capabilities.device_capabilities!==undefined && capabilities.device_capabilities!==0 && capabilities.device_capabilities!==1)throw new Error("Invalid device capability advertisement");
    if(capabilities.device_capability_readback!==undefined && capabilities.device_capability_readback!==0 && capabilities.device_capability_readback!==1)throw new Error("Invalid device capability advertisement");
    // This client cannot yet receive folder revisions end to end. A false
    // declaration also retracts any stale positive declaration for its token.
    if(capabilities.device_capabilities===1){
      if(capabilities.device_capability_readback!==1)throw new Error("Server does not advertise device capability readback");
      await this.call("PUT","device-capabilities",JSON.stringify({folder_v4:false}),true);
      const confirmed=await this.call("GET","device-capabilities/self");
      if(!confirmed || typeof confirmed!=="object" || Array.isArray(confirmed) || Object.keys(confirmed).join(",")!=="folder_v4" || (confirmed as Record<string,unknown>).folder_v4!==false)throw new Error("Device capability readback differs");
    }
    this.digestAvailable=capabilities.revision_digest===1;
  }
  /** Informational snapshot only; it cannot authorize a format transition. */
  async deviceCapabilityInventory():Promise<DeviceCapability[]>{
    if(this.device===undefined)throw new Error("Device identity required for capability inventory");
    const devices=await this.call("GET","device-capabilities") as DeviceCapability[];
    if(!devices.some(item=>item.deviceId===this.device))throw new Error("Current device missing from capability inventory");
    return devices;
  }
  /** A point-in-time read; future callers must also enforce the vault fence. */
  async folderV4Mode():Promise<boolean>{
    const capabilities=await this.call("GET","capabilities");
    if(!capabilities || typeof capabilities!=="object" || Array.isArray(capabilities) || (capabilities as Record<string,unknown>).version!==1 || (capabilities as Record<string,unknown>).folder_mode_readback!==1)throw new Error("Server does not advertise folder mode readback");
    const value=await this.call("GET","folder-mode");
    if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).join(",")!=="folder_v4_enabled" || typeof (value as Record<string,unknown>).folder_v4_enabled!=="boolean")throw new Error("Invalid folder mode response");
    return (value as {folder_v4_enabled:boolean}).folder_v4_enabled;
  }
  /** A 204 confirms cancellation, including an idempotent retry. A 409 must
   * remain an error: it may mean the operation was already committed. */
  async cancelOperation(operationId:string):Promise<void>{
    if(!uuid.test(operationId))throw new Error("Invalid operation ID");
    const capabilities=await this.call("GET","capabilities");
    if(!capabilities || typeof capabilities!=="object" || Array.isArray(capabilities) || (capabilities as Record<string,unknown>).version!==1 || (capabilities as Record<string,unknown>).operation_cancellation!==1 || (capabilities as Record<string,unknown>).cancellation_readback!==1)throw new Error("Server does not advertise compatible operation cancellation");
    try{await this.call("POST",`operations/${operationId}/cancel`,undefined,true);}
    catch(error){if(error instanceof TransportError && error.status===409)throw new CancellationConflictError();throw error;}
    await this.call("GET",`operations/${operationId}/cancel`,undefined,true);
  }
  async eventTicket():Promise<string>{
    const result=await this.call("POST","ws-ticket");
    if(!result || typeof result!=="object" || Array.isArray(result) || Object.keys(result).join(",")!=="ticket" || typeof (result as {ticket?:unknown}).ticket!=="string" || !/^[A-Za-z0-9_-]{43}$/.test((result as {ticket:string}).ticket))throw new Error("Invalid server response");
    return (result as {ticket:string}).ticket;
  }
  eventURL():string{
    const url=new URL(`${this.root}/v1/vaults/${this.vault}/events`);
    url.protocol=url.protocol==="https:"?"wss:":"ws:";
    return url.toString();
  }
  async storeRecovery(envelope:RecoveryEnvelope):Promise<void> {
    if(envelope.vaultId!==this.vault)throw new Error("Vault does not match");
    await this.call("PUT","recovery",JSON.stringify({version:envelope.version,vault_id:envelope.vaultId,kdf:envelope.kdf,salt:envelope.salt,nonce:envelope.nonce,ciphertext:envelope.ciphertext}),true);
  }
  async recovery():Promise<RecoveryEnvelope> {
    const value=await this.call("GET","recovery");
    if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="ciphertext,kdf,nonce,salt,vault_id,version")throw new Error("Invalid server response");
    const data=value as Record<string,unknown>;
    if(data.version!==1 || data.vault_id!==this.vault || data.kdf!=="argon2id-v19-m65536-t3-p1" || typeof data.salt!=="string" || !/^[A-Za-z0-9_-]{22}$/.test(data.salt) || typeof data.nonce!=="string" || !/^[A-Za-z0-9_-]{16}$/.test(data.nonce) || typeof data.ciphertext!=="string" || !/^[A-Za-z0-9_-]{64}$/.test(data.ciphertext)) throw new Error("Invalid server response");
    return {version:1,vaultId:this.vault,kdf:"argon2id-v19-m65536-t3-p1",salt:data.salt,nonce:data.nonce,ciphertext:data.ciphertext};
  }
  async changes(after: string): Promise<RemoteRevision[]> {
    if (!validCursor(after)) throw new Error("Invalid cursor");
    const result = await this.call("GET",`changes?after=${after}`);
    if (!Array.isArray(result) || result.length > 1) throw new Error("Invalid server response");
    for (const item of result) {
      if (!validRemoteRevision(item) || BigInt(item.cursor) <= BigInt(after)) throw new Error("Invalid server response");
    }
    return result as RemoteRevision[];
  }
  async snapshot(cut?:string,after?:string):Promise<SnapshotPage>{
    if((cut!==undefined && !validCursor(cut)) || (after!==undefined && (!uuid.test(after) || cut===undefined)))throw new Error("Invalid snapshot request");
    const query=new URLSearchParams();if(cut!==undefined)query.set("cut",cut);if(after!==undefined)query.set("after",after);
    const encoded=query.toString(),result=await this.call("GET",`snapshot${encoded?`?${encoded}`:""}`);
    if(!result || typeof result!=="object" || Array.isArray(result))throw new Error("Invalid server response");
    const page=result as Record<string,unknown>;
    if(Object.keys(page).sort().join(",")!=="cut,items,next_after" || !validCursor(page.cut) || (cut!==undefined && page.cut!==cut) || !Array.isArray(page.items) || page.items.length>1 || typeof page.next_after!=="string")throw new Error("Invalid server response");
    for(const item of page.items){
      if(!validRemoteRevision(item) || BigInt(item.cursor)>BigInt(page.cut) || (after!==undefined && item.file_id<=after) || page.next_after!==item.file_id)throw new Error("Invalid server response");
    }
    if(page.items.length===0 && page.next_after!=="")throw new Error("Invalid server response");
    return {cut:page.cut,items:page.items as RemoteRevision[],nextAfter:page.next_after};
  }
  /** An old server may lack the compact endpoint; only HTTP 404 falls back. */
  async vaultCursor():Promise<string>{
    let value:unknown;
    try{value=await this.call("GET","cursor");}
    catch(error){if(error instanceof TransportError && error.status===404)return (await this.snapshot()).cut;throw error;}
    if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).join(",")!=="cursor" || !validCursor((value as Record<string,unknown>).cursor))throw new Error("Invalid server response");
    return (value as {cursor:string}).cursor;
  }
  async revision(id:string):Promise<RemoteRevision> {
    if(!validCursor(id) || id==="0")throw new Error("Invalid revision");
    const result=await this.call("GET",`revisions/${id}`);
    if(!validRemoteRevision(result) || result.cursor!==id)throw new Error("Invalid server response");
    return result;
  }
  /** Compare a previously computed digest; 404 permits full-revision fallback. */
  async verifyStoredRevisionDigest(id:string,expected:string):Promise<boolean>{
    if(!validCursor(id) || id==="0" || !/^[A-Za-z0-9+/]{43}=$/.test(expected) || !isCanonicalBase64(expected))throw new Error("Invalid revision digest");
    let value:unknown;
    try{value=await this.call("GET",`revisions/${id}/digest`,undefined,false,false,true);}
    catch(error){if(error instanceof TransportError && error.status===404)return false;throw error;}
    if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="cursor,digest")throw new Error("Invalid server response");
    const result=value as Record<string,unknown>;
    if(result.cursor!==id || typeof result.digest!=="string" || !/^[A-Za-z0-9+/]{43}=$/.test(result.digest) || !isCanonicalBase64(result.digest))throw new Error("Invalid server response");
    if(result.digest!==expected)throw new Error("Historical revision changed; recovery required");
    return true;
  }
  /** Verify a staged revision with a compact digest where advertised. */
  async verifyRevision(input:RemoteRevision):Promise<void>{
    const revision={...input};if(!validRemoteRevision(revision))throw new Error("Invalid staged revision");
    if(this.digestAvailable){
      let value:unknown;
      try{value=await this.call("GET",`revisions/${revision.cursor}/digest`,undefined,false,false,true);}
      catch(error){if(!(error instanceof TransportError && error.status===404))throw error;value=null;}
      if(value!==null){
        if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="cursor,digest")throw new Error("Invalid server response");
        const result=value as Record<string,unknown>;
        if(result.cursor!==revision.cursor || typeof result.digest!=="string" || result.digest.length!==44 || !isCanonicalBase64(result.digest))throw new Error("Invalid server response");
        const op:PendingOperation={operationId:revision.operation_id,fileId:revision.file_id,baseRevision:revision.base_revision,kind:revision.kind,protocolVersion:1,nonce:revision.nonce,ciphertext:revision.ciphertext};
        if(result.digest!==await operationDigest(this.vault,revision.device_id,op))throw new Error("Server revision differs from staged download; recovery required");
        return;
      }
    }
    if(!sameEncryptedRevision(await this.revision(revision.cursor),revision))throw new Error("Server revision differs from staged download; recovery required");
  }
  async history(fileId:string,before="0"):Promise<RemoteRevision[]> {
    if(!uuid.test(fileId) || !validCursor(before))throw new Error("Invalid history request");
    const result=await this.call("GET",`files/${fileId}/revisions?before=${before}`);
    if(!Array.isArray(result) || result.length>1)throw new Error("Invalid server response");
    for(const item of result)if(!validRemoteRevision(item) || item.file_id!==fileId || (before!=="0" && BigInt(item.cursor)>=BigInt(before)))throw new Error("Invalid server response");
    return result as RemoteRevision[];
  }
}
