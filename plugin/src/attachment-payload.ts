import { excludedPath } from "./scan.ts";
import { validatePath } from "./paths.ts";
import { open,openV2 } from "./crypto.ts";
import { hasCompatibleRevisionFields } from "./transport-v2.ts";
import type { CompatibleRevision } from "./transport-v2";
import { decodeBase64,decodeBase64Async,encodeBase64,isCanonicalBase64 } from "./base64.ts";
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

function* encodeAttachmentSteps(path:string,bytes:Uint8Array,configDir:string):Generator<void,Uint8Array<ArrayBuffer>,void>{
  validateAttachmentPath(path, configDir);
  if (bytes.byteLength > maxAttachmentBytes) throw new Error("Attachment exceeds size limit");
  // Base64 consists only of JSON-safe ASCII. Preserve the existing wire bytes
  // while avoiding full-size intermediate Base64 and JSON strings.
  const prefix=encoder.encode(JSON.stringify({version:2,type:"attachment",path,content:""}).slice(0,-2));
  const length=prefix.byteLength+Math.ceil(bytes.byteLength/3)*4+2;
  if(length>maxPlaintextBytes)throw new Error("Encoded attachment exceeds size limit");
  const plain=new Uint8Array(length);let completed=false;
  try{
    // Base64 expands the payload: its unused output tail can hold a snapshot
    // of the input. Each encoded chunk must stop before the next unread byte.
    const inputOffset=length-2-bytes.byteLength;plain.set(bytes,inputOffset);
    const captured=plain.subarray(inputOffset,inputOffset+bytes.byteLength);
    plain.set(prefix);let offset=prefix.length;const chunk=3*8192;
    for(let start=0;start<captured.length;start+=chunk){
      const end=Math.min(start+chunk,captured.length),encoded=encodeBase64(captured.subarray(start,end));
      if(end<captured.length && offset+encoded.length>inputOffset+end)throw new Error("Attachment encoding overlap");
      if(typeof encoder.encodeInto==="function"){
        const result=encoder.encodeInto(encoded,plain.subarray(offset));
        if(result.read!==encoded.length || result.written!==encoded.length)throw new Error("Attachment encoding length differs");
        offset+=result.written;
      }else{
        const part=encoder.encode(encoded);plain.set(part,offset);offset+=part.length;
      }
      yield;
    }
    plain[offset++]=0x22;plain[offset++]=0x7d;
    if(offset!==plain.length)throw new Error("Attachment encoding length differs");
    completed=true;return plain;
  }finally{if(!completed)plain.fill(0);}
}

/** Serialize bytes for encryption; never truncate an attachment. */
export function encodeAttachment(path:string,bytes:Uint8Array,configDir=".obsidian"):Uint8Array<ArrayBuffer>{
  const steps=encodeAttachmentSteps(path,bytes,configDir);
  for(;;){const result=steps.next();if(result.done)return result.value;}
}

/** Capture the input before yielding so an external owner cannot alter it. */
export async function encodeAttachmentAsync(path:string,bytes:Uint8Array,configDir=".obsidian"):Promise<Uint8Array<ArrayBuffer>>{
  validateAttachmentPath(path,configDir);if(bytes.byteLength>maxAttachmentBytes)throw new Error("Attachment exceeds size limit");
  const steps=encodeAttachmentSteps(path,bytes,configDir);let chunks=0;
  try{
    for(;;){const result=steps.next();if(result.done)return result.value;if(++chunks%32===0)await new Promise<void>(resolve=>setTimeout(resolve,0));}
  }finally{steps.return(undefined as never);}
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
  if(plain.byteLength>maxPlaintextBytes)throw new Error("Encoded attachment exceeds size limit");
  const canonical=decodeCanonicalAttachment(plain,configDir,false);if(canonical)return canonical.path;
  return parseAttachment(plain,configDir,true).path;
}

