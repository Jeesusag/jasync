import { validOperation } from "./queue.ts";
import type { PendingOperation } from "./queue";
import { CancellationConflictError,CancellationQuotaError,operationDigest,QuotaError,RevisionConflictError,serverRoot,TransportError,hasRemoteRevisionFields } from "./transport.ts";
import type { RemoteRevision,Requester } from "./transport";
import { isCanonicalBase64 } from "./base64.ts";
import { parseUniqueJson } from "./unique-json.ts";
import { sameEncryptedRevision } from "./revision-identity.ts";

export type RemoteRevisionV2=Omit<RemoteRevision,"protocol_version"> & {protocol_version:2;payload_format:1|2|3|4};
export type CompatibleRevision=RemoteRevision|RemoteRevisionV2;
export type CompatibleSnapshot={cut:string;items:CompatibleRevision[];nextAfter:string};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor=/^(0|[1-9][0-9]{0,18})$/;
const validCursor=(v:unknown):v is string=>typeof v==="string" && cursor.test(v) && BigInt(v)<=9223372036854775807n;

/** Checks fields and bounds only; callers must validate ciphertext encoding. */
export function hasCompatibleRevisionFields(value:unknown):value is CompatibleRevision{
  if(hasRemoteRevisionFields(value))return true;
  if(!value || typeof value!=="object" || Array.isArray(value))return false;
  const r=value as Record<string,unknown>;
  if(Object.keys(r).sort().join(",")!=="base_revision,ciphertext,cursor,device_id,file_id,kind,nonce,operation_id,payload_format,protocol_version" || r.protocol_version!==2 || ![1,2,3,4].includes(r.payload_format as number))return false;
  const {payload_format:_,protocol_version:__,...common}=r;
  return hasRemoteRevisionFields({...common,protocol_version:1});
}
export function validCompatibleRevision(value:unknown):value is CompatibleRevision{
  return hasCompatibleRevisionFields(value) && isCanonicalBase64(value.ciphertext);
}

