import { decryptMarkdownRevision } from "./apply-revision.ts";
import { applyMarkdown,assertSafeMarkdownPath,LocalConflict } from "./apply-markdown.ts";
import { collisionKey,validatePath,validateNewPortablePath } from "./paths.ts";
import { validateIndexEntry } from "./encrypted-index.ts";
import { excludedPath } from "./scan.ts";
import type { MarkdownVault } from "./apply-markdown.ts";
import type { EncryptedIndex } from "./encrypted-index.ts";
import type { ApplyIntent,EncryptedApplyIntent } from "./apply-intent.ts";
import type { CompatibleRevision } from "./transport-v2";
import type { EncryptedCatalog } from "./catalog";

/** Markdown-only, write-ahead application. One instance must own a vault. */
export class IndexedMarkdownApplier {
  private busy=false;
  private readonly vault:MarkdownVault;private readonly vaultId:string;private readonly keyFor:(id:string)=>Promise<CryptoKey>;
  private readonly indexFor:(id:string)=>Promise<EncryptedIndex>;private readonly intentFor:(id:string)=>Promise<EncryptedApplyIntent>;private readonly configDir:string;private readonly catalog:EncryptedCatalog|null;
  constructor(vault:MarkdownVault,vaultId:string,keyFor:(id:string)=>Promise<CryptoKey>,indexFor:(id:string)=>Promise<EncryptedIndex>,intentFor:(id:string)=>Promise<EncryptedApplyIntent>,configDir=".obsidian",catalog:EncryptedCatalog|null=null){
    this.vault=vault;this.vaultId=vaultId;this.keyFor=keyFor;this.indexFor=indexFor;this.intentFor=intentFor;this.configDir=configDir;this.catalog=catalog;
  }
  async apply(revision:CompatibleRevision):Promise<void>{
    if(this.busy)throw new Error("Vault application already in progress");this.busy=true;
    try{await this.applyOne({...revision});}finally{this.busy=false;}
  }
  private async applyOne(revision:CompatibleRevision):Promise<void>{
    const payload=await decryptMarkdownRevision(await this.keyFor(revision.device_id),this.vaultId,revision);
    validatePath(payload.path,this.configDir);if(excludedPath(payload.path,this.configDir) || !payload.path.toLowerCase().endsWith(".md"))throw new Error("Path is excluded or unsupported");
    validateIndexEntry({fileId:revision.file_id,revision:revision.cursor,path:payload.path,content:payload.content},revision.file_id,this.configDir);
    const index=await this.indexFor(revision.file_id),intents=await this.intentFor(revision.file_id);
    const entry=await index.get(),pending=await intents.get();
    const matches=(intent:ApplyIntent)=>intent.fileId===revision.file_id && intent.revision===revision.cursor && intent.baseRevision===revision.base_revision && intent.path===payload.path && intent.desired===payload.content;
    if(pending && !matches(pending))throw new LocalConflict("Another application is pending");
    if(entry && BigInt(entry.revision)>BigInt(revision.cursor)){
      if(pending)throw new LocalConflict("Historical revision conflicts with local state");
      if(this.catalog){const current=(await this.catalog.list()).find(item=>item.fileId===revision.file_id);if(!current || current.path!==entry.path)throw new LocalConflict("Catalog path changed");}
      else if(entry.path!==payload.path)throw new LocalConflict("Historical revision conflicts with local state");
      return;
    }
    if(this.catalog)await this.catalog.checkRemote(revision.file_id,payload.path);
    if(entry?.revision===revision.cursor){
      if(entry.path!==payload.path || entry.content!==payload.content)throw new LocalConflict("Indexed revision differs");
      if(this.catalog)await this.catalog.adopt(revision.file_id,payload.path);
      if(pending)await intents.clear(revision.cursor);return;
    }
    const base=revision.base_revision==="0"?null:entry;
    if((revision.base_revision==="0" && entry!==null) || (revision.base_revision!=="0" && (!entry || entry.revision!==revision.base_revision)))throw new LocalConflict("Authenticated base unavailable");
    if(base?.deleted)throw new LocalConflict("Deleted file requires explicit restoration");
    if(base && base.path!==payload.path)throw new LocalConflict("Remote move requires conflict handling");
    if(!base){try{validateNewPortablePath(payload.path,this.configDir);}catch{throw new LocalConflict("Nombre remoto incompatible; usa «Conservar revisión remota con nombre incompatible».");}}
    let intent=pending;
    if(!intent){
      if(base===null){
        const target=collisionKey(payload.path,this.configDir);
        for(const path of this.vault.allPaths()){
          let key:string;try{key=collisionKey(path,this.configDir);}catch{continue;}
          if(key===target)throw new LocalConflict("Destination already exists");
        }
      }
      intent={fileId:revision.file_id,revision:revision.cursor,baseRevision:revision.base_revision,path:payload.path,expected:base?.content??null,desired:payload.content};
      await intents.begin(intent);
    } else if(intent.expected!==(base?.content??null))throw new LocalConflict("Apply base differs");
    if(intent.expected===null && this.vault.allPaths().includes(intent.path)){
      // Recovery after a possibly completed create; any other bytes remain untouched.
      assertSafeMarkdownPath(this.vault,intent.path,this.configDir);
      const target=collisionKey(intent.path,this.configDir);
      for(const path of this.vault.allPaths()){if(path===intent.path)continue;let key:string;try{key=collisionKey(path,this.configDir);}catch{continue;}if(key===target)throw new LocalConflict("Path collision");}
      await this.vault.processText(intent.path,current=>{if(current!==intent!.desired)throw new LocalConflict("Created file changed locally");return current;});
    }else await applyMarkdown(this.vault,intent.path,intent.expected,intent.desired,this.configDir);
    await index.put({fileId:revision.file_id,revision:revision.cursor,path:intent.path,content:intent.desired},base?.revision??null);
    if(this.catalog)await this.catalog.adopt(revision.file_id,intent.path);
    await intents.clear(revision.cursor);
  }
}