// Fast path for the exact wire layout written by encodeAttachment. Other valid
// JSON layouts still use the compatibility parser below. The decrypted input
// must already be authenticated; no full-size JSON or Base64 string is built.
function* decodeCanonicalSteps(plain:Uint8Array,configDir:string,includeBytes=true,validatePaths=true):Generator<void,{path:string;bytes:Uint8Array<ArrayBuffer>}|null,void>{
  const prefix=encoder.encode('{"version":2,"type":"attachment","path":');
  if(plain.length<prefix.length+15 || prefix.some((byte,i)=>plain[i]!==byte) || plain[prefix.length]!==0x22)return null;
  const start=prefix.length;let end=start+1;
  while(end<plain.length && end-start<=24578){
    if(plain[end]===0x5c){end+=2;continue;}
    if(plain[end++]===0x22)break;
  }
  if(end>plain.length || plain[end-1]!==0x22)return null;
  const marker=encoder.encode(',"content":"');
  if(marker.some((byte,i)=>plain[end+i]!==byte) || plain.length<end+marker.length+2 || plain[plain.length-2]!==0x22 || plain[plain.length-1]!==0x7d)return null;
  let path:unknown;
  try{path=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain.subarray(start,end)));}catch{throw new Error("Invalid attachment payload");}
  if(typeof path!=="string")throw new Error("Invalid attachment payload");if(validatePaths)validateAttachmentPath(path,configDir);
  const contentStart=end+marker.length,contentLength=plain.length-contentStart-2;
  // JSON escapes are accepted by the historical parser, even though our
  // encoder never emits them in Base64 content.
  if(plain.subarray(contentStart,plain.length-2).includes(0x5c))return null;
  if(contentLength%4!==0 || contentLength>Math.ceil(maxAttachmentBytes/3)*4)throw new Error("Invalid attachment encoding");
  const padding=contentLength && plain[plain.length-3]===0x3d?(plain[plain.length-4]===0x3d?2:1):0;
  const length=contentLength/4*3-padding;if(length>maxAttachmentBytes)throw new Error("Invalid attachment encoding");
  const bytes=new Uint8Array(includeBytes?length:0),decoder=new TextDecoder("utf-8",{fatal:true}),chunk=32768;let offset=0,complete=false;
  try{
    for(let i=0;i<contentLength;i+=chunk){
      const last=i+chunk>=contentLength,part=decoder.decode(plain.subarray(contentStart+i,contentStart+Math.min(i+chunk,contentLength)));
      if(!last && part.includes("="))throw new Error("Invalid attachment encoding");
      if(!includeBytes){
        if(!isCanonicalBase64(part))throw new Error("Invalid attachment encoding");
        offset+=part.length/4*3-(part.endsWith("==")?2:part.endsWith("=")?1:0);
      }else{
        const decoded=decodeBase64(part,chunk/4*3,true);try{bytes.set(decoded,offset);offset+=decoded.length;}finally{decoded.fill(0);}
      }
      yield;
    }
    if(offset!==length)throw new Error("Invalid attachment encoding");complete=true;return {path,bytes};
  }catch{throw new Error("Invalid attachment encoding");}finally{if(!complete)bytes.fill(0);}
}

function decodeCanonicalAttachment(plain:Uint8Array,configDir:string,includeBytes=true):{path:string;bytes:Uint8Array<ArrayBuffer>}|null{
  const steps=decodeCanonicalSteps(plain,configDir,includeBytes);
  for(;;){const result=steps.next();if(result.done)return result.value;}
}

/** Classify our exact authenticated wire layout without materializing the
 * Base64 body. Path policy remains the responsibility of the format reader. */
export async function isCanonicalAttachmentPayload(plain:Uint8Array):Promise<boolean>{
  if(plain.byteLength>maxPlaintextBytes)throw new Error("Encoded attachment exceeds size limit");
  const steps=decodeCanonicalSteps(plain,"",false,false);let chunks=0;
  try{
    for(;;){const result=steps.next();if(result.done)return result.value!==null;if(++chunks%32===0)await new Promise<void>(resolve=>setTimeout(resolve,0));}
  }finally{steps.return(null);}
}

// The authenticated plaintext is owned by decryptAttachment, so it cannot be
// changed by a caller while this decoder yields between chunks.
async function decodeAuthenticatedAttachment(plain:Uint8Array,configDir:string):Promise<{path:string;bytes:Uint8Array<ArrayBuffer>}>{
  const steps=decodeCanonicalSteps(plain,configDir);let chunks=0;
  try{
    for(;;){
      const result=steps.next();
      if(result.done){
        if(result.value)return result.value;
        const payload=parseAttachment(plain,configDir,false);
        try{return {path:payload.path,bytes:decodeBase64(payload.content,maxAttachmentBytes,true)};}catch{throw new Error("Invalid attachment encoding");}
      }
      if(++chunks%32===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
    }
  }finally{steps.return(null);}
}

export function decodeAttachment(plain: Uint8Array, configDir = ".obsidian"): {path: string; bytes: Uint8Array<ArrayBuffer>} {
  if(plain.byteLength>maxPlaintextBytes)throw new Error("Encoded attachment exceeds size limit");
  const canonical=decodeCanonicalAttachment(plain,configDir);if(canonical)return canonical;
  const payload=parseAttachment(plain,configDir,false);
  let bytes:Uint8Array<ArrayBuffer>;
  try{bytes=decodeBase64(payload.content,maxAttachmentBytes,true);}catch{throw new Error("Invalid attachment encoding");}
  return {path: payload.path, bytes};
}

/** Authenticate the entire revision and its context before exposing any bytes. */
export async function decryptAttachment(key: CryptoKey, vaultId: string, revision: CompatibleRevision, configDir = ".obsidian"): Promise<{path: string; bytes: Uint8Array<ArrayBuffer>}> {
  const captured={...revision};
  if (captured.kind !== "put" || (captured.protocol_version!==1 && captured.protocol_version!==2) || (captured.protocol_version===2 && (!hasCompatibleRevisionFields(captured) || captured.payload_format!==2))) throw new Error("Unsupported attachment revision");
  let nonce:Uint8Array<ArrayBuffer>,ciphertext:Uint8Array<ArrayBuffer>;
  try{nonce=decodeBase64(captured.nonce,12);ciphertext=await decodeBase64Async(captured.ciphertext,maxPlaintextBytes+16);}catch{throw new Error("Invalid encrypted payload");}
  const context={vaultId,fileId:captured.file_id,operationId:captured.operation_id,baseRevision:captured.base_revision,kind:captured.kind};
  const plain=captured.protocol_version===2?await openV2(key,{...context,deviceId:captured.device_id,payloadFormat:2},{version:2,nonce,ciphertext}):await open(key,context,{version:1,nonce,ciphertext});
  try { return await decodeAuthenticatedAttachment(plain, configDir); } finally { plain.fill(0); }
}
