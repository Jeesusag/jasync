import { cancelPairingRetryable,redeemPairingRetryable } from "./transport.ts";
import { parseFlatJson } from "./flat-json.ts";
import type { Requester } from "./transport.ts";
import { pairingPendingSecretId,parseRetryPairingRecord,RetryPairingJournal,retryPairingView } from "./retry-pairing-journal.ts";
import type { RetryPairingRecord,RetryPairingView } from "./retry-pairing-journal.ts";

export type DeviceLink = {serverUrl:string; vaultId:string; deviceId:string; secretId:string};
export interface SecretStore { setSecret(id:string,value:string):void; getSecret(id:string):string|null }
export interface LinkSettings { get():Promise<DeviceLink|null>; save(link:DeviceLink):Promise<void> }
const pendingId=pairingPendingSecretId,uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const activeStores=new WeakSet<object>();
type Pending=DeviceLink & {version:1;token:string};
function parsePending(raw:string|null):Pending|null{
  if(raw===null || raw==="")return null;
  if(raw.length>4096)throw new Error("Invalid pending pairing");
  let value:unknown;try{value=parseFlatJson(raw);}catch{throw new Error("Invalid pending pairing");}
  if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="deviceId,secretId,serverUrl,token,vaultId,version")throw new Error("Invalid pending pairing");
  const p=value as Pending;
  if(p.version!==1 || typeof p.vaultId!=="string" || !uuid.test(p.vaultId) || typeof p.deviceId!=="string" || !uuid.test(p.deviceId) || p.secretId!==`jasync-${p.deviceId.replace(/-/g,"")}` || typeof p.token!=="string" || !/^[A-Za-z0-9_-]{43}$/.test(p.token) || typeof p.serverUrl!=="string")throw new Error("Invalid pending pairing");
  let url:URL;try{url=new URL(p.serverUrl);}catch{throw new Error("Invalid pending pairing");}
  const loopback=["localhost","127.0.0.1","[::1]"].includes(url.hostname);
  if((url.protocol!=="https:" && !(url.protocol==="http:" && loopback)) || url.username || url.password || url.search || url.hash || url.toString().replace(/\/$/,"")!==p.serverUrl)throw new Error("Invalid pending pairing");
  return p;
}
function asLink(p:Pending):DeviceLink{return {serverUrl:p.serverUrl,vaultId:p.vaultId,deviceId:p.deviceId,secretId:p.secretId};}
function same(a:DeviceLink,b:DeviceLink):boolean{return a.serverUrl===b.serverUrl && a.vaultId===b.vaultId && a.deviceId===b.deviceId && a.secretId===b.secretId;}
function sameView(a:RetryPairingView,b:RetryPairingView):boolean{return a.serverUrl===b.serverUrl && a.vaultId===b.vaultId && a.deviceId===b.deviceId && a.secretId===b.secretId && a.expectedVaultId===b.expectedVaultId && !!a.cancelPending===!!b.cancelPending;}

/** The code and resulting token must never be put in settings or error text. */
export class LinkCoordinator {
  private busy=false;
  private readonly secrets:SecretStore;
  private readonly settings:LinkSettings;
  private readonly request:Requester;
  constructor(secrets:SecretStore,settings:LinkSettings,request:Requester){this.secrets=secrets;this.settings=settings;this.request=request;}

