import type { CompatibleRevision } from "./transport-v2";

/** Compare every field of already-validated encrypted revisions. */
export function sameEncryptedRevision(a:CompatibleRevision,b:CompatibleRevision):boolean{
  return a.cursor===b.cursor && a.file_id===b.file_id && a.operation_id===b.operation_id && a.device_id===b.device_id && a.base_revision===b.base_revision && a.kind===b.kind && a.protocol_version===b.protocol_version && a.nonce===b.nonce && a.ciphertext===b.ciphertext && (a.protocol_version!==2 || (b.protocol_version===2 && a.payload_format===b.payload_format));
}
