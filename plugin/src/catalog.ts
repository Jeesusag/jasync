import { collisionKey,legacyCollisionKey,validatePath } from "./paths.ts";
import { maxNewNoteBatch } from "./batch-limits.ts";
import type { AtomicStorage } from "./queue";
import { decodeBase64,encodeBase64 as b64 } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";
import { parseUniqueJson } from "./unique-json.ts";

/** Legacy file entries have no kind; folder identity is always explicit. */
export type CatalogEntry={fileId:string;path:string;kind?:"folder"};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxBytes=4*1024*1024,encoder=new TextEncoder();
function decode(value:unknown,max:number):Uint8Array<ArrayBuffer>{
  if(typeof value!=="string" || value.length>Math.ceil(max/3)*4)throw new Error("Invalid catalog envelope");
  try{return decodeBase64(value,max);}catch{throw new Error("Invalid catalog envelope");}
}
function validate(entries:unknown,configDir:string):asserts entries is CatalogEntry[]{
  if(!Array.isArray(entries)||entries.length>10000)throw new Error("Invalid catalog");
  const ids=new Set<string>(),paths=new Set<string>(),byPath=new Map<string,CatalogEntry>();
  for(const value of entries){
    if(!value||typeof value!=="object"||Array.isArray(value) || (Object.keys(value).sort().join(",")!=="fileId,path" && !(Object.keys(value).sort().join(",")==="fileId,kind,path" && value.kind==="folder")) || typeof value.fileId!=="string" || !uuid.test(value.fileId) || typeof value.path!=="string")throw new Error("Invalid catalog entry");
    validatePath(value.path,configDir);const key=legacyCollisionKey(value.path,configDir);
    if(ids.has(value.fileId)||paths.has(key))throw new Error("Duplicate catalog entry");ids.add(value.fileId);paths.add(key);byPath.set(key,value as CatalogEntry);
  }
  for(const entry of entries as CatalogEntry[]){
    const parts=legacyCollisionKey(entry.path,configDir).split("/");parts.pop();let parent="";
    for(const part of parts){parent=parent?`${parent}/${part}`:part;const ancestor=byPath.get(parent);if(ancestor && ancestor.kind!=="folder")throw new Error("Catalog file blocks descendant");}
  }
}

function assertFilesystemAliases(entries:readonly CatalogEntry[],configDir:string):void{
  const paths=new Map<string,CatalogEntry>();
  for(const entry of entries){const key=collisionKey(entry.path,configDir),previous=paths.get(key);if(previous && previous.path!==entry.path)throw new Error("Catalog path collision");paths.set(key,entry);}
  for(const entry of entries){const parts=collisionKey(entry.path,configDir).split("/");parts.pop();let parent="";for(const part of parts){parent=parent?`${parent}/${part}`:part;const ancestor=paths.get(parent);if(ancestor && ancestor.kind!=="folder")throw new Error("Catalog file blocks descendant");}}
}