/** Explicit experimental transport; it does not enable the vault transition. */
export class TransportV2 {
  private readonly root:string;
  private readonly vault:string;
  private readonly device:string;
  private readonly token:string;
  private readonly request:Requester;
  constructor(base:string,vault:string,device:string,token:string,request:Requester,allowLoopbackHttp=false){
    if(!uuid.test(vault) || !uuid.test(device) || !/^[A-Za-z0-9_-]{43}$/.test(token))throw new Error("Invalid server configuration");
    this.root=serverRoot(base,allowLoopbackHttp);
    this.vault=vault;this.device=device;this.token=token;this.request=request;
  }
  private async call(method:"GET"|"POST",path:string,body?:string,expectedCursor?:string):Promise<{status:number;text:string}>{
    const headers:Record<string,string>={Authorization:`Bearer ${this.token}`,Accept:"application/json"};
    if(body!==undefined)headers["Content-Type"]="application/json";
    if(expectedCursor!==undefined)headers["Jasync-If-Vault-Cursor"]=expectedCursor;
    return this.request({url:`${this.root}/v2/vaults/${this.vault}/${path}`,method,headers,body,throw:false,...(method==="POST" && path==="ws-ticket"?{timeoutMs:10000}:{})});
  }
  private async legacyRead(path:string):Promise<unknown>{
    const response=await this.request({url:`${this.root}/v1/vaults/${this.vault}/${path}`,method:"GET",headers:{Authorization:`Bearer ${this.token}`,Accept:"application/json"},throw:false});
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    if(response.status!==200)throw new Error("Invalid server response");
    return this.parsed(response.text,4096);
  }
  private parsed(text:string,max:number):unknown{
    if(text.length>max)throw new Error("Invalid server response");
    try{return parseUniqueJson(text);}catch{throw new Error("Invalid server response");}
  }
  /** Verify the server fence and this device's declaration without changing either. */
  async requireSyncCapabilities():Promise<void>{
    const value=await this.legacyRead("capabilities");
    if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid server capability response");
    const caps=value as Record<string,unknown>;
    if(caps.version!==1 || caps.revision_protocol!==0 || caps.folder_revision_rest!==1 || caps.folder_mode_readback!==1 || caps.device_capability_readback!==1 || caps.snapshot!==1 || caps.operation_cancellation!==1 || caps.cancellation_readback!==1)throw new Error("Server does not advertise compatible version 2 synchronization");
    const mode=await this.legacyRead("folder-mode");
    if(!mode || typeof mode!=="object" || Array.isArray(mode) || Object.keys(mode).join(",")!=="folder_v4_enabled" || (mode as Record<string,unknown>).folder_v4_enabled!==true)throw new Error("Folder protocol is not enabled");
    const self=await this.legacyRead("device-capabilities/self");
    if(!self || typeof self!=="object" || Array.isArray(self) || Object.keys(self).join(",")!=="folder_v4" || (self as Record<string,unknown>).folder_v4!==true)throw new Error("Device has not declared folder support");
  }
  async revision(id:string):Promise<CompatibleRevision>{
    if(!validCursor(id) || id==="0")throw new Error("Invalid revision");
    const response=await this.call("GET",`revisions/${id}`);
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    const value=this.parsed(response.text,35_001_000);
    if(response.status!==200 || !validCompatibleRevision(value) || value.cursor!==id)throw new Error("Invalid server response");
    return value;
  }
  async verifyRevision(input:CompatibleRevision):Promise<void>{
    const revision={...input};if(!validCompatibleRevision(revision))throw new Error("Invalid staged revision");
    const response=await this.call("GET",`revisions/${revision.cursor}/digest`);
    if(response.status===404){if(!sameEncryptedRevision(await this.revision(revision.cursor),revision))throw new Error("Server revision differs from staged download; recovery required");return;}
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    const value=this.parsed(response.text,1024);
    if(response.status!==200 || !value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="cursor,digest")throw new Error("Invalid server response");
    const result=value as Record<string,unknown>;
    if(result.cursor!==revision.cursor || typeof result.digest!=="string" || result.digest.length!==44 || !isCanonicalBase64(result.digest))throw new Error("Invalid server response");
    const fields={operationId:revision.operation_id,fileId:revision.file_id,baseRevision:revision.base_revision,kind:revision.kind,nonce:revision.nonce,ciphertext:revision.ciphertext};
    const op:PendingOperation=revision.protocol_version===2?{...fields,protocolVersion:2,payloadFormat:revision.payload_format}:{...fields,protocolVersion:1};
    if(result.digest!==await operationDigest(this.vault,revision.device_id,op))throw new Error("Server revision differs from staged download; recovery required");
  }
  async changes(after:string):Promise<CompatibleRevision[]>{
    if(!validCursor(after))throw new Error("Invalid cursor");
    const response=await this.call("GET",`changes?after=${after}`);
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    const value=this.parsed(response.text,35_001_000);
    if(response.status!==200 || !Array.isArray(value) || value.length>1 || value.some(item=>!validCompatibleRevision(item) || BigInt(item.cursor)!==BigInt(after)+1n))throw new Error("Invalid server response");
    return value as CompatibleRevision[];
  }
  async snapshot(cut?:string,after?:string):Promise<CompatibleSnapshot>{
    if((cut!==undefined && !validCursor(cut)) || (after!==undefined && (!uuid.test(after) || cut===undefined)))throw new Error("Invalid snapshot request");
    const query=new URLSearchParams();if(cut!==undefined)query.set("cut",cut);if(after!==undefined)query.set("after",after);
    const encoded=query.toString(),response=await this.call("GET",`snapshot${encoded?`?${encoded}`:""}`);
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    const value=this.parsed(response.text,35_001_000);
    if(response.status!==200 || !value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid server response");
    const page=value as Record<string,unknown>;
    if(Object.keys(page).sort().join(",")!=="cut,items,next_after" || !validCursor(page.cut) || (cut!==undefined && page.cut!==cut) || !Array.isArray(page.items) || page.items.length>1 || typeof page.next_after!=="string")throw new Error("Invalid server response");
    for(const item of page.items)if(!validCompatibleRevision(item) || BigInt(item.cursor)>BigInt(page.cut) || (after!==undefined && item.file_id<=after) || page.next_after!==item.file_id)throw new Error("Invalid server response");
    if(page.items.length===0 && page.next_after!=="")throw new Error("Invalid server response");
    return {cut:page.cut,items:page.items as CompatibleRevision[],nextAfter:page.next_after};
  }
  /** Older servers fall back only on HTTP 404, not on authorization errors. */
  async vaultCursor():Promise<string>{
    const response=await this.call("GET","cursor");
    if(response.status===404)return (await this.snapshot()).cut;
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    const value=this.parsed(response.text,1024);
    if(response.status!==200 || !value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).join(",")!=="cursor" || !validCursor((value as Record<string,unknown>).cursor))throw new Error("Invalid server response");
    return (value as {cursor:string}).cursor;
  }
  async history(fileId:string,before="0"):Promise<CompatibleRevision[]>{
    if(!uuid.test(fileId) || !validCursor(before))throw new Error("Invalid history request");
    const response=await this.call("GET",`files/${fileId}/revisions?before=${before}`);
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    const value=this.parsed(response.text,35_001_000);
    if(response.status!==200 || !Array.isArray(value) || value.length>1 || value.some(item=>!validCompatibleRevision(item) || item.file_id!==fileId || (before!=="0" && BigInt(item.cursor)>=BigInt(before))))throw new Error("Invalid server response");
    return value as CompatibleRevision[];
  }
  /** Both a cancellation receipt and its readback are required. */
  async cancelOperation(operationId:string):Promise<void>{
    if(!uuid.test(operationId))throw new Error("Invalid operation ID");
    const value=await this.legacyRead("capabilities");
    if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid server capability response");
    const flags=value as Record<string,unknown>;
    if(flags.version!==1 || flags.operation_cancellation!==1 || flags.cancellation_readback!==1 || flags.folder_revision_rest!==1)throw new Error("Server does not advertise compatible operation cancellation");
    for(const method of ["POST","GET"] as const){
      const response=await this.call(method,`operations/${operationId}/cancel`);
      if(method==="POST" && response.status===409)throw new CancellationConflictError();
      if(response.status===429 && response.text.trim()==="quota exceeded")throw new CancellationQuotaError();
      if(response.status<200 || response.status>=300)throw new TransportError(response.status);
      if(response.status!==204 || response.text!=="")throw new Error("Invalid server response");
    }
  }
  async eventTicket():Promise<string>{
    const response=await this.call("POST","ws-ticket");
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    const value=this.parsed(response.text,1024);
    if(response.status!==200 || !value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).join(",")!=="ticket" || typeof (value as {ticket?:unknown}).ticket!=="string" || !/^[A-Za-z0-9_-]{43}$/.test((value as {ticket:string}).ticket))throw new Error("Invalid server response");
    return (value as {ticket:string}).ticket;
  }
  eventURL():string{
    const url=new URL(`${this.root}/v2/vaults/${this.vault}/events`);url.protocol=url.protocol==="https:"?"wss:":"ws:";return url.toString();
  }
  /** A returned cursor is usable only after verifying the committed content. */
  async submit(input:PendingOperation):Promise<string>{
    return this.submitWithCursor(input);
  }
  /** The caller must provide a fully authenticated snapshot cut. Capability
   * discovery is per process and cannot fence older instances behind a proxy. */
  async submitConditional(input:PendingOperation,expectedCursor:string):Promise<string>{
    const op={...input};
    if(!validCursor(expectedCursor) || op.protocolVersion!==2)throw new Error("Invalid conditional write");
    const value=await this.legacyRead("capabilities");
    if(!value || typeof value!=="object" || Array.isArray(value) || (value as Record<string,unknown>).version!==1 || (value as Record<string,unknown>).vault_cursor_precondition!==1)throw new Error("Server does not advertise vault cursor precondition");
    return this.submitWithCursor(op,expectedCursor);
  }
  private async submitWithCursor(input:PendingOperation,expectedCursor?:string):Promise<string>{
    const op={...input};
    if(!await validOperation(op))throw new Error("Invalid encrypted operation");
    const body=JSON.stringify({operation_id:op.operationId,file_id:op.fileId,base_revision:op.baseRevision,kind:op.kind,protocol_version:op.protocolVersion,...(op.protocolVersion===2?{payload_format:op.payloadFormat}:{}),nonce:op.nonce,ciphertext:op.ciphertext});
    const response=await this.call("POST","operations",body,expectedCursor);
    if(response.status===409)throw new RevisionConflictError();
    if(response.status===429 && response.text.trim()==="quota exceeded")throw new QuotaError();
    if(response.status<200 || response.status>=300)throw new TransportError(response.status);
    if(response.status!==200 || !/^\s*\{\s*"cursor"\s*:\s*"(?:0|[1-9][0-9]{0,18})"\s*\}\s*$/.test(response.text))throw new Error("Invalid server response");
    const ack=this.parsed(response.text,1024) as {cursor:unknown};
    if(!validCursor(ack.cursor) || ack.cursor==="0" || BigInt(ack.cursor)<=BigInt(op.baseRevision))throw new Error("Invalid server response");
    const id=ack.cursor,digest=await this.call("GET",`revisions/${id}/digest`);
    if(digest.status===404){
      const r=await this.revision(id);
      if(r.file_id!==op.fileId || r.operation_id!==op.operationId || r.device_id!==this.device || r.base_revision!==op.baseRevision || r.kind!==op.kind || r.protocol_version!==op.protocolVersion || (r.protocol_version===2 && (op.protocolVersion!==2 || r.payload_format!==op.payloadFormat)) || r.nonce!==op.nonce || r.ciphertext!==op.ciphertext)throw new Error("Confirmed revision does not match queued operation");
      return id;
    }
    if(digest.status<200 || digest.status>=300)throw new TransportError(digest.status);
    const value=this.parsed(digest.text,1024);
    if(digest.status!==200 || !value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="cursor,digest")throw new Error("Invalid server response");
    const result=value as Record<string,unknown>;
    if(result.cursor!==id || typeof result.digest!=="string" || result.digest.length!==44 || !isCanonicalBase64(result.digest))throw new Error("Invalid server response");
    if(result.digest!==await operationDigest(this.vault,this.device,op))throw new Error("Confirmed revision does not match queued operation");
    return id;
  }
}
