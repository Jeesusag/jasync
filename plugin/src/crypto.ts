/** Experimental wire envelope, not yet a complete key-management design. */
export type Context = {
  vaultId: string;
  fileId: string;
  operationId: string;
  baseRevision: string;
  kind: "put" | "delete";
};

export type Envelope = { version: 1; nonce: Uint8Array<ArrayBuffer>; ciphertext: Uint8Array<ArrayBuffer> };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const cursor = /^(0|[1-9][0-9]{0,18})$/;

function aad(context: Context): Uint8Array<ArrayBuffer> {
  if (![context.vaultId, context.fileId, context.operationId].every(id => uuid.test(id)) ||
      !cursor.test(context.baseRevision) || BigInt(context.baseRevision) > 9223372036854775807n ||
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
