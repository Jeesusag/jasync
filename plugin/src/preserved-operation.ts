import { OperationJournal } from "./queue.ts";
import { decryptMarkdownRevision } from "./apply-revision.ts";
import { decryptAttachment } from "./attachment-payload.ts";
import { collisionKey } from "./paths.ts";
import { openPathOperation } from "./path-operation.ts";
import { EncryptedIndex } from "./encrypted-index.ts";
import { decodeBase64,encodeBase64 } from "./base64.ts";
import { encodeAttachment,maxAttachmentBytes } from "./attachment-payload.ts";
import { seal } from "./crypto.ts";
import type { PendingOperation } from "./queue";
import type { IndexEntry } from "./encrypted-index";
import type { SyncEngineOptions } from "./sync-engine";
import type { CompatibleRevision } from "./transport-v2";

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function expand(raw:string):string{return `${raw.slice(0,8)}-${raw.slice(8,12)}-${raw.slice(12,16)}-${raw.slice(16,20)}-${raw.slice(20)}`;}
function prefix(device:string,operation:string):string{
  if(!uuid.test(device) || !uuid.test(operation))throw new Error("Invalid preserved operation identity");
  return `keep-${device.replace(/-/g,"")}-${operation.replace(/-/g,"")}`;
}
/** Inventory filenames only; actual recovery authenticates each operation. */
export async function listPreservedOperations(device:string|null,directory:string,source:{list(path:string):Promise<{files:string[];folders:string[]}>},isActive:()=>boolean):Promise<Array<{deviceId:string;operationId:string;slots:number}>>{
  if((device!==null && !uuid.test(device)) || !directory || directory.startsWith("/") || directory.includes("\\") || directory.split("/").some(part=>!part || part==="." || part===".."))throw new Error("Invalid preserved operation inventory");
  const check=()=>{if(!isActive())throw new Error("Sync session closed");};check();
  const listing=await source.list(directory);check();
  if(!listing || !Array.isArray(listing.files) || !Array.isArray(listing.folders) || listing.files.length>40000 || listing.folders.length>40000)throw new Error("Invalid preserved operation inventory");
  const stem=`${directory}/keep-`,items=new Map<string,Set<string>>();
  for(const path of listing.files){
    if(typeof path!=="string")throw new Error("Invalid preserved operation inventory");
    if(!path.startsWith(stem))continue;
    const match=/^([0-9a-f]{32})-([0-9a-f]{32})-([ab])\.json$/.exec(path.slice(stem.length));
    if(!match)throw new Error("Unrecognized preserved operation file");
    const deviceId=expand(match[1]),operationId=expand(match[2]);
    if(!uuid.test(deviceId) || !uuid.test(operationId))throw new Error("Invalid preserved operation identity");
    if(device!==null && deviceId!==device)continue;
    const id=`${deviceId}/${operationId}`,slots=items.get(id)??new Set<string>();if(slots.has(match[3]))throw new Error("Duplicate preserved operation file");
    slots.add(match[3]);items.set(id,slots);if(items.size>10000)throw new Error("Preserved operation inventory limit exceeded");
  }
  check();return [...items].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([id,slots])=>{const [deviceId,operationId]=id.split("/");return {deviceId,operationId,slots:slots.size};});
}
/** Retain the original ciphertext independently of an editable review copy.
 * It is never sent automatically or removed by this module. */
export async function preserveOperation(options:Pick<SyncEngineOptions,"isActive"|"deviceId"|"deviceKey"|"vaultId"|"storage"|"configDir">,operation:PendingOperation,base?:IndexEntry):Promise<void>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  if(operation.kind==="delete" && !base)throw new Error("Preserved deletion requires its authenticated base");
  if(base){
    if(base.fileId!==operation.fileId || base.revision!==operation.baseRevision)throw new Error("Preserved base differs");
    const baseName=`base-${options.deviceId.replace(/-/g,"")}-${operation.operationId.replace(/-/g,"")}`;
    prefix(options.deviceId,operation.operationId);
    const key=await options.deviceKey(options.deviceId,"index");check();
    const saved=new EncryptedIndex(options.storage(baseName),key,options.vaultId,operation.fileId,options.configDir),current=await saved.get();check();
    if(!current)await saved.put(base,null);
    else if(JSON.stringify(current)!==JSON.stringify(base))throw new Error("Preserved base differs");
    check();const reopenedBase=await new EncryptedIndex(options.storage(baseName),key,options.vaultId,operation.fileId,options.configDir).get();check();
    if(JSON.stringify(reopenedBase)!==JSON.stringify(base))throw new Error("Preserved base verification failed");
  }
  const name=prefix(options.deviceId,operation.operationId),journal=await OperationJournal.load(options.storage(name));check();
  const journalBase=await journal.confirmedBase(operation.fileId);check();
  if(journalBase==="0" && operation.baseRevision!=="0")await journal.advanceBase(operation.fileId,operation.baseRevision);
  else if(journalBase!==operation.baseRevision)throw new Error("Preserved operation base differs");
  check();await journal.enqueue(operation);check();
  const reopened=await OperationJournal.load(options.storage(name)),items=await reopened.pending();check();
  if(items.length!==1 || Object.keys(operation).some(key=>items[0][key as keyof PendingOperation]!==operation[key as keyof PendingOperation]))throw new Error("Preserved operation verification failed");
}

