import { decryptMarkdownRevision } from "./apply-revision.ts";
import type { PendingOperation } from "./queue";
import type { EncryptedIndex } from "./encrypted-index";
import type { EncryptedCatalog } from "./catalog";

/** Persist the confirmed encrypted base before removing the queued operation. */
export class OutgoingIndexer {
  private readonly vaultId:string;private readonly deviceId:string;private readonly key:CryptoKey;
  private readonly indexFor:(id:string)=>Promise<EncryptedIndex>;private readonly catalog:EncryptedCatalog;
  constructor(vaultId:string,deviceId:string,key:CryptoKey,indexFor:(id:string)=>Promise<EncryptedIndex>,catalog:EncryptedCatalog){this.vaultId=vaultId;this.deviceId=deviceId;this.key=key;this.indexFor=indexFor;this.catalog=catalog;}
  async prepare(operation:PendingOperation):Promise<void>{
    // A pending operation is durable before a new local file enters the catalog.
    // Reconstruct its encrypted path mapping if the process stopped in between.
    const candidate=(BigInt(operation.baseRevision)+1n).toString();
    const payload=await decryptMarkdownRevision(this.key,this.vaultId,{cursor:candidate,file_id:operation.fileId,operation_id:operation.operationId,device_id:this.deviceId,base_revision:operation.baseRevision,kind:operation.kind,protocol_version:operation.protocolVersion,nonce:operation.nonce,ciphertext:operation.ciphertext});
    await this.catalog.checkRemote(operation.fileId,payload.path);
    await this.catalog.adopt(operation.fileId,payload.path);
  }
  async commit(operation:PendingOperation,revision:string):Promise<void>{
    if(!/^[1-9][0-9]{0,18}$/.test(revision) || BigInt(revision)>9223372036854775807n || BigInt(revision)<=BigInt(operation.baseRevision))throw new Error("Invalid server confirmation");
    const payload=await decryptMarkdownRevision(this.key,this.vaultId,{cursor:revision,file_id:operation.fileId,operation_id:operation.operationId,device_id:this.deviceId,base_revision:operation.baseRevision,kind:operation.kind,protocol_version:operation.protocolVersion,nonce:operation.nonce,ciphertext:operation.ciphertext});
    await this.catalog.checkRemote(operation.fileId,payload.path);
    const index=await this.indexFor(operation.fileId),entry=await index.get();
    if(entry?.revision===revision){
      if(entry.path!==payload.path || entry.content!==payload.content)throw new Error("Confirmed revision differs");
      await this.catalog.adopt(operation.fileId,payload.path);return;
    }
    if((entry?.revision??"0")!==operation.baseRevision || (entry && entry.path!==payload.path))throw new Error("Local base changed");
    await index.put({fileId:operation.fileId,revision,path:payload.path,content:payload.content},entry?.revision??null);
    await this.catalog.adopt(operation.fileId,payload.path);
  }
}
