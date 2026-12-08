import { open } from "./crypto.ts";
import { decodeBase64 } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";
import type { PendingOperation } from "./queue";

/** Authenticate the discriminator only. The caller must still validate the
 * entire payload and operation context with the selected format reader. */
export async function inspectPendingPayload<T>(key:CryptoKey,vaultId:string,input:PendingOperation,inspect:(version:1|2|3|4,plain:Uint8Array)=>T):Promise<T>{
  const op={...input};if(op.protocolVersion!==1)throw new Error("Unsupported encrypted operation");
  const nonce=decodeBase64(op.nonce,12),ciphertext=decodeBase64(op.ciphertext,25*1024*1024+16);
  const plain=await open(key,{vaultId,fileId:op.fileId,operationId:op.operationId,baseRevision:op.baseRevision,kind:op.kind},{version:1,nonce,ciphertext});
  try{
    const value=parseFlatJson(new TextDecoder("utf-8",{fatal:true}).decode(plain)) as Record<string,unknown>,version=value.version;
    if(version===1 || version===2 || version===3 || version===4)return inspect(version,plain);
    throw new Error("Unsupported encrypted operation");
  }finally{plain.fill(0);}
}
export async function pendingOperationVersion(key:CryptoKey,vaultId:string,input:PendingOperation):Promise<1|2|3|4>{
  return inspectPendingPayload(key,vaultId,input,version=>version);
}
