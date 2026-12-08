/** Experimental wire envelope, not yet a complete key-management design. */
export type Context = {
  vaultId: string;
  fileId: string;
  operationId: string;
  baseRevision: string;
  kind: "put" | "delete";
};

export type Envelope = { version: 1; nonce: Uint8Array<ArrayBuffer>; ciphertext: Uint8Array<ArrayBuffer> };

/** Experimental next envelope; the caller must validate the decrypted format. */
export type ContextV2 = Context & {deviceId:string;payloadFormat:1|2|3|4};
export type EnvelopeV2 = {version:2;nonce:Uint8Array<ArrayBuffer>;ciphertext:Uint8Array<ArrayBuffer>};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor = /^(0|[1-9][0-9]{0,18})$/;

function aad(context: Context): Uint8Array<ArrayBuffer> {
  if (![context.vaultId, context.fileId, context.operationId].every(id => typeof id==="string" && uuid.test(id)) ||
      typeof context.baseRevision!=="string" || !cursor.test(context.baseRevision) || BigInt(context.baseRevision) > 9223372036854775807n ||
      (context.kind !== "put" && context.kind !== "delete")) {
    throw new Error("Invalid encryption context");
  }
  // Fixed-order JSON array and UTF-8 provide an unambiguous versioned encoding.
  return new TextEncoder().encode(JSON.stringify(["jasync-envelope", 1, context.vaultId,
    context.fileId, context.operationId, context.baseRevision, context.kind]));
}

function validateKey(key: CryptoKey): void {
  if (key.type !== "secret" || key.algorithm.name !== "AES-GCM" ||
      (key.algorithm as AesKeyAlgorithm).length !== 256) throw new Error("Expected an AES-256-GCM key");
}

function aadV2(context:ContextV2):Uint8Array<ArrayBuffer>{
  // Reuse v1 validation for the shared fields, but never use v1 AAD for v2.
  aad(context);
  if(typeof context.deviceId!=="string" || !uuid.test(context.deviceId) || ![1,2,3,4].includes(context.payloadFormat))throw new Error("Invalid encryption context");
  return new TextEncoder().encode(JSON.stringify(["jasync-envelope",2,context.vaultId,context.deviceId,
    context.fileId,context.operationId,context.baseRevision,context.kind,context.payloadFormat]));
}

/** Experimental; no current transport or storage format consumes this yet. */
export async function sealV2(key:CryptoKey,context:ContextV2,plaintext:Uint8Array<ArrayBuffer>):Promise<EnvelopeV2>{
  validateKey(key);const additionalData=aadV2(context),nonce=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData,tagLength:128},key,plaintext);
  return {version:2,nonce,ciphertext:new Uint8Array(ciphertext)};
}

export async function openV2(key:CryptoKey,context:ContextV2,envelope:EnvelopeV2):Promise<Uint8Array<ArrayBuffer>>{
  validateKey(key);
  if(envelope.version!==2 || envelope.nonce.length!==12 || envelope.ciphertext.length<16)throw new Error("Invalid encrypted envelope");
  const plaintext=await crypto.subtle.decrypt({name:"AES-GCM",iv:envelope.nonce,additionalData:aadV2(context),tagLength:128},key,envelope.ciphertext);
  return new Uint8Array(plaintext);
}

export async function seal(key: CryptoKey, context: Context, plaintext: Uint8Array<ArrayBuffer>): Promise<Envelope> {
  validateKey(key);
  const additionalData = aad(context);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({name: "AES-GCM", iv: nonce, additionalData, tagLength: 128}, key, plaintext);
  return {version: 1, nonce, ciphertext: new Uint8Array(ciphertext)};
}

export async function open(key: CryptoKey, context: Context, envelope: Envelope): Promise<Uint8Array<ArrayBuffer>> {
  validateKey(key);
  if (envelope.version !== 1 || envelope.nonce.length !== 12 || envelope.ciphertext.length < 16) throw new Error("Invalid encrypted envelope");
  const plaintext = await crypto.subtle.decrypt({name: "AES-GCM", iv: envelope.nonce, additionalData: aad(context), tagLength: 128}, key, envelope.ciphertext);
  return new Uint8Array(plaintext);
}
