import { redeemPairing } from "./transport.ts";
import { parseFlatJson } from "./flat-json.ts";
import type { Requester } from "./transport.ts";

export type DeviceLink = {serverUrl:string; vaultId:string; deviceId:string; secretId:string};
export interface SecretStore { setSecret(id:string,value:string):void; getSecret(id:string):string|null }
export interface LinkSettings { get():Promise<DeviceLink|null>; save(link:DeviceLink):Promise<void> }
const pendingId="jasync-pairing-pending",uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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

/** The code and resulting token must never be put in settings or error text. */
export class LinkCoordinator {
  private busy=false;
  private readonly secrets:SecretStore;
  private readonly settings:LinkSettings;
  private readonly request:Requester;
  constructor(secrets:SecretStore,settings:LinkSettings,request:Requester){this.secrets=secrets;this.settings=settings;this.request=request;}

  private readSecret(id:string):string|null{try{return this.secrets.getSecret(id);}catch{throw new Error("Could not read secure pairing storage");}}
  private writeSecret(id:string,value:string):void{try{this.secrets.setSecret(id,value);}catch{throw new Error("Could not update secure pairing storage");}}
  pendingLink():DeviceLink|null{const pending=parsePending(this.readSecret(pendingId));return pending?asLink(pending):null;}
  private async finish(p:Pending):Promise<DeviceLink>{
    const link=asLink(p),existing=await this.settings.get(),secret=this.readSecret(p.secretId);
    if(existing && !same(existing,link))throw new Error("Pending pairing belongs to another linked device");
    if(secret!==null && secret!==p.token)throw new Error("Pending pairing credential differs");
    if(secret===null){this.writeSecret(p.secretId,p.token);if(this.readSecret(p.secretId)!==p.token)throw new Error("Could not verify pairing credential");}
    if(!existing){try{await this.settings.save(link);}catch{throw new Error("Could not save pairing settings; pending pairing requires recovery");}}
    const saved=await this.settings.get();if(!saved || !same(saved,link))throw new Error("Could not verify pairing settings");
    this.writeSecret(pendingId,"");
    const remaining=this.readSecret(pendingId);if(remaining!==null && remaining!=="")throw new Error("Could not finalize pending pairing");
    return link;
  }
  async recoverPending(expected:DeviceLink):Promise<DeviceLink>{
    if(this.busy || activeStores.has(this.secrets))throw new Error("A pairing is already in progress");this.busy=true;activeStores.add(this.secrets);
    try{const pending=parsePending(this.readSecret(pendingId));if(!pending || !same(asLink(pending),expected))throw new Error("Pending pairing changed");return await this.finish(pending);}
    finally{this.busy=false;activeStores.delete(this.secrets);}
  }
  async link(serverUrl:string,code:string,allowLoopbackHttp=false):Promise<DeviceLink>{
    if(this.busy || activeStores.has(this.secrets))throw new Error("A pairing is already in progress");
    this.busy=true;activeStores.add(this.secrets);
    try {
      if(await this.settings.get())throw new Error("Device already linked");
      if(parsePending(this.readSecret(pendingId)))throw new Error("Pending pairing requires recovery");
      // If the response is lost, the server consumes the code; obtain another.
      const result=await redeemPairing(serverUrl,code,this.request,allowLoopbackHttp);
      const secretId=`jasync-${result.deviceId.replace(/-/g,"")}`;
      const link={serverUrl:new URL(serverUrl).toString().replace(/\/$/,""),vaultId:result.vaultId,deviceId:result.deviceId,secretId};
      const pending:Pending={version:1,...link,token:result.token};
      this.writeSecret(pendingId,JSON.stringify(pending));
      const saved=parsePending(this.readSecret(pendingId));if(!saved || !same(asLink(saved),link) || saved.token!==result.token)throw new Error("Could not preserve pending pairing");
      return await this.finish(saved);
    } finally { this.busy=false;activeStores.delete(this.secrets); }
  }
}
