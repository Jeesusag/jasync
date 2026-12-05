import { open,seal } from "./crypto.ts";
import { validatePath } from "./paths.ts";
import type { PendingOperation } from "./queue";
import type { RemoteRevision } from "./transport";

function decode(value:string):Uint8Array<ArrayBuffer> {
  let raw:string;try { raw=atob(value); } catch { throw new Error("Invalid encrypted revision"); }
  if(btoa(raw)!==value)throw new Error("Invalid encrypted revision");
  return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
function encode(bytes:Uint8Array):string { let text="";for(const byte of bytes)text+=String.fromCharCode(byte);return btoa(text); }

/** Create an encrypted new operation; caller must durably enqueue it before sending. */
export async function prepareMarkdownRestore(historicalKey:CryptoKey,writeKey:CryptoKey,vaultId:string,old:RemoteRevision,currentBase:string,configDir=".obsidian"):Promise<PendingOperation> {
  if(old.kind!=="put" || !/^(0|[1-9][0-9]{0,18})$/.test(currentBase) || BigInt(currentBase)<BigInt(old.cursor) || BigInt(currentBase)>9223372036854775807n)throw new Error("Invalid restore base");
  const plain=await open(historicalKey,{vaultId,fileId:old.file_id,operationId:old.operation_id,baseRevision:old.base_revision,kind:old.kind},{version:1,nonce:decode(old.nonce),ciphertext:decode(old.ciphertext)});
  try {
    const data:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain));
    if(!data || typeof data!=="object" || Array.isArray(data))throw new Error("Invalid decrypted payload");
    const payload=data as Record<string,unknown>;
    if(Object.keys(payload).sort().join(",")!=="content,path,version" || payload.version!==1 || typeof payload.path!=="string" || typeof payload.content!=="string")throw new Error("Invalid decrypted payload");
    validatePath(payload.path,configDir);if(!payload.path.toLowerCase().endsWith(".md"))throw new Error("Only Markdown is supported");
    const operationId=crypto.randomUUID();
    const envelope=await seal(writeKey,{vaultId,fileId:old.file_id,operationId,baseRevision:currentBase,kind:"put"},plain);
    return {operationId,fileId:old.file_id,baseRevision:currentBase,kind:"put",protocolVersion:1,nonce:encode(envelope.nonce),ciphertext:encode(envelope.ciphertext)};
  } finally { plain.fill(0); }
}
