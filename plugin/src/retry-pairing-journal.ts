import { encodeBase64 } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";
import type { SecretStore } from "./link.ts";

// Shared with the legacy pending record: never replace an unresolved attempt.
export const pairingPendingSecretId="jasync-pairing-pending";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const canonical=/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export type RetryPairingRecord={version:2|3;serverUrl:string;deviceId:string;secretId:string;code:string;token:string;vaultId:string|null};
export type RetryPairingView=Pick<RetryPairingRecord,"serverUrl"|"deviceId"|"secretId"|"vaultId"> & {cancelPending?:true};

function normalizeServer(base:string,allowLoopbackHttp:boolean):string{
  let url:URL;try{url=new URL(base);}catch{throw new Error("Invalid server configuration");}
  const loopback=["localhost","127.0.0.1","[::1]"].includes(url.hostname);
  if((url.protocol!=="https:" && !(allowLoopbackHttp && url.protocol==="http:" && loopback)) || url.username || url.password || url.search || url.hash)throw new Error("Invalid server configuration");
  return url.toString().replace(/\/$/,"");
}
export function parseRetryPairingRecord(raw:string|null):RetryPairingRecord|null{
  if(raw===null || raw==="")return null;
  if(raw.length>4096)throw new Error("Invalid pending pairing");
  let value:unknown;try{value=parseFlatJson(raw);}catch{throw new Error("Invalid pending pairing");}
  if(!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).sort().join(",")!=="code,deviceId,secretId,serverUrl,token,vaultId,version")throw new Error("Invalid pending pairing");
  const p=value as RetryPairingRecord;
  if((p.version!==2 && p.version!==3) || (p.version===3 && p.vaultId!==null) || typeof p.serverUrl!=="string" || typeof p.deviceId!=="string" || !uuid.test(p.deviceId) || p.secretId!==`jasync-${p.deviceId.replace(/-/g,"")}` || typeof p.code!=="string" || !canonical.test(p.code) || typeof p.token!=="string" || !canonical.test(p.token) || !(p.vaultId===null || (typeof p.vaultId==="string" && uuid.test(p.vaultId))))throw new Error("Invalid pending pairing");
  try{if(normalizeServer(p.serverUrl,true)!==p.serverUrl)throw new Error();}catch{throw new Error("Invalid pending pairing");}
  return p;
}
export function retryPairingView(p:RetryPairingRecord):RetryPairingView{return {serverUrl:p.serverUrl,deviceId:p.deviceId,secretId:p.secretId,vaultId:p.vaultId,...(p.version===3?{cancelPending:true as const}:{})};}

/** Synchronous readback detects ordinary write failures, not power-loss durability or cross-process races. */
export class RetryPairingJournal{
  private readonly secrets:SecretStore;
  constructor(secrets:SecretStore){this.secrets=secrets;}
  private raw():string|null{try{return this.secrets.getSecret(pairingPendingSecretId);}catch{throw new Error("Could not read secure pairing storage");}}
  read():RetryPairingRecord|null{return parseRetryPairingRecord(this.raw());}
  private write(record:RetryPairingRecord):void{
    const raw=JSON.stringify(record);
    try{this.secrets.setSecret(pairingPendingSecretId,raw);}catch{throw new Error("Could not update secure pairing storage");}
    if(this.raw()!==raw)throw new Error("Could not verify pending pairing");
  }
  prepare(base:string,code:string,allowLoopbackHttp=false):RetryPairingRecord{
    const serverUrl=normalizeServer(base,allowLoopbackHttp);
    if(!canonical.test(code))throw new Error("Invalid pairing code");
    const previous=this.raw();if(previous!==null && previous!=="")throw new Error("Pending pairing requires recovery");
    const deviceId=crypto.randomUUID(),bytes=new Uint8Array(32);let token:string;
    try{crypto.getRandomValues(bytes);token=encodeBase64(bytes).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");}
    finally{bytes.fill(0);}
    const record:RetryPairingRecord={version:2,serverUrl,deviceId,secretId:`jasync-${deviceId.replace(/-/g,"")}`,code,token,vaultId:null};
    this.write(record);return record;
  }
  confirm(expected:RetryPairingRecord,vaultId:string):RetryPairingRecord{
    if(!uuid.test(vaultId))throw new Error("Invalid pairing destination");
    const current=this.read();
    if(!current || JSON.stringify(current)!==JSON.stringify(expected))throw new Error("Pending pairing changed");
    if(current.version!==2)throw new Error("Pairing cancellation is pending");
    if(current.vaultId!==null && current.vaultId!==vaultId)throw new Error("Pending pairing destination changed");
    if(current.vaultId===vaultId)return current;
    const updated={...current,vaultId};this.write(updated);return updated;
  }
  startCancellation(expected:RetryPairingRecord):RetryPairingRecord{
    const current=this.read();
    if(!current || JSON.stringify(current)!==JSON.stringify(expected))throw new Error("Pending pairing changed");
    if(current.vaultId!==null)throw new Error("Pairing is already confirmed");
    if(current.version===3)return current;
    const updated:RetryPairingRecord={...current,version:3};this.write(updated);return updated;
  }
  recoverCancelledAttempt(expected:RetryPairingRecord,vaultId:string):RetryPairingRecord{
    if(!uuid.test(vaultId))throw new Error("Invalid pairing destination");
    const current=this.read();
    if(!current || JSON.stringify(current)!==JSON.stringify(expected) || current.version!==3)throw new Error("Pending pairing changed");
    const updated:RetryPairingRecord={...current,version:2,vaultId};this.write(updated);return updated;
  }
}
