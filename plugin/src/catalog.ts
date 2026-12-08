import { collisionKey,validatePath } from "./paths.ts";
import type { AtomicStorage } from "./queue";
import { decodeBase64,encodeBase64 as b64 } from "./base64.ts";

export type CatalogEntry={fileId:string;path:string};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxBytes=4*1024*1024,encoder=new TextEncoder();
function decode(value:unknown,max:number):Uint8Array<ArrayBuffer>{
  if(typeof value!=="string" || value.length>Math.ceil(max/3)*4)throw new Error("Invalid catalog envelope");
  try{return decodeBase64(value,max);}catch{throw new Error("Invalid catalog envelope");}
}
function validate(entries:unknown,configDir:string):asserts entries is CatalogEntry[]{
  if(!Array.isArray(entries)||entries.length>10000)throw new Error("Invalid catalog");
  const ids=new Set<string>(),paths=new Set<string>();
  for(const value of entries){
    if(!value||typeof value!=="object"||Array.isArray(value) || Object.keys(value).sort().join(",")!=="fileId,path" || typeof value.fileId!=="string" || !uuid.test(value.fileId) || typeof value.path!=="string")throw new Error("Invalid catalog entry");
    validatePath(value.path,configDir);const key=collisionKey(value.path,configDir);
    if(ids.has(value.fileId)||paths.has(key))throw new Error("Duplicate catalog entry");ids.add(value.fileId);paths.add(key);
  }
}

