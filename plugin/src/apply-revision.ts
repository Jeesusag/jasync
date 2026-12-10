import { open,openV2 } from "./crypto.ts";
import { applyMarkdown, LocalConflict } from "./apply-markdown.ts";
import type { MarkdownVault } from "./apply-markdown.ts";
import type { RemoteRevision } from "./transport";
import { hasCompatibleRevisionFields } from "./transport-v2.ts";
import type { CompatibleRevision } from "./transport-v2";
import { decodeBase64,decodeBase64Async } from "./base64.ts";
import { parseFlatJson } from "./flat-json.ts";

type Base = {path:string; content:string};
export interface BaseProvider {
  /** Return the exact authenticated base, null for a known new file, or undefined when unavailable. */
  get(fileId:string,revision:string):Promise<Base|null|undefined>;
}
export type MarkdownPayload={path:string;content:string};

// The current attachment encoder emits this exact prefix. It cannot be a
// markdown payload; avoid decoding a potentially huge Base64 body as text.
// Other layouts still go through the legacy JSON parser unchanged.
const attachmentPrefix=new TextEncoder().encode('{"version":2,"type":"attachment","path":');

function decode(value:string):Uint8Array<ArrayBuffer> {
  try{return decodeBase64(value,25*1024*1024+16);}catch{throw new Error("Invalid encrypted payload");}
}

/** Decode only after authenticating the envelope; the caller owns the buffer. */
export function decodeMarkdownPayload(plain:Uint8Array):MarkdownPayload{
  if(plain.length>=attachmentPrefix.length && attachmentPrefix.every((byte,index)=>plain[index]===byte))throw new Error("Invalid decrypted payload");
  const payload:unknown=parseFlatJson(new TextDecoder("utf-8",{fatal:true}).decode(plain));
  if(!payload || typeof payload!=="object" || Array.isArray(payload))throw new Error("Invalid decrypted payload");
  const data=payload as Record<string,unknown>;
  if(Object.keys(data).sort().join(",")!=="content,path,version" || data.version!==1 || typeof data.path!=="string" || typeof data.content!=="string")throw new Error("Invalid decrypted payload");
  return {path:data.path,content:data.content};
}

export async function decryptMarkdownRevision(key:CryptoKey,vaultId:string,revision:CompatibleRevision):Promise<MarkdownPayload> {
  const captured={...revision};
  if(captured.kind!=="put")throw new Error("Remote deletion requires explicit handling");
  if(captured.protocol_version!==1 && captured.protocol_version!==2)throw new Error("Unsupported markdown revision");
  const context={vaultId,fileId:captured.file_id,operationId:captured.operation_id,baseRevision:captured.base_revision,kind:captured.kind};
  if(captured.protocol_version===2 && (!hasCompatibleRevisionFields(captured) || captured.payload_format!==1))throw new Error("Unsupported markdown revision");
  const nonce=decode(captured.nonce);let ciphertext:Uint8Array<ArrayBuffer>;
  try{ciphertext=await decodeBase64Async(captured.ciphertext,25*1024*1024+16);}catch{throw new Error("Invalid encrypted payload");}
  const plain=captured.protocol_version===2?await openV2(key,{...context,deviceId:captured.device_id,payloadFormat:1},{version:2,nonce,ciphertext}):await open(key,context,{version:1,nonce,ciphertext});
  try{return decodeMarkdownPayload(plain);}finally{plain.fill(0);}
}

/**
 * An intentionally limited applier. It authenticates the complete payload and
 * compares the exact base inside Vault.process. Deletes, moves, binary files,
 * conflict copies, parent creation and durable base updates are not implemented.
 * Never connect this to a production sync loop before those pieces are safe.
 */
export class MarkdownRevisionApplier {
  private readonly vault:MarkdownVault;
  private readonly bases:BaseProvider;
  private readonly keyFor:(deviceId:string)=>Promise<CryptoKey>;
  private readonly vaultId:string;
  private readonly configDir:string;
  constructor(vault:MarkdownVault,bases:BaseProvider,keyFor:(deviceId:string)=>Promise<CryptoKey>,vaultId:string,configDir=".obsidian") {
    this.vault=vault;this.bases=bases;this.keyFor=keyFor;this.vaultId=vaultId;this.configDir=configDir;
  }
  async apply(revision:RemoteRevision):Promise<void> {
    const key=await this.keyFor(revision.device_id);
    const data=await decryptMarkdownRevision(key,this.vaultId,revision);
    const base=await this.bases.get(revision.file_id,revision.base_revision);
    if(base===undefined || (revision.base_revision==="0" && base!==null) || (revision.base_revision!=="0" && base===null))throw new Error("Authenticated base unavailable");
    if(base && base.path!==data.path)throw new LocalConflict("Remote move requires conflict handling");
    await applyMarkdown(this.vault,data.path,base?.content ?? null,data.content,this.configDir);
  }
}
