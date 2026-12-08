import { open,seal,openV2,sealV2 } from "./crypto.ts";
import { collisionKey,validatePath } from "./paths.ts";
import { excludedPath } from "./scan.ts";
import { decodeBase64,encodeBase64 } from "./base64.ts";
import { validRemoteRevision } from "./transport.ts";
import type { RemoteRevision } from "./transport";
import type { PendingOperation,PendingOperationV2 } from "./queue";

/** Experimental format only. It is not enabled by the synchronization engine. */
export type FolderOperation =
  | {version:4;type:"folder";action:"create"|"delete"|"restore";path:string}
  | {version:4;type:"folder";action:"move";path:string;from:string};

/** Prepared for the version 2 transport; never submit through the v1 queue. */
export type FolderOperationV2 = PendingOperationV2 & {payloadFormat:4};
export type FolderRevisionV2 = Omit<RemoteRevision,"protocol_version"> & {protocol_version:2;payload_format:4};
export type CompatibleFolderRevision = RemoteRevision|FolderRevisionV2;

/** A pending operation is authenticated by the reader before it is used. */
export function pendingFolderRevision(op:PendingOperation,deviceId:string,cursor:string):CompatibleFolderRevision{
  const common={cursor,file_id:op.fileId,operation_id:op.operationId,device_id:deviceId,base_revision:op.baseRevision,kind:op.kind,nonce:op.nonce,ciphertext:op.ciphertext};
  if(op.protocolVersion===1)return {...common,protocol_version:1};
  if(op.protocolVersion===2 && op.payloadFormat===4)return {...common,protocol_version:2,payload_format:4};
  throw new Error("Queued operation is not a supported folder format");
}

const encoder=new TextEncoder(),maxPlain=65536,cursor=/^(0|[1-9][0-9]{0,18})$/;
function canonical(value:unknown,configDir:string):FolderOperation{
  if(!value || typeof value!=="object" || Array.isArray(value))throw new Error("Invalid folder operation");
  const op=value as Record<string,unknown>;
  if(op.version!==4 || op.type!=="folder" || typeof op.path!=="string")throw new Error("Invalid folder operation");
  validatePath(op.path,configDir);if(excludedPath(op.path,configDir))throw new Error("Excluded folder path");
  if(op.action==="move"){
    if(Object.keys(op).sort().join(",")!=="action,from,path,type,version" || typeof op.from!=="string")throw new Error("Invalid folder move");
    validatePath(op.from,configDir);if(excludedPath(op.from,configDir))throw new Error("Excluded folder path");
    const from=collisionKey(op.from,configDir),to=collisionKey(op.path,configDir);
    if(op.from===op.path || to.startsWith(from+"/") || from.startsWith(to+"/"))throw new Error("Invalid overlapping folder move");
    return {version:4,type:"folder",action:"move",path:op.path,from:op.from};
  }
  if((op.action!=="create" && op.action!=="delete" && op.action!=="restore") || Object.keys(op).sort().join(",")!=="action,path,type,version")throw new Error("Invalid folder operation");
  return {version:4,type:"folder",action:op.action,path:op.path};
}
function checkBase(base:string,operation:FolderOperation,kind:"put"|"delete"):void{
  if(!cursor.test(base) || BigInt(base)>9223372036854775807n || (operation.action==="create")!==(base==="0") || (operation.action==="delete"?"delete":"put")!==kind)throw new Error("Invalid folder operation context");
}

export async function sealFolderOperation(key:CryptoKey,vaultId:string,fileId:string,baseRevision:string,operation:FolderOperation,configDir=".obsidian"):Promise<PendingOperation>{
  const value=canonical(operation,configDir),kind=value.action==="delete"?"delete":"put";
  checkBase(baseRevision,value,kind);
  const plain=encoder.encode(JSON.stringify(value));if(plain.length>maxPlain){plain.fill(0);throw new Error("Folder operation too large");}
  const operationId=crypto.randomUUID();
  try{
    const envelope=await seal(key,{vaultId,fileId,operationId,baseRevision,kind},plain);
    return {operationId,fileId,baseRevision,kind,protocolVersion:1,nonce:encodeBase64(envelope.nonce),ciphertext:encodeBase64(envelope.ciphertext)};
  }finally{plain.fill(0);}
}

