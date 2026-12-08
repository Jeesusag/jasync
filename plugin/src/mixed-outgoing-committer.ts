import { open } from "./crypto.ts";
import { decodeBase64 } from "./base64.ts";
import type { PendingOperation } from "./queue";
import type { UploadCommitter } from "./upload";

/** Experimental router. Both delegates must validate the complete operation in
 * prepare and commit; the version here is only an authenticated discriminator.
 * The owner must serialize queue mutations and negotiate compatibility first. */
export class MixedOutgoingCommitter implements UploadCommitter {
  private readonly key:CryptoKey;private readonly vaultId:string;private readonly files:UploadCommitter;private readonly folders:UploadCommitter;
  constructor(key:CryptoKey,vaultId:string,files:UploadCommitter,folders:UploadCommitter){this.key=key;this.vaultId=vaultId;this.files=files;this.folders=folders;}

  private async delegate(operation:PendingOperation):Promise<UploadCommitter>{
    if(operation.protocolVersion!==1)throw new Error("Unsupported encrypted operation");
    const nonce=decodeBase64(operation.nonce,12),ciphertext=decodeBase64(operation.ciphertext,25*1024*1024+16);
    const plain=await open(this.key,{vaultId:this.vaultId,fileId:operation.fileId,operationId:operation.operationId,baseRevision:operation.baseRevision,kind:operation.kind},{version:1,nonce,ciphertext});
    try{
      const value:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain));
      if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Unsupported encrypted operation");
      const version=(value as Record<string,unknown>).version;
      if(version===4)return this.folders;
      if(version===1 || version===2 || version===3)return this.files;
      throw new Error("Unsupported encrypted operation");
    }finally{plain.fill(0);}
  }
  async prepare(input:PendingOperation):Promise<void>{
    const op={...input},delegate=await this.delegate(op);
    if(!delegate.prepare)throw new Error("Operation validation unavailable");
    await delegate.prepare(op);
  }
  async commit(input:PendingOperation,revision:string):Promise<void>{
    const op={...input},delegate=await this.delegate(op);
    await delegate.commit(op,revision);
  }
}
