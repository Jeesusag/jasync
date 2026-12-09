import { decryptMarkdownRevision } from "./apply-revision.ts";
import { decryptAttachment,maxAttachmentBytes } from "./attachment-payload.ts";
import { openPathOperation } from "./path-operation.ts";
import { decodeBase64,encodeBase64,equalsBase64 } from "./base64.ts";
import { collisionKey,validatePath,validateNewPortablePath } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import { LocalConflict } from "./apply-markdown.ts";
import { validateIndexEntry } from "./encrypted-index.ts";
import type { MarkdownVault } from "./apply-markdown";
import type { BinaryVault } from "./indexed-attachment-applier";
import type { EncryptedIndex } from "./encrypted-index";
import type { EncryptedApplyIntent } from "./apply-intent";
import type { EncryptedCatalog } from "./catalog";
import type { CompatibleRevision } from "./transport-v2";

export type SnapshotMaterial={path:string;content:string;format:"markdown"|"attachment";deleted:boolean};
type Material=Omit<SnapshotMaterial,"deleted">;

export async function inspectSnapshotRevision(vaultId:string,configDir:string,keyFor:(id:string)=>Promise<CryptoKey>,readRevision:(cursor:string)=>Promise<CompatibleRevision>,binaryAvailable:boolean,input:CompatibleRevision):Promise<SnapshotMaterial>{
  const revision={...input};
  const materialOf=async(rev:CompatibleRevision):Promise<Material>=>{
    const key=await keyFor(rev.device_id);
    try{const note=await decryptMarkdownRevision(key,vaultId,rev);return {...note,format:"markdown"};}
    catch(noteError){
      try{const attachment=await decryptAttachment(key,vaultId,rev,configDir);return {path:attachment.path,content:encodeBase64(attachment.bytes),format:"attachment"};}
      catch{
        try{const op=await openPathOperation(key,vaultId,rev,configDir);if(op.type==="delete")throw new Error("Expected live revision");return {path:op.path,content:op.content,format:op.format};}
        catch{throw noteError;}
      }
    }
  };
  let material:Material,deleted=false;
  if(revision.kind==="delete"){
    const op=await openPathOperation(await keyFor(revision.device_id),vaultId,revision,configDir);
    if(op.type!=="delete")throw new Error("Invalid snapshot deletion");
    const base={...await readRevision(revision.base_revision)};
    if(base.cursor!==revision.base_revision || base.file_id!==revision.file_id || base.kind!=="put")throw new Error("Snapshot deletion base unavailable");
    if(revision.protocol_version===1 && base.protocol_version===2)throw new Error("Snapshot protocol regressed");
    material=await materialOf(base);if(material.path!==op.path)throw new Error("Snapshot deletion path differs from base");deleted=true;
  }else material=await materialOf(revision);
  validatePath(material.path,configDir);
  if(excludedPath(material.path,configDir) || material.path.toLowerCase().endsWith(".md")!==(material.format==="markdown"))throw new Error("Snapshot path is excluded or unsupported");
  if(material.format==="attachment" && !binaryAvailable)throw new Error("Attachment synchronization is disabled");
  return {...material,deleted};
}

