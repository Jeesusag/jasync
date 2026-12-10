import { decryptMarkdownRevision } from "./apply-revision.ts";
import { decryptAttachment } from "./attachment-payload.ts";
import { openPathOperation } from "./path-operation.ts";
import type { PathOperation } from "./path-operation";
import type { PendingOperation } from "./queue";
import type { CompatibleRevision } from "./transport-v2";
import type { EncryptedIndex } from "./encrypted-index";
import type { EncryptedCatalog } from "./catalog";
import { encodeBase64 } from "./base64.ts";
import { maxNewNoteBatch } from "./batch-limits.ts";

/** Persist the confirmed encrypted base before removing the queued operation. */
export class OutgoingIndexer {
  private readonly vaultId:string;private readonly deviceId:string;private readonly key:CryptoKey;
  private readonly indexFor:(id:string)=>Promise<EncryptedIndex>;private readonly catalog:EncryptedCatalog;private readonly configDir:string;
  constructor(vaultId:string,deviceId:string,key:CryptoKey,indexFor:(id:string)=>Promise<EncryptedIndex>,catalog:EncryptedCatalog,configDir=".obsidian"){this.vaultId=vaultId;this.deviceId=deviceId;this.key=key;this.indexFor=indexFor;this.catalog=catalog;this.configDir=configDir;}
  private async payload(operation:PendingOperation,revision:string):Promise<{type:"put";path:string;content:string}|PathOperation>{
    if(operation.protocolVersion!==1 && operation.protocolVersion!==2)throw new Error("Unsupported encrypted operation");
    const fields={cursor:revision,file_id:operation.fileId,operation_id:operation.operationId,device_id:this.deviceId,base_revision:operation.baseRevision,kind:operation.kind,nonce:operation.nonce,ciphertext:operation.ciphertext};
    const remote:CompatibleRevision=operation.protocolVersion===2?{...fields,protocol_version:2,payload_format:operation.payloadFormat}:{...fields,protocol_version:1};
    try{return {type:"put",...await decryptMarkdownRevision(this.key,this.vaultId,remote)};}
    catch(markdownError){
      try{
        const attachment=await decryptAttachment(this.key,this.vaultId,remote,this.configDir);
        return {type:"put",path:attachment.path,content:encodeBase64(attachment.bytes)};
      }catch{
        try{return await openPathOperation(this.key,this.vaultId,remote,this.configDir);}
        catch{throw markdownError;}
      }
    }
  }
  /** Rebuild missing mappings for bounded groups of queued file creations.
   * Each encrypted operation and base is authenticated before catalog writes;
   * uploads still run their own per-operation preparation. */
  async prepareAll(operations:readonly PendingOperation[],check:()=>void=()=>{}):Promise<void>{
    const captured=operations.map(operation=>({...operation}));let group:PendingOperation[]=[];
    const flush=async()=>{
      if(!group.length)return;
      const mappings:Array<{fileId:string;path:string}>=[];
      for(const operation of group){
        check();const payload=await this.payload(operation,"1");check();
        if(payload.type!=="put"){
          for(const item of group){check();await this.prepare(item);}group=[];return;
        }
        const base=await (await this.indexFor(operation.fileId)).get();check();
        if(base?.deleted)throw new Error("Deleted file requires explicit restoration");
        if(base && (base.path!==payload.path || !(BigInt(base.revision)>0n && base.content===payload.content)))throw new Error("Local base changed");
        mappings.push({fileId:operation.fileId,path:payload.path});
      }
      check();await this.catalog.adoptBatch(mappings);check();group=[];
    };
    for(const operation of captured){
      check();
      if((operation.protocolVersion===1 || (operation.protocolVersion===2 && (operation.payloadFormat===1 || operation.payloadFormat===2))) && operation.kind==="put" && operation.baseRevision==="0"){
        group.push(operation);if(group.length===maxNewNoteBatch)await flush();
      }else{await flush();check();await this.prepare(operation);}
    }
    await flush();
  }
  async prepare(operation:PendingOperation):Promise<void>{
    // A pending operation is durable before a new local file enters the catalog.
    // Reconstruct its encrypted path mapping if the process stopped in between.
    const candidate=(BigInt(operation.baseRevision)+1n).toString();
    const payload=await this.payload(operation,candidate);
    if(payload.type==="move"){
      await this.catalog.checkRelocation(operation.fileId,payload.from,payload.path);
      const entry=await (await this.indexFor(operation.fileId)).get();
      if(!entry || entry.deleted || entry.content!==payload.content || !((entry.revision===operation.baseRevision && entry.path===payload.from) || (BigInt(entry.revision)>BigInt(operation.baseRevision) && entry.path===payload.path)))throw new Error("Local move base changed");
      return;
    }
    if(payload.type==="delete"){
      const known=(await this.catalog.list()).find(entry=>entry.fileId===operation.fileId);
      const entry=await (await this.indexFor(operation.fileId)).get();
      if(!known || known.path!==payload.path || !entry || entry.path!==payload.path || !((entry.revision===operation.baseRevision && !entry.deleted) || (BigInt(entry.revision)>BigInt(operation.baseRevision) && entry.deleted)))throw new Error("Local delete base changed");
      return;
    }
    if(payload.type==="restore"){
      const known=(await this.catalog.list()).find(entry=>entry.fileId===operation.fileId);
      const entry=await (await this.indexFor(operation.fileId)).get();
      if(!known || known.path!==payload.path || !entry || entry.path!==payload.path || !((entry.revision===operation.baseRevision && entry.deleted) || (BigInt(entry.revision)>BigInt(operation.baseRevision) && !entry.deleted && entry.content===payload.content)))throw new Error("Local restore base changed");
      return;
    }
    const baseEntry=await (await this.indexFor(operation.fileId)).get();
    if(baseEntry?.deleted)throw new Error("Deleted file requires explicit restoration");
    if(!baseEntry){
      if(operation.baseRevision!=="0")throw new Error("Local base unavailable");
    }else if(baseEntry.path!==payload.path || (baseEntry.revision!==operation.baseRevision && !(BigInt(baseEntry.revision)>BigInt(operation.baseRevision) && baseEntry.content===payload.content))){
      // A higher matching revision can be our own committed write whose
      // local queue confirmation was interrupted. The returned server cursor
      // is still verified against the index in commit().
      throw new Error("Local base changed");
    }
    // adopt performs the same validation against the state it writes, so a
    // separate check here would decrypt the entire catalog a second time.
    await this.catalog.adopt(operation.fileId,payload.path);
  }
  async commit(operation:PendingOperation,revision:string):Promise<void>{
    if(!/^[1-9][0-9]{0,18}$/.test(revision) || BigInt(revision)>9223372036854775807n || BigInt(revision)<=BigInt(operation.baseRevision))throw new Error("Invalid server confirmation");
    const payload=await this.payload(operation,revision);
    if(payload.type==="move"){
      await this.catalog.checkRelocation(operation.fileId,payload.from,payload.path);
      const index=await this.indexFor(operation.fileId),entry=await index.get();
      if(entry?.revision===revision){
        if(entry.path!==payload.path || entry.content!==payload.content || entry.deleted)throw new Error("Confirmed revision differs");
      }else{
        if(!entry || entry.revision!==operation.baseRevision || entry.path!==payload.from || entry.content!==payload.content || entry.deleted)throw new Error("Local move base changed");
        await index.put({fileId:operation.fileId,revision,path:payload.path,content:payload.content},entry.revision);
      }
      await this.catalog.relocate(operation.fileId,payload.from,payload.path);return;
    }
    if(payload.type==="delete"){
      const known=(await this.catalog.list()).find(item=>item.fileId===operation.fileId);
      if(!known || known.path!==payload.path)throw new Error("Catalog path changed");
      const index=await this.indexFor(operation.fileId),entry=await index.get();
      if(entry?.revision===revision){if(entry.path!==payload.path || !entry.deleted)throw new Error("Confirmed revision differs");return;}
      if(!entry || entry.revision!==operation.baseRevision || entry.path!==payload.path || entry.deleted)throw new Error("Local delete base changed");
      await index.put({...entry,revision,deleted:true},entry.revision);return;
    }
    if(payload.type==="restore"){
      const known=(await this.catalog.list()).find(item=>item.fileId===operation.fileId);
      if(!known || known.path!==payload.path)throw new Error("Catalog path changed");
      const index=await this.indexFor(operation.fileId),entry=await index.get();
      if(entry?.revision===revision){if(entry.path!==payload.path || entry.deleted || entry.content!==payload.content)throw new Error("Confirmed revision differs");return;}
      if(!entry || entry.revision!==operation.baseRevision || entry.path!==payload.path || !entry.deleted)throw new Error("Local restore base changed");
      await index.put({fileId:operation.fileId,revision,path:payload.path,content:payload.content},entry.revision);return;
    }
    await this.catalog.checkRemote(operation.fileId,payload.path);
    const index=await this.indexFor(operation.fileId),entry=await index.get();
    if(entry?.revision===revision){
      if(entry.path!==payload.path || entry.content!==payload.content || entry.deleted)throw new Error("Confirmed revision differs");
      await this.catalog.adopt(operation.fileId,payload.path);return;
    }
    if((entry?.revision??"0")!==operation.baseRevision || (entry && (entry.path!==payload.path || entry.deleted)))throw new Error("Local base changed");
    await index.put({fileId:operation.fileId,revision,path:payload.path,content:payload.content},entry?.revision??null);
    await this.catalog.adopt(operation.fileId,payload.path);
  }
}
