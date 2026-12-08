import { pendingOperationVersion } from "./pending-operation-version.ts";
import type { PendingOperation } from "./queue";
import type { UploadCommitter } from "./upload";

/** Experimental router. Both delegates must validate the complete operation in
 * prepare and commit; the version here is only an authenticated discriminator.
 * The owner must serialize queue mutations and negotiate compatibility first. */
export class MixedOutgoingCommitter implements UploadCommitter {
  private readonly key:CryptoKey;private readonly vaultId:string;private readonly files:UploadCommitter;private readonly folders:UploadCommitter;private readonly deviceId:string|undefined;
  constructor(key:CryptoKey,vaultId:string,files:UploadCommitter,folders:UploadCommitter,deviceId?:string){this.key=key;this.vaultId=vaultId;this.files=files;this.folders=folders;this.deviceId=deviceId;}

  private async delegate(operation:PendingOperation):Promise<UploadCommitter>{
    return await pendingOperationVersion(this.key,this.vaultId,operation,this.deviceId)===4?this.folders:this.files;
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