/** Materializes only the authenticated latest state of an initially empty index. */
export class SnapshotApplier {
  private vault:MarkdownVault;private binary:BinaryVault|null;private vaultId:string;private keyFor:(id:string)=>Promise<CryptoKey>;
  private revision:(cursor:string)=>Promise<CompatibleRevision>;private indexFor:(id:string)=>Promise<EncryptedIndex>;private intentFor:(id:string)=>Promise<EncryptedApplyIntent>;private catalog:EncryptedCatalog;private configDir:string;
  private recognizeExisting?: (revision:CompatibleRevision,material:SnapshotMaterial)=>Promise<boolean>;
  constructor(vault:MarkdownVault,binary:BinaryVault|null,vaultId:string,keyFor:(id:string)=>Promise<CryptoKey>,revision:(cursor:string)=>Promise<CompatibleRevision>,indexFor:(id:string)=>Promise<EncryptedIndex>,intentFor:(id:string)=>Promise<EncryptedApplyIntent>,catalog:EncryptedCatalog,configDir:string,recognizeExisting?:(revision:CompatibleRevision,material:SnapshotMaterial)=>Promise<boolean>){
    this.vault=vault;this.binary=binary;this.vaultId=vaultId;this.keyFor=keyFor;this.revision=revision;this.indexFor=indexFor;this.intentFor=intentFor;this.catalog=catalog;this.configDir=configDir;this.recognizeExisting=recognizeExisting;
  }
  async apply(input:CompatibleRevision):Promise<void>{
    const revision={...input};
    const material=await inspectSnapshotRevision(this.vaultId,this.configDir,this.keyFor,this.revision,this.binary!==null,revision),deleted=material.deleted;
    const desired={fileId:revision.file_id,revision:revision.cursor,path:material.path,content:material.content,...(deleted?{deleted:true as const}:{})};
    validateIndexEntry(desired,revision.file_id,this.configDir);await this.catalog.checkRemote(revision.file_id,material.path);
    const index=await this.indexFor(revision.file_id),intents=await this.intentFor(revision.file_id),entry=await index.get(),pending=await intents.get();
    if(entry){
      if(entry.revision!==revision.cursor || entry.path!==material.path || entry.content!==material.content || !!entry.deleted!==deleted)throw new LocalConflict("Snapshot index differs");
      if(pending && (pending.revision!==revision.cursor || pending.path!==material.path || pending.baseRevision!=="0" || pending.expected!==null || pending.desired!==material.content))throw new LocalConflict("Snapshot intent differs");
      await this.catalog.adopt(revision.file_id,material.path);if(pending)await intents.clear(revision.cursor);return;
    }
    if(!deleted){
      try{validateNewPortablePath(material.path,this.configDir);}catch{
        throw new LocalConflict("El nombre remoto puede ser incompatible con este dispositivo. Usa «Revisar colisión de descarga inicial» para conservar una copia; la sincronización queda pendiente.");
      }
    }
    if(pending && (deleted || pending.revision!==revision.cursor || pending.path!==material.path || pending.baseRevision!=="0" || pending.expected!==null || pending.desired!==material.content))throw new LocalConflict("Another application is pending");
    const targets=material.path.split("/").map((_,i,parts)=>parts.slice(0,i+1).join("/")),keys=new Map(targets.map(path=>[collisionKey(path,this.configDir),path]));
    let exists=false;
    for(const path of this.vault.allPaths()){
      let key:string;try{key=collisionKey(path.normalize("NFC"),this.configDir);}catch{continue;}
      const expected=keys.get(key);if(expected!==undefined && path!==expected)throw new LocalConflict("Snapshot path collision");
      if(path===material.path)exists=true;
    }
    if(exists && !deleted && !pending && material.format==="markdown" && this.recognizeExisting && await this.recognizeExisting({...revision},{...material})){
      await this.vault.processText(material.path,current=>{if(current!==material.content)throw new LocalConflict("Synthetic probe changed locally");return current;});
      await index.put(desired,null);await this.catalog.adopt(revision.file_id,material.path);return;
    }
    if(exists && (deleted || !pending))throw new LocalConflict(`La ruta inicial ${material.path} ya existe. Usa el comando «Revisar colisión de descarga inicial» y conserva el archivo local.`);
    if(!deleted){
      if(!pending)await intents.begin({fileId:revision.file_id,revision:revision.cursor,baseRevision:"0",path:material.path,expected:null,desired:material.content});
      if(material.format==="markdown"){
        if(!exists)await this.vault.createText(material.path,material.content);
        else await this.vault.processText(material.path,current=>{if(current!==material.content)throw new LocalConflict("Snapshot file changed locally");return current;});
      }else{
        const bytes=decodeBase64(material.content,maxAttachmentBytes,true),binary=this.binary!;
        if(!exists)await binary.createBinary(material.path,bytes);
        else await binary.processBinary(material.path,current=>{if(!equalsBase64(current,material.content))throw new LocalConflict("Snapshot file changed locally");return current;});
      }
    }
    await index.put(desired,null);await this.catalog.adopt(revision.file_id,material.path);
    if(!deleted)await intents.clear(revision.cursor);
  }
}
