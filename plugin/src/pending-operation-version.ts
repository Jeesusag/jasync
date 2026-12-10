import { open,openV2 } from "./crypto.ts";
import { decodeBase64,decodeBase64Async } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";
import { isCanonicalAttachmentPayload } from "./attachment-payload.ts";
import type { PendingOperation } from "./queue";

/** Authenticate the discriminator only. The caller must still validate the
 * entire payload and operation context with the selected format reader. */
export async function inspectPendingPayload<T>(key:CryptoKey,vaultId:string,input:PendingOperation,inspect:(version:1|2|3|4,plain:Uint8Array)=>T,deviceId?:string):Promise<T>{
  const op={...input};
  if(op.protocolVersion!==1 && op.protocolVersion!==2)throw new Error("Unsupported encrypted operation");
  const nonce=decodeBase64(op.nonce,12),ciphertext=await decodeBase64Async(op.ciphertext,25*1024*1024+16);
  const context={vaultId,fileId:op.fileId,operationId:op.operationId,baseRevision:op.baseRevision,kind:op.kind};
  if(op.protocolVersion===2 && !deviceId)throw new Error("Device identity required for version 2 operation");
  const plain=op.protocolVersion===2?await openV2(key,{...context,deviceId:deviceId!,payloadFormat:op.payloadFormat},{version:2,nonce,ciphertext}):await open(key,context,{version:1,nonce,ciphertext});
  try{
    const canonicalAttachment=await isCanonicalAttachmentPayload(plain);
    const version=canonicalAttachment?2:(parseFlatJson(new TextDecoder("utf-8",{fatal:true}).decode(plain)) as Record<string,unknown>).version;
    if((version===1 || version===2 || version===3 || version===4) && (op.protocolVersion===1 || version===op.payloadFormat))return inspect(version,plain);
    throw new Error("Unsupported encrypted operation");
  }finally{plain.fill(0);}
}
export async function pendingOperationVersion(key:CryptoKey,vaultId:string,input:PendingOperation,deviceId?:string):Promise<1|2|3|4>{
  return inspectPendingPayload(key,vaultId,input,version=>version,deviceId);
}
