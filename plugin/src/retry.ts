import { QuotaError,TransportError } from "./transport.ts";
import { LocalConflict } from "./apply-markdown.ts";
import { LocalScanReviewError } from "./local-scan-review.ts";
import { AttachmentReviewPrepared } from "./guarded-binary-vault.ts";

/** Only errors identified at the network boundary are retried as offline. */
export class NetworkError extends Error{
  constructor(){super("Network request failed");this.name="NetworkError";}
}

/** Retry transient connectivity failures; conflicts and local failures need review. */
export function retryableSyncError(error:unknown):boolean{
  if(error instanceof QuotaError)return false;
  return error instanceof NetworkError ||
    (error instanceof TransportError && (error.status===429 || error.status>=500));
}

/** Fetch does not distinguish network, certificate, CORS and redirect errors. */
export function syncFailureStatus(error:unknown):string{
  if(error instanceof NetworkError)return "Conexión fallida: revisa red, TLS o CORS";
  if(retryableSyncError(error))return "Servidor temporalmente no disponible";
  if(error instanceof LocalScanReviewError)return "Archivos requieren revisión";
  if(error instanceof AttachmentReviewPrepared)return "Adjunto remoto requiere revisión";
  if(error instanceof LocalConflict){
    if(error.message==="File changed locally")return "Archivo cambió localmente; requiere revisión";
    if(error.message==="Original path requires review" || error.message==="Move destination requires review")return "Cambio de ruta remoto requiere revisión";
    return "Conflicto requiere revisión";
  }
  if(error instanceof QuotaError)return "Límite del servidor requiere revisión";
  return "Requiere atención";
}