/** Encrypted path-to-ID mapping. One runtime must own this store per vault. */
export class EncryptedCatalog {
  private readonly storage:AtomicStorage;private readonly key:CryptoKey;private readonly aad:Uint8Array<ArrayBuffer>;private readonly configDir:string;private readonly allowFolders:boolean;
  private chain:Promise<void>=Promise.resolve();private poisoned=false;
  constructor(storage:AtomicStorage,key:CryptoKey,vaultId:string,deviceId:string,configDir=".obsidian",allowFolders=false){
    if(!uuid.test(vaultId)||!uuid.test(deviceId)||key.type!=="secret"||key.algorithm.name!=="AES-GCM"||(key.algorithm as AesKeyAlgorithm).length!==256)throw new Error("Invalid catalog configuration");
    this.storage=storage;this.key=key;this.configDir=configDir;this.allowFolders=allowFolders;this.aad=encoder.encode(JSON.stringify(["jasync-catalog",1,vaultId,deviceId]));
  }
  private run<T>(task:()=>Promise<T>):Promise<T>{const result=this.chain.then(()=>{if(this.poisoned)throw new Error("Catalog must be reopened");return task();});this.chain=result.then(()=>undefined,()=>undefined);return result;}
  private async read():Promise<CatalogEntry[]>{
    const raw=await this.storage.read();if(raw===null)return [];
    let envelope:unknown;try{envelope=parseFlatJson(raw);}catch{throw new Error("Invalid catalog envelope");}
    if(!envelope||typeof envelope!=="object"||Array.isArray(envelope))throw new Error("Invalid catalog envelope");
    const data=envelope as Record<string,unknown>;if(Object.keys(data).sort().join(",")!=="ciphertext,nonce,version" || data.version!==1)throw new Error("Invalid catalog envelope");
    const nonce=decode(data.nonce,12),ciphertext=decode(data.ciphertext,maxBytes+16);if(nonce.length!==12 || ciphertext.length<16)throw new Error("Invalid catalog envelope");
    const plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,ciphertext));
    try{const parsed:unknown=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(plain));validate(parsed,this.configDir);if(!this.allowFolders && parsed.some(entry=>entry.kind==="folder"))throw new Error("Folder catalog requires a compatible client");return parsed.map(value=>({...value}));}finally{plain.fill(0);}
  }
  list():Promise<CatalogEntry[]>{return this.run(()=>this.read());}
  private async write(entries:CatalogEntry[]):Promise<void>{
    validate(entries,this.configDir);assertFilesystemAliases(entries,this.configDir);const plain=encoder.encode(JSON.stringify(entries));
    try{
      if(plain.byteLength>maxBytes)throw new Error("Catalog size limit reached");
      const nonce=crypto.getRandomValues(new Uint8Array(12)),cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:this.aad,tagLength:128},this.key,plain);
      try{await this.storage.replace(JSON.stringify({version:1,nonce:b64(nonce),ciphertext:b64(new Uint8Array(cipher))}));}catch(error){this.poisoned=true;throw error;}
    }finally{plain.fill(0);}
  }
  private check(entries:CatalogEntry[],fileId:string,path:string,kind?:"folder"):boolean{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");validatePath(path,this.configDir);
    assertFilesystemAliases(entries,this.configDir);
    const byId=entries.find(entry=>entry.fileId===fileId),key=collisionKey(path,this.configDir),byKey=new Map(entries.map(entry=>[collisionKey(entry.path,this.configDir),entry]));
    const byPath=byKey.get(key);
    if(byId && byId.kind!==kind)throw new Error("Catalog entry type differs");
    if(byId && byId.path!==path)throw new Error("Catalog move requires reconciliation");
    if(byPath && (byPath.path!==path || byPath.fileId!==fileId))throw new Error("Catalog path collision");
    const parts=key.split("/");parts.pop();let parent="";
    for(const part of parts){parent=parent?`${parent}/${part}`:part;const ancestor=byKey.get(parent);if(ancestor && ancestor.kind!=="folder")throw new Error("Catalog file blocks descendant");}
    if(kind!=="folder" && entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir).startsWith(key+"/")))throw new Error("Catalog file blocks descendant");
    return !!byId;
  }
  /** Check before writing a remote file; this does not mutate the catalog. */
  checkRemote(fileId:string,path:string):Promise<void>{return this.run(async()=>{this.check(await this.read(),fileId,path);});}
  checkFolder(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    if(!this.allowFolders)throw new Error("Folder catalog requires a compatible client");
    this.check(await this.read(),fileId,path,"folder");
  });}
  /** Record a remote file only after its content and base have been preserved. */
  adopt(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    const entries=await this.read();if(this.check(entries,fileId,path))return;
    if(entries.length>=10000)throw new Error("Catalog entry limit reached");await this.write([...entries,{fileId,path}]);
  });}
  private checkFileBatch(entries:CatalogEntry[],captured:readonly {fileId:string;path:string}[],requireNew=false):boolean{
    assertFilesystemAliases(entries,this.configDir);
    const ids=new Map<string,CatalogEntry>(),paths=new Map<string,CatalogEntry>(),ancestors=new Set<string>();
    const remember=(entry:CatalogEntry,key:string)=>{
      ids.set(entry.fileId,entry);paths.set(key,entry);
      const parts=key.split("/");parts.pop();let parent="";
      for(const part of parts){parent=parent?`${parent}/${part}`:part;ancestors.add(parent);}
    };
    for(const entry of entries)remember(entry,collisionKey(entry.path,this.configDir));
    const existingIds=new Set(ids.keys());let changed=false;
    for(const entry of captured){
      if(!uuid.test(entry.fileId))throw new Error("Invalid file ID");
      const key=collisionKey(entry.path,this.configDir),byId=ids.get(entry.fileId),byPath=paths.get(key);
      if(byId && byId.kind!==undefined)throw new Error("Catalog entry type differs");
      if(byId && byId.path!==entry.path)throw new Error("Catalog move requires reconciliation");
      if(byPath && (byPath.path!==entry.path || byPath.fileId!==entry.fileId))throw new Error("Catalog path collision");
      const parts=key.split("/");parts.pop();let parent="";
      for(const part of parts){parent=parent?`${parent}/${part}`:part;const ancestor=paths.get(parent);if(ancestor && ancestor.kind!=="folder")throw new Error("Catalog file blocks descendant");}
      if(ancestors.has(key))throw new Error("Catalog file blocks descendant");
      if(byId){if(requireNew && existingIds.has(entry.fileId))throw new Error("Catalog identity already exists");continue;}
      if(entries.length>=10000)throw new Error("Catalog entry limit reached");
      entries.push(entry);remember(entry,key);changed=true;
    }
    return changed;
  }
  checkNewBatch(input:readonly {fileId:string;path:string}[]):Promise<void>{
    if(!Array.isArray(input) || !input.length || input.length>maxNewNoteBatch)return Promise.reject(new Error("Invalid catalog batch"));
    const captured=input.map(entry=>({fileId:entry.fileId,path:entry.path}));
    return this.run(async()=>{this.checkFileBatch(await this.read(),captured,true);});
  }
  /** Reserve file identities together only after their encrypted operations
   * are durable. Exact replays are allowed; a collision rejects the group. */
  adoptBatch(input:readonly {fileId:string;path:string}[]):Promise<void>{
    if(!Array.isArray(input) || !input.length || input.length>maxNewNoteBatch)return Promise.reject(new Error("Invalid catalog batch"));
    const captured=input.map(entry=>({fileId:entry.fileId,path:entry.path}));
    return this.run(async()=>{
      const entries=await this.read();if(this.checkFileBatch(entries,captured))await this.write(entries);
    });
  }
  /** Folder identities are reserved for a future negotiated folder protocol. */
  adoptFolder(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    if(!this.allowFolders)throw new Error("Folder catalog requires a compatible client");
    const entries=await this.read();if(this.check(entries,fileId,path,"folder"))return;
    if(entries.length>=10000)throw new Error("Catalog entry limit reached");await this.write([...entries,{fileId,path,kind:"folder"}]);
  });}
  /** Only after the caller proves server cancellation and preserves the queued
   * contents. Replays tolerate an already released entry, not changed identity. */
  releaseCancelledCreation(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");validatePath(path,this.configDir);
    const entries=await this.read(),current=entries.find(entry=>entry.fileId===fileId);
    const target=collisionKey(path,this.configDir);
    if(entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir)===target))throw new Error("Catalog path collision");
    if(!current)return;
    if(current.kind==="folder")throw new Error("Catalog entry type differs");
    if(current.path!==path)throw new Error("Catalog path changed");
    await this.write(entries.filter(entry=>entry.fileId!==fileId));
  });}
  private checkCancelledFolderEntries(entries:CatalogEntry[],fileId:string,path:string):void{
    if(!this.allowFolders || !uuid.test(fileId))throw new Error("Folder catalog unavailable");
    validatePath(path,this.configDir);
    const current=entries.find(entry=>entry.fileId===fileId),target=collisionKey(path,this.configDir);
    if(entries.some(entry=>entry.fileId!==fileId && (collisionKey(entry.path,this.configDir)===target || collisionKey(entry.path,this.configDir).startsWith(target+"/"))))throw new Error("Folder path or descendants require review");
    if(current && (current.kind!=="folder" || current.path!==path))throw new Error("Folder catalog changed");
  }
  /** Check without altering the catalog before requesting cancellation. */
  checkCancelledFolderCreation(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    this.checkCancelledFolderEntries(await this.read(),fileId,path);
  });}
  /** Only after a confirmed cancellation and a separately verified archive. */
  releaseCancelledFolderCreation(fileId:string,path:string):Promise<void>{return this.run(async()=>{
    const entries=await this.read();this.checkCancelledFolderEntries(entries,fileId,path);const current=entries.find(entry=>entry.fileId===fileId);
    if(!current)return;
    await this.write(entries.filter(entry=>entry.fileId!==fileId));
  });}
  /** Check a move without mutating state; a replay may already be at the target. */
  checkRelocation(fileId:string,from:string,to:string):Promise<void>{return this.run(async()=>{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");
    validatePath(from,this.configDir);validatePath(to,this.configDir);
    if(from===to)throw new Error("Move destination is unchanged");
    const entries=await this.read(),current=entries.find(entry=>entry.fileId===fileId);
    if(!current || (current.path!==from && current.path!==to))throw new Error("Catalog path changed");
    if(current.kind==="folder" && collisionKey(to,this.configDir).startsWith(collisionKey(from,this.configDir)+"/"))throw new Error("Folder cannot move inside itself");
    if(current.kind==="folder" && current.path===from && entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir).startsWith(collisionKey(from,this.configDir)+"/")))throw new Error("Folder descendants require batch relocation");
    const target=collisionKey(to,this.configDir);
    if(entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir)===target))throw new Error("Catalog path collision");
    validate(entries.map(entry=>entry.fileId===fileId?{...entry,path:to}:entry),this.configDir);
  });}
  /** Move only an authenticated identity whose expected old path still matches. */
  relocate(fileId:string,from:string,to:string):Promise<void>{return this.run(async()=>{
    if(!uuid.test(fileId))throw new Error("Invalid file ID");
    validatePath(from,this.configDir);validatePath(to,this.configDir);
    if(from===to)throw new Error("Move destination is unchanged");
    const entries=await this.read(),current=entries.find(entry=>entry.fileId===fileId);
    if(!current)throw new Error("Catalog entry unavailable");
    if(current.kind==="folder" && collisionKey(to,this.configDir).startsWith(collisionKey(from,this.configDir)+"/"))throw new Error("Folder cannot move inside itself");
    if(current.kind==="folder" && current.path===from && entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir).startsWith(collisionKey(from,this.configDir)+"/")))throw new Error("Folder descendants require batch relocation");
    const target=collisionKey(to,this.configDir);
    if(entries.some(entry=>entry.fileId!==fileId && collisionKey(entry.path,this.configDir)===target))throw new Error("Catalog path collision");
    // Replaying the same committed relocation is safe after an interrupted write.
    if(current.path===to)return;
    if(current.path!==from)throw new Error("Catalog path changed");
    await this.write(entries.map(entry=>entry.fileId===fileId?{...entry,path:to}:entry));
  });}
  /** Atomically relocate exactly the captured folder subtree. This prepares a
   * future protocol and does not mutate filesystem paths or remote revisions. */
  relocateFolderTree(fileId:string,from:string,to:string,expected:readonly CatalogEntry[]):Promise<void>{
    const captured=expected.map(entry=>({...entry}));
    return this.run(async()=>{
      if(!this.allowFolders)throw new Error("Folder catalog requires a compatible client");
      if(!uuid.test(fileId))throw new Error("Invalid file ID");
      validatePath(from,this.configDir);validatePath(to,this.configDir);validate(captured,this.configDir);
      if(from===to)throw new Error("Move destination is unchanged");
      const fromKey=collisionKey(from,this.configDir),toKey=collisionKey(to,this.configDir);
      if(toKey.startsWith(fromKey+"/") || fromKey.startsWith(toKey+"/"))throw new Error("Invalid overlapping folder move");
      const root=captured.find(entry=>entry.fileId===fileId);
      if(!root || root.kind!=="folder" || root.path!==from || captured.some(entry=>entry.path!==from && !entry.path.startsWith(from+"/")))throw new Error("Invalid folder snapshot");
      const moved=captured.map(entry=>({...entry,path:to+entry.path.slice(from.length)}));validate(moved,this.configDir);
      const entries=await this.read(),current=entries.find(entry=>entry.fileId===fileId);
      if(!current || current.kind!=="folder")throw new Error("Folder identity unavailable");
      const subtree=(path:string)=>{const key=collisionKey(path,this.configDir);return entries.filter(entry=>{const candidate=collisionKey(entry.path,this.configDir);return candidate===key || candidate.startsWith(key+"/");});};
      const equal=(a:CatalogEntry[],b:CatalogEntry[])=>{
        if(a.length!==b.length)return false;
        const byId=new Map(a.map(entry=>[entry.fileId,entry]));
        return b.every(entry=>{const prior=byId.get(entry.fileId);return !!prior && prior.path===entry.path && prior.kind===entry.kind;});
      };
      if(current.path===to){
        if(!equal(subtree(to),moved) || (fromKey!==toKey && subtree(from).length!==0))throw new Error("Folder snapshot changed");
        return;
      }
      if(current.path!==from || !equal(subtree(from),captured))throw new Error("Folder snapshot changed");
      const ids=new Set(captured.map(entry=>entry.fileId));
      if(entries.some(entry=>!ids.has(entry.fileId) && (collisionKey(entry.path,this.configDir)===toKey || collisionKey(entry.path,this.configDir).startsWith(toKey+"/"))))throw new Error("Folder destination collision");
      const targets=new Map(moved.map(entry=>[entry.fileId,entry]));
      await this.write(entries.map(entry=>targets.get(entry.fileId)??entry));
    });
  }
  /** Reserve once before upload. Never treats disappearance as deletion. */
  reserve(path:string):Promise<CatalogEntry>{return this.run(async()=>{
    validatePath(path,this.configDir);const entries=await this.read(),key=collisionKey(path,this.configDir);
    const existing=entries.find(entry=>collisionKey(entry.path,this.configDir)===key);
    if(existing){if(existing.path!==path || existing.kind==="folder")throw new Error("Catalog path collision");return {...existing};}
    if(entries.length>=10000)throw new Error("Catalog entry limit reached");
    const entry={fileId:crypto.randomUUID(),path};if(entries.some(item=>item.fileId===entry.fileId))throw new Error("Catalog ID collision");
    await this.write([...entries,entry]);return {...entry};
  });}
}
