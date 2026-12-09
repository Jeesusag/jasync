import { openPathOperation } from "./path-operation.ts";
import { collisionKey } from "./paths.ts";
import { LocalConflict } from "./apply-markdown.ts";
import type { EncryptedIndex } from "./encrypted-index";
import type { EncryptedCatalog } from "./catalog";
import type { PathOperationSource } from "./local-path-operation";
import type { CompatibleRevision } from "./transport-v2";

/**
 * Reconciles explicit path operations without deleting or renaming files.
 * When a platform cannot compare-and-mutate safely, the user first resolves
 * the local filesystem state; authenticated content is then rechecked here.
 */
export class IndexedPathApplier {
  private busy=false;
  private readonly source:PathOperationSource;private readonly vaultId:string;private readonly keyFor:(id:string)=>Promise<CryptoKey>;
  private readonly indexFor:(id:string)=>Promise<EncryptedIndex>;private readonly catalog:EncryptedCatalog;private readonly configDir:string;
  constructor(source:PathOperationSource,vaultId:string,keyFor:(id:string)=>Promise<CryptoKey>,indexFor:(id:string)=>Promise<EncryptedIndex>,catalog:EncryptedCatalog,configDir=".obsidian"){
    this.source=source;this.vaultId=vaultId;this.keyFor=keyFor;this.indexFor=indexFor;this.catalog=catalog;this.configDir=configDir;
  }
  async apply(revision:CompatibleRevision):Promise<void>{
    if(this.busy)throw new Error("Vault application already in progress");this.busy=true;
    try{await this.applyOne({...revision});}finally{this.busy=false;}
  }
  private async applyOne(revision:CompatibleRevision):Promise<void>{
    const operation=await openPathOperation(await this.keyFor(revision.device_id),this.vaultId,revision,this.configDir);
    const index=await this.indexFor(revision.file_id),entry=await index.get();
    if(!entry)throw new LocalConflict("Authenticated base unavailable");
    if(BigInt(entry.revision)>BigInt(revision.cursor)){
      const known=(await this.catalog.list()).find(item=>item.fileId===revision.file_id);
      if(!known || known.path!==entry.path)throw new LocalConflict("Catalog path changed");
      return;
    }
    if(entry.revision===revision.cursor){
      if(operation.type==="delete"){
        if(!entry.deleted || entry.path!==operation.path)throw new LocalConflict("Indexed deletion differs");
        const known=(await this.catalog.list()).find(item=>item.fileId===revision.file_id);
        if(!known || known.path!==operation.path)throw new LocalConflict("Catalog path changed");
      }else if(operation.type==="move"){
        if(entry.deleted || entry.path!==operation.path || entry.content!==operation.content)throw new LocalConflict("Indexed move differs");
        await this.catalog.relocate(revision.file_id,operation.from,operation.path);
      }else{
        if(entry.deleted || entry.path!==operation.path || entry.content!==operation.content)throw new LocalConflict("Indexed restoration differs");
        const known=(await this.catalog.list()).find(item=>item.fileId===revision.file_id);
        if(!known || known.path!==operation.path)throw new LocalConflict("Catalog path changed");
      }
      return;
    }
    if(entry.revision!==revision.base_revision || (operation.type==="restore"?!entry.deleted:!!entry.deleted))throw new LocalConflict("Authenticated base unavailable");
    const original=operation.type==="move"?operation.from:operation.path;
    if(entry.path!==original)throw new LocalConflict("Path operation base differs");
    const known=(await this.catalog.list()).find(item=>item.fileId===revision.file_id);
    if(!known || known.path!==original)throw new LocalConflict("Catalog path changed");
    if(operation.type==="move"){
      if(entry.content!==operation.content)throw new LocalConflict("Move content differs from authenticated base");
      await this.catalog.checkRelocation(revision.file_id,operation.from,operation.path);
    }
    const paths=await this.source.listPaths();if(paths.length>10000)throw new Error("Vault scan limit exceeded");
    const oldKey=collisionKey(original,this.configDir),newKey=operation.type==="move"?collisionKey(operation.path,this.configDir):null;
    let destinationMatches=0;
    for(const path of paths){
      let key:string;try{key=collisionKey(path.normalize("NFC"),this.configDir);}catch{continue;}
      if(key===oldKey){
        if(operation.type==="restore"){
          if(path!==operation.path)throw new LocalConflict("Restore destination collision");
          destinationMatches++;
        }else if(!(operation.type==="move" && oldKey===newKey && path===operation.path))throw new LocalConflict("Original path requires review");
      }
      if(operation.type==="move" && key===newKey){if(path!==operation.path)throw new LocalConflict("Move destination collision");destinationMatches++;}
    }
    if(operation.type==="move"){
      if(destinationMatches!==1)throw new LocalConflict("Move destination requires review");
      if(await this.source.readContent(operation.path,operation.format)!==operation.content)throw new LocalConflict("Moved file changed locally");
      await index.put({fileId:revision.file_id,revision:revision.cursor,path:operation.path,content:operation.content},entry.revision);
      await this.catalog.relocate(revision.file_id,operation.from,operation.path);
    }else if(operation.type==="restore"){
      if(destinationMatches!==1)throw new LocalConflict("Restore destination requires review");
      if(await this.source.readContent(operation.path,operation.format)!==operation.content)throw new LocalConflict("Restored file changed locally");
      await index.put({fileId:revision.file_id,revision:revision.cursor,path:operation.path,content:operation.content},entry.revision);
    }else await index.put({...entry,revision:revision.cursor,deleted:true},entry.revision);
  }
}
