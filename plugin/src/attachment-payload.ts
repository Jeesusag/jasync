import { excludedPath } from "./scan.ts";
import { validatePath } from "./paths.ts";
import { open,openV2 } from "./crypto.ts";
import { validCompatibleRevision } from "./transport-v2.ts";
import type { CompatibleRevision } from "./transport-v2";
import { decodeBase64,encodeBase64,isCanonicalBase64 } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";

// The API limits the complete encrypted plaintext to 25 MiB. Base64 expands
// binary input, and JSON and the path also consume space. This conservative
// experimental limit is not a mobile memory or performance guarantee.
export const maxAttachmentBytes = 16 * 1024 * 1024;
const maxPlaintextBytes = 25 * 1024 * 1024;
const encoder = new TextEncoder();

export function validateAttachmentPath(path: string, configDir: string): void {
  validatePath(path, configDir);
  if (excludedPath(path, configDir) || path.toLowerCase().endsWith(".md")) throw new Error("Attachment path is excluded or unsupported");
}

/** Serialize bytes for encryption; never truncate an attachment. */
export function encodeAttachment(path: string, bytes: Uint8Array, configDir = ".obsidian"): Uint8Array<ArrayBuffer> {
  validateAttachmentPath(path, configDir);
  if (bytes.byteLength > maxAttachmentBytes) throw new Error("Attachment exceeds size limit");
  // Base64 consists only of JSON-safe ASCII. Preserve the existing wire bytes
  // while avoiding full-size intermediate Base64 and JSON strings.
  const prefix=encoder.encode(JSON.stringify({version:2,type:"attachment",path,content:""}).slice(0,-2));
  const length=prefix.byteLength+Math.ceil(bytes.byteLength/3)*4+2;
  if(length>maxPlaintextBytes)throw new Error("Encoded attachment exceeds size limit");
  const plain=new Uint8Array(length);let completed=false;
  try{
    plain.set(prefix);let offset=prefix.length;const chunk=3*8192;
    for(let start=0;start<bytes.length;start+=chunk){
      const encoded=encodeBase64(bytes.subarray(start,Math.min(start+chunk,bytes.length)));
      if(typeof encoder.encodeInto==="function"){
        const result=encoder.encodeInto(encoded,plain.subarray(offset));
        if(result.read!==encoded.length || result.written!==encoded.length)throw new Error("Attachment encoding length differs");
        offset+=result.written;
      }else{
        const part=encoder.encode(encoded);plain.set(part,offset);offset+=part.length;
      }
    }
    plain[offset++]=0x22;plain[offset++]=0x7d;
    if(offset!==plain.length)throw new Error("Attachment encoding length differs");
    completed=true;return plain;
  }finally{if(!completed)plain.fill(0);}
}

/** Parse only after the caller has authenticated and decrypted the envelope. */
function parseAttachment(plain:Uint8Array,configDir:string,validateEncoding:boolean):{path:string;content:string}{
  if (plain.byteLength > maxPlaintextBytes) throw new Error("Encoded attachment exceeds size limit");
  let value: unknown;
  try { value=parseFlatJson(new TextDecoder("utf-8", {fatal: true}).decode(plain)); }
  catch { throw new Error("Invalid attachment payload"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid attachment payload");
  const payload = value as Record<string, unknown>;
  if (Object.keys(payload).sort().join(",") !== "content,path,type,version" || payload.version !== 2 || payload.type !== "attachment" || typeof payload.path !== "string" || typeof payload.content !== "string" || payload.content.length > Math.ceil(maxAttachmentBytes / 3) * 4) throw new Error("Invalid attachment payload");
  validateAttachmentPath(payload.path, configDir);
  if(validateEncoding && payload.content!==""){
    if(!isCanonicalBase64(payload.content))throw new Error("Invalid attachment encoding");
    const padding=payload.content.endsWith("==")?2:payload.content.endsWith("=")?1:0;
    if(payload.content.length/4*3-padding>maxAttachmentBytes)throw new Error("Invalid attachment encoding");
  }
  return {path:payload.path,content:payload.content};
}

/** Inspect a fully authenticated attachment without allocating its decoded bytes. */
export function inspectAttachmentPath(plain:Uint8Array,configDir=".obsidian"):string{
  return parseAttachment(plain,configDir,true).path;
}

export function decodeAttachment(plain: Uint8Array, configDir = ".obsidian"): {path: string; bytes: Uint8Array<ArrayBuffer>} {
  const payload=parseAttachment(plain,configDir,false);
  let bytes:Uint8Array<ArrayBuffer>;
  try{bytes=decodeBase64(payload.content,maxAttachmentBytes,true);}catch{throw new Error("Invalid attachment encoding");}
  return {path: payload.path, bytes};
}

/** Authenticate the entire revision and its context before exposing any bytes. */
export async function decryptAttachment(key: CryptoKey, vaultId: string, revision: CompatibleRevision, configDir = ".obsidian"): Promise<{path: string; bytes: Uint8Array<ArrayBuffer>}> {
  if (revision.kind !== "put" || (revision.protocol_version!==1 && revision.protocol_version!==2) || (revision.protocol_version===2 && (!validCompatibleRevision(revision) || revision.payload_format!==2))) throw new Error("Unsupported attachment revision");
  let nonce:Uint8Array<ArrayBuffer>,ciphertext:Uint8Array<ArrayBuffer>;
  try{nonce=decodeBase64(revision.nonce,12);ciphertext=decodeBase64(revision.ciphertext,maxPlaintextBytes+16);}catch{throw new Error("Invalid encrypted payload");}
  const context={vaultId,fileId:revision.file_id,operationId:revision.operation_id,baseRevision:revision.base_revision,kind:revision.kind};
  const plain=revision.protocol_version===2?await openV2(key,{...context,deviceId:revision.device_id,payloadFormat:2},{version:2,nonce,ciphertext}):await open(key,context,{version:1,nonce,ciphertext});
  try { return decodeAttachment(plain, configDir); } finally { plain.fill(0); }
}
