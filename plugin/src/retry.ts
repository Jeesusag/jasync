import { QuotaError,TransportError } from "./transport.ts";

/** Retry transient connectivity failures; conflicts and local failures need review. */
export function retryableSyncError(error:unknown):boolean{
  if(error instanceof QuotaError)return false;
  return error instanceof TypeError || (error instanceof DOMException && error.name==="AbortError") ||
    (error instanceof TransportError && (error.status===429 || error.status>=500));
}
