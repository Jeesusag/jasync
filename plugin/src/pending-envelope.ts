import { seal,sealV2 } from "./crypto.ts";
import type { Context } from "./crypto";
import type { PendingOperation } from "./queue";
import { encodeBase64 } from "./base64.ts";

/** The ciphertext is privately owned here; encoding may yield between blocks. */
async function encodeCiphertext(bytes:Uint8Array):Promise<string>{
  const chunk=3*262144;let result="";
  for(let start=0;start<bytes.length;start+=chunk){
    result+=encodeBase64(bytes.subarray(start,Math.min(start+chunk,bytes.length)));
    if(start+chunk<bytes.length)await new Promise<void>(resolve=>setTimeout(resolve,0));
  }
  return result;
}

/** The caller chooses v2 only after the server transition has been verified. */
export async function sealPendingEnvelope(key:CryptoKey,context:Context,plain:Uint8Array<ArrayBuffer>,v2?:{deviceId:string;payloadFormat:1|2|3|4}):Promise<PendingOperation>{
  const common={operationId:context.operationId,fileId:context.fileId,baseRevision:context.baseRevision,kind:context.kind};
  if(v2){
    const {deviceId,payloadFormat}=v2;
    const envelope=await sealV2(key,{...context,deviceId,payloadFormat},plain);
    return {...common,protocolVersion:2,payloadFormat,nonce:encodeBase64(envelope.nonce),ciphertext:await encodeCiphertext(envelope.ciphertext)};
  }
  const envelope=await seal(key,context,plain);
  return {...common,protocolVersion:1,nonce:encodeBase64(envelope.nonce),ciphertext:await encodeCiphertext(envelope.ciphertext)};
}
