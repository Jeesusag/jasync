import { validatePath } from "./paths.ts";
import type { AtomicStorage } from "./queue";
import { importVaultRoot,deriveDeviceKey } from "./key-derivation.ts";
import { decodeBase64,encodeBase64 as b64 } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";
import { parseUniqueJson } from "./unique-json.ts";
import { exceedsUtf8Limit,exceedsJsonStringBudget } from "./utf8-limit.ts";

export type IndexEntry={fileId:string;revision:string;path:string;content:string;deleted?:true};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor=/^[1-9][0-9]{0,18}$/;
const enc=new TextEncoder();

function unb64(value:unknown,length?:number):Uint8Array<ArrayBuffer>{
  if(typeof value!=="string" || value.length>35_000_100)throw new Error("Invalid index envelope");
  let bytes:Uint8Array<ArrayBuffer>;try{bytes=decodeBase64(value,26250075);}catch{throw new Error("Invalid index envelope");}
  if(length!==undefined && bytes.length!==length)throw new Error("Invalid index envelope");return bytes;
}
export function validateIndexEntry(entry:IndexEntry,fileId:string,configDir:string):void{
  const fields=entry && Object.keys(entry).sort().join(",");
  if(!entry || (fields!=="content,fileId,path,revision" && fields!=="content,deleted,fileId,path,revision") || ("deleted" in entry && entry.deleted!==true) || entry.fileId!==fileId || !uuid.test(fileId) || typeof entry.revision!=="string" || !cursor.test(entry.revision) || BigInt(entry.revision)>9223372036854775807n || typeof entry.path!=="string" || typeof entry.content!=="string")throw new Error("Invalid index entry");
  validatePath(entry.path,configDir);
  if(exceedsUtf8Limit(entry.content,25*1024*1024))throw new Error("Index entry too large");
  const overhead=enc.encode(JSON.stringify({...entry,content:""})).byteLength;
  if(exceedsJsonStringBudget(entry.content,overhead,25*1024*1024+2048))throw new Error("Encoded index entry too large");
}

/** Separate per-device index key from the random vault master using HKDF-SHA256. */
export async function deriveIndexKey(master:Uint8Array<ArrayBuffer>,vaultId:string,deviceId:string):Promise<CryptoKey>{
  if(master.byteLength!==32 || !uuid.test(vaultId) || !uuid.test(deviceId))throw new Error("Invalid index key context");
  const source=await importVaultRoot(master);
  return deriveDeviceKey(source,vaultId,deviceId,"index");
}

/** One encrypted file index. The caller must supply one stable storage per file. */
export class EncryptedIndex {
  private readonly storage:AtomicStorage;
  private readonly key:CryptoKey;
  private readonly fileId:string;
  private readonly context:Uint8Array<ArrayBuffer>;
  private readonly configDir:string;
  private chain:Promise<void>=Promise.resolve();
  private poisoned=false;
  constructor(storage:AtomicStorage,key:CryptoKey,vaultId:string,fileId:string,configDir=".obsidian"){
    if(!uuid.test(vaultId) || !uuid.test(fileId) || key.type!=="secret" || key.algorithm.name!=="AES-GCM" || (key.algorithm as AesKeyAlgorithm).length!==256)throw new Error("Invalid index configuration");
    this.storage=storage;this.key=key;this.fileId=fileId;this.configDir=configDir;this.context=enc.encode(JSON.stringify(["jasync-file-index",1,vaultId,fileId]));
  }
  private run<T>(task:()=>Promise<T>):Promise<T>{
    const result=this.chain.then(()=>{if(this.poisoned)throw new Error("Index must be reopened");return task();});
    this.chain=result.then(()=>undefined,()=>undefined);return result;
  }
  private async read():Promise<IndexEntry|null>{
    const raw=await this.storage.read();if(raw===null)return null;
    let envelope:unknown;try{envelope=parseFlatJson(raw);}catch{throw new Error("Invalid index envelope");}
    if(!envelope || typeof envelope!=="object" || Array.isArray(envelope))throw new Error("Invalid index envelope");
    const data=envelope as Record<string,unknown>;
    if(Object.keys(data).sort().join(",")!=="ciphertext,nonce,version" || data.version!==1)throw new Error("Invalid index envelope");
    const nonce=unb64(data.nonce,12),ciphertext=unb64(data.ciphertext);
    if(ciphertext.byteLength<16)throw new Error("Invalid index envelope");
    const plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData:this.context,tagLength:128},this.key,ciphertext));
    try {const entry=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(plain)) as IndexEntry;validateIndexEntry(entry,this.fileId,this.configDir);return entry;}
    finally{plain.fill(0);}
  }
  get():Promise<IndexEntry|null>{return this.run(()=>this.read());}
  put(entry:IndexEntry,expectedRevision:string|null):Promise<void>{
    const captured={...entry};
    return this.run(async()=>{
      validateIndexEntry(captured,this.fileId,this.configDir);const existing=await this.read();
      if((existing?.revision??null)!==expectedRevision)throw new Error("Index base changed");
      if(existing && BigInt(captured.revision)<=BigInt(existing.revision))throw new Error("Index revision must advance");
      const plain=enc.encode(JSON.stringify(captured)),nonce=crypto.getRandomValues(new Uint8Array(12));
      try{
        const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:this.context,tagLength:128},this.key,plain);
        try{await this.storage.replace(JSON.stringify({version:1,nonce:b64(nonce),ciphertext:b64(new Uint8Array(ciphertext))}));}
        catch(error){this.poisoned=true;throw error;}
      }finally{plain.fill(0);}
    });
  }
}