/** Archive a local conflict independently of its editable vault copy. This
 * ciphertext is for recovery only and is never placed on the upload queue. */
export async function preserveLocalSnapshot(options:SyncEngineOptions,fileId:string,baseRevision:string,operationId:string,path:string,value:string|Uint8Array<ArrayBuffer>):Promise<void>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const plain=typeof value==="string"?new TextEncoder().encode(JSON.stringify({version:1,path,content:value})):encodeAttachment(path,value,options.configDir);
  try{
    if(plain.byteLength>25*1024*1024)throw new Error("Encoded file exceeds size limit");
    const key=await options.deviceKey(options.deviceId,"content");check();
    const envelope=await seal(key,{vaultId:options.vaultId,fileId,operationId,baseRevision,kind:"put"},plain);check();
    await preserveOperation(options,{operationId,fileId,baseRevision,kind:"put",protocolVersion:1,nonce:encodeBase64(envelope.nonce),ciphertext:encodeBase64(envelope.ciphertext)});check();
  }finally{plain.fill(0);}
}

/** Export a retained operation only after authenticating its ciphertext. */
export async function preparePreservedOperation(options:SyncEngineOptions,operationId:string,sourceDeviceId=options.deviceId):Promise<string>{
  const check=()=>{if(!options.isActive())throw new Error("Sync session closed");};check();
  const journal=await OperationJournal.load(options.storage(prefix(sourceDeviceId,operationId))),items=await journal.pending();check();
  if(items.length!==1 || items[0].operationId!==operationId)throw new Error("Preserved operation unavailable");
  const op=items[0],cursor=(BigInt(op.baseRevision)+1n).toString();
  const common={cursor,file_id:op.fileId,operation_id:op.operationId,device_id:sourceDeviceId,base_revision:op.baseRevision,kind:op.kind,nonce:op.nonce,ciphertext:op.ciphertext};
  const revision:CompatibleRevision=op.protocolVersion===1?{...common,protocol_version:1}:{...common,protocol_version:2,payload_format:op.payloadFormat};
  if(revision.protocol_version===2 && revision.payload_format===4)throw new Error("Preserved folder requires folder review");
  const key=await options.deviceKey(sourceDeviceId,"content");check();
  let content:string|undefined,bytes:Uint8Array<ArrayBuffer>|undefined,path:string;
  try{const payload=await decryptMarkdownRevision(key,options.vaultId,revision);path=payload.path;content=payload.content;}
  catch{
    if(revision.protocol_version===2 && revision.payload_format===1)throw new Error("Preserved Markdown authentication failed");
    try{const payload=await decryptAttachment(key,options.vaultId,revision,options.configDir);path=payload.path;bytes=payload.bytes;}
    catch{
      if(revision.protocol_version===2 && revision.payload_format===2)throw new Error("Preserved attachment authentication failed");
      const change=await openPathOperation(key,options.vaultId,revision,options.configDir);check();
      if(change.type==="delete"){
        const baseName=`base-${sourceDeviceId.replace(/-/g,"")}-${operationId.replace(/-/g,"")}`,indexKey=await options.deviceKey(sourceDeviceId,"index");check();
        const base=await new EncryptedIndex(options.storage(baseName),indexKey,options.vaultId,op.fileId,options.configDir).get();check();
        if(!base || base.deleted || base.revision!==op.baseRevision || base.path!==change.path)throw new Error("Preserved deletion base unavailable");
        path=base.path;if(path.toLowerCase().endsWith(".md"))content=base.content;else bytes=decodeBase64(base.content,maxAttachmentBytes,true);
      }else{
        path=change.path;if(change.format==="markdown")content=change.content;else bytes=decodeBase64(change.content,maxAttachmentBytes,true);
      }
    }
  }
  check();
  const ext=content!==undefined?"md":path.match(/\.([a-zA-Z0-9]{1,12})$/)?.[1]??"bin";
  const copy=`jasync-preserved-${operationId}.${ext}`,target=collisionKey(copy,options.configDir);let exists=false;
  for(const candidate of options.vault.allPaths()){
    let key:string;try{key=collisionKey(candidate.normalize("NFC"),options.configDir);}catch{continue;}
    if(key===target){if(candidate!==copy)throw new Error("Preserved copy destination exists");exists=true;}
  }
  check();
  if(content!==undefined){
    if(!exists)await options.vault.createText(copy,content);
    check();if(await options.source.readText(copy)!==content)throw new Error("Preserved copy verification failed");
  }else{
    const binary=options.binary;if(!binary || !bytes)throw new Error("Attachment synchronization is disabled");
    if(!exists)await binary.vault.createBinary(copy,bytes);
    check();const actual=await binary.source.readBinary(copy);
    if(actual.length!==bytes.length || actual.some((value,i)=>value!==bytes![i]))throw new Error("Preserved copy verification failed");
  }
  check();return copy;
}