  private readSecret(id:string):string|null{try{return this.secrets.getSecret(id);}catch{throw new Error("Could not read secure pairing storage");}}
  private writeSecret(id:string,value:string):void{try{this.secrets.setSecret(id,value);}catch{throw new Error("Could not update secure pairing storage");}}
  private pending(raw:string|null=this.readSecret(pendingId)):Pending|RetryPairingRecord|null{
    if(raw===null || raw==="")return null;
    let value:unknown;try{value=parseFlatJson(raw);}catch{throw new Error("Invalid pending pairing");}
    if(value && typeof value==="object" && [2,3,4,5].includes((value as {version?:number}).version??0))return parseRetryPairingRecord(raw);
    return parsePending(raw);
  }
  pendingLink():RetryPairingView|null{const pending=this.pending();return pending?(pending.version===1?asLink(pending):retryPairingView(pending)):null;}
  private async finish(p:Pending,expectedRaw:string):Promise<DeviceLink>{
    const link=asLink(p),existing=await this.settings.get(),secret=this.readSecret(p.secretId);
    if(existing && !same(existing,link))throw new Error("Pending pairing belongs to another linked device");
    if(this.readSecret(pendingId)!==expectedRaw)throw new Error("Pending pairing changed");
    if(secret!==null && secret!==p.token)throw new Error("Pending pairing credential differs");
    if(secret===null){this.writeSecret(p.secretId,p.token);if(this.readSecret(p.secretId)!==p.token)throw new Error("Could not verify pairing credential");}
    if(!existing){try{await this.settings.save(link);}catch{throw new Error("Could not save pairing settings; pending pairing requires recovery");}}
    const saved=await this.settings.get();if(!saved || !same(saved,link))throw new Error("Could not verify pairing settings");
    if(this.readSecret(pendingId)!==expectedRaw)throw new Error("Pending pairing changed");
    this.writeSecret(pendingId,"");
    const remaining=this.readSecret(pendingId);if(remaining!==null && remaining!=="")throw new Error("Could not finalize pending pairing");
    return link;
  }
  async recoverPending(expected:RetryPairingView):Promise<DeviceLink|null>{
    if(this.busy || activeStores.has(this.secrets))throw new Error("A pairing is already in progress");this.busy=true;activeStores.add(this.secrets);
    try{
      const raw=this.readSecret(pendingId),pending=this.pending(raw);if(!pending || raw===null || !sameView(pending.version===1?asLink(pending):retryPairingView(pending),expected))throw new Error("Pending pairing changed");
      if(pending.version!==1 && pending.vaultId===null){
        if(await this.settings.get())throw new Error("Device already linked");
        const result=await redeemPairingRetryable(pending.serverUrl,pending.code,pending.deviceId,pending.token,this.request,pending.serverUrl.startsWith("http://"),pending.expectedVaultId);
        const journal=new RetryPairingJournal(this.secrets);
        if(pending.version===3 || pending.version===5)journal.recoverCancelledAttempt(pending,result.vaultId);else journal.confirm(pending,result.vaultId);
        return null; // The destination must be shown before finalizing.
      }
      const p:Pending=pending.version===1?pending:{version:1,serverUrl:pending.serverUrl,vaultId:pending.vaultId!,deviceId:pending.deviceId,secretId:pending.secretId,token:pending.token};
      return await this.finish(p,raw);
    }
    finally{this.busy=false;activeStores.delete(this.secrets);}
  }
  async cancelPending(expected:RetryPairingView):Promise<void>{
    if(this.busy || activeStores.has(this.secrets))throw new Error("A pairing is already in progress");this.busy=true;activeStores.add(this.secrets);
    try{
      const raw=this.readSecret(pendingId),pending=this.pending(raw);
      if(!pending || pending.version===1 || !sameView(retryPairingView(pending),expected))throw new Error("Pending pairing changed");
      if(pending.vaultId!==null || await this.settings.get())throw new Error("Pairing is already confirmed");
      const journal=new RetryPairingJournal(this.secrets),marked=journal.startCancellation(pending),markedRaw=this.readSecret(pendingId);
      if(markedRaw===null || JSON.stringify(marked)!==markedRaw)throw new Error("Pending pairing changed");
      await cancelPairingRetryable(marked.serverUrl,marked.code,marked.deviceId,marked.token,this.request,marked.serverUrl.startsWith("http://"),marked.expectedVaultId);
      if(await this.settings.get() || this.readSecret(pendingId)!==markedRaw)throw new Error("Pending pairing changed");
      this.writeSecret(pendingId,"");
      const remaining=this.readSecret(pendingId);if(remaining!==null && remaining!=="")throw new Error("Could not finalize pairing cancellation");
    }finally{this.busy=false;activeStores.delete(this.secrets);}
  }
  async link(serverUrl:string,code:string,allowLoopbackHttp=false,expectedVaultId?:string):Promise<RetryPairingView>{
    if(this.busy || activeStores.has(this.secrets))throw new Error("A pairing is already in progress");
    this.busy=true;activeStores.add(this.secrets);
    try {
      if(await this.settings.get())throw new Error("Device already linked");
      const journal=new RetryPairingJournal(this.secrets),pending=journal.prepare(serverUrl,code,allowLoopbackHttp,expectedVaultId);
      if(await this.settings.get())throw new Error("Device already linked");
      const result=await redeemPairingRetryable(pending.serverUrl,pending.code,pending.deviceId,pending.token,this.request,allowLoopbackHttp,pending.expectedVaultId);
      return retryPairingView(journal.confirm(pending,result.vaultId));
    } finally { this.busy=false;activeStores.delete(this.secrets); }
  }
}
