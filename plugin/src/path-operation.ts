import { open,openV2 } from "./crypto.ts";
import { sealPendingEnvelope } from "./pending-envelope.ts";
import { parseFlatJson } from "./flat-json.ts";
import { excludedPath } from "./scan.ts";
import { validatePath } from "./paths.ts";
import { decodeBase64,decodeBase64Async,isCanonicalBase64 } from "./base64.ts";
import { maxAttachmentBytes } from "./attachment-payload.ts";
import type { PendingOperation } from "./queue";
import { hasCompatibleRevisionFields } from "./transport-v2.ts";
import type { CompatibleRevision,RemoteRevisionV2 } from "./transport-v2";

export type PathOperation =
  | {version:3;type:"move";from:string;path:string;format:"markdown"|"attachment";content:string}
  | {version:3;type:"restore";path:string;format:"markdown"|"attachment";content:string}
  | {version:3;type:"delete";path:string};
const encoder=new TextEncoder(),maxPlain=25*1024*1024;
const base=/^[1-9][0-9]{0,18}$/;
function decode(value:string,max:number):Uint8Array<ArrayBuffer>{
  try{return decodeBase64(value,max);}catch{throw new Error("Invalid encrypted path operation");}
}
function validatePathOperation(value:unknown,configDir:string):asserts value is PathOperation{
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid path operation");
  const op=value as Record<string,unknown>;
  if(op.version!==3 || typeof op.path!=="string")throw new Error("Invalid path operation");
  validatePath(op.path,configDir);if(excludedPath(op.path,configDir))throw new Error("Excluded path");
  if(op.type==="delete"){
    if(Object.keys(op).sort().join(",")!=="path,type,version")throw new Error("Invalid delete operation");
    return;
  }
  if((op.type!=="move" && op.type!=="restore") || typeof op.content!=="string" || (op.format!=="markdown" && op.format!=="attachment"))throw new Error("Invalid path operation");
  if(op.type==="move"){
    if(Object.keys(op).sort().join(",")!=="content,format,from,path,type,version" || typeof op.from!=="string")throw new Error("Invalid move operation");
    validatePath(op.from,configDir);if(excludedPath(op.from,configDir) || op.from===op.path)throw new Error("Invalid move operation");
  }else if(Object.keys(op).sort().join(",")!=="content,format,path,type,version")throw new Error("Invalid restore operation");
  const isMarkdown=(path:string)=>path.toLowerCase().endsWith(".md");
  if((op.type==="move" && isMarkdown(op.from as string)!==(op.format==="markdown")) || isMarkdown(op.path)!==(op.format==="markdown"))throw new Error("Path operation changes file type");
  if(op.format==="attachment" && op.content!==""){
    if(op.content.length>Math.ceil(maxAttachmentBytes/3)*4 || !isCanonicalBase64(op.content))throw new Error("Invalid attachment content");
    const padding=op.content.endsWith("==")?2:op.content.endsWith("=")?1:0;
    if(op.content.length/4*3-padding>maxAttachmentBytes)throw new Error("Attachment exceeds size limit");
  }
}

/** Only call for an explicit move or delete; absence in a scan is not proof. */
export async function sealPathOperation(key:CryptoKey,vaultId:string,fileId:string,baseRevision:string,operation:PathOperation,configDir=".obsidian",v2?:{deviceId:string}):Promise<PendingOperation>{
  if(!base.test(baseRevision) || BigInt(baseRevision)>9223372036854775807n)throw new Error("Invalid path operation base");
  validatePathOperation(operation,configDir);
  const plain=encoder.encode(JSON.stringify(operation));if(plain.byteLength>maxPlain){plain.fill(0);throw new Error("Path operation too large");}
  const operationId=crypto.randomUUID(),kind=operation.type==="delete"?"delete":"put";
  try{
    return await sealPendingEnvelope(key,{vaultId,fileId,operationId,baseRevision,kind},plain,v2?{deviceId:v2.deviceId,payloadFormat:3}:undefined);
  }finally{plain.fill(0);}
}

export async function openPathOperation(key:CryptoKey,vaultId:string,revision:CompatibleRevision,configDir=".obsidian"):Promise<PathOperation>{
  const captured={...revision};
  if(captured.protocol_version===2)return openPathOperationV2(key,vaultId,captured,configDir);
  if(captured.protocol_version!==1 || !base.test(captured.base_revision) || BigInt(captured.base_revision)>9223372036854775807n)throw new Error("Invalid path operation base");
  const nonce=decode(captured.nonce,12);let ciphertext:Uint8Array<ArrayBuffer>;
  try{ciphertext=await decodeBase64Async(captured.ciphertext,maxPlain+16);}catch{throw new Error("Invalid encrypted path operation");}
  const plain=await open(key,{vaultId,fileId:captured.file_id,operationId:captured.operation_id,baseRevision:captured.base_revision,kind:captured.kind},{version:1,nonce,ciphertext});
  try{
    const value:unknown=parseFlatJson(new TextDecoder("utf-8",{fatal:true}).decode(plain));validatePathOperation(value,configDir);
    if((value.type==="delete"?"delete":"put")!==captured.kind)throw new Error("Path operation kind mismatch");
    return value;
  }finally{plain.fill(0);}
}

/** Version 2 requires the authenticated format label to agree with the body. */
export async function openPathOperationV2(key:CryptoKey,vaultId:string,revision:RemoteRevisionV2,configDir=".obsidian"):Promise<PathOperation>{
  const captured={...revision};
  if(!hasCompatibleRevisionFields(captured) || captured.protocol_version!==2 || captured.payload_format!==3 || !base.test(captured.base_revision) || BigInt(captured.base_revision)>9223372036854775807n)throw new Error("Invalid path operation base");
  const nonce=decode(captured.nonce,12);let ciphertext:Uint8Array<ArrayBuffer>;
  try{ciphertext=await decodeBase64Async(captured.ciphertext,maxPlain+16);}catch{throw new Error("Invalid encrypted path operation");}
  const plain=await openV2(key,{vaultId,deviceId:captured.device_id,fileId:captured.file_id,operationId:captured.operation_id,baseRevision:captured.base_revision,kind:captured.kind,payloadFormat:3},{version:2,nonce,ciphertext});
  try{
    const value:unknown=parseFlatJson(new TextDecoder("utf-8",{fatal:true}).decode(plain));validatePathOperation(value,configDir);
    if((value.type==="delete"?"delete":"put")!==captured.kind)throw new Error("Path operation kind mismatch");
    return value;
  }finally{plain.fill(0);}
}
