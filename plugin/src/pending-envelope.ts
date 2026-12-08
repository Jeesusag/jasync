import { seal,sealV2 } from "./crypto.ts";
import type { Context } from "./crypto";
import type { PendingOperation } from "./queue";
import { encodeBase64 } from "./base64.ts";

/** The caller chooses v2 only after the server transition has been verified. */
export async function sealPendingEnvelope(key:CryptoKey,context:Context,plain:Uint8Array<ArrayBuffer>,v2?:{deviceId:string;payloadFormat:1|2|3|4}):Promise<PendingOperation>{
  const common={operationId:context.operationId,fileId:context.fileId,baseRevision:context.baseRevision,kind:context.kind};
  if(v2){
    const envelope=await sealV2(key,{...context,deviceId:v2.deviceId,payloadFormat:v2.payloadFormat},plain);
    return {...common,protocolVersion:2,payloadFormat:v2.payloadFormat,nonce:encodeBase64(envelope.nonce),ciphertext:encodeBase64(envelope.ciphertext)};
  }
  const envelope=await seal(key,context,plain);
  return {...common,protocolVersion:1,nonce:encodeBase64(envelope.nonce),ciphertext:encodeBase64(envelope.ciphertext)};
}
