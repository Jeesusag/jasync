import { decryptAttachment } from "./attachment-payload.ts";
import { collisionKey } from "./paths.ts";
import { LocalConflict } from "./apply-markdown.ts";
import { validateIndexEntry } from "./encrypted-index.ts";
import { decodeBase64,encodeBase64 as b64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import type { EncryptedIndex } from "./encrypted-index";
import type { EncryptedApplyIntent } from "./apply-intent";
import type { EncryptedCatalog } from "./catalog";
import type { CompatibleRevision } from "./transport-v2";

/** A binary replacement must compare and write as one indivisible operation. */
export interface BinaryVault {
  allPaths(): string[];
  createBinary(path:string,bytes:Uint8Array<ArrayBuffer>):Promise<void>;
  processBinary(path:string,fn:(bytes:Uint8Array<ArrayBuffer>)=>Uint8Array<ArrayBuffer>):Promise<void>;
}
function unb64(value:string):Uint8Array<ArrayBuffer>{try{return decodeBase64(value,maxAttachmentBytes,true);}catch{throw new Error("Invalid binary base");}}

/** Authenticated, write-ahead binary application; the vault owns atomic comparison. */
export class IndexedAttachmentApplier {
  private busy=false;
  private readonly vault:BinaryVault;private readonly vaultId:string;private readonly keyFor:(id:string)=>Promise<CryptoKey>;private readonly indexFor:(id:string)=>Promise<EncryptedIndex>;private readonly intentFor:(id:string)=>Promise<EncryptedApplyIntent>;private readonly catalog:EncryptedCatalog;private readonly configDir:string;
  constructor(vault:BinaryVault,vaultId:string,keyFor:(id:string)=>Promise<CryptoKey>,indexFor:(id:string)=>Promise<EncryptedIndex>,intentFor:(id:string)=>Promise<EncryptedApplyIntent>,catalog:EncryptedCatalog,configDir=".obsidian"){
    this.vault=vault;this.vaultId=vaultId;this.keyFor=keyFor;this.indexFor=indexFor;this.intentFor=intentFor;this.catalog=catalog;this.configDir=configDir;
  }
  async apply(revision:CompatibleRevision):Promise<void>{
    if(this.busy)throw new Error("Vault application already in progress");this.busy=true;
    try{await this.applyOne(revision);}finally{this.busy=false;}
  }
  private async applyOne(revision:CompatibleRevision):Promise<void>{
    const payload=await decryptAttachment(await this.keyFor(revision.device_id),this.vaultId,revision,this.configDir);
    const desired=b64(payload.bytes),index=await this.indexFor(revision.file_id),intents=await this.intentFor(revision.file_id);
    validateIndexEntry({fileId:revision.file_id,revision:revision.cursor,path:payload.path,content:desired},revision.file_id,this.configDir);
    const entry=await index.get(),pending=await intents.get();
    if(pending && (pending.fileId!==revision.file_id || pending.revision!==revision.cursor || pending.baseRevision!==revision.base_revision || pending.path!==payload.path || pending.desired!==desired))throw new LocalConflict("Another application is pending");
    if(entry && BigInt(entry.revision)>BigInt(revision.cursor)){
      if(pending)throw new LocalConflict("Historical revision conflicts with local state");
      const current=(await this.catalog.list()).find(item=>item.fileId===revision.file_id);
      if(!current || current.path!==entry.path)throw new LocalConflict("Catalog path changed");
      return;
    }
    await this.catalog.checkRemote(revision.file_id,payload.path);
    if(entry?.revision===revision.cursor){
      if(entry.path!==payload.path || entry.content!==desired)throw new LocalConflict("Indexed revision differs");
      await this.catalog.adopt(revision.file_id,payload.path);if(pending)await intents.clear(revision.cursor);return;
    }
    const base=revision.base_revision==="0"?null:entry;
    if((revision.base_revision==="0" && entry!==null) || (revision.base_revision!=="0" && (!entry || entry.revision!==revision.base_revision || entry.path!==payload.path)))throw new LocalConflict("Authenticated base unavailable");
    if(base?.deleted)throw new LocalConflict("Deleted file requires explicit restoration");
    const targets=payload.path.split("/").map((_,i,parts)=>parts.slice(0,i+1).join("/"));
    const keys=new Map(targets.map(path=>[collisionKey(path,this.configDir),path]));
    for(const path of this.vault.allPaths()){
      let key:string;try{key=collisionKey(path.normalize("NFC"),this.configDir);}catch{continue;}
      const expected=keys.get(key);if(expected!==undefined && path!==expected)throw new LocalConflict("Path collision");
    }
    if(!pending){
      if(!base && this.vault.allPaths().includes(payload.path))throw new LocalConflict("Destination already exists");
      await intents.begin({fileId:revision.file_id,revision:revision.cursor,baseRevision:revision.base_revision,path:payload.path,expected:base?.content??null,desired});
    }else if(pending.expected!==(base?.content??null))throw new LocalConflict("Apply base differs");
    if(!base && !this.vault.allPaths().includes(payload.path))await this.vault.createBinary(payload.path,payload.bytes);
    else await this.vault.processBinary(payload.path,current=>{
      const actual=b64(current);
      if(actual===desired)return current;
      if(!base || actual!==base.content)throw new LocalConflict("File changed locally");
      return unb64(desired);
    });
    await index.put({fileId:revision.file_id,revision:revision.cursor,path:payload.path,content:desired},base?.revision??null);
    await this.catalog.adopt(revision.file_id,payload.path);
    await intents.clear(revision.cursor);
  }
}
