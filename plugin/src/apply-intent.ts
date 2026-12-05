import { validatePath } from "./paths.ts";
import type { AtomicStorage } from "./queue";

export type ApplyIntent={fileId:string;revision:string;baseRevision:string;path:string;expected:string|null;desired:string};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const decimal=/^(0|[1-9][0-9]{0,18})$/;
const encoder=new TextEncoder();
const limit=25*1024*1024;
function b64(bytes:Uint8Array):string{let raw="";for(let i=0;i<bytes.length;i+=0x8000)raw+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return btoa(raw);}
function decode(value:unknown,limitBytes:number):Uint8Array<ArrayBuffer>{
  if(typeof value!=="string" || value.length>Math.ceil(limitBytes/3)*4)throw new Error("Invalid intent envelope");
  let raw:string;try{raw=atob(value);}catch{throw new Error("Invalid intent envelope");}
  if(raw.length>limitBytes || btoa(raw)!==value)throw new Error("Invalid intent envelope");return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
function check(intent:ApplyIntent,fileId:string,configDir:string):void {
  if(!intent || typeof intent!=="object" || Array.isArray(intent) || Object.keys(intent).sort().join(",")!=="baseRevision,desired,expected,fileId,path,revision" || intent.fileId!==fileId || typeof intent.path!=="string" || typeof intent.desired!=="string" || (intent.expected!==null && typeof intent.expected!=="string") || typeof intent.revision!=="string" || !decimal.test(intent.revision) || typeof intent.baseRevision!=="string" || !decimal.test(intent.baseRevision) || BigInt(intent.revision)>9223372036854775807n || BigInt(intent.revision)<=BigInt(intent.baseRevision) || (intent.baseRevision==="0")!==(intent.expected===null))throw new Error("Invalid apply intent");
  validatePath(intent.path,configDir);if(!intent.path.toLowerCase().endsWith(".md"))throw new Error("Only Markdown is supported");
  if(encoder.encode(intent.desired).byteLength>limit || (intent.expected!==null && encoder.encode(intent.expected).byteLength>limit))throw new Error("Apply intent too large");
}

/** Encrypted write-ahead intent; must use a separately derived per-device key. */
export class EncryptedApplyIntent {
  private readonly storage:AtomicStorage;private readonly key:CryptoKey;private readonly fileId:string;private readonly aad:Uint8Array<ArrayBuffer>;private readonly configDir:string;
  private chain:Promise<void>=Promise.resolve();private poisoned=false;
  constructor(storage:AtomicStorage,key:CryptoKey,vaultId:string,fileId:string,configDir=".obsidian"){
    if(!uuid.test(vaultId)||!uuid.test(fileId)||key.type!=="secret"||key.algorithm.name!=="AES-GCM"||(key.algorithm as AesKeyAlgorithm).length!==256)throw new Error("Invalid intent configuration");
    this.storage=storage;this.key=key;this.fileId=fileId;this.configDir=configDir;this.aad=encoder.encode(JSON.stringify(["jasync-apply-intent",1,vaultId,fileId]));
  }
  private run<T>(task:()=>Promise<T>):Promise<T>{const result=this.chain.then(()=>{if(this.poisoned)throw new Error("Intent journal must be reopened");return task();});this.chain=result.then(()=>undefined,()=>undefined);return result;}
  private async read():Promise<ApplyIntent|null>{
    const raw=await this.storage.read();if(raw===null)return null;
    let envelope:unknown;try{envelope=JSON.parse(raw);}catch{throw new Error("Invalid intent envelope");}
    if(!envelope||typeof envelope!=="object"||Array.isArray(envelope))throw new Error("Invalid intent envelope");
    const data=envelope as Record<string,unknown>;if(Object.keys(data).sort().join(",")!=="ciphertext,nonce,version"||data.version!==1)throw new Error("Invalid intent envelope");
    const nonce=decode(data.nonce,12);if(nonce.byteLength!==12)throw new Error("Invalid intent envelope");
    const cipher=decode(data.ciphertext,2*limit+4096);if(cipher.byteLength<16)throw new Error("Invalid intent envelope");
    const plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,cipher));
    try{const value:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain));if(value===null)return null;check(value as ApplyIntent,this.fileId,this.configDir);return value as ApplyIntent;}finally{plain.fill(0);}
  }
  get():Promise<ApplyIntent|null>{return this.run(()=>this.read());}
  private async write(value:ApplyIntent|null):Promise<void>{
    const plain=encoder.encode(JSON.stringify(value)),nonce=crypto.getRandomValues(new Uint8Array(12));
    try{if(plain.byteLength>2*limit+4080)throw new Error("Encoded apply intent too large");const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,plain);try{await this.storage.replace(JSON.stringify({version:1,nonce:b64(nonce),ciphertext:b64(new Uint8Array(cipher))}));}catch(error){this.poisoned=true;throw error;}}finally{plain.fill(0);}
  }
  begin(intent:ApplyIntent):Promise<void>{return this.run(async()=>{check(intent,this.fileId,this.configDir);if(await this.read())throw new Error("An apply intent is already pending");await this.write(intent);});}
  clear(revision:string):Promise<void>{return this.run(async()=>{const current=await this.read();if(!current || current.revision!==revision)throw new Error("Unexpected apply intent");await this.write(null);});}
}
