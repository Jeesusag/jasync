import { validCompatibleRevision } from "./transport-v2.ts";
import type { CompatibleRevision } from "./transport-v2";
import type { LegacyPendingOperation } from "./queue";

/** Search immutable per-file history without submitting or altering an old
 * operation. A missing result never proves cancellation or permission to
 * create a replacement. The caller authenticates the pending envelope. */
export async function findCommittedLegacy(op:LegacyPendingOperation,deviceId:string,source:{history(fileId:string,before?:string):Promise<CompatibleRevision[]>},check:()=>void):Promise<string>{
  let before="0";
  for(let pages=0;pages<10000;pages++){
    check();const page=await source.history(op.fileId,before);check();
    if(!Array.isArray(page) || page.length>1)throw new Error("Invalid legacy operation history");
    if(!page.length)break;
    const revision=page[0];
    if(!validCompatibleRevision(revision) || revision.file_id!==op.fileId || (before!=="0" && BigInt(revision.cursor)>=BigInt(before)))throw new Error("Invalid legacy operation history");
    if(BigInt(revision.cursor)<=BigInt(op.baseRevision))break;
    if(revision.operation_id===op.operationId){
      if(revision.protocol_version!==1 || revision.device_id!==deviceId || revision.base_revision!==op.baseRevision || revision.kind!==op.kind || revision.nonce!==op.nonce || revision.ciphertext!==op.ciphertext)throw new Error("Committed legacy operation differs from queued bytes");
      return revision.cursor;
    }
    before=revision.cursor;
  }
  throw new Error("Legacy queued operation requires reconciliation before version 2 upload");
}