/** Encrypted path-to-ID mapping. One runtime must own this store per vault. */
export class EncryptedCatalog {
  private readonly storage:AtomicStorage;private readonly key:CryptoKey;private readonly aad:Uint8Array<ArrayBuffer>;private readonly configDir:string;
  private chain:Promise<void>=Promise.resolve();private poisoned=false;
  constructor(storage:AtomicStorage,key:CryptoKey,vaultId:string,deviceId:string,configDir=".obsidian"){
    if(!uuid.test(vaultId)||!uuid.test(deviceId)||key.type!=="secret"||key.algorithm.name!=="AES-GCM"||(key.algorithm as AesKeyAlgorithm).length!==256)throw new Error("Invalid catalog configuration");
    this.storage=storage;this.key=key;this.configDir=configDir;this.aad=encoder.encode(JSON.stringify(["jasync-catalog",1,vaultId,deviceId]));
  }
  private run<T>(task:()=>Promise<T>):Promise<T>{const result=this.chain.then(()=>{if(this.poisoned)throw new Error("Catalog must be reopened");return task();});this.chain=result.then(()=>undefined,()=>undefined);return result;}
  private async read():Promise<CatalogEntry[]>{
    const raw=await this.storage.read();if(raw===null)return [];
    let envelope:unknown;try{envelope=JSON.parse(raw);}catch{throw new Error("Invalid catalog envelope");}
    if(!envelope||typeof envelope!=="object"||Array.isArray(envelope))throw new Error("Invalid catalog envelope");
    const data=envelope as Record<string,unknown>;if(Object.keys(data).sort().join(",")!=="ciphertext,nonce,version" || data.version!==1)throw new Error("Invalid catalog envelope");
    const nonce=decode(data.nonce,12),ciphertext=decode(data.ciphertext,maxBytes+16);if(nonce.length!==12 || ciphertext.length<16)throw new Error("Invalid catalog envelope");
    const plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,ciphertext));
    try{const parsed:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain));validate(parsed,this.configDir);return parsed.map(value=>({...value}));}finally{plain.fill(0);}
  }
  list():Promise<CatalogEntry[]>{return this.run(()=>this.read());}
  private async write(entries:CatalogEntry[]):Promise<void>{
    validate(entries,this.configDir);const plain=encoder.encode(JSON.stringify(entries));
    try{
      if(plain.byteLength>maxBytes)throw new Error("Catalog size limit reached");
      const nonce=crypto.getRandomValues(new Uint8Array(12)),cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,plain);
      try{await this.storage.replace(JSON.stringify({version:1,nonce:b64(nonce),ciphertext:b64(new Uint8Array(cipher))}));}catch(error){this.poisoned=true;throw error;}
    }finally{plain.fill(0);}
  }
  private check(entries:CatalogEntry[],fileId:string,path:string):boolean{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");validatePath(path,this.configDir);
    const byId=entries.find(entry=>entry.fileId===fileId),key=collisionKey(path,this.configDir);
    const byPath=entries.find(entry=>collisionKey(entry.path,this.configDir)===key);
    if(byId && byId.path!==path)throw new Error("Catalog move requires reconciliation");
    if(byPath && (byPath.path!==path || byPath.fileId!==fileId))throw new Error("Catalog path collision");
    return !!byId;
  }
  /** Check before writing a remote file; this does not mutate the catalog. */
  checkRemote(fileId:string,path:string):Promise<void>{return this.run(async()=>{this.check(await this.read(),fileId,path);});}
  /** Record a remote file only after its content and base have been preserved. */
  adopt(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    const entries=await this.read();if(this.check(entries,fileId,path))return;
    if(entries.length>=10000)throw new Error("Catalog entry limit reached");await this.write([...entries,{fileId,path}]);
  });}
  /** Only after the caller proves server cancellation and preserves the queued
   * contents. Replays tolerate an already released entry, not changed identity. */
  releaseCancelledCreation(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");validatePath(path,this.configDir);
    const entries=await this.read(),current=entries.find(entry=>entry.fileId===fileId);
    const target=collisionKey(path,this.configDir);
    if(entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir)===target))throw new Error("Catalog path collision");
    if(!current)return;
    if(current.path!==path)throw new Error("Catalog path changed");
    await this.write(entries.filter(entry=>entry.fileId!==fileId));
  });}
  /** Check a move without mutating state; a replay may already be at the target. */
  checkRelocation(fileId:string,from:string,to:string):Promise<void>{return this.run(async()=>{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");
    validatePath(from,this.configDir);validatePath(to,this.configDir);
    if(from===to)throw new Error("Move destination is unchanged");
    const entries=await this.read(),current=entries.find(entry=>entry.fileId===fileId);
    if(!current || (current.path!==from && current.path!==to))throw new Error("Catalog path changed");
    const target=collisionKey(to,this.configDir);
    if(entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir)===target))throw new Error("Catalog path collision");
  });}
  /** Move only an authenticated identity whose expected old path still matches. */
  relocate(fileId:string,from:string,to:string):Promise<void>{return this.run(async()=>{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");
    validatePath(from,this.configDir);validatePath(to,this.configDir);
    if(from===to)throw new Error("Move destination is unchanged");
    const entries=await this.read(),current=entries.find(entry=>entry.fileId===fileId);
    if(!current)throw new Error("Catalog entry unavailable");
    const target=collisionKey(to,this.configDir);
    if(entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir)===target))throw new Error("Catalog path collision");
    // Replaying the same committed relocation is safe after an interrupted write.
    if(current.path===to)return;
    if(current.path!==from)throw new Error("Catalog path changed");
    await this.write(entries.map(entry=>entry.fileId===fileId?{fileId,path:to}:entry));
  });}
  /** Reserve once before upload. Never treats disappearance as deletion. */
  reserve(path:string):Promise<CatalogEntry>{return this.run(async()=>{
    validatePath(path,this.configDir);const entries=await this.read(),key=collisionKey(path,this.configDir);
    const existing=entries.find(entry=>collisionKey(entry.path,this.configDir)===key);
    if(existing){if(existing.path!==path)throw new Error("Catalog path collision");return {...existing};}
    if(entries.length>=10000)throw new Error("Catalog entry limit reached");
    const entry={fileId:crypto.randomUUID(),path};if(entries.some(item=>item.fileId===entry.fileId))throw new Error("Catalog ID collision");
    await this.write([...entries,entry]);return {...entry};
  });}
}