export async function openFolderOperation(key:CryptoKey,vaultId:string,revision:RemoteRevision,configDir=".obsidian"):Promise<FolderOperation>{
  if(!validRemoteRevision(revision))throw new Error("Invalid folder revision");
  let nonce:Uint8Array<ArrayBuffer>,ciphertext:Uint8Array<ArrayBuffer>;
  try{nonce=decodeBase64(revision.nonce,12);ciphertext=decodeBase64(revision.ciphertext,maxPlain+16);}catch{throw new Error("Invalid folder revision");}
  const plain=await open(key,{vaultId,fileId:revision.file_id,operationId:revision.operation_id,baseRevision:revision.base_revision,kind:revision.kind},{version:1,nonce,ciphertext});
  try{
    const text=new TextDecoder("utf-8",{fatal:true}).decode(plain),value=canonical(JSON.parse(text),configDir);
    if(text!==JSON.stringify(value))throw new Error("Noncanonical folder operation");
    checkBase(revision.base_revision,value,revision.kind);return value;
  }finally{plain.fill(0);}
}

/** Bind the sender and folder format to the ciphertext before any queuing. */
export async function sealFolderOperationV2(key:CryptoKey,vaultId:string,deviceId:string,fileId:string,baseRevision:string,operation:FolderOperation,configDir=".obsidian"):Promise<FolderOperationV2>{
  const value=canonical(operation,configDir),kind=value.action==="delete"?"delete":"put";
  checkBase(baseRevision,value,kind);
  const plain=encoder.encode(JSON.stringify(value));if(plain.length>maxPlain){plain.fill(0);throw new Error("Folder operation too large");}
  const operationId=crypto.randomUUID();
  try{
    const envelope=await sealV2(key,{vaultId,deviceId,fileId,operationId,baseRevision,kind,payloadFormat:4},plain);
    return {operationId,fileId,baseRevision,kind,protocolVersion:2,payloadFormat:4,nonce:encodeBase64(envelope.nonce),ciphertext:encodeBase64(envelope.ciphertext)};
  }finally{plain.fill(0);}
}

/** Authenticate all external metadata and validate the decrypted folder body. */
export async function openFolderOperationV2(key:CryptoKey,vaultId:string,revision:FolderRevisionV2,configDir=".obsidian"):Promise<FolderOperation>{
  if(!revision || typeof revision!=="object" || Object.keys(revision).sort().join(",")!=="base_revision,ciphertext,cursor,device_id,file_id,kind,nonce,operation_id,payload_format,protocol_version" || revision.protocol_version!==2 || revision.payload_format!==4)throw new Error("Invalid folder revision");
  const {payload_format:format,protocol_version:version,...common}=revision;
  if(!validRemoteRevision({...common,protocol_version:1}))throw new Error("Invalid folder revision");
  let nonce:Uint8Array<ArrayBuffer>,ciphertext:Uint8Array<ArrayBuffer>;
  try{nonce=decodeBase64(revision.nonce,12);ciphertext=decodeBase64(revision.ciphertext,maxPlain+16);}catch{throw new Error("Invalid folder revision");}
  const plain=await openV2(key,{vaultId,deviceId:revision.device_id,fileId:revision.file_id,operationId:revision.operation_id,baseRevision:revision.base_revision,kind:revision.kind,payloadFormat:format},{version,nonce,ciphertext});
  try{
    const text=new TextDecoder("utf-8",{fatal:true}).decode(plain),value=canonical(JSON.parse(text),configDir);
    if(text!==JSON.stringify(value))throw new Error("Noncanonical folder operation");
    checkBase(revision.base_revision,value,revision.kind);return value;
  }finally{plain.fill(0);}
}

export async function openCompatibleFolderOperation(key:CryptoKey,vaultId:string,revision:CompatibleFolderRevision,configDir=".obsidian"):Promise<FolderOperation>{
  return revision.protocol_version===2?openFolderOperationV2(key,vaultId,revision,configDir):openFolderOperation(key,vaultId,revision,configDir);
}
