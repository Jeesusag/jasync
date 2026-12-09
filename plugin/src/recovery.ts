import { argon2idAsync } from "@noble/hashes/argon2.js";

/** Experimental recovery format; key rotation is not implemented. */
export type RecoveryEnvelope = {
  version: 1;
  vaultId: string;
  kdf: "argon2id-v19-m65536-t3-p1";
  salt: string;
  nonce: string;
  ciphertext: string;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const kdf = "argon2id-v19-m65536-t3-p1" as const;

function encode(bytes: Uint8Array): string {
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
function decode(value: unknown, length: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || value.length !== Math.ceil(length * 8 / 6) || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid recovery data");
  let raw: string; try { raw = atob(value.replace(/-/g,"+").replace(/_/g,"/") + "=".repeat((4-value.length%4)%4)); } catch { throw new Error("Invalid recovery data"); }
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  if (bytes.length !== length || encode(bytes) !== value) throw new Error("Invalid recovery data");
  return bytes;
}
function aad(vaultId: string, salt: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(["jasync-recovery",1,vaultId,kdf,salt]));
}
async function wrappingKey(code: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>,progress?:(percent:number)=>void): Promise<CryptoKey> {
  let previous=-1;
  const onProgress=progress?(fraction:number)=>{const percent=Math.floor(fraction*100);if(percent!==previous){previous=percent;try{progress(percent);}catch{/* UI reporting must never affect key derivation. */}}}:undefined;
  const derived = new Uint8Array(await argon2idAsync(code,salt,{m:65536,t:3,p:1,version:0x13,dkLen:32,asyncTick:10,...(onProgress?{onProgress}:{})}));
  try { return await crypto.subtle.importKey("raw",derived,{name:"AES-GCM"},false,["encrypt","decrypt"]); }
  finally { derived.fill(0); }
}

/** Generate a 256-bit recovery code and a distinct 256-bit random vault key. */
export async function createRecovery(vaultId: string,progress?:(percent:number)=>void): Promise<{code:string; masterKey:Uint8Array<ArrayBuffer>; envelope:RecoveryEnvelope}> {
  if (!uuid.test(vaultId)) throw new Error("Invalid vault ID");
  const codeBytes = new Uint8Array(32), masterKey = new Uint8Array(32);
  try {
    crypto.getRandomValues(codeBytes);
    crypto.getRandomValues(masterKey);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const key = await wrappingKey(codeBytes,salt,progress);
    const saltText = encode(salt);
    const ciphertext = await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,additionalData:aad(vaultId,saltText),tagLength:128},key,masterKey);
    return {code:encode(codeBytes),masterKey,envelope:{version:1,vaultId,kdf,salt:saltText,nonce:encode(nonce),ciphertext:encode(new Uint8Array(ciphertext))}};
  } catch (error) { masterKey.fill(0); throw error; }
  finally { codeBytes.fill(0); }
}

export async function recoverMasterKey(code: string, envelope: RecoveryEnvelope, expectedVaultId: string,progress?:(percent:number)=>void): Promise<Uint8Array<ArrayBuffer>> {
  if (!envelope || envelope.version !== 1 || envelope.kdf !== kdf || envelope.vaultId !== expectedVaultId || !uuid.test(expectedVaultId)) throw new Error("Invalid recovery data");
  const codeBytes = decode(code,32);
  try {
    const salt = decode(envelope.salt,16), nonce = decode(envelope.nonce,12), ciphertext = decode(envelope.ciphertext,48);
    const key = await wrappingKey(codeBytes,salt,progress);
    const plain = await crypto.subtle.decrypt({name:"AES-GCM",iv:nonce,additionalData:aad(expectedVaultId,envelope.salt),tagLength:128},key,ciphertext);
    if (plain.byteLength !== 32) throw new Error("Invalid recovery data");
    return new Uint8Array(plain);
  } finally { codeBytes.fill(0); }
}
