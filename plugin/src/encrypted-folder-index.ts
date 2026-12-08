import { validatePath } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import { decodeBase64,encodeBase64 } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";
import type { AtomicStorage } from "./queue";

/** Experimental local base for a folder identity; not used by the engine. */
export type FolderIndexEntry={folderId:string;revision:string;path:string;proof:string;deleted?:true};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor=/^[1-9][0-9]{0,18}$/,encoder=new TextEncoder(),maxPlain=16384;

function canonical(value:unknown,folderId:string,configDir:string):FolderIndexEntry{
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid folder index");
  const entry=value as Record<string,unknown>,keys=Object.keys(entry).sort().join(",");
  if((keys!=="folderId,path,proof,revision" && keys!=="deleted,folderId,path,proof,revision") || entry.folderId!==folderId || typeof entry.revision!=="string" || !cursor.test(entry.revision) || BigInt(entry.revision)>9223372036854775807n || typeof entry.path!=="string" || typeof entry.proof!=="string" || !/^[0-9a-f]{64}$/.test(entry.proof) || ("deleted" in entry && entry.deleted!==true))throw new Error("Invalid folder index");
  validatePath(entry.path,configDir);if(excludedPath(entry.path,configDir))throw new Error("Excluded folder path");
  return entry.deleted===true?{folderId,revision:entry.revision,path:entry.path,proof:entry.proof,deleted:true}:{folderId,revision:entry.revision,path:entry.path,proof:entry.proof};
}

/** One runtime owns each store. Failed replacement requires reopening. */
export class EncryptedFolderIndex{
  private readonly storage:AtomicStorage;private readonly key:CryptoKey;private readonly folderId:string;private readonly context:Uint8Array<ArrayBuffer>;private readonly configDir:string;
  private chain:Promise<void>=Promise.resolve();private poisoned=false;
  constructor(storage:AtomicStorage,key:CryptoKey,vaultId:string,folderId:string,configDir=".obsidian"){
    if(!uuid.test(vaultId) || !uuid.test(folderId) || key.type!=="secret" || key.algorithm.name!=="AES-GCM" || (key.algorithm as AesKeyAlgorithm).length!==256)throw new Error("Invalid folder index configuration");
    this.storage=storage;this.key=key;this.folderId=folderId;this.configDir=configDir;this.context=encoder.encode(JSON.stringify(["jasync-folder-index",1,vaultId,folderId]));
  }
  private run<T>(task:()=>Promise<T>):Promise<T>{const result=this.chain.then(()=>{if(this.poisoned)throw new Error("Folder index must be reopened");return task();});this.chain=result.then(()=>undefined,()=>undefined);return result;}
  private async read():Promise<FolderIndexEntry|null>{
    const raw=await this.storage.read();if(raw===null)return null;
    let envelope:unknown;try{envelope=parseFlatJson(raw);}catch{throw new Error("Invalid folder index envelope");}
    if(!envelope || typeof envelope!=="object" || Array.isArray(envelope))throw new Error("Invalid folder index envelope");
    const data=envelope as Record<string,unknown>;
    if(Object.keys(data).sort().join(",")!=="ciphertext,nonce,version" || data.version!==1 || typeof data.nonce!=="string" || typeof data.ciphertext!=="string")throw new Error("Invalid folder index envelope");
    let nonce:Uint8Array<ArrayBuffer>,ciphertext:Uint8Array<ArrayBuffer>;
    try{nonce=decodeBase64(data.nonce,12);ciphertext=decodeBase64(data.ciphertext,maxPlain+16);}catch{throw new Error("Invalid folder index envelope");}
    if(nonce.length!==12 || ciphertext.length<16)throw new Error("Invalid folder index envelope");
    const plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData:this.context,tagLength:128},this.key,ciphertext));
    try{const text=new TextDecoder("utf-8",{fatal:true}).decode(plain),entry=canonical(JSON.parse(text),this.folderId,this.configDir);if(text!==JSON.stringify(entry))throw new Error("Noncanonical folder index");return entry;}finally{plain.fill(0);}
  }
  get():Promise<FolderIndexEntry|null>{return this.run(()=>this.read());}
  put(entry:FolderIndexEntry,expectedRevision:string|null):Promise<void>{
    const captured={...entry};
    return this.run(async()=>{
      const next=canonical(captured,this.folderId,this.configDir),existing=await this.read();
      if((existing?.revision??null)!==expectedRevision)throw new Error("Folder index base changed");
      if(existing && BigInt(next.revision)<=BigInt(existing.revision))throw new Error("Folder index revision must advance");
      const plain=encoder.encode(JSON.stringify(next));if(plain.length>maxPlain){plain.fill(0);throw new Error("Folder index too large");}
      try{
        const nonce=crypto.getRandomValues(new Uint8Array(12)),ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:this.context,tagLength:128},this.key,plain);
        try{await this.storage.replace(JSON.stringify({version:1,nonce:encodeBase64(nonce),ciphertext:encodeBase64(new Uint8Array(ciphertext))}));}catch(error){this.poisoned=true;throw error;}
      }finally{plain.fill(0);}
    });
  }
}
